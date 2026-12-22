/**
 * Host half of `@william-yang/dsh-attention-notify`.
 *
 * DSH 自己不会在任务结束时提醒你：`turn/end` 只是写进会话日志，`approval/request`
 * 与 `user-questions/request` 只是停在瀑布里等人。这个插件把这三件事变成你离开
 * 屏幕时也能收到的提醒：
 *
 * 1. **事件**：`session/event` 里的 `turn/start` / `assistant/message` /
 *    `turn/end` 负责回合完成、出错、被停止、输出超限；`approval/request` 与
 *    `user-questions/request` 负责“等你操作”；`subagent/end` 可选报告子代理。
 * 2. **通道**：页面还连着时优先让页面用 `new Notification()` 发——通知归属于
 *    DSH 应用本身，点击还能切回对应会话；页面收不到（没打开、被节流）时，
 *    Host 自己用 `osascript` 发，窗口最小化、页面关掉也不会漏。
 * 3. **不打扰**：前台聚焦、静音时段、同一会话短时间重复、过短的回合都可以
 *    抑制；审批与提问用“延迟确认”避免已自动放行的请求打扰你。
 *
 * 没有网络出口、没有安装脚本：除 `osascript`（macOS）或 `notify-send`（Linux）
 * 外不执行任何命令。
 *
 * @module @william-yang/dsh-attention-notify
 */

import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

/** 明确对外声明的插件名，等于 bundle 行 id。 */
export const name = 'attention-notify'

/** 页面心跳 / 取件 / 回执 / 自检 / 设置路由。 */
const PRESENCE_ROUTE = '/api/attention-notify/presence'
const PENDING_ROUTE = '/api/attention-notify/pending'
const ACK_ROUTE = '/api/attention-notify/ack'
const TEST_ROUTE = '/api/attention-notify/test'
const SETTINGS_ROUTE = '/api/attention-notify/settings'

/** 设置页保存的值存在这里，和 profile 的 cordis patch 分开，改设置不重启插件。 */
const SETTINGS_FILE = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', 'attention-notify.json')

/** 页面请求的意图标记；跨站表单无法设置自定义头，挡掉最省事的一类伪造。 */
const MARKER_HEADER = 'x-attention-notify'
const MARKER_PRESENCE = 'presence'
const MARKER_PENDING = 'pending'
const MARKER_ACK = 'ack'
const MARKER_SETTINGS = 'settings'

/** 心跳在这个窗口内算“页面在线”；测试可注入更短的值。 */
const PRESENCE_TTL_MS = Number(process.env.DSH_ATTENTION_TTL_MS ?? 180_000) || 180_000
/** 页面不在线时通知最多替它保留多久；超过就丢弃，避免几小时前的旧提醒突然弹出。 */
const HOLD_MS = 15 * 60_000
/** 页面交出通知后，等这么久还没回执就改走系统通道。 */
const PAGE_ACK_TIMEOUT_MS = 10_000
/** 请求体上限：一份心跳、一次取件或一份回执，都很小。 */
const MAX_BODY_BYTES = 8 * 1024
/** 页面待发队列上限，防止页面长时间不来取件时无限增长。 */
const MAX_QUEUE = 16
/** 系统通道命令超时。 */
const EXEC_TIMEOUT_MS = 5_000
/** 审批/提问“延迟确认”：这段时间内已解决就说明没在等你。 */
const APPROVAL_CONFIRM_MS = 1_200
const QUESTION_CONFIRM_MS = 800

/** 通知文案（Host 不知道页面语言，只能按配置选）。 */
const TEXTS = {
  zh: {
    done: '完成',
    aborted: '已停止',
    maxTokens: '输出超限',
    blocked: '被阻止',
    error: '出错',
    approval: '等待审批',
    question: '等待回答',
    plan: '等待确认计划',
    subagent: '子代理完成',
    session: '会话',
    test: '测试通知',
    testBody: '如果你看到这条通知，说明提醒通道是通的。',
  },
  en: {
    done: 'Done',
    aborted: 'Stopped',
    maxTokens: 'Output limit',
    blocked: 'Blocked',
    error: 'Error',
    approval: 'Needs approval',
    question: 'Needs an answer',
    plan: 'Needs plan review',
    subagent: 'Subagent finished',
    session: 'Session',
    test: 'Test notification',
    testBody: 'If you can read this, the notification channel works.',
  },
}

