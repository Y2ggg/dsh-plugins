# 会话删除器（@william-yang/dsh-session-deleter）

在侧边栏每个会话的「⋯」菜单里增加一条 **删除会话**，确认后永久删除该会话在本机的记录，并把删除留下的派生数据一并清干净：投影缓存、空项目目录、浏览器草稿，以及失效的 Workspace/归档/置顶引用。

删除意味着会话不再使用，本插件不引入事务、日志或回滚机制，而是补全删除范围，再用幂等的孤儿清扫兜底。共享附件不会在每次删除时盲删；需要更彻底地回收时，使用带 dry-run 的维护工具 `session_cleanup`。

DSH 0.4 起，`@deepseek-ai/dsh-workspace` 提供了官方的永久删除：`ctx.workspaceRegistry.deleteSession(sessionId)`。它一次完成：

- 停止并释放删除集合的全部 live Agent（回合、后台任务、提醒、子 agent）；
- 取得每个成员的跨进程写锁，拒绝被其他进程占用的会话；
- 删除存储历史，包括该会话派生的**子 agent 会话**和**侧边对话**（`origin` 为 `subagent` / `side` 的后代），普通 fork 保留；
- 从 Workspace 记账、归档集合和置顶集合中移除这些 id；
- 由 persistence 后端发出 `session-persistence/flush` 供搜索索引等下游对账，并发出 `workspace/session-deleted`（本插件据此清理派生数据）。

本插件是这套能力之上的界面、工具与清理封装，并处理 DSH 0.4.0-rc.2 仍存在的一种情况：**在当前 DSH 进程里打开过、仍被 Web Session 控制器驻留的会话**——官方删除会在写锁处拒绝，此时插件退回 1.0 的文件级删除，并手动清掉 Workspace、归档与置顶引用。

## 功能

| 入口 | 行为 |
| --- | --- |
| 侧边栏会话「⋯」菜单 → 删除会话 | 打开确认框，说明删除范围与不可恢复；确认后调用 Host 删除 |
| Agent 工具 `session_delete` | 同一套逻辑，按精确 session id 删除，供「帮我清理这些旧会话」这类请求使用 |
| Agent 工具 `session_cleanup` | 单独维护动作：默认 dry-run，清理孤儿投影缓存、失效引用、空项目目录；可选回收未引用附件与请求图片缓存 |
| 启动清扫 | 插件激活约 2 秒后自动执行一次，只处理过期的派生元数据和空项目目录，不扫描附件 |
| 草稿与 ghost 行处理 | Client 读取 Host 墓碑、观察会话列表变化，清掉被删会话的浏览器草稿；完整刷新后隐藏仍驻留 Host 的 ghost 行 |

UI → Host 使用本包注册的两条精确路由：

- `POST /api/session-deleter/delete`：执行删除；
- `GET /api/session-deleter/tombstones`：读取本次 Host 运行期间已删除的 session id（只读）。

两条路由都要求请求头 `x-session-deleter: 1`，带 `Origin` 时要求与本机服务同源（loopback 的 `localhost` / `127.0.0.1` 视为同一来源）。静态 client bundle 无法注册 Typert Remote，因此这是两端之间最小的桥。桌面端的页面跑在 `dsh-app://app` 下，该协议会把非静态资源请求转发给本地 Host（剥掉 `Origin`、补上认证 cookie），所以同一段 `fetch` 在浏览器和桌面端都到达这两条路由。

## 一次删除会清掉什么

官方路径与文件级回退路径都会处理：

- 会话日志目录：`~/.dsh/sessions/<project-key>/<session-id>/`，包含所有代际日志与写锁；
- 删除集合中的 `subagent` / `side` 后代会话目录；普通 fork 保留；
- Workspace 成员、归档集合、置顶集合中的这些 id；
- 投影缓存：`~/.dsh/storages/session_projcache/sessions/<id>.json` 及 `<id>.json.bak.*`（包含标题、摘要、待办、计划、目标等派生信息）；
- 因此变空的项目目录；
- 浏览器中该会话的 `dsh.conversation.<id>` 草稿与视图偏好（由 Client 清理，仅针对已删除或从列表中消失的 id）；
- 搜索索引：官方路径由 persistence 后端发 `session-persistence/flush`；文件级回退主动发出同一事件，让搜索提供方丢弃非 live 成员的旧文档；
- 通知已连接的 Client（`api-session/removed`），并记录 Host 墓碑。

