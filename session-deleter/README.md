# 会话删除器（@william-yang/dsh-session-deleter）

在侧边栏每个会话的「⋯」菜单末尾增加一条 **删除会话**，确认后永久删除该会话在本机的日志目录。

内置的 session-persistence 后端明确没有删除 API（README：*Nothing deletes session files*），侧边栏也只提供「归档」。这个插件补上唯一的破坏性操作：真删。

## 功能

| 入口 | 行为 |
| --- | --- |
| 侧边栏会话「⋯」菜单 → 删除会话 | 打开确认框，显示会话标题与不可恢复说明；确认后调用 Host 删除 |
| Agent 工具 `session_delete` | 同一套逻辑，按精确 session id 删除，供「帮我清理这些旧会话」这类请求使用 |

删除范围是会话自己的目录：

```text
<session store root>/<project key>/<encoded session id>/
  session.vN.jsonl[.zstd]
  session.lock
```

删除后如果项目目录已空，会顺带删掉这个空的项目目录。

## 安全边界

Host 在每一次删除前依次检查：

1. **`workspace/session-activity` 报告的运行中工作非空**（正在跑的 turn、子 agent、后台任务、定时提醒）→ 拒绝 `session-in-use` 并列出类型。**仅仅打开着、但已空闲的会话是可删的**：删除当前正在看的会话后，Client 会自动切到一个新的空白会话，旧视图不会悬空。
2. **`sessionPersistence.stat()` 找不到该会话** → 拒绝 `session-not-found`。
3. **目录定位**：优先按后端文档化的 `--<project key>--/<encoded id>` 布局定位；找不到时在 store root 下扫描一层。候选目录必须是：
   - 路径最后一段恰好等于该 id 的编码结果；
   - 真实目录（符号链接被拒绝，`lstat` 判断）；
   - 里面确实有 `session*.jsonl*` 或 `session.lock`。
4. 删除前再问一次 activity providers（防止检查与删除之间有新 turn 启动）。

为什么删除一个仍被打开的空闲会话是安全的：日志写入走已打开的 fd，POSIX 上目录被 unlink 后 fd 仍指向已删除的 inode，写入不会把文件重新创建出来；Client 随后切换会话并释放引用，Host 销毁该 Agent。Windows 上删除被占用的文件会失败，此时返回 `io-error`，不会留下半删状态。

删除成功后 Host 会发出 `api-session/removed`（和 Session 被 dispose 时同一个转发事件），Client 的 session 服务据此立即把该行从列表里移除、把仍驻留的会话视图标记为已删除；Client 端还会主动调用同一个入口作为兜底。这样即使会话在 Host 里仍然是 live 的（会话目录已删、Agent 还持有 unlinked fd），侧边栏也不会继续显示它——重新读取 catalog 才会再次看到，而那时 Agent 通常已经随视图释放被销毁。

store root 的来源顺序：Loader 条目里 `@deepseek-ai/dsh-session-persistence-jsonl` 的 composed `root`（即 `dshHomePath('sessions')`）→ `$DSH_HOME/sessions` → `~/.dsh/sessions`。root 不存在时拒绝 `storage-unavailable`，不会猜路径。

UI → Host 的调用方式是本包唯一注册的精确路由 `POST /api/session-deleter/delete`：只接受 POST、要求 `content-type: application/json`、自定义请求头 `x-session-deleter: 1`，带 `Origin` 时要求与本机服务同源（loopback 的 `localhost` / `127.0.0.1` 视为同一来源）。静态 client bundle 无法注册 Typert Remote，因此这是两端之间最小的桥。桌面端的页面跑在 `dsh-app://app` 下，该协议会把非静态资源请求转发给本地 Host（剥掉 `Origin`、补上认证 cookie），所以同一段 `fetch('/api/session-deleter/delete')` 在浏览器和桌面端都到达这条路由。

## 已知残留

完整日志删除后，以下数据不会被清理（它们不属于会话日志，或没有受支持的公共 API）：

- `~/.dsh/storages/workspace.json` 里该会话的 id（workspace 成员、archived/pinned 集合）。会话摘要消失后侧边栏不再显示它，但 id 记录会留着；
- 投影缓存 `~/.dsh/storages/session_projcache/sessions/<id>.json`。它是派生缓存，读不到日志时会当作不存在；
- 全局附件（内容寻址，可能被其他会话引用）。

SQLite 全文索引是派生索引，下次搜索时按持久化快照对账，已删除的会话不会继续出现在结果里。

## 安装

```sh
dsh plugin --profile <profile> add @william-yang/dsh-session-deleter
```

也可以让 DSH 中的 Agent 通过 `plugin_manager` 安装这个包。

## 开发时验证记录

已验证：

- Host：工具 `session_delete` 已注册，参数/输出 schema 正确；
- Host：路由对 GET→405、缺标记→403、跨站 Origin→403、非法 id→400、不存在会话→404 均按预期拒绝；对临时合成的会话成功删除（返回 200，目录与空项目目录消失）；
- Host：运行中的会话返回 409 `session-in-use`，空闲会话可删除；临时合成会话删除后，会话目录与空项目目录均消失；
- Host + Client：删除后发出 `api-session/removed`，Client 的 `sessions.handleSessionRemoved` 立即从列表快照中移除该行（不再依赖一次手动 refresh），并给出同一入口的直接调用兜底；
- Core：9 个离线用例覆盖正常删除、空 id、打开但空闲的会话可删、运行中工作、activity 检查失败时 fail-closed、符号链接、非会话目录、缺失 root、已不存在；
- Client：`sidebar.workspaces.session.menu.item` 与 `shell.overlay` 两个注册项均已 active（order 1000，位于内置 `session-id` 450 之后）。

未验证：对话框与菜单行的实际渲染效果（当前环境没有浏览器控制，无法截图或读取页面 console）。样式规则复制自 host primitives（菜单项 / Modal / Button）并只用 `--dsw-alias-*` 主题变量，但视觉仍需人工确认。