/** 默认配置；`cordis.patch.yml` 里的同名键会整体覆盖 `config`，所以这里再兜一次底。 */
const DEFAULTS = {
  enabled: true,
  language: 'zh',
  /** `auto`：页面连着就走页面通道，否则走系统通道；`host`：只用系统通道。 */
  channel: 'auto',
  /** 页面不在了怎么办：`off` 就静默放弃，`system` 才走系统通道（会显示为脚本编辑器）。 */
  fallback: 'off',
  titlePrefix: 'DSH',
  includeSubagents: false,
  suppressWhenFocused: true,
  minDurationMs: 3_000,
  throttleMs: 15_000,
  bodyLimit: 160,
  events: { done: true, error: true, attention: true, subagent: false },
  sound: { done: 'Glass', error: 'Basso', attention: 'Ping', subagent: 'Pop' },
  quietHours: { start: '', end: '', exceptAttention: true },
}

/**
 * 把一段里可能带换行、空白与超长内容的文本压成一行通知正文。
 * @param value - 任意文本。
 * @param limit - 最大字符数。
 * @returns 单行、去尾的文本。
 */
function collapse(value, limit) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/gu, ' ').trim()
  if (text.length <= limit) return text
  return text.slice(0, Math.max(0, limit - 1)) + '…'
}

/**
 * 从一条 `assistant/message` 事件里取出可见文本。
 * @param message - assistant 消息。
 * @returns 拼接后的文本，可能是空串。
 */
function textOf(message) {
  if (message === null || typeof message !== 'object') return ''
  const content = message.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join(' ')
}

/**
 * 把毫秒格式化成通知里的“1 分 23 秒”。
 * @param ms - 时长。
 * @param language - 文案语言。
 * @returns 可读时长；小于 1 秒时返回空串。
 */