删除不是事务。若某个成员在删除途中失败：

- 官方路径返回 `delete-failed`，`remainingSessionIds` 列出仍存在的成员；
- 回退路径还会在错误中给出 `deletedSessionIds`：已经删掉的成员会照常清理缓存、通告、清引用并通知搜索索引，未删掉的成员保留；
- 已经发生的停止、删除与缓存清理不会回滚；通常保留 root 作为重试入口。

## 明确不删除什么

- **共享附件**：`~/.dsh/attachments/v1` 下的图片对象、通用文件对象与文件引用路径。附件按内容寻址，可能被多个会话共享，因此删除单个会话时只清理引用它的会话记录，不盲删附件对象。要回收“已没有任何剩余会话引用”的附件，请显式运行 `session_cleanup`。
- **请求图片缓存**：`~/.dsh/cache/attachments/request-images` 是可按需再生的派生缓存，只在 `session_cleanup` 的 `includeRequestImages` 中按宽限期清理。
- 普通 fork、其他会话的日志、搜索索引本身的 sqlite 文件；
- 与本次删除无关的浏览器 localStorage 条目；不做全量草稿清扫；
- 其他存储版本、未知附件条目、`~/.dsh/attachments/v1/tmp` 中的临时文件（保持不动）。

## 启动清扫

插件激活约 2 秒后运行一次（每次 Host 启动或插件重载），只做安全的过期数据清理：

1. 删除找不到对应会话的 `session_projcache` 记录（含 `.json.bak.*`）；
2. 清理 `workspace.json` 中指向不存在会话的成员、归档与置顶引用；
   - 原始 `workspace.json` **只读**，用于发现已被注册表过滤掉的死 id；
   - 实际清除全部通过公开的 Workspace 注册表方法（`detachSession`、`unpinSession`、`unarchiveSession`）；
   - 记录结构无法识别或文件损坏时跳过并给出警告，不猜测写入；
3. 删除空的项目目录；
4. 把发现的死 id 写入本次运行的墓碑并通告 Client。

启动清扫**不会**扫描或删除附件、请求图片缓存或会话日志。

保护条件：

- `sessionPersistence.list()` 失败时整个清扫跳过；
- 会话存储根不可读或任一项目目录不可读时，不清理投影缓存与 workspace 死引用；
- “仍存活”的集合包含：已存储会话、当前 live 会话、以及磁盘上所有会话目录（因此日志损坏但目录仍在的会话不会被误判为孤儿）；
- 真正删除前会再次通过 `persistence.stat` 与 live 注册表校验候选；在存活快照之后才新建的会话不会被当作孤儿清理；
- 每一项都是幂等的，重复运行不会继续产生删除；失败只报告，不回滚。

## 手动维护：`session_cleanup`

`session_cleanup` 是给 Agent 调用的维护工具，默认 **dry-run**，只报告、不删除。适合在“彻底清理磁盘”或排查残留时使用。

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `apply` | `false` | `false` 只报告；`true` 才真正删除 |
| `includeAttachments` | `false` | 额外扫描全部剩余会话日志，回收“没有任何剩余日志引用”且超过宽限期的持久附件对象 |
| `includeRequestImages` | `false` | 额外清理超过宽限期的请求图片缓存文件；它们会按需重建，不影响持久附件 |
| `graceDays` | `7` | 附件与请求图片缓存的年龄下限，整数 `0`–`3650` |

附件回收的安全规则：

- 先调用 `ctx.sessionPersistence.flush()`，把 live 会话的缓冲写入落盘；
- 扫描所有剩余会话日志（兼容多帧 zstd 压缩与普通 JSONL），收集其中出现的 64 位小写十六进制摘要；同时收集 `sha256:` 引用和裸摘要，宁可多保留对象，也不误删；
- 扫描结束后再次 flush，并核对全部日志的路径、大小、mtime 与问题清单；如果期间有日志新增或变化，只重扫新增/变化的日志并再次核对，最多 3 轮；仍不稳定则本次不删除附件；
- 所有日志（zstd 日志解压后同样）会逐行检查是否为 JSON 对象记录；非规范日志名、临时文件、符号链接等未知会话工件都会被视为扫描问题并阻断附件删除；
- 只有 `attachments/v1/objects`、`file-objects`、`files` 中没有任何日志引用、且组内全部文件都早于宽限期的对象才会被删除；硬链接（`file-objects` 与 `files/<name>` 指向同一 inode）按 inode 去重统计，避免重复计算大小；
- 如果 flush 失败、持久化缺少 flush、任一会话日志/目录无法读取、日志持续变化，或存在未知会话工件，**本次不删除任何附件对象**，只给出警告；`includeRequestImages` 不依赖引用扫描，仍可按年龄清理；
- 目录中出现未知条目或非常规文件时，保守跳过对应摘要并给出警告；
- 请求图片缓存按文件 mtime 与宽限期清理，并移除因此变空的子目录；
- 整个操作幂等，可重复运行。

