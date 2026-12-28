# @william-yang/dsh-attention-notify

DSH 的任务提醒插件：回合完成、出错、等待审批、等待回答时提醒你。

- 优先用 DSH 页面自己发通知——通知中心里归属 **DeepSeek Harness**，点击还能切回对应会话。
- 页面不在了（渲染进程崩溃、Web 版关掉标签页）或 10 秒没取走时，默认静默丢弃；显式打开 `fallback: system`（或 `channel: host`）才会改用系统通道（macOS `osascript`，Linux `notify-send`）。
- 只监听 DSH 已有的 Host 事件（`session/event`、`approval/request`、`user-questions/request`、`subagent/end`），不改会话日志，不注册工具。
- 没有网络出口、没有安装脚本。除 `osascript`/`notify-send` 外不执行任何命令。

## 安装

从 npm 安装：

```sh
dsh plugin --profile <profile> add @william-yang/dsh-attention-notify
```

也可以让 DSH 中的 Agent 通过 `plugin_manager` 安装这个包。装完重启 DSH（Host 与页面两半都要换新模块）。

## 兼容性

- 1.0.1 起适配 DSH 0.4.x（`engines.dsh` 为 `^0.4.0-rc.1`），已在 0.4.0-rc.1 上验证。
- DSH 0.3.x 请继续使用 1.0.0。

## 设置页

装好后 **设置 → 任务提醒** 有一页开关，改动立刻生效（存在 `~/.dsh/storages/attention-notify.json`，不用重启、不用改配置文件）：

| 分组 | 项 |
|---|---|
| 提醒哪些事件 | 启用提醒 / 回合完成 / 出错 / 等待你操作 / 子代理结束 |
| 如何打扰 | 前台时不打扰 / 只用系统通知 / 页面不在了时用系统通知 |
| 静音时段 | 开始、结束（留空不启用，跨午夜支持） |
| 自检 | 发送一条测试通知 |

底部的状态行会显示「已保存 / 保存失败」以及当前实际走的是哪条通道。

## 配置文件

设置页覆盖不到的高级项（标题前缀、最短时长、节流、声音名、语言）仍写在 profile 配置里。

默认配置就能用。要定制，编辑 profile 的 `cordis.patch.yml`：

```yaml
- id: attention-notify
  config:
    suppressWhenFocused: false
    quietHours:
      start: '22:30'
      end: '08:00'
```

注意 profile 里的 `config` 是**整套替换**：只写想改的键也能跑（其余退回 `index.js` 的默认值），但别指望没写的键保留包内 patch 的取值。

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `language` | `zh` | 通知文案语言：`zh` / `en` |
| `channel` | `auto` | `auto` = 页面连着用页面通知；`host` = 始终系统通知 |
| `fallback` | `off` | 页面不在了时怎么办：`off` = 静默丢弃（默认）；`system` = 改走系统通知（macOS 上归属“脚本编辑器”） |
| `titlePrefix` | `DSH` | 标题前缀，最终形如「DSH · 会话标题」 |
| `includeSubagents` | `false` | 子代理会话自己的回合结束是否也提醒 |
| `suppressWhenFocused` | `true` | 你正看着页面时不提醒 |
| `minDurationMs` | `3000` | 短于该时长的完成不提醒 |
| `throttleMs` | `15000` | 同会话同类事件最小间隔 |
| `bodyLimit` | `160` | 正文最大字符数 |
| `events.done` / `events.error` / `events.attention` / `events.subagent` | `true` / `true` / `true` / `false` | 各类事件开关 |
| `sound.done` / `error` / `attention` / `subagent` | `Glass` / `Basso` / `Ping` / `Pop` | macOS 系统声音名，留空为静音 |
| `quietHours.start` / `end` | 空 | 形如 `22:00`、`08:00`；留空不启用，支持跨午夜 |
| `quietHours.exceptAttention` | `true` | 静音时段仍提醒审批与提问 |

## 自检

在 **设置 → 任务提醒** 里点「发送」。它会真的发一条通知，底部的状态行同时显示当前通道（`页面通知` / `系统通知` / `无` / `提醒已关闭`）和页面心跳状态。

DSH 0.4 起 WebServer 路由默认要求登录态，直接 `curl http://127.0.0.1:49224/api/attention-notify/test` 会得到 401；命令行自检需要带上当前会话的 Cookie。

## 验证清单

1. 装完重启 DSH，跑一个 3 秒以上的回合并切到别的应用 → 通知应归属于 DeepSeek Harness。
2. 最小化 DSH 窗口再跑一个回合 → 仍应收到（页面通道）。
3. 点通知 → 回到 DSH 并切到那条会话。
4. 让模型问你一个问题并切走 → 应收到「等待回答」。
5. 同一个短回合连跑两次 → 15 秒节流内不应重复提醒。

## 已知限制

- **系统通道默认关闭**：脚本编辑器那条路只有在 `fallback: system` 或 `channel: host` 时才启用。桌面端关窗口只是隐藏窗口、页面还活着，所以日常不会走到系统通道。
- **系统通道的归属无法伪造**：macOS 的通知归属取自发送进程真实的签名身份。`terminal-notifier` 在 3.0 之前靠 swizzle 自己的 bundle id 冒充发送者，3.0 起已移除该选项（官方说明：UserNotifications 读取真实签名身份，没有可覆盖的东西）。所以第三方工具也冒充不了 DSH——要正确归属只能由 DSH 自己发。
- **不再监听 `agent/error`**：步骤级错误可能被重试恢复，只在 `turn/end` 带 `error` 原因时提醒，避免误报。
- **点通知跳会话只对页面通道有效**：系统通道的通知点击唤不回具体会话（DSH 的 `dsh://open` 只唤起主窗口，不接受会话 id）。
- **Windows 只有页面通道**，系统通道会记录一条警告。
- **通知不持久化**：没看到就没了，没有未读角标。
- 上一版测试过的 Swift 辅助程序（归属 “DSH Notify”）没有保留：macOS 对 ad-hoc 签名的新应用直接返回 `authorizationStatus=1`（拒绝），无法在不做正式签名的情况下稳定拿到权限。
