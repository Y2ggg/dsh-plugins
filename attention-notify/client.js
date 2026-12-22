/**
 * 任务提醒插件的页面半。
 *
 * 三件事：
 * 1. **心跳**：把“页面可见吗、有焦点吗、通知授权了吗”报给 Host，Host 据此选择
 *    通道，并决定是否因为你正看着页面而保持安静。
 * 2. **取件**：每 3 秒取一次待发通知，用 `new Notification()` 弹出并回执——通知
 *    归属于 DSH 应用本身；点击回到 DSH 并切到对应会话。
 * 3. **设置页**：在设置里提供「任务提醒」一页，开关哪些事件提醒、是否前台免打扰、
 *    通道、静音时段，以及一条测试通知。改动直接写 Host 的持久化文件，不用重启。
 */

window.__ModuleLoader__.load({
  id: '@william-yang/dsh-attention-notify',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'local.attentionNotify'
    const PRESENCE = '/api/attention-notify/presence'
    const PENDING = '/api/attention-notify/pending'
    const ACK = '/api/attention-notify/ack'
    const SETTINGS = '/api/attention-notify/settings'
    const TEST = '/api/attention-notify/test'
    const BEAT_MS = 20_000
    const POLL_MS = 3_000

    const zh = {
      'section.title': '任务提醒',
      'intro': '任务完成、出错或需要你操作时提醒你。页面开着时通知归属于 DSH 应用本身。',
      'group.events': '提醒哪些事件',
      'row.enabled': '启用提醒',
      'row.enabled.desc': '关掉后不再发送任何提醒，但保留这里的设置。',
      'row.done': '回合完成',
      'row.done.desc': '一轮任务正常结束，副标题带耗时。',
      'row.error': '出错',
      'row.error.desc': '回合或步骤失败、被阻止、输出超限。',
      'row.attention': '等待你操作',
      'row.attention.desc': '命令等待审批，或模型提问、请你确认计划。',
      'row.subagent': '子代理结束',
      'row.subagent.desc': '后台子代理跑完时额外提醒一条。',
      'group.behavior': '如何打扰',
      'row.suppress': '前台时不打扰',
      'row.suppress.desc': '你正看着 DSH 页面时连通知声音也不发。',
      'row.systemOnly': '只用系统通知',
      'row.systemOnly.desc': '关掉页面通知，全部走系统通道。',
      'row.fallback': '页面不在了时用系统通知',
      'row.fallback.desc': '仅在渲染进程崩溃或 Web 版关掉标签页时生效；这类通知会被 macOS 记在“脚本编辑器”名下。',
      'group.quiet': '静音时段',
      'row.quiet': '静音时段',
      'row.quiet.desc': '跨午夜也支持，留空表示不启用。',
      'quiet.start': '开始',
      'quiet.end': '结束',
      'quiet.clear': '清除',
      'group.test': '自检',
      'row.test': '发送一条测试通知',
      'row.test.desc': '用当前设置立刻发一条，确认通道是通的。',
      'action.test': '发送',
      'status.loading': '读取设置…',
      'status.saving': '保存中…',
      'status.saved': '已保存',
      'status.error': '保存失败，已恢复上一次的值',
      'status.loadError': '读取设置失败',
      'status.retry': '重试',
      'status.testing': '已发送，看看通知中心',
      'status.channel.page': '当前通道：页面通知',
      'status.channel.host': '当前通道：系统通知',
      'status.channel.dropped': '当前通道：无（页面未连接，系统通道已关闭）',
      'status.channel.off': '提醒已关闭',
      'status.page.fresh': '页面连接正常',
      'status.page.stale': '页面未上报（{age} 前）',
      'status.page.none': '页面从未连接',
      'status.page.denied': '浏览器拒绝了通知权限',
    }

    const en = {
      'section.title': 'Task notifications',
      'intro': 'Reminds you when a turn finishes, fails, or needs you. While the page is open, notifications belong to the DSH app itself.',
      'group.events': 'What to notify',
      'row.enabled': 'Enable notifications',
      'row.enabled.desc': 'Turn this off to stop every reminder; the settings below are kept.',
      'row.done': 'Turn finished',
      'row.done.desc': 'A turn ended normally; the subtitle carries its duration.',
      'row.error': 'Errors',
      'row.error.desc': 'A turn or step failed, was blocked, or hit the output limit.',
      'row.attention': 'Needs you',
      'row.attention.desc': 'A command waits for approval, or the model asks a question or asks you to review a plan.',
      'row.subagent': 'Subagent finished',
      'row.subagent.desc': 'Also notify when a background subagent settles.',
      'group.behavior': 'How to interrupt',
      'row.suppress': 'Quiet while focused',
      'row.suppress.desc': 'Send nothing while you are looking at the DSH page.',
      'row.systemOnly': 'System notifications only',
      'row.systemOnly.desc': 'Skip page notifications and always use the system channel.',
      'row.fallback': 'System notifications when the page is gone',
      'row.fallback.desc': 'Only for a crashed renderer or a closed browser tab. macOS attributes these to Script Editor.',
      'group.quiet': 'Quiet hours',
      'row.quiet': 'Quiet hours',
      'row.quiet.desc': 'Crosses midnight; leave both empty to disable.',
      'quiet.start': 'From',
      'quiet.end': 'To',
      'quiet.clear': 'Clear',
      'group.test': 'Check',
      'row.test': 'Send a test notification',
      'row.test.desc': 'Fires one notification with the current settings.',
      'action.test': 'Send',
      'status.loading': 'Loading settings…',
      'status.saving': 'Saving…',
      'status.saved': 'Saved',
      'status.error': 'Save failed; the previous value is back',
      'status.loadError': 'Could not read settings',
      'status.retry': 'Retry',
      'status.testing': 'Sent — check Notification Center',
      'status.channel.page': 'Channel: page notifications',
      'status.channel.host': 'Channel: system notifications',
      'status.channel.dropped': 'Channel: none (page gone, system channel off)',
      'status.channel.off': 'Notifications are off',
      'status.page.fresh': 'Page connected',
      'status.page.stale': 'No page report for {age}',
      'status.page.none': 'Page never connected',
      'status.page.denied': 'The browser denied notification permission',
    }

    const S = {
      root: 'an-root',
      intro: 'an-intro',
      group: 'an-group',
      groupTitle: 'an-group-title',
      row: 'an-row',
      label: 'an-label',
      title: 'an-title',
      desc: 'an-desc',
      control: 'an-control',
      switch: 'an-switch',
      thumb: 'an-thumb',
      input: 'an-input',
      button: 'an-button',
      status: 'an-status',
      statusRow: 'an-status-row',
    }

    const STYLE = `
.an-root { display: flex; flex-direction: column; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; padding-bottom: 32px; }
.an-intro { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; padding: 4px 0 8px; max-width: 46em; }
.an-group { display: flex; flex-direction: column; }
.an-group-title { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; padding: 24px 0 4px; letter-spacing: .02em; }
.an-row { display: flex; align-items: center; justify-content: space-between; gap: 24px; padding: 14px 0; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.an-group .an-row:last-child { border-bottom: none; }
.an-label { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.an-title { font-size: 14px; line-height: 22px; }
.an-desc { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.an-control { display: flex; align-items: center; gap: 8px; flex: none; }
.an-switch { position: relative; width: 36px; height: 20px; padding: 0; border: none; border-radius: 10px; background: var(--dsw-alias-border-l2); cursor: pointer; transition: background .15s ease; }
.an-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary); }
.an-switch:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.an-thumb { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-bg-layer-1); transition: transform .15s ease; }
.an-switch[aria-checked="true"] .an-thumb { transform: translateX(16px); }
.an-input { width: 76px; padding: 5px 8px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; }
.an-input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; border-color: transparent; }
.an-button { padding: 5px 12px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; cursor: pointer; }
.an-button:hover { border-color: var(--dsw-alias-border-l2); }
.an-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.an-status-row { display: flex; align-items: center; gap: 12px; padding-top: 12px; }
.an-status { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.an-status[data-error="true"] { color: var(--dsw-alias-state-error-primary); }
`

    /** 心跳间隔。 */
    const seen = new Set()
    let lastNavigateAt = 0
    /** 上次心跳时页面显示的会话，用来在切换会话后立刻补一次心跳。 */
    let lastSession = undefined

    /**
     * 当前页面的通知授权状态。
     * @returns `granted` | `denied` | `default` | `unsupported`。
     */
    function permission() {
      try {
        if (typeof Notification === 'undefined') return 'unsupported'
        return Notification.permission
      } catch {
        return 'unsupported'
      }
    }

    /**
     * 页面是否可见。
     * @returns 是否可见。
     */
    function visible() {
      return typeof document !== 'undefined' && document.visibilityState === 'visible' && !document.hidden
    }

    /**
     * 页面当前显示的是哪条会话：主视图保留了它。
     *
     * 只有“你正在看的这条会话”才值得把它的通知压掉；你在看 B 时 A 跑完仍要提醒，
     * 所以这个 id 每次心跳都带给 Host。
     * @param ctx - 客户端上下文。
     * @returns 会话 id，或没有会话时 `null`。
     */
    function currentSession(ctx) {
      try {
        const state = ctx.get('sessions')?.list?.getSnapshot?.()
        if (state === null || typeof state !== 'object') return null
        const byId = state.byId
        if (byId === null || typeof byId !== 'object') return null
        const ids = Array.isArray(state.ids) ? state.ids : Object.keys(byId)
        for (const id of ids) {
          const summary = byId[id]
          if (summary === null || typeof summary !== 'object') continue
          const retained = summary.retainedBy
          if (retained !== null && typeof retained === 'object' && (retained.mainView ?? 0) > 0) return String(id)
        }
      } catch {
        // 读不到就报 null：Host 会退化成“不因前台而抑制”。
      }
      return null
    }

    /**
     * 上报一次心跳。
     * @param ctx - 客户端上下文，用于读出当前会话。
     */
    function beat(ctx) {
      try {
        const session = currentSession(ctx)
        lastSession = session
        void fetch(PRESENCE, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'x-attention-notify': 'presence' },
          body: JSON.stringify({
            visible: visible(),
            focused: visible() && document.hasFocus(),
            permission: permission(),
            session,
          }),
        }).catch(() => {})
      } catch {
        // 下一次心跳会补上。
      }
    }

    /**
     * 切到一条通知对应的会话。
     * @param ctx - 客户端上下文。
     * @param sessionId - 目标会话。
     */
    function navigate(ctx, sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      const now = Date.now()
      if (now - lastNavigateAt < 10_000) return
      lastNavigateAt = now
      try {
        ctx.get('uiWorkspace')?.openSession?.(sessionId)
      } catch {
        // 精简部署里没有 UI 工作区服务。
      }
    }

    /**
     * 弹一条通知。
     * @param item - Host 组好的通知。
     * @param ctx - 客户端上下文。
     * @returns 是否真的弹出（决定要不要回执）。
     */
    function show(item, ctx) {
      if (item === null || typeof item !== 'object' || typeof item.title !== 'string') return false
      if (permission() !== 'granted') return false
      if (typeof item.id === 'string') {
        if (seen.has(item.id)) return false
        seen.add(item.id)
        if (seen.size > 64) seen.clear()
      }
      try {
        const text = [item.subtitle, item.body].filter((part) => typeof part === 'string' && part.length > 0).join(' · ')
        const notification = new Notification(item.title, {
          body: text,
          tag: typeof item.id === 'string' ? item.id : undefined,
          silent: false,
        })
        notification.onclick = () => {
          try {
            window.focus()
          } catch {
            // 标签页里可能被拒绝。
          }
          notification.close()
          navigate(ctx, item.sessionId)
        }
        return true
      } catch {
        return false
      }
    }

    /**
     * 回执：这些通知已经弹出，Host 不必补发。
     * @param ids - 通知 id。
     */
    function ack(ids) {
      if (ids.length === 0) return
      try {
        void fetch(ACK, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'x-attention-notify': 'ack' },
          body: JSON.stringify({ ids }),
        }).catch(() => {})
      } catch {
        // 回执失败只会让 Host 多补发一条。
      }
    }

    /**
     * 取一次待发通知。
     * @param ctx - 客户端上下文。
     */
    async function drain(ctx) {
      try {
        const response = await fetch(PENDING, {
          credentials: 'same-origin',
          headers: { 'x-attention-notify': 'pending' },
        })
        if (!response.ok) return
        const payload = await response.json()
        if (payload === null || typeof payload !== 'object' || !Array.isArray(payload.items)) return
        const shown = []
        for (const item of payload.items) {
          if (show(item, ctx) && typeof item.id === 'string') shown.push(item.id)
        }
        ack(shown)
      } catch {
        // 取件失败不影响下一次。
      }
    }

    /**
     * 读取 Host 端的当前设置。
     * @returns `{ settings, status }`。
     */
    async function loadSettings() {
      const response = await fetch(SETTINGS, { credentials: 'same-origin' })
      const payload = await response.json()
      if (!response.ok || payload?.ok !== true) throw new Error(payload?.reason ?? 'load-failed')
      return payload
    }

    /**
     * 提交一份设置补丁。
     * @param patch - 要改的字段。
     * @returns 保存后的完整设置。
     */
    async function saveSettings(patch) {
      const response = await fetch(SETTINGS, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-attention-notify': 'settings' },
        body: JSON.stringify(patch),
      })
      const payload = await response.json()
      if (!response.ok || payload?.ok !== true) throw new Error(payload?.reason ?? 'save-failed')
      return payload
    }

    /**
     * 一条开关行。
     * @param props - 文案、值与回调。
     * @returns React 节点。
     */
    function SwitchRow({ title, desc, checked, disabled, onChange }) {
      return h('div', { className: S.row },
        h('div', { className: S.label },
          h('span', { className: S.title }, title),
          desc === undefined ? null : h('span', { className: S.desc }, desc)),
        h('div', { className: S.control },
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': checked === true,
            'aria-label': title,
            disabled: disabled === true,
            className: S.switch,
            onClick: () => onChange(checked !== true),
          }, h('span', { className: S.thumb }))))
    }

    /**
     * 把补丁合并进本地设置，用于乐观显示；Host 返回的才是权威值。
     * @param current - 当前设置。
     * @param patch - 补丁。
     * @returns 合并后的设置。
     */
    function mergeSettings(current, patch) {
      return {
        ...current,
        ...('enabled' in patch ? { enabled: patch.enabled } : {}),
        ...('suppressWhenFocused' in patch ? { suppressWhenFocused: patch.suppressWhenFocused } : {}),
        ...('channel' in patch ? { channel: patch.channel } : {}),
        ...('fallback' in patch ? { fallback: patch.fallback } : {}),
        events: patch.events === undefined ? current.events : { ...current.events, ...patch.events },
        quietHours: patch.quietHours === undefined ? current.quietHours : { ...current.quietHours, ...patch.quietHours },
      }
    }

    /**
     * 一条开关行。
     * @param props - 文案、值与回调。
     * @returns React 节点。
     */
    function SwitchRow({ title, desc, checked, disabled, onChange }) {
      return h('div', { className: S.row },
        h('div', { className: S.label },
          h('span', { className: S.title }, title),
          desc === undefined ? null : h('span', { className: S.desc }, desc)),
        h('div', { className: S.control },
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': checked === true,
            'aria-label': title,
            disabled: disabled === true,
            className: S.switch,
            onClick: () => onChange(checked !== true),
          }, h('span', { className: S.thumb }))))
    }

    /**
     * 把心跳年龄格式化成一句话。
     * @param ms - 毫秒。
     * @returns 例如“12 秒”“3 分钟”“2 小时”。
     */
    function formatAge(ms) {
      const seconds = Math.max(0, Math.round(ms / 1000))
      if (seconds < 60) return `${seconds} 秒`
      const minutes = Math.round(seconds / 60)
      if (minutes < 60) return `${minutes} 分钟`
      return `${Math.round(minutes / 60)} 小时`
    }

    /**
     * 页面通道的诊断文案。
     * @param presence - Host 上报的心跳快照。
     * @param t - 本地化函数。
     * @returns 文案，或 null（没有诊断数据）。
     */
    function presenceText(presence, t) {
      if (presence === null || typeof presence !== 'object') return null
      if (presence.permission !== 'granted') return t('status.page.denied')
      if (presence.ageMs === null || presence.ageMs === undefined) return t('status.page.none')
      if (presence.ageMs > 180_000) return t('status.page.stale', { age: formatAge(presence.ageMs) })
      return t('status.page.fresh')
    }

    /**
     * 设置页主体。
     * @param props - 运行时与语言。
     * @returns React 节点。
     */
    function Section({ t }) {
      const [settings, setSettings] = React.useState(null)
      const [status, setStatus] = React.useState(null)
      const [error, setError] = React.useState(false)
      const [channel, setChannel] = React.useState(null)
      const [presence, setPresence] = React.useState(null)
      const [quietDraft, setQuietDraft] = React.useState({ start: '', end: '' })

      React.useEffect(() => {
        let alive = true
        loadSettings().then((payload) => {
          if (!alive) return
          setSettings(payload.settings)
          setChannel(payload.status?.channel ?? null)
          setPresence(payload.status?.presence ?? null)
          setQuietDraft({ start: payload.settings.quietHours.start, end: payload.settings.quietHours.end })
        }).catch(() => {
          if (alive) { setError(true); setStatus(t('status.loadError')) }
        })
        return () => { alive = false }
      }, [])

      /**
       * 保存：先乐观更新本地，失败时用 Host 的权威值回滚。
       * @param patch - 要改的字段。
       */
      function commit(patch) {
        setSettings((previous) => (previous === null ? previous : mergeSettings(previous, patch)))
        setStatus(t('status.saving'))
        setError(false)
        saveSettings(patch).then((payload) => {
          setSettings(payload.settings)
          setChannel(payload.status?.channel ?? null)
          setPresence(payload.status?.presence ?? null)
          setStatus(t('status.saved'))
        }).catch(() => {
          void loadSettings().then((fresh) => {
            setSettings(fresh.settings)
            setChannel(fresh.status?.channel ?? null)
            setPresence(fresh.status?.presence ?? null)
          }).catch(() => {})
          setError(true)
          setStatus(t('status.error'))
        })
      }

      if (settings === null) {
        return h('div', { className: S.root },
          h('div', { className: S.intro }, t('intro')),
          h('div', { className: S.statusRow },
            h('span', { className: S.status, 'data-error': error === true }, status ?? t('status.loading'))))
      }

      const toggleEvent = (key) => (value) => commit({ events: { [key]: value } })
      const saveQuiet = () => {
        commit({ quietHours: { start: quietDraft.start.trim(), end: quietDraft.end.trim() } })
      }

      return h('div', { className: S.root },
        h('div', { className: S.intro }, t('intro')),

        h('div', { className: S.group },
          h('div', { className: S.groupTitle }, t('group.events')),
          h(SwitchRow, {
            title: t('row.enabled'), desc: t('row.enabled.desc'), checked: settings.enabled,
            onChange: (value) => commit({ enabled: value }),
          }),
          h(SwitchRow, {
            title: t('row.done'), desc: t('row.done.desc'), checked: settings.events.done,
            disabled: settings.enabled !== true, onChange: toggleEvent('done'),
          }),
          h(SwitchRow, {
            title: t('row.error'), desc: t('row.error.desc'), checked: settings.events.error,
            disabled: settings.enabled !== true, onChange: toggleEvent('error'),
          }),
          h(SwitchRow, {
            title: t('row.attention'), desc: t('row.attention.desc'), checked: settings.events.attention,
            disabled: settings.enabled !== true, onChange: toggleEvent('attention'),
          }),
          h(SwitchRow, {
            title: t('row.subagent'), desc: t('row.subagent.desc'), checked: settings.events.subagent,
            disabled: settings.enabled !== true, onChange: toggleEvent('subagent'),
          })),

        h('div', { className: S.group },
          h('div', { className: S.groupTitle }, t('group.behavior')),
          h(SwitchRow, {
            title: t('row.suppress'), desc: t('row.suppress.desc'), checked: settings.suppressWhenFocused,
            onChange: (value) => commit({ suppressWhenFocused: value }),
          }),
          h(SwitchRow, {
            title: t('row.systemOnly'), desc: t('row.systemOnly.desc'), checked: settings.channel === 'host',
            onChange: (value) => commit({ channel: value ? 'host' : 'auto' }),
          }),
          h(SwitchRow, {
            title: t('row.fallback'), desc: t('row.fallback.desc'), checked: settings.fallback === 'system',
            onChange: (value) => commit({ fallback: value ? 'system' : 'off' }),
          })),

        h('div', { className: S.group },
          h('div', { className: S.groupTitle }, t('group.quiet')),
          h('div', { className: S.row },
            h('div', { className: S.label },
              h('span', { className: S.title }, t('row.quiet')),
              h('span', { className: S.desc }, t('row.quiet.desc'))),
            h('div', { className: S.control },
              h('input', {
                className: S.input, 'aria-label': t('quiet.start'), placeholder: '22:00',
                value: quietDraft.start, onChange: (event) => setQuietDraft({ ...quietDraft, start: event.target.value }),
                onBlur: saveQuiet, onKeyDown: (event) => { if (event.key === 'Enter') { event.currentTarget.blur() } },
              }),
              h('input', {
                className: S.input, 'aria-label': t('quiet.end'), placeholder: '08:00',
                value: quietDraft.end, onChange: (event) => setQuietDraft({ ...quietDraft, end: event.target.value }),
                onBlur: saveQuiet, onKeyDown: (event) => { if (event.key === 'Enter') { event.currentTarget.blur() } },
              })))),

        h('div', { className: S.group },
          h('div', { className: S.groupTitle }, t('group.test')),
          h('div', { className: S.row },
            h('div', { className: S.label },
              h('span', { className: S.title }, t('row.test')),
              h('span', { className: S.desc }, t('row.test.desc'))),
            h('div', { className: S.control },
              h('button', {
                type: 'button', className: S.button,
                onClick: () => {
                  setError(false)
                  setStatus(t('status.testing'))
                  void fetch(TEST, { credentials: 'same-origin' }).then((response) => response.json()).then((payload) => {
                    setChannel(payload?.channel ?? channel)
                  }).catch(() => {})
                },
              }, t('action.test'))))),

        h('div', { className: S.statusRow },
          h('span', { className: S.status, 'data-error': error === true }, status ?? ''),
          channel === null ? null : h('span', { className: S.status }, t(`status.channel.${channel}`)),
          h('span', { className: S.status }, presenceText(presence, t) ?? '')))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'attention-notify: dictionaries')
        const t = ctx.locale.bind(NS)

        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-attention-notify', '')
          style.textContent = STYLE
          document.head.appendChild(style)
          return () => { style.remove() }
        }, 'attention-notify: styles')

        ctx.effect(() => {
          beat(ctx)
          const poll = setInterval(() => {
            // 切换会话后立刻补一次心跳，别等 20 秒的下一拍。
            if (currentSession(ctx) !== lastSession) beat(ctx)
            void drain(ctx)
          }, POLL_MS)
          const heat = setInterval(() => { beat(ctx) }, BEAT_MS)
          const onFocus = () => { beat(ctx); void drain(ctx) }
          const onBlur = () => { beat(ctx) }
          const onVisibility = () => { beat(ctx) }
          const onGesture = () => {
            try {
              if (permission() !== 'default' || typeof Notification?.requestPermission !== 'function') return
              void Notification.requestPermission().then(() => { beat(ctx) }).catch(() => {})
            } catch {
              // 保持 denied；Host 会走系统通道。
            }
          }
          window.addEventListener('focus', onFocus)
          window.addEventListener('blur', onBlur)
          document.addEventListener('visibilitychange', onVisibility)
          window.addEventListener('pointerdown', onGesture, { once: true, passive: true })
          return () => {
            clearInterval(poll)
            clearInterval(heat)
            window.removeEventListener('focus', onFocus)
            window.removeEventListener('blur', onBlur)
            document.removeEventListener('visibilitychange', onVisibility)
            window.removeEventListener('pointerdown', onGesture)
          }
        }, 'attention-notify: presence and inbox')

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'attention-notify',
          order: 60,
          label: () => t('section.title'),
          locale: NS,
        }, Section))
      },
    }
  },
})