示例调用：

```json
{
  "apply": true,
  "includeAttachments": true,
  "includeRequestImages": true,
  "graceDays": 7
}
```

建议先不带 `apply` 运行一次，确认报告数量与大小后再应用。`graceDays: 0` 会允许删除“刚刚产生但尚未被日志引用”的对象，只应在没有其他 DSH 进程写入时使用；正常删除与日常清理保持默认 7 天即可。

工具返回摘要字段：孤儿投影缓存数量/大小、workspace 死引用数量、空项目目录数量、扫描日志数量、不可读日志数量、候选/已删附件数量与字节数、请求图片候选/已删数量与字节数，以及 `warnings`。当前版本不会在每次删除时逐个统计“本次释放了多少附件”，因为附件可能被其他会话共享，准确结论只能由全局引用扫描给出。

## 安全边界

正常路径（官方 `deleteSession`）：

1. root 必须已知（live 或已存储），否则 `session-not-found`；
2. root 是创建者仍在的子 agent 会话时拒绝（`subagent-session`），子 agent 只能随创建它的会话一起删；
3. 会话存储必须报告 `capabilities().delete`（桌面端默认的 JSONL 后端支持；SQLite 后端不支持，返回 `delete-unsupported`）；
4. 派发 `workspace/session-stop`（携带 `{ sessionIds }`）停止并释放全部成员的 live 资源，最多等待 `deleteReleaseTimeoutMs`（默认 3 秒）；
5. 为每个成员取得删除预留；任何成员仍被其他进程占用都会以 `session-in-use` 拒绝，且不做任何写入；
6. 删除后清理引用并发出 `api-session/removed`，同时由插件清理投影缓存与空项目目录。

回退路径（会话在当前进程内仍 live）：

- 只在官方删除因本进程 live 而失败时触发（`SessionAlreadyOwnedError` / `WorkspaceSessionReleaseTimeoutError`，或 `WorkspaceSessionDeleteFailedError` 的剩余成员全部本进程 live）；
- 先等 Agent 空闲（最多 2 秒），再检查 `workspace/session-activity`；仍有运行中工作则返回 `session-in-use`；
- 按 `parentSession` 收集 `origin` 为 `subagent` / `side` 的后代，逐个校验并删除会话目录（后代优先），普通 fork 保留；
- 删除前校验目录必须是布局规定的精确编码目录、不能是符号链接，并确实含有日志或锁文件；
- 尽力清理 Workspace、归档、置顶引用，随后补发搜索索引通知、`api-session/removed` 与墓碑；
- live Agent 释放后可能重写一次投影缓存，因此回退路径在约 2 秒后再做一次尽力清理；启动清扫会兜底更晚的写入；
- 失败时按前述“部分成功”语义返回，并尽力清理已删除成员。

回退路径的限制：被删除的会话仍留在当前 DSH 进程的内存里，直到重启 DSH。Client 会读取墓碑并再次调用 `handleSessionRemoved` 隐藏 ghost 行，但搜索索引对 live 会话的旧文档仍可能保留到重启（搜索提供方会忽略对 live id 的 flush 通知）。重启后 Host 内存清空，搜索索引也会对账移除。一旦 DSH 在 `workspace/session-stop` 中释放驻留的 Web Agent，删除会自然走官方路径。

## 错误码

