# 会话删除器（@william-yang/dsh-session-deleter）

在侧边栏每个会话的「⋯」菜单里增加一条 **删除会话**，确认后永久删除该会话在本机的记录。

DSH 0.4 起，`@deepseek-ai/dsh-workspace` 提供了官方的永久删除：`ctx.workspaceRegistry.deleteSession(sessionId)`。它一次完成：

- 停止并释放删除集合的全部 live Agent（回合、后台任务、提醒、子 agent）；
- 取得每个成员的跨进程写锁，拒绝被其他进程占用的会话；
- 删除存储历史，包括该会话派生的**子 agent 会话**和**侧边对话**（`origin` 为 `subagent` / `side` 的后代），普通 fork 保留；
- 从 Workspace 记账、归档集合和置顶集合中移除这些 id；
- 发出 `workspace/session-deleted`。

本插件是这套能力之上的界面与工具封装，并补上 DSH 0.4.0-rc.1 尚未释放的一种情况：**在当前 DSH 进程里打开过、仍被 Web Session 控制器驻留的会话**——官方删除会在写锁处拒绝，此时插件退回 1.0 的文件级删除，并手动清掉 Workspace、归档与置顶引用。

## 功能

| 入口 | 行为 |
| --- | --- |
| 侧边栏会话「⋯」菜单 → 删除会话 | 打开确认框，显示会话标题与不可恢复说明；确认后调用 Host 删除 |
| Agent 工具 `session_delete` | 同一套逻辑，按精确 session id 删除，供「帮我清理这些旧会话」这类请求使用 |

UI → Host 的调用方式仍是本包唯一注册的精确路由 `POST /api/session-deleter/delete`：只接受 POST、要求 `content-type: application/json`、自定义请求头 `x-session-deleter: 1`，带 `Origin` 时要求与本机服务同源（loopback 的 `localhost` / `127.0.0.1` 视为同一来源）。静态 client bundle 无法注册 Typert Remote，因此这是两端之间最小的桥。桌面端的页面跑在 `dsh-app://app` 下，该协议会把非静态资源请求转发给本地 Host（剥掉 `Origin`、补上认证 cookie），所以同一段 `fetch('/api/session-deleter/delete')` 在浏览器和桌面端都到达这条路由。

## 安全边界

正常路径（官方 `deleteSession`）：

1. root 必须已知（live 或已存储），否则 `session-not-found`；
2. root 是创建者仍在的子 agent 会话时拒绝（`subagent-session`），子 agent 只能随创建它的会话一起删；
3. 会话存储必须报告 `capabilities().delete`（桌面端默认的 JSONL 后端支持；SQLite 后端不支持，返回 `delete-unsupported`）；
4. 派发 `workspace/session-stop`（携带 `{ sessionIds }`）停止并释放全部成员的 live 资源，最多等待 `deleteReleaseTimeoutMs`（默认 3 秒）；
5. 为每个成员取得删除预留；任何成员仍被其他进程占用都会以 `session-in-use` 拒绝，且不做任何写入；
6. 删除后清理引用，并发出 `api-session/removed`，让侧边栏行立即消失。

回退路径（会话在当前进程内仍 live）：

- 只在该会话（或删除集合中剩余的成员）确实 live 于本进程时触发；
- 先等 Agent 空闲（最多 2 秒），再检查 `workspace/session-activity`；仍有运行中工作则返回 `session-in-use`；
- 按 `parentSession` 收集 `origin` 为 `subagent` / `side` 的后代，逐个删除会话目录（后代优先），空的项目目录顺带移除；
- 尽力调用 `unpinSession`、`unarchiveSession` 和各 Workspace 的 `detachSession`；
- 发出 `api-session/removed`。

回退路径的限制（DSH 0.4.0-rc.1）：被删除的会话仍留在当前 DSH 进程的内存里，直到重启 DSH；完整刷新页面时，侧边栏可能重新出现这一行（日志已经不存在，重启后彻底消失）。这是上游“live 会话由持有方释放”尚未覆盖 Web 会话控制器的部分；一旦 DSH 在 `workspace/session-stop` 中释放驻留的 Web Agent，删除会自然走官方路径。

## 已知残留

删除后以下数据不会被清理（它们不属于会话日志，或不按会话删除）：

- 投影缓存 `~/.dsh/storages/session_projcache/sessions/<id>.json`。它是派生缓存，读不到日志时会当作不存在；
- 全局附件（内容寻址，可能被其他会话共享引用）；
- 浏览器里 `dsh.conversation.<id>` 的未发送草稿。

Workspace 成员、归档集合、置顶集合在 0.4 的官方删除中会一并清理；回退路径也会尽力清理。

## 错误码

| code | HTTP | 含义 |
| --- | --- | --- |
| `invalid-session-id` | 400 | id 为空、过长或不是字符串 |
| `session-not-found` | 404 | 会话不存在 |
| `session-in-use` | 409 | 仍在运行、释放超时，或被其他进程占用 |
| `subagent-session` | 409 | 子 agent 会话不能单独删除 |
| `delete-unsupported` | 503 | 当前会话存储后端不支持删除 |
| `delete-failed` | 500 | 已取得写锁但删除未完成，`remainingSessionIds` 列出残留成员 |
| `storage-unavailable` / `storage-error` | 503 | 会话存储或存储根不可用 |
| `activity-check-failed` | 503 | 无法判断会话是否空闲 |
| `io-error` | 500 | 其他删除失败 |

## 兼容性

- 1.1.0 起适配 DSH 0.4.x（`engines.dsh` 为 `^0.4.0-rc.1`），使用 `workspaceRegistry.deleteSession()` 与 `{ sessionIds }` 形式的 `workspace/session-stop`。
- DSH 0.3.x 请继续使用 1.0.0（直接删除会话目录的版本）。

## 安装

```sh
dsh plugin --profile <profile> add @william-yang/dsh-session-deleter
```

也可以让 DSH 中的 Agent 通过 `plugin_manager` 安装这个包。

## 开发时验证记录

已验证（DSH 0.4.0-rc.1）：

- Host：`include:session-deleter` 行 `fiberPhase: active`，`session_delete` 工具注册成功；路由已注册，但 0.4 的 WebServer 鉴权层会让未登录的 `curl` 得到 401（带 Cookie 的浏览器调用未在命令行复测）；
- Host：对一个合成的冷会话调用 `session_delete`，走官方 `workspaceRegistry.deleteSession()`，会话目录被删除，工具返回 `Deleted session … permanently.`；不存在的 id 返回 `session-not-found` 文本；
- 离线用例（`npm test`，5 项）：官方路径对返回的每个成员发出 `api-session/removed`；本进程 live 会话回退时删除 root 与 `subagent`/`side` 后代、保留普通 fork、清理 Workspace/归档/置顶引用并逐个通告；仍上报运行中工作（`turn`）时拒绝且保留目录；注册表各拒绝别名映射到稳定错误码；空 id 被拒绝。

未在运行中的桌面 Host 上实测：live 会话回退（用例用伪造的 `SessionAlreadyOwnedError` 驱动）；带登录 Cookie 的浏览器路由调用（`curl` 在 0.4 的 WebServer 鉴权层得到 401）；菜单与对话框的实际渲染。