function formatDuration(ms, language) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 1_000) return ''
  const total = Math.round(ms / 1000)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (language === 'en') {
    if (minutes === 0) return `${seconds}s`
    return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`
  }
  if (minutes === 0) return `${seconds} 秒`
  return seconds === 0 ? `${minutes} 分` : `${minutes} 分 ${seconds} 秒`
}

/**
 * 解析 `HH:MM`。
 * @param value - 配置里的时间串。
 * @returns 当日分钟数，或 `null`。
 */
function parseClock(value) {
  if (typeof value !== 'string') return null
  const match = /^([0-9]{1,2}):([0-9]{2})$/u.exec(value.trim())
  if (match === null) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return null
  return hours * 60 + minutes
}

/**
 * 现在是否落在静音时段内（支持跨午夜）。
 * @param config - 规范化后的配置。
 * @param now - 当前时间。
 * @returns 是否静音。
 */
function inQuietHours(config, now) {
  const start = parseClock(config.quietHours.start)
  const end = parseClock(config.quietHours.end)
  if (start === null || end === null || start === end) return false
  const minutes = now.getHours() * 60 + now.getMinutes()
  return start < end ? (minutes >= start && minutes < end) : (minutes >= start || minutes < end)
}

/**
 * 读一段配置：不是对象就当空对象。
 * @param value - 任意配置值。
 * @returns 普通对象。
 */
function section(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/**
 * 布尔配置。
 * @param value - 任意配置值。
 * @param fallback - 默认值。
 * @returns 布尔值。
 */
function flag(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * 数字配置（非负、有限）。
 * @param value - 任意配置值。
 * @param fallback - 默认值。
 * @returns 数字。
 */
function number(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * 字符串配置（非空才生效）。
 * @param value - 任意配置值。
 * @param fallback - 默认值。
 * @returns 字符串。
 */
function text(value, fallback) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback
}

/**
 * 声音名只允许系统自带的字母名，避免把任意串拼进 AppleScript。
 * @param value - 配置值。
 * @param fallback - 默认值。
 * @returns 合法声音名，或空串（静音）。
 */
function soundName(value, fallback) {
  if (value === '' || value === null) return ''
  if (typeof value !== 'string') return fallback
  return /^[A-Za-z]{1,32}$/u.test(value) ? value : fallback
}

/**
 * 把 Loader 行配置规范化：任何写错的键都退回默认值，不在事件里抛错。
 * @param raw - 行配置。
 * @returns 规范化配置。
 */
function normalizeConfig(raw) {
  const config = section(raw)
  const events = section(config.events)
  const sound = section(config.sound)
  const quiet = section(config.quietHours)
  const language = text(config.language, DEFAULTS.language) === 'en' ? 'en' : 'zh'
  return {
    enabled: flag(config.enabled, DEFAULTS.enabled),
    language,
    channel: text(config.channel, DEFAULTS.channel) === 'host' ? 'host' : 'auto',
    fallback: text(config.fallback, DEFAULTS.fallback) === 'system' ? 'system' : 'off',
    titlePrefix: text(config.titlePrefix, DEFAULTS.titlePrefix),
    includeSubagents: flag(config.includeSubagents, DEFAULTS.includeSubagents),
    suppressWhenFocused: flag(config.suppressWhenFocused, DEFAULTS.suppressWhenFocused),
    minDurationMs: number(config.minDurationMs, DEFAULTS.minDurationMs),
    throttleMs: number(config.throttleMs, DEFAULTS.throttleMs),
    bodyLimit: Math.min(400, Math.max(40, number(config.bodyLimit, DEFAULTS.bodyLimit))),
    events: {
      done: flag(events.done, DEFAULTS.events.done),
      error: flag(events.error, DEFAULTS.events.error),
      attention: flag(events.attention, DEFAULTS.events.attention),
      subagent: flag(events.subagent, DEFAULTS.events.subagent),
    },
    sound: {
      done: soundName(sound.done, DEFAULTS.sound.done),
      error: soundName(sound.error, DEFAULTS.sound.error),
      attention: soundName(sound.attention, DEFAULTS.sound.attention),
      subagent: soundName(sound.subagent, DEFAULTS.sound.subagent),
    },
    quietHours: {
      start: typeof quiet.start === 'string' ? quiet.start : DEFAULTS.quietHours.start,
      end: typeof quiet.end === 'string' ? quiet.end : DEFAULTS.quietHours.end,
      exceptAttention: flag(quiet.exceptAttention, DEFAULTS.quietHours.exceptAttention),
    },
  }
}

/** macOS 通知脚本：文案全部走 argv，杜绝引号/反斜杠注入。 */
const MAC_SCRIPT = [
  'on run argv',
  '  set theTitle to item 1 of argv',
  '  set theBody to item 2 of argv',
  '  set theSubtitle to item 3 of argv',
  '  set theSound to item 4 of argv',
  '  if theSound is "" then',
  '    display notification theBody with title theTitle subtitle theSubtitle',
  '  else',
  '    display notification theBody with title theTitle subtitle theSubtitle sound name theSound',
  '  end if',
  'end run',
].join('\n')

/**
 * 注册 Host 半。
 * @param ctx - 插件上下文。
 * @param raw - 行配置。
 */
export function apply(ctx, raw) {
  const config = normalizeConfig(raw)
  const copy = TEXTS[config.language]

  // 设置页能改的部分；先落盘值覆盖默认值，之后设置页写这里、立即生效。
  const persisted = readSettings()
  if (persisted !== null) Object.assign(config, sanitizeSettings(persisted, config))

  /**
   * 页面状态。`session` 是页面当前显示的那条会话：只有它值得被“前台不打扰”压掉，
   * 你在看 B 时 A 跑完仍然该提醒。
   */
  const presence = { at: 0, visible: false, focused: false, permission: 'unsupported', session: null }
  const turns = new Map()
  const lastFired = new Map()
  /** 待页面取件的通知。 */
  const queue = []
  /**
   * 已交给页面、但还没收到回执的通知：页面可能没权限弹、也可能被节流卡住，
   * 所以不能从取件那一刻就当成送达。
   */
  const inflight = new Map()
  let warnLogged = false
  let droppedLogged = false
  let heldLogged = false
  let idSeed = 0

  /**
   * 当前是否有“页面通道可用”：心跳新鲜、且页面已获通知授权。
   *
   * 不要求页面可见：DSH 桌面端隐藏窗口里的定时器只会降到约 1 次/秒，3 秒一次
   * 的取件照样跑；真被节流到收不到，`PAGE_ACK_TIMEOUT_MS` 之后 Host 会自己补发。
   * @returns 是否走页面通道。
   */
  function pageChannelReady() {
    return config.channel === 'auto'
      && presence.permission === 'granted'
      && Date.now() - presence.at < PRESENCE_TTL_MS
  }

  /**
   * 此刻一条通知会走哪条通道，供设置页与自检显示。
   * @returns `off` | `page` | `host` | `dropped`。
   */
  function channelStatus() {
    if (!config.enabled) return 'off'
    if (config.channel === 'host') return 'host'
    if (pageChannelReady()) return 'page'
    return config.fallback === 'system' ? 'host' : 'dropped'
  }

  /**
   * 系统通道是否被允许：用户明确“只用系统通知”，或者打开了页面消失时的兜底。
   * @returns 是否允许走系统通道。
   */
  function systemChannelAllowed() {
    return config.channel === 'host' || config.fallback === 'system'
  }

  /**
   * 页面心跳的可诊断快照：多久以前、权限、可见性、当前会话。
   * @returns 普通对象。
   */
  function presenceReport() {
    return {
      ageMs: presence.at === 0 ? null : Date.now() - presence.at,
      permission: presence.permission,
      visible: presence.visible,
      focused: presence.focused,
      session: presence.session,
    }
  }

  /**
   * 设置页与自检共用的状态块。
   * @returns 普通对象。
   */
  function statusReport() {
    return {
      channel: channelStatus(),
      watching: focusSuppressionActive(),
      pageReady: pageChannelReady(),
      presence: presenceReport(),
    }
  }

  /**
   * 页面此刻是否处于“可见且有焦点”的状态（不区分哪条会话），只用于状态上报。
   * @returns 是否正在前台。
   */
  function focusSuppressionActive() {
    return config.suppressWhenFocused && presence.focused && presence.visible && Date.now() - presence.at < PRESENCE_TTL_MS
  }

  /**
   * 这条会话的通知是否该被“前台不打扰”压掉。
   *
   * 只有页面可见、有焦点、心跳新鲜，并且**页面正显示的就是这条会话**时才压：
   * 你在看 B 会话时，A 会话跑完要继续提醒。
   * @param sessionId - 通知所属会话；没有会话上下文时按旧行为处理。
   * @returns 是否应抑制。
   */
  function watching(sessionId) {
    if (!config.suppressWhenFocused) return false
    if (!(presence.focused && presence.visible && Date.now() - presence.at < PRESENCE_TTL_MS)) return false
    const current = presence.session
    if (current === null) return false
    if (sessionId === undefined || sessionId === null) return true
    return current === String(sessionId)
  }

  /**
   * 同一会话同一类事件的节流。
   * @param sessionId - 会话 id。
   * @param kind - 事件类别。
   * @returns 是否允许这次通知。
   */
  function allowThrottle(sessionId, kind) {
    const key = `${String(sessionId)}:${kind}`
    const now = Date.now()
    const last = lastFired.get(key)
    if (last !== undefined && now - last < config.throttleMs) return false
    lastFired.set(key, now)
    if (lastFired.size > 200) {
      for (const [oldKey, at] of lastFired) {
        if (now - at > 5 * 60_000) lastFired.delete(oldKey)
      }
    }
    return true
  }

  /**
   * 组装一条通知。
   * @param kind - `done` | `error` | `attention` | `subagent`。
   * @param options - 标题、副标题、正文、会话与声音。
   * @returns 通知对象。
   */
  function note(kind, options) {
    idSeed += 1
    const titlePart = collapse(options.sessionTitle, 60)
    return {
      id: `${Date.now()}-${idSeed}`,
      kind,
      title: titlePart ? `${config.titlePrefix} · ${titlePart}` : `${config.titlePrefix} · ${copy.session}`,
      subtitle: collapse(options.subtitle, 80),
      body: collapse(options.body, config.bodyLimit),
      sound: options.sound ?? '',
      sessionId: options.sessionId === undefined || options.sessionId === null ? null : String(options.sessionId),
      at: Date.now(),
    }
  }

  /**
   * 发一条通知：页面在线走页面队列，否则走系统通道。
   * @param item - 通知对象。
   * @returns 实际使用的通道。
   */
  function deliver(item) {
    if (!config.enabled) return 'off'
    if (pageChannelReady()) {
      queue.push(item)
      if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE)
      inflight.set(item.id, item)
      if (inflight.size > MAX_QUEUE) {
        const oldest = inflight.keys().next().value
        if (oldest !== undefined) inflight.delete(oldest)
      }
      scheduleFallback(item.id)
      return 'page'
    }
    if (presence.permission === 'granted' && config.channel === 'auto') {
      // 页面只是暂时没心跳（被系统节流、窗口藏起来了）：先替它留着，
      // 等页面回来取件时再弹，好过直接丢掉。
      queue.push({ ...item, queuedAt: Date.now() })
      if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE)
      if (!heldLogged) {
        heldLogged = true
        console.warn('attention-notify: 页面心跳中断，通知先暂存；页面回来后会补发。')
      }
      return 'held'
    }
    if (!systemChannelAllowed()) {
      // 默认不进系统通道：那条路在 macOS 上归属“脚本编辑器”，比不提醒更糟。
      return 'dropped'
    }
    notifyHost(item)
    return 'host'
  }

  /**
   * 页面拿走后迟迟不回执（被节流、页面假死）时补发一条系统通知，免得提醒石沉大海。
   * @param id - 通知 id。
   */
  function scheduleFallback(id) {
    const timer = setTimeout(() => {
      const item = inflight.get(id)
      if (item === undefined) return
      inflight.delete(id)
      // 顺手从待取队列里摘掉：否则页面稍后取件时会同一条再弹一次。
      const index = queue.findIndex((entry) => entry.id === id)
      if (index >= 0) queue.splice(index, 1)
      if (systemChannelAllowed()) notifyHost(item)
      else if (!droppedLogged) {
        droppedLogged = true
        console.warn('attention-notify: 页面在 ' + String(PAGE_ACK_TIMEOUT_MS / 1000) + ' 秒内没有取走通知，已按设置丢弃（fallback: off）')
      }
    }, PAGE_ACK_TIMEOUT_MS)
    timer.unref?.()
  }

  /**
   * 用系统通道发通知：macOS 只能走 osascript（归属“脚本编辑器”），Linux 用 notify-send。
   *
   * 没有第三条路：macOS 的通知归属取自发送进程真实的签名身份，`osascript` 的宿主
   * 是脚本编辑器，terminal-notifier 3.x 也已经移除了伪造发送者的 `-sender`。
   *
   * 只有 `channel: host` 或 `fallback: system` 时才会走到这里。
   * @param item - 通知对象。
   */
  function notifyHost(item) {
    if (process.platform === 'darwin') {
      notifyViaOsascript(item)
      return
    }
    if (process.platform === 'linux') {
      execFile(
        'notify-send',
        [item.title, [item.subtitle, item.body].filter(Boolean).join('\n')],
        { timeout: EXEC_TIMEOUT_MS },
        () => {},
      )
      return
    }
    if (!warnLogged) {
      warnLogged = true
      console.warn('attention-notify: 当前平台没有可用的系统通知通道（支持 macOS 与 Linux）')
    }
  }

  /**
   * osascript 通道：能发，但 macOS 会把它记在“脚本编辑器”名下。
   * @param item - 通知对象。
   */
  function notifyViaOsascript(item) {
    execFile(
      'osascript',
      ['-e', MAC_SCRIPT, '--', item.title, item.body || item.subtitle, item.subtitle, item.sound],
      { timeout: EXEC_TIMEOUT_MS },
      (error) => {
        if (error !== null && !warnLogged) {
          warnLogged = true
          console.warn('attention-notify: 系统通知发送失败（macOS 需在“系统设置 > 通知”里允许“脚本编辑器”）：' + String(error.message ?? error))
        }
      },
    )
  }

  /**
   * 解析会话标题：优先会话日志里的标题，其次 cwd 目录名，最后短 id。
   * @param session - 会话。
   * @returns 标题。
   */
  async function sessionTitle(session) {
    try {
      const query = ctx.get('sessionQuery')
      if (query !== undefined && typeof query.readTitle === 'function') {
        const title = await query.readTitle(session.id)
        if (title !== undefined && typeof title.title === 'string' && title.title.trim().length > 0) {
          return title.title.trim()
        }
      }
    } catch {
      // 标题只是锦上添花：读不到就用 cwd。
    }
    const cwd = session?.header?.cwd
    if (typeof cwd === 'string' && cwd.length > 0) return basename(cwd)
    return String(session.id).replace(/^session-/u, '').slice(0, 8)
  }

  /**
   * 回合结束的通知：按结束原因决定是否打扰、副标题写什么。
   * @param session - 会话。
   * @param event - `turn/end` 事件。
   * @param state - 该会话的临时状态。
   */
  async function onTurnEnd(session, event, state) {
    const reason = event.data?.reason ?? { kind: 'completed' }
    const duration = typeof state.startedAt === 'number' ? event.time - state.startedAt : 0
    let kind = 'done'
    let label = copy.done
    let body = state.lastText
    if (reason.kind === 'aborted') {
      // 你自己按了停止：不用再提醒。
      if (reason.reason?.kind === 'user') return
      label = copy.aborted
    } else if (reason.kind === 'interrupted') {
      return
    } else if (reason.kind === 'forked') {
      return
    } else if (reason.kind === 'max-tokens') {
      label = copy.maxTokens
    } else if (reason.kind === 'blocked') {
      kind = 'error'
      label = copy.blocked
    } else if (reason.kind === 'error') {
      kind = 'error'
      label = copy.error
      body = reason.error?.message ?? ''
    }
    if (kind === 'done' && config.events.done !== true) return
    if (kind === 'error' && config.events.error !== true) return
    if (duration > 0 && duration < config.minDurationMs) return
    if (inQuietHours(config, new Date()) && !(kind === 'error')) return
    if (watching(session.id)) return
    if (!allowThrottle(session.id, kind)) return
    const title = await sessionTitle(session)
    const elapsed = formatDuration(duration, config.language)
    deliver(note(kind, {
      sessionId: session.id,
      sessionTitle: title,
      subtitle: elapsed ? `${label} · ${elapsed}` : label,
      body: body || '',
      sound: kind === 'error' ? config.sound.error : config.sound.done,
    }))
  }

  /**
   * “等你操作”的通知。审批与提问都可能被别的答者瞬间解决，所以延迟确认。
   * @param agent - 发起请求的 Agent，可能没有。
   * @param options - 副标题与正文。
   */
  function notifyAttention(agent, options) {
    if (config.events.attention !== true) return
    if (watching(agent?.id)) return
    if (inQuietHours(config, new Date()) && config.quietHours.exceptAttention !== true) return
    const sessionId = agent?.id
    if (sessionId !== undefined && !allowThrottle(sessionId, 'attention')) return
    void (async () => {
      const title = agent === undefined ? copy.session : await sessionTitle({ id: agent.id, header: undefined })
      deliver(note('attention', {
        sessionId,
        sessionTitle: title,
        subtitle: options.subtitle,
        body: options.body,
        sound: config.sound.attention,
      }))
    })()
  }

  // ── 回合生命周期：一条会话事件流覆盖开始、回复与结束 ────────────────────────
  ctx.on('session/event', (session, event) => {
    try {
      if (event.type === 'turn/start') {
        if (session.header?.origin === 'subagent' && !config.includeSubagents) return
        turns.set(session.id, { startedAt: event.time, lastText: '', turn: event.data?.turn })
        return
      }
      const state = turns.get(session.id)
      if (state === undefined) return
      if (event.type === 'assistant/message') {
        const text = textOf(event.data?.message)
        if (text.length > 0) state.lastText = text
        return
      }
      if (event.type === 'turn/end') {
        turns.delete(session.id)
        if (session.header?.origin === 'subagent' && !config.includeSubagents) return
        void onTurnEnd(session, event, state)
      }
    } catch (error) {
      console.warn('attention-notify: 处理会话事件失败：' + String(error?.message ?? error))
    }
  })

  // ── 审批与提问：先跑瀑布，只有 1.2s/0.8s 后还没解决才提醒 ───────────────────
  ctx.on('approval/request', async (req, next) => {
    const outcome = next()
    let settled = false
    outcome.then(() => { settled = true }, () => { settled = true })
    const timer = setTimeout(() => {
      if (settled) return
      notifyAttention(req?.agent, {
        subtitle: req?.toolName ? `${copy.approval} · ${req.toolName}` : copy.approval,
        body: req?.displayReason?.[config.language] ?? req?.displayReason?.en ?? req?.reason ?? '',
      })
    }, APPROVAL_CONFIRM_MS)
    timer.unref?.()
    return outcome
  })

  ctx.on('user-questions/request', async (request, next) => {
    const outcome = next()
    let settled = false
    outcome.then(() => { settled = true }, () => { settled = true })
    const timer = setTimeout(() => {
      if (settled) return
      const first = Array.isArray(request?.questions) ? request.questions[0] : undefined
      const plan = first?.intent?.kind === 'plan-review'
      notifyAttention(request?.agent, {
        subtitle: plan ? copy.plan : copy.question,
        body: first?.question ?? '',
      })
    }, QUESTION_CONFIRM_MS)
    timer.unref?.()
    return outcome
  })

  // ── 子代理结束（可选）─────────────────────────────────────────────────────
  ctx.on('subagent/end', (info) => {
    if (config.events.subagent !== true) return
    if (watching(info?.parentSessionId ?? info?.id) || inQuietHours(config, new Date())) return
    const sessionId = info?.id
    if (sessionId === undefined) return
    if (!allowThrottle(sessionId, 'subagent')) return
    void (async () => {
      const title = await sessionTitle({ id: info.parentSessionId ?? sessionId })
      deliver(note('subagent', {
        sessionId: info.parentSessionId ?? sessionId,
        sessionTitle: title,
        subtitle: copy.subagent,
        body: info?.stopReason ? String(info.stopReason) : '',
        sound: config.sound.subagent,
      }))
    })()
  })

  // ── 页面通道：心跳、取件、回执、自检 ──────────────────────────────────────
  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: PRESENCE_ROUTE,
      handler: (request, response) => {
        if (request.method !== 'POST') return respond(response, 405, { ok: false, reason: 'method-not-allowed' })
        if (!allowedCaller(scoped, request)) return respond(response, 403, { ok: false, reason: 'forbidden' })
        if (request.headers[MARKER_HEADER] !== MARKER_PRESENCE) return respond(response, 403, { ok: false, reason: 'missing-marker' })
        void readJsonBody(request).then((body) => {
          presence.at = Date.now()
          presence.visible = body?.visible === true
          presence.focused = body?.focused === true
          presence.permission = typeof body?.permission === 'string' ? body.permission : 'unsupported'
          presence.session = typeof body?.session === 'string' && body.session.length > 0 ? body.session : null
          respond(response, 200, { ok: true, channel: channelStatus(), queued: queue.length })
        }, () => respond(response, 400, { ok: false, reason: 'invalid-json' }))
      },
    }), 'attention-notify: presence route')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: PENDING_ROUTE,
      handler: (request, response) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') return respond(response, 405, { ok: false, reason: 'method-not-allowed' })
        if (!allowedCaller(scoped, request)) return respond(response, 403, { ok: false, reason: 'forbidden' })
        if (request.headers[MARKER_HEADER] !== MARKER_PENDING) return respond(response, 403, { ok: false, reason: 'missing-marker' })
        const now = Date.now()
        const expired = queue.filter((entry) => entry.queuedAt !== undefined && now - entry.queuedAt > HOLD_MS)
        if (expired.length > 0) {
          for (const entry of expired) {
            const index = queue.indexOf(entry)
            if (index >= 0) queue.splice(index, 1)
            inflight.delete(entry.id)
          }
          console.warn('attention-notify: 有 ' + String(expired.length) + ' 条通知等待页面超过 ' + String(HOLD_MS / 60_000) + ' 分钟，已丢弃。')
        }
        const items = queue.splice(0, queue.length)
        respond(response, 200, { ok: true, items })
      },
    }), 'attention-notify: pending route')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ACK_ROUTE,
      handler: (request, response) => {
        if (request.method !== 'POST') return respond(response, 405, { ok: false, reason: 'method-not-allowed' })
        if (!allowedCaller(scoped, request)) return respond(response, 403, { ok: false, reason: 'forbidden' })
        if (request.headers[MARKER_HEADER] !== MARKER_ACK) return respond(response, 403, { ok: false, reason: 'missing-marker' })
        void readJsonBody(request).then((body) => {
          const ids = Array.isArray(body?.ids) ? body.ids.filter((id) => typeof id === 'string') : []
          for (const id of ids) {
            inflight.delete(id)
            const index = queue.findIndex((entry) => entry.id === id)
            if (index >= 0) queue.splice(index, 1)
          }
          respond(response, 200, { ok: true, inflight: inflight.size })
        }, () => respond(response, 400, { ok: false, reason: 'invalid-json' }))
      },
    }), 'attention-notify: ack route')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: TEST_ROUTE,
      handler: (request, response) => {
        if (request.method !== 'GET' && request.method !== 'POST') return respond(response, 405, { ok: false, reason: 'method-not-allowed' })
        if (!allowedCaller(scoped, request)) return respond(response, 403, { ok: false, reason: 'forbidden' })
        const item = note('done', {
          sessionId: null,
          sessionTitle: copy.test,
          subtitle: 'attention-notify',
          body: copy.testBody,
          sound: config.sound.done,
        })
        const channel = deliver(item)
        respond(response, 200, {
          ok: true,
          channel,
          pageReady: pageChannelReady(),
          watching: watching(),
          note: item,
        })
      },
    }), 'attention-notify: test route')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: SETTINGS_ROUTE,
      handler: (request, response) => {
        if (request.method === 'GET' || request.method === 'HEAD') {
          if (!allowedCaller(scoped, request)) return respond(response, 403, { ok: false, reason: 'forbidden' })
          return respond(response, 200, {
            ok: true,
            settings: pickSettings(config),
            status: statusReport(),
          })
        }
        if (request.method !== 'POST') return respond(response, 405, { ok: false, reason: 'method-not-allowed' })
        if (!allowedCaller(scoped, request)) return respond(response, 403, { ok: false, reason: 'forbidden' })
        if (request.headers[MARKER_HEADER] !== MARKER_SETTINGS) return respond(response, 403, { ok: false, reason: 'missing-marker' })
        void readJsonBody(request).then((body) => {
          const next = sanitizeSettings(section(body), config)
          Object.assign(config, next)
          if (!config.enabled) {
            // 关闭提醒时把还没发出去的也一并丢掉，别让用户关完还收到几条。
            queue.length = 0
            inflight.clear()
          }
          try {
            writeSettings(next)
          } catch (error) {
            return respond(response, 500, { ok: false, reason: 'persist-failed', message: String(error?.message ?? error), settings: pickSettings(config) })
          }
          respond(response, 200, {
            ok: true,
            settings: pickSettings(config),
            status: statusReport(),
          })
        }, () => respond(response, 400, { ok: false, reason: 'invalid-json' }))
      },
    }), 'attention-notify: settings route')
  })
}

/**
 * 设置页展示与持久化的字段子集。
 * @param config - 规范化后的当前配置。
 * @returns 可编辑设置的普通对象。
 */
function pickSettings(config) {
  return {
    enabled: config.enabled,
    events: { ...config.events },
    suppressWhenFocused: config.suppressWhenFocused,
    channel: config.channel,
    fallback: config.fallback,
    quietHours: { start: config.quietHours.start, end: config.quietHours.end, exceptAttention: config.quietHours.exceptAttention },
  }
}

/**
 * 校验并合并一份设置补丁：只接受已知键与合法值，其余保持当前值。
 * @param patch - 客户端提交的设置（或落盘的设置）。
 * @param current - 当前配置，用作缺省。
 * @returns 完整设置对象。
 */
function sanitizeSettings(patch, current) {
  const source = section(patch)
  const next = pickSettings(current)
  if (typeof source.enabled === 'boolean') next.enabled = source.enabled
  if (typeof source.suppressWhenFocused === 'boolean') next.suppressWhenFocused = source.suppressWhenFocused
  if (source.channel === 'host' || source.channel === 'auto') next.channel = source.channel
  if (source.fallback === 'off' || source.fallback === 'system') next.fallback = source.fallback
  const events = section(source.events)
  for (const key of ['done', 'error', 'attention', 'subagent']) {
    if (typeof events[key] === 'boolean') next.events[key] = events[key]
  }
  const quiet = section(source.quietHours)
  if (typeof quiet.exceptAttention === 'boolean') next.quietHours.exceptAttention = quiet.exceptAttention
  if (typeof quiet.start === 'string' && (quiet.start === '' || parseClock(quiet.start) !== null)) next.quietHours.start = quiet.start
  if (typeof quiet.end === 'string' && (quiet.end === '' || parseClock(quiet.end) !== null)) next.quietHours.end = quiet.end
  return next
}

/**
 * 读设置页保存的值；损坏或缺省时返回 `null`。
 * @returns 设置对象或 `null`。
 */
function readSettings() {
  try {
    const parsed = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * 原子写入设置，供下次启动读取。
 * @param settings - 完整设置对象。
 */
function writeSettings(settings) {
  const directory = join(SETTINGS_FILE, '..')
  mkdirSync(directory, { recursive: true })
  const temporary = `${SETTINGS_FILE}.tmp`
  writeFileSync(temporary, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 })
  renameSync(temporary, SETTINGS_FILE)
}

/**
 * 只接受本应用自己的调用方：同源浏览器请求，或不带 Origin 的原生载体/本地脚本。
 * 跨站表单无法设置标记头，跨站 JSON 请求要过预检而这里从不放行。
 * @param ctx - 带 webServer 的上下文。
 * @param request - 进来的请求。
 * @returns 是否允许。
 */
function allowedCaller(ctx, request) {
  const origin = request.headers.origin
  if (origin === undefined) return true
  // 桌面壳里页面跑在 dsh-app:// 下：非 HTTP 协议的 Origin 是 `null`，或者壳原样
  // 转发 `dsh-app://app`。这两种都不是远端网页能伪造成同源的来源。
  if (origin === 'null') return true
  if (origin.startsWith('dsh-app://')) return true
  let expected
  try {
    expected = new URL(ctx.webServer.getOrigin())
  } catch {
    return false
  }
  let actual
  try {
    actual = new URL(origin)
  } catch {
    return false
  }
  if (actual.origin === expected.origin) return true
  if (actual.protocol !== expected.protocol || actual.port !== expected.port) return false
  return loopback(actual.hostname) && loopback(expected.hostname)
}

/**
 * 这个 hostname 是否指向本机回环。
 * @param hostname - WHATWG URL 的 hostname（IPv6 带方括号）。
 * @returns 是否回环。
 */
function loopback(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255)
}

/**
 * 读一小段 JSON 请求体。
 * @param request - Node 请求。
 * @returns 解析后的 JSON。
 */
function readJsonBody(request) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        request.destroy()
        rejectBody(new Error('body-too-large'))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (error) {
        rejectBody(error)
      }
    })
    request.on('error', rejectBody)
  })
}

/**
 * 写一个 JSON 响应。
 * @param response - Node 响应。
 * @param status - HTTP 状态码。
 * @param body - JSON 主体。
 */
function respond(response, status, body) {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store',
  })
  response.end(payload)
}