| code | HTTP | 含义 |
| --- | --- | --- |
| `invalid-session-id` | 400 | id 为空、过长或不是字符串 |
| `session-not-found` | 404 | 会话不存在 |
| `session-in-use` | 409 | 仍在运行、释放超时，或被其他进程占用 |
| `subagent-session` | 409 | 子 agent 会话不能单独删除 |
| `delete-unsupported` | 503 | 当前会话存储后端不支持删除 |
| `delete-failed` | 500 | 删除未完成；`remainingSessionIds` 列出仍存在的成员，回退路径还会给出已删的 `deletedSessionIds` |
| `storage-unavailable` / `storage-error` | 503 | 会话存储或存储根不可用 |
| `activity-check-failed` | 503 | 无法判断会话是否空闲 |
| `io-error` | 500 | 其他删除失败 |

Client 对 `delete-failed` 会展示剩余成员 id；已删除成员的行与草稿会立即被清理。

## 已知限制

- **live 会话的 ghost 行**：文件级回退删除后，Host 内存中的 Agent 仍在，完整刷新页面时行可能重新出现；墓碑会在 Client 加载时、3 秒后与 8 秒后各刷新一次来隐藏它，重启 DSH 后彻底消失。
- **live 会话的搜索索引**：上游搜索提供方只丢弃非 live 会话的索引数据；回退删除的 live root 文本可能保留在索引中直到重启。
- **草稿清理范围**：Client 只清理“本次确认删除的 id”“列表中曾经出现、后来消失的 id”“Host 墓碑中的 id”。Host 墓碑保存在内存里；如果通过工具在没有任何页面打开时删除某会话，且 Host 在下次打开页面前就重启，该会话的浏览器草稿不会被再次发现（这是有意不做全量草稿清扫的取舍）。
- **不做事务与回滚**：删除与清理都是尽力而为、幂等、可重试；失败的中间状态会如实报告，但不会恢复已删除的日志或已停止的工作。
- **附件回收依赖本机目录布局**：扫描的是 DSH 0.4 的本地附件目录（`v1/objects`、`file-objects`、`files`）；未来格式新增的未知条目会被跳过并警告，不会盲删。不处理远程存储或 `v1/tmp`。
- **未发送草稿中的附件不在引用扫描范围内**：DSH 在添加通用文件时就会上传并写入本机附件目录，而引用只存在于 live Session 的内存暂存收据与浏览器草稿中；`session_cleanup` 只扫描会话日志。默认 7 天宽限期用于降低风险；如果有长期未发送的重要草稿，请不要执行附件回收，或增大 `graceDays`。
- **附件回收在活跃写入下可能放弃**：日志持续变化、存在未知会话工件或不可读目录时，本次不会删除附件，只报告 `warnings`；待写入稳定后可重试。这是为了避免多秒扫描期间出现漏扫引用。
- **没有删除时附件统计**：每次删除不扫描全局附件引用，因此不报告“本次释放/仍共享多少附件”；需要时运行 `session_cleanup` 的 dry-run。
- **官方路径部分成功时的错误详情**：错误响应只给出 `remainingSessionIds`；已删除成员会由 `workspace/session-deleted` 监听器清理缓存/引用、加入墓碑并发出 `api-session/removed`，但不会列入该错误的 `deletedSessionIds`（回退路径会同时给出两者）。
- **启动清扫可能与另一个进程并发**：保护逻辑会跳过不可读目录并保持幂等，但极窄的并发窗口仍可能存在；需要严格停写时，请先关闭其他 DSH 进程。附件回收默认 7 天宽限期即为此设计。

## 兼容性

- **1.2.0**：面向 DSH 0.4.x，`engines.dsh` 为 `^0.4.0-rc.2`，已在 `0.4.0-rc.2` 上验证；新增删除后清理、启动清扫、`session_cleanup` 工具、墓碑与草稿处理。
- **1.1.0**：适配 DSH 0.4.0-rc.1，提供侧边栏删除、`session_delete` 与 live 回退。
- **DSH 0.3.x**：请继续使用 1.0.0（直接删除会话目录的版本）。

## 安装

```sh
dsh plugin --profile <profile> add @william-yang/dsh-session-deleter
```

也可以让 DSH 中的 Agent 通过 `plugin_manager` 安装这个包。升级到 1.2.0 后重启或重新加载插件即可生效；不需要额外配置。

## 开发时验证记录

已验证（DSH 0.4.0-rc.2 + 本插件 1.2.0）：

- 离线用例 `npm test` 共 30 项全部通过：
  - 官方路径删除并通告、清理投影缓存、删除空项目目录、记录墓碑；
  - live 回退删除 root 与 `subagent`/`side` 后代、保留普通 fork、清理缓存、补发 `session-persistence/flush`、清理 Workspace/归档/置顶引用并逐个通告；
  - 回退部分失败（用权限拒绝制造）时，只清理已删除成员，返回 `remainingSessionIds` 与 `deletedSessionIds`，未删除成员及其缓存保留；
  - 目录已经不存在、但仍有 header 与派生数据的后代会话，也会被清理缓存、清引用并通告；
  - 仍在运行、注册表拒绝、空 id 等拒绝路径；
  - 孤儿清扫 dry-run/apply/幂等、缺失存储与 `persistence.list()` 失败保护、失效 workspace 引用只经注册表方法清理；
  - 存活快照之后才新建的会话（通过 `persistence.stat` 模拟）不会被清扫掉缓存或 workspace 引用；
  - 路径解析：优先使用 live persistence / storage backend / attachment store 根，其次读取配置并支持相对路径与 `~`，最后回退到 `DSH_HOME` 默认值；
  - 附件回收 dry-run/apply/幂等：保留被 `sha256:` 与裸摘要引用的对象、保留宽限期内的新对象、删除旧孤儿对象与硬链接文件引用、清理旧请求图片缓存；
  - 扫描期间日志发生变化时会重扫新增/变化日志；若日志持续变化多轮则阻断附件删除；普通日志非 JSON 对象行、临时文件/符号链接/未知工件、不可读日志、flush 失败或缺失都会阻断附件删除，但请求图片缓存仍可独立清理；
  - 多帧 zstd 日志的引用被完整收集；
  - 插件级路由、工具注册、输出字段、墓碑共享与请求守卫；注册表删除事件的缓存/目录/墓碑清理；官方部分删除时已删成员仍被通告并记录墓碑；`session/disposed` 晚写缓存被再次清理；`session/created` 清除复用 id 的墓碑；
  - Client 逻辑（以模拟 ModuleLoader、会话列表和 localStorage 驱动）：墓碑隐藏 ghost 行、跳过 `subagent`/`side` 行、清理草稿、会话列表消失触发草稿清理、延迟刷新墓碑、直接删除标记与重复行隐藏、瞬时失败后在刷新时重试、复用 id 的新会话按时间戳解除墓碑；
- 运行中的桌面 Host（0.4.0-rc.2）：
  - `Tool.listTools` 已出现 `session_delete` 与 `session_cleanup`；`Slots` 中 `session-deleter.delete` 与 `session-deleter.delete-dialog` 均为 active；
  - 首次插件重载后，启动清扫在真实 `~/.dsh` 上清掉 21 条孤儿投影缓存（约 334 KB）和 1 个失效 workspace 引用；会话目录数量保持不变，`workspace.json` 仅少了该失效 id；再次重载确认清扫幂等（0 新增删除），搜索索引 0 条“已索引但无目录”；
  - 对真实存储的只读试跑扫描 1171 份日志（约 350 MB 压缩、约 1.2 GB 解压）约 6.2 秒，0 条不可读、0 条警告，日志稳定性复核通过；发现 321 个超过 7 天宽限期的未引用附件对象（约 89 MB）、42 个仍在宽限期内的未引用对象；请求图片缓存 719 个候选（约 89 MB）、87 个在宽限期内。该次只做 dry-run，未删除任何附件或请求图片。
  - 在运行中的 Host 直接调用 `session_cleanup` 的 dry-run（包含附件与请求图片）：输出与上述只读试跑一致；对一个合成的孤儿缓存记录执行 `apply: true`，记录被删除且报告准确；
  - 在运行中的 Host 创建一个最小合成冷会话（合法 v4 header）并调用 `session_delete`：官方路径删除成功，工具同时报告已清理 1 条投影缓存和 1 个空项目目录；磁盘核对会话目录、项目目录、缓存均不存在，搜索索引无“已索引但无目录”；不存在的 id 返回标准错误；
  - 上述合成测试数据均已清理，真实会话目录数与缓存记录数恢复到一致状态。
- 未在真实存储上执行附件回收的 `apply`，以免未经确认删除附件；该路径由临时目录的离线用例覆盖。本次也未在运行中的桌面 Host 实测 live 会话的 1.0 回退删除（由伪造 `SessionAlreadyOwnedError` 的离线用例覆盖）。
