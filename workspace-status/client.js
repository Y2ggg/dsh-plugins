/**
 * Client half of `@william-yang/dsh-workspace-status`.
 *
 * A slim bar in the frame-wide `shell.bottom` seat shows, for every workspace
 * with live work, how many sessions are running, waiting for the user, or
 * unread. It stays visible when workspace groups are folded, when the sidebar
 * is in its rail, and on global panels. A workspace chip opens its only session
 * directly, or lists that workspace's active sessions when it has several;
 * the label opens the all-workspaces overview.
 *
 * Any navigation into a Session (the bar, a notification, a restored page)
 * also expands its Workspace and ancestors in the sidebar through the browser's
 * own view store, then scrolls the rendered row into view. The conversation
 * header gets a passive Workspace chip beside its title.
 *
 * Session data is read-only: it derives everything from the existing Session
 * list, workspace snapshot, and `useSessionStatus` table. It adds no Session
 * events, tools, or requests; the only writes are the browser's group-expansion
 * state and the sidebar's scroll position.
 */
window.__ModuleLoader__.load({
  id: '@william-yang/dsh-workspace-status',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useCallback, useEffect, useId, useMemo, useRef, useState } = React

    /** Locale namespace owned by this plugin. */
    const NS = 'local.workspaceStatus'

    /** Stored title of the automatically created first workspace. */
    const DEFAULT_WORKSPACE_DIRECTORY = 'default-workspace'

    /** Group key of the browser-local "Ungrouped" bucket. */
    const UNGROUPED_KEY = 'u'

    /** Prefix keeping workspace group keys distinct from `UNGROUPED_KEY`. */
    const GROUP_PREFIX = 'w:'

    /** Session origins the sidebar does not show as top-level rows. */
    const HIDDEN_ORIGINS = new Set(['subagent', 'side'])

    /** Categories in display order; every count except `failed` is independent. */
    const COUNT_ENTRIES = [
      { key: 'running', tone: 'run', label: 'count.running' },
      { key: 'waiting', tone: 'wait', label: 'count.waiting' },
      { key: 'unread', tone: 'unread', label: 'count.unread' },
      { key: 'failed', tone: 'fail', label: 'count.failed' },
    ]

    const EMPTY_COUNTS = { running: 0, waiting: 0, unread: 0, failed: 0 }

    let sequence = 0

    const zh = {
      'title': '工作区状态',
      'bar.region': '工作区状态',
      'bar.loading': '读取中…',
      'bar.idle': '全部空闲',
      'bar.labelActive': '工作区状态：{details}。打开总览。',
      'bar.labelIdle': '工作区状态：{state}。打开总览。',
      'chip.aria': '{name} — {details}。查看活跃会话。',
      'chip.ariaSingle': '{name} — {details}。直接打开会话。',
      'chip.openSingleHint': '点击直接打开会话',
      'label.active': '活跃 {n}',
      'sep': '，',
      'count.running': '运行中 {n}',
      'count.waiting': '待处理 {n}',
      'count.unread': '未读 {n}',
      'count.failed': '失败未读 {n}',
      'count.failedTitle': '最新一轮以失败结束的未读会话',
      'panel.subLoading': '正在读取工作区状态…',
      'panel.subIdle': '所有工作区都空闲。',
      'panel.subScope': '折叠的工作区也计入；点击会话即可打开。',
      'panel.subWorkspaceScope': '这个工作区的活跃会话；点击即可打开。',
      'panel.workspaceIdle': '这个工作区现在没有需要关注的会话。',
      'panel.scopedName': '工作区：{name}',
      'panel.emptyTitle': '现在没有需要你关注的会话',
      'panel.emptyDesc': '没有正在运行、等待处理或未读的会话。',
      'panel.close': '关闭',
      'panel.idleMore': '另有 {n} 个工作区空闲。',
      'group.ungrouped': '未归组',
      'header.prefix': '工作区：',
      'workspace.defaultName': '默认工作区',
      'session.untitled': '未命名会话',
      'status.running': '运行中',
      'status.runningWithChildren.one': '运行中 · 1 个子任务',
      'status.runningWithChildren.other': '运行中 · {n} 个子任务',
      'status.childrenOnly.one': '1 个子任务运行中',
      'status.childrenOnly.other': '{n} 个子任务运行中',
      'status.waitingApproval': '等待审批',
      'status.waitingAnswer': '等待回答',
      'status.planReview': '等待确认计划',
      'status.waiting': '等待处理',
      'status.unread': '已完成未读',
      'status.failedUnread': '失败未读',
    }

    const en = {
      'title': 'Workspace status',
      'bar.region': 'Workspace status',
      'bar.loading': 'Loading…',
      'bar.idle': 'All quiet',
      'bar.labelActive': 'Workspace status: {details}. Show all workspaces.',
      'bar.labelIdle': 'Workspace status: {state}. Open the overview.',
      'chip.aria': '{name} — {details}. Show active sessions.',
      'chip.ariaSingle': '{name} — {details}. Open the session.',
      'chip.openSingleHint': 'Click to open the session',
      'label.active': '{n} active',
      'sep': ', ',
      'count.running': 'Running {n}',
      'count.waiting': 'Waiting {n}',
      'count.unread': 'Unread {n}',
      'count.failed': 'Failed unread {n}',
      'count.failedTitle': 'Unread sessions whose latest completion failed',
      'panel.subLoading': 'Reading workspace status…',
      'panel.subIdle': 'All workspaces are quiet.',
      'panel.subScope': 'Folded workspaces are included; click a session to open it.',
      'panel.subWorkspaceScope': 'Active sessions in this workspace; click one to open it.',
      'panel.workspaceIdle': 'This workspace has no sessions that need attention right now.',
      'panel.scopedName': 'Workspace: {name}',
      'panel.emptyTitle': 'Nothing needs you right now',
      'panel.emptyDesc': 'No session is running, waiting for you, or unread.',
      'panel.close': 'Close',
      'panel.idleMore': 'Other quiet workspaces: {n}',
      'group.ungrouped': 'Ungrouped',
      'header.prefix': 'Workspace: ',
      'workspace.defaultName': 'Default workspace',
      'session.untitled': 'Untitled session',
      'status.running': 'Running',
      'status.runningWithChildren.one': 'Running · 1 subagent',
      'status.runningWithChildren.other': 'Running · {n} subagents',
      'status.childrenOnly.one': '1 subagent running',
      'status.childrenOnly.other': '{n} subagents running',
      'status.waitingApproval': 'Waiting for approval',
      'status.waitingAnswer': 'Waiting for answer',
      'status.planReview': 'Plan awaiting review',
      'status.waiting': 'Waiting for you',
      'status.unread': 'Completed, unread',
      'status.failedUnread': 'Failed, unread',
    }

    const STYLE = `
.wst-bar{box-sizing:border-box;display:flex;align-items:center;gap:4px;width:100%;height:32px;padding:0 8px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;}
.wst-label{flex:none;display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 6px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;cursor:pointer;white-space:nowrap;}
.wst-label:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent);color:var(--dsw-alias-label-primary);}
.wst-label:hover .wst-labelIcon{color:var(--dsw-alias-label-primary);}
.wst-labelIcon{display:inline-flex;align-items:center;justify-content:center;flex:none;color:var(--dsw-alias-label-secondary);}
.wst-labelCount{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;height:18px;padding:0 6px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;white-space:nowrap;}
.wst-scroller{display:flex;align-items:center;gap:4px;flex:1 1 auto;min-width:0;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;padding:2px 0;}
.wst-scroller::-webkit-scrollbar{display:none;}
.wst-scroller[data-overflow='right']{-webkit-mask-image:linear-gradient(to right,currentColor calc(100% - 24px),transparent);mask-image:linear-gradient(to right,currentColor calc(100% - 24px),transparent);}
.wst-scroller[data-overflow='left']{-webkit-mask-image:linear-gradient(to right,transparent,currentColor 24px);mask-image:linear-gradient(to right,transparent,currentColor 24px);}
.wst-scroller[data-overflow='both']{-webkit-mask-image:linear-gradient(to right,transparent,currentColor 24px,currentColor calc(100% - 24px),transparent);mask-image:linear-gradient(to right,transparent,currentColor 24px,currentColor calc(100% - 24px),transparent);}
.wst-state{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 2px;color:var(--dsw-alias-label-secondary);}
.wst-chip{box-sizing:border-box;flex:none;display:inline-flex;align-items:center;gap:6px;max-width:260px;height:24px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;white-space:nowrap;}
.wst-chip:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 10%,var(--dsw-alias-bg-layer-2));}
.wst-chipName{min-width:0;overflow:hidden;text-overflow:ellipsis;}
.wst-compactCounts{display:inline-flex;align-items:center;gap:5px;flex:none;font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;}
.wst-mini{display:inline-flex;align-items:center;gap:2px;flex:none;color:var(--dsw-alias-label-secondary);}
.wst-glyph{display:inline-flex;align-items:center;justify-content:center;flex:none;width:10px;height:10px;color:var(--dsw-alias-label-secondary);}
.wst-glyph[data-tone='wait']{color:var(--dsw-alias-state-warn-primary);}
.wst-glyph[data-tone='unread']{color:var(--dsw-alias-state-success-primary);}
.wst-glyph[data-tone='fail']{color:var(--dsw-alias-state-error-primary);}
.wst-dot{display:inline-block;flex:none;width:6px;height:6px;border-radius:50%;background:currentColor;}
.wst-spinner{display:inline-block;flex:none;box-sizing:border-box;width:10px;height:10px;border:1.5px solid currentColor;border-top-color:transparent;border-radius:50%;animation:wst-spin 1.1s linear infinite;}
@keyframes wst-spin{to{transform:rotate(360deg);}}
.wst-bar button:focus-visible,.wst-panel button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px;}
.wst-panel{position:fixed;z-index:900;box-sizing:border-box;display:flex;flex-direction:column;width:min(420px,calc(100vw - 16px));max-height:min(62vh,560px);max-height:min(62dvh,560px);overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent,0 16px 48px color-mix(in srgb,var(--dsw-alias-label-primary) 18%,transparent));color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;bottom:40px;left:50%;transform:translateX(-50%);position-area:none;bottom:calc(anchor(top) + 8px);}
.wst-head{display:flex;align-items:flex-start;gap:8px;padding:14px 10px 8px 16px;}
.wst-headText{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px;}
.wst-title{margin:0;font-size:14px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary);}
.wst-sub{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);}
.wst-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;}
.wst-close:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent);color:var(--dsw-alias-label-primary);}
.wst-summary{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:0 16px 10px;}
.wst-stat{box-sizing:border-box;display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;white-space:nowrap;font-variant-numeric:tabular-nums;}
.wst-body{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:0 8px 8px;}
.wst-group{padding:8px;border-top:1px solid var(--dsw-alias-border-l1);}
.wst-body > .wst-group:first-child{border-top:none;}
.wst-groupHead{display:flex;align-items:center;gap:6px;min-width:0;}
.wst-folder{display:inline-flex;align-items:center;justify-content:center;flex:none;color:var(--dsw-alias-label-secondary);}
.wst-groupName{margin:0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary);}
.wst-groupCounts{display:inline-flex;align-items:center;flex:none;margin-left:auto;}
.wst-path{padding:0 0 6px 22px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.wst-sessions{display:flex;flex-direction:column;gap:2px;}
.wst-session{box-sizing:border-box;display:flex;flex-direction:column;gap:2px;width:100%;margin:0;padding:6px 8px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;}
.wst-session:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent);}
.wst-sessionTitle{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);}
.wst-tags{display:flex;flex-wrap:wrap;gap:2px 8px;}
.wst-tag{display:inline-flex;align-items:center;gap:4px;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;white-space:nowrap;}
.wst-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:18px 24px 26px;text-align:center;}
.wst-emptyTitle{font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);}
.wst-emptyDesc{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);}
.wst-idleNote{margin-top:4px;padding:10px 8px 2px;border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;}
.wst-header{display:inline-flex;align-items:center;gap:4px;max-width:160px;height:22px;padding:0 7px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:22px;white-space:nowrap;overflow:hidden;}
.wst-headerIcon{display:inline-flex;align-items:center;justify-content:center;flex:none;color:var(--dsw-alias-label-secondary);}
.wst-headerName{min-width:0;overflow:hidden;text-overflow:ellipsis;}
.wst-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;}
@container (max-width:600px){.wst-header{display:none;}}
@media (max-width:480px){.wst-bar{padding:0 4px;gap:2px;}.wst-label{padding:0 4px;gap:4px;}.wst-chip{max-width:200px;}}
@media (prefers-reduced-motion:reduce){.wst-spinner{animation:none;}}
`

    /* --------------------------------------------------------------------- *
     * Icons
     * --------------------------------------------------------------------- */

    function ListIcon() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.25, strokeLinecap: 'round', 'aria-hidden': 'true', focusable: 'false',
      },
      h('path', { d: 'M5.25 4h8.25M5.25 8h8.25M5.25 12h5.75' }),
      h('circle', { cx: 2.5, cy: 4, r: 1, fill: 'currentColor', stroke: 'none' }),
      h('circle', { cx: 2.5, cy: 8, r: 1, fill: 'currentColor', stroke: 'none' }),
      h('circle', { cx: 2.5, cy: 12, r: 1, fill: 'currentColor', stroke: 'none' }))
    }

    function FolderIcon() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.2, strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
      },
      h('path', {
        d: 'M1.8 4.2c0-.55.45-1 1-1h3.3c.28 0 .55.12.75.33l.95 1.02h5.4c.55 0 1 .45 1 1V11.8c0 .55-.45 1-1 1H2.8c-.55 0-1-.45-1-1V4.2Z',
      }))
    }

    function CloseIcon() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.4, strokeLinecap: 'round', 'aria-hidden': 'true', focusable: 'false',
      },
      h('path', { d: 'M4 4l8 8M12 4l-8 8' }))
    }

    function Spinner() {
      return h('span', { className: 'wst-spinner' })
    }

    function Dot() {
      return h('span', { className: 'wst-dot' })
    }

    function ClockGlyph() {
      return h('svg', {
        viewBox: '0 0 12 12', width: 10, height: 10, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.2, strokeLinecap: 'round', focusable: 'false',
      },
      h('circle', { cx: 6, cy: 6, r: 4.2 }),
      h('path', { d: 'M6 3.6V6l1.7 1.1' }))
    }

    function CrossGlyph() {
      return h('svg', {
        viewBox: '0 0 12 12', width: 10, height: 10, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.4, strokeLinecap: 'round', focusable: 'false',
      },
      h('path', { d: 'M3.4 3.4l5.2 5.2M8.6 3.4 3.4 8.6' }))
    }

    /**
     * One status mark. Waiting, unread and failed use distinct silhouettes, so
     * the compact bar counts never rely on color alone.
     * @param props.kind - running, waiting, unread or failed.
     * @param props.tone - semantic color key.
     * @returns the icon wrapper.
     */
    function StatusGlyph({ kind, tone }) {
      const icon = kind === 'running'
        ? h(Spinner)
        : kind === 'waiting'
          ? h(ClockGlyph)
          : kind === 'failed'
            ? h(CrossGlyph)
            : h(Dot)
      return h('span', { className: 'wst-glyph', 'data-tone': tone, 'aria-hidden': 'true' }, icon)
    }

    /* --------------------------------------------------------------------- *
     * Workspace location
     * --------------------------------------------------------------------- */

    /** Whether the Session list has its Host baseline. */
    function sessionsReady(sessions) {
      return sessions?.phase === 'ready'
    }

    /** Whether the Workspace list has a complete Host baseline. */
    function workspacesReady(workspaces) {
      return workspaces?.phase === 'ready' && workspaces?.state !== 'loading'
    }

    /**
     * The listed row representing a Session: subagent and side conversations
     * resolve to their nearest ordinary ancestor, mirroring the sidebar.
     * @param sessions - Session list snapshot.
     * @param sessionId - Session whose listed row is required.
     * @returns the listed Session id, or undefined while the row is unknown.
     */
    function listedAncestorId(sessions, sessionId) {
      const byId = sessions?.byId ?? {}
      let session = byId[sessionId]
      const seen = new Set()
      while ((session?.origin === 'subagent' || session?.origin === 'side')
        && session.parentId !== undefined && !seen.has(session.id)) {
        seen.add(session.id)
        const parent = byId[session.parentId]
        if (parent === undefined) break
        session = parent
      }
      return session?.id
    }

    /**
     * The Session the main view currently retains, mapped to its listed row.
     * @param sessions - Session list snapshot.
     * @returns the listed Session id, or undefined when no main Session is retained.
     */
    function currentMainRowSessionId(sessions) {
      const id = currentMainSessionId(sessions)
      return id === undefined ? undefined : listedAncestorId(sessions, id)
    }

    /**
     * The exact Session the main view currently retains, before hidden-origin
     * ancestry is folded into a listed row. Used to notice subagent/side
     * navigation that keeps the same sidebar row selected.
     * @param sessions - Session list snapshot.
     * @returns the retained main-view Session id, or undefined.
     */
    function currentMainSessionId(sessions) {
      const byId = sessions?.byId ?? {}
      for (const row of Object.values(byId)) {
        if ((row?.retainedBy?.mainView ?? 0) > 0) return row.id
      }
      return undefined
    }

    /**
     * The first Workspace whose membership contains a listed Session.
     * @param workspaces - Workspace registry snapshot.
     * @param rowSessionId - listed Session id.
     * @returns the owning Workspace, or undefined for an ungrouped Session.
     */
    function owningWorkspace(workspaces, rowSessionId) {
      const items = Array.isArray(workspaces?.items) ? workspaces.items : []
      for (const workspace of items) {
        if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(rowSessionId)) return workspace
      }
      return undefined
    }

    /** Normalize separators for path containment without rewriting POSIX backslashes. */
    function folderPath(path) {
      const windows = /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
      return (windows ? path.replaceAll('\\', '/') : path).replace(/\/+$/, '')
    }

    /**
     * Nearest registered Workspace directory strictly containing `path`.
     * This mirrors the nested Workspace-tree parent rule.
     * @param path - Workspace directory.
     * @param parents - registered Workspace directory paths.
     * @returns the parent path, or undefined.
     */
    function owningParentFolder(path, parents) {
      const child = folderPath(path)
      let owner
      let length = -1
      for (const parent of parents) {
        const root = folderPath(parent)
        if (root.length > length && child !== root && child.startsWith(`${root}/`)) {
          owner = parent
          length = root.length
        }
      }
      return owner
    }

    /**
     * The workspace-browser group keys that must be open for a listed Session
     * to be visible, in nearest-first order. The ungrouped bucket uses the
     * browser's empty string key.
     * @param rowSessionId - listed Session id.
     * @param workspaces - Workspace registry snapshot.
     * @returns reveal plan with the owning group and all ancestor groups.
     */
    function resolveRevealPlan(rowSessionId, workspaces) {
      const owner = owningWorkspace(workspaces, rowSessionId)
      if (owner === undefined) return { rowSessionId, groupKey: '', keys: [''] }
      const keys = [owner.workspaceId]
      const items = Array.isArray(workspaces?.items) ? workspaces.items : []
      const byPath = new Map()
      const paths = []
      for (const workspace of items) {
        byPath.set(workspace.path, workspace.workspaceId)
        paths.push(workspace.path)
      }
      const seen = new Set(keys)
      let path = owner.path
      for (let depth = 0; depth < items.length; depth += 1) {
        const parentPath = owningParentFolder(path, paths)
        if (parentPath === undefined) break
        const parentId = byPath.get(parentPath)
        if (parentId === undefined || seen.has(parentId)) break
        keys.push(parentId)
        seen.add(parentId)
        path = parentPath
      }
      return { rowSessionId, groupKey: owner.workspaceId, keys }
    }

    /**
     * The workspace browser's own viewing store, resolved through the
     * `sidebar.workspaces` seat it declares. It exposes the same instance the
     * browser uses, including `setGroupExpanded`; no UI is replaced and no DOM
     * is inspected to change view state.
     * @param slots - the Client slots service.
     * @returns the shared view instance, when the browser is available.
     */
    function workspaceBrowserStore(slots) {
      if (slots === undefined || slots === null || typeof slots.entries !== 'function') return undefined
      let entries
      try {
        entries = slots.entries('sidebar.workspaces')
      } catch {
        return undefined
      }
      if (!Array.isArray(entries)) return undefined
      for (const entry of entries) {
        const store = entry?.store
        if (store === undefined || store === null || typeof store.create !== 'function') continue
        let instance
        try {
          instance = store.create()
        } catch {
          continue
        }
        if (instance !== undefined && instance !== null
          && typeof instance.getSnapshot === 'function'
          && instance.actions !== undefined && instance.actions !== null
          && typeof instance.actions.setGroupExpanded === 'function') return instance
      }
      return undefined
    }

    /**
     * Find a rendered Session row in the sidebar list area. The row key is the
     * same stable key the tree uses to animate and locate rows; a missing row
     * (collapsed group, rail sidebar, or search view) simply skips this scroll.
     * @param sessionId - listed Session id.
     * @returns the row element, or null.
     */
    function sidebarSessionRow(sessionId) {
      if (typeof document === 'undefined' || sessionId === undefined) return null
      const wanted = `session:${String(sessionId)}`
      const rows = document.querySelectorAll('[data-sidebar-list-area] [role="treeitem"][data-row-key]')
      for (const row of rows) {
        if (row.getAttribute('data-row-key') === wanted
          && row.getAttribute('aria-selected') === 'true'
          && typeof row.scrollIntoView === 'function') return row
      }
      return null
    }

    /**
     * Scroll the selected sidebar row into view when it becomes available.
     * The row may appear after a React commit, when a rail sidebar opens, or
     * when a search clears. Watch only the sidebar list area's own mutations,
     * with a low-frequency look for the list area itself while it is unmounted.
     * @param sessionId - listed Session id.
     * @returns an idempotent cancel that releases the observer and timers.
     */
    function watchSidebarRow(sessionId) {
      if (typeof document === 'undefined') return () => {}
      const WATCH_MS = 60000
      const POLL_MS = 200
      let stopped = false
      let frame = 0
      let frameIsTimeout = false
      let observer = null
      let observedArea = null
      let expiry = 0
      let poll = 0
      const stop = () => {
        if (stopped) return
        stopped = true
        if (frame !== 0) {
          if (frameIsTimeout) clearTimeout(frame)
          else if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
          frame = 0
        }
        if (expiry !== 0) clearTimeout(expiry)
        if (poll !== 0) clearInterval(poll)
        if (observer !== null) {
          observer.disconnect()
          observer = null
        }
        observedArea = null
      }
      const check = () => {
        if (stopped) return true
        const row = sidebarSessionRow(sessionId)
        if (row === null) return false
        row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        stop()
        return true
      }
      if (check()) return stop
      const scheduleCheck = () => {
        if (stopped || frame !== 0) return
        if (typeof requestAnimationFrame === 'function') {
          frameIsTimeout = false
          frame = requestAnimationFrame(() => {
            frame = 0
            check()
          })
        } else {
          frameIsTimeout = true
          frame = setTimeout(() => {
            frame = 0
            check()
          }, 60)
        }
      }
      const ensureObserver = () => {
        if (typeof MutationObserver !== 'function') return
        const area = document.querySelector('[data-sidebar-list-area]')
        if (area === null || area === undefined || area === observedArea) return
        if (observer !== null) observer.disconnect()
        observedArea = area
        observer = new MutationObserver(scheduleCheck)
        observer.observe(area, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['aria-selected'],
        })
      }
      ensureObserver()
      poll = setInterval(() => {
        ensureObserver()
        scheduleCheck()
      }, POLL_MS)
      expiry = setTimeout(stop, WATCH_MS)
      return stop
    }

    /* --------------------------------------------------------------------- *
     * Derivation
     * --------------------------------------------------------------------- */

    /**
     * Count the sessions that belong to one active workspace, using the same
     * visibility and pending/running precedence as the workspace browser.
     * @param sessions - current Session list snapshot.
     * @param statuses - unified Session status table.
     * @param workspaces - Workspace registry snapshot.
     * @returns active groups in urgency order with per-category counts.
     */
    function deriveWorkspaceActivity(sessions, statuses, workspaces) {
      const list = sessions ?? {}
      const byId = list.byId ?? {}
      const statusMap = statuses !== null && statuses !== undefined && typeof statuses.get === 'function'
        ? statuses
        : new Map()
      const items = Array.isArray(workspaces?.items) ? workspaces.items : []
      const archived = new Set(Array.isArray(workspaces?.archivedSessionIds) ? workspaces.archivedSessionIds : [])
      const projections = list.projectionsBySession ?? {}
      const ready = list.phase === 'ready' && workspaces?.phase === 'ready' && workspaces?.state !== 'loading'
      const cached = new Map()

      /**
       * Read one Session's active facts. Waiting takes precedence over running,
       * exactly like the Session row's status dot.
       * @param summary - Session summary from the list.
       * @returns normalized activity facts.
       */
      const activityOf = (summary) => {
        const cachedValue = cached.get(summary.id)
        if (cachedValue !== undefined) return cachedValue
        const status = statusMap.get(summary.id)
        const pending = status?.pendingInteraction
        const waiting = pending !== undefined && pending !== null
        const ownRunning = (status?.running === undefined ? summary.running : status.running) === true
        const catalog = projections[summary.id]?.values?.subagentCatalog
        let runningChildren = 0
        if (Array.isArray(catalog)) {
          for (const child of catalog) {
            const childId = child?.id ?? child?.sessionId
            if (childId === undefined) continue
            const childStatus = statusMap.get(childId)
            const childRunning = (childStatus?.running === undefined
              ? byId[childId]?.running
              : childStatus.running) === true
            if (childRunning) runningChildren += 1
          }
        }
        const unread = status?.completionUnread === true
        const failed = unread && status?.completionFailed === true
        const running = !waiting && (ownRunning || runningChildren > 0)
        const rank = waiting ? 0 : running ? 1 : failed ? 2 : unread ? 3 : 4
        const value = {
          id: summary.id,
          title: typeof summary.title === 'string' ? summary.title.trim() : '',
          updatedAt: typeof summary.updatedAt === 'number' ? summary.updatedAt : 0,
          waiting,
          pendingKind: waiting ? pending.kind : undefined,
          ownRunning,
          runningChildren,
          running,
          unread,
          failed,
          active: waiting || running || unread,
          rank,
        }
        cached.set(summary.id, value)
        return value
      }

      const visible = (summary) => summary !== undefined
        && summary !== null
        && summary.blank !== true
        && !HIDDEN_ORIGINS.has(summary.origin)
        && !archived.has(summary.id)

      const accounted = new Set()
      for (const workspace of items) {
        if (Array.isArray(workspace.sessionIds)) {
          for (const id of workspace.sessionIds) accounted.add(id)
        }
      }
      const claimed = new Set()
      const groups = []

      /**
       * Build one rendered group; `active` is already sorted and non-empty.
       * @param key - unique DOM/data key.
       * @param workspace - backing workspace, or null for Ungrouped.
       * @param active - active Session facts in this group.
       * @param order - stable source position.
       * @returns the group record.
       */
      const groupOf = (key, workspace, active, order) => {
        const sorted = [...active].sort((left, right) => left.rank - right.rank || right.updatedAt - left.updatedAt)
        const counts = { running: 0, waiting: 0, unread: 0, failed: 0 }
        for (const session of sorted) {
          if (session.running) counts.running += 1
          if (session.waiting) counts.waiting += 1
          if (session.unread) counts.unread += 1
          if (session.failed) counts.failed += 1
        }
        return {
          key,
          isWorkspace: workspace !== null && workspace !== undefined,
          title: typeof workspace?.title === 'string' ? workspace.title : '',
          path: typeof workspace?.path === 'string' ? workspace.path : '',
          sessions: sorted,
          counts,
          rank: sorted[0].rank,
          order,
        }
      }

      let order = 0
      for (const workspace of items) {
        const memberIds = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
        const active = []
        for (const id of memberIds) {
          if (claimed.has(id)) continue
          const summary = byId[id]
          if (!visible(summary)) continue
          const activity = activityOf(summary)
          if (!activity.active) continue
          claimed.add(id)
          active.push(activity)
        }
        if (active.length === 0) continue
        groups.push(groupOf(`${GROUP_PREFIX}${String(workspace.workspaceId)}`, workspace, active, order++))
      }

      const loose = []
      const listIds = Array.isArray(list.ids) ? list.ids : Object.keys(byId)
      for (const id of listIds) {
        if (accounted.has(id) || claimed.has(id)) continue
        const summary = byId[id]
        if (!visible(summary)) continue
        const activity = activityOf(summary)
        if (!activity.active) continue
        claimed.add(id)
        loose.push(activity)
      }
      if (loose.length > 0) groups.push(groupOf(UNGROUPED_KEY, null, loose, order++))

      groups.sort((left, right) => left.rank - right.rank || left.order - right.order)
      const counts = { running: 0, waiting: 0, unread: 0, failed: 0 }
      for (const group of groups) {
        for (const entry of COUNT_ENTRIES) counts[entry.key] += group.counts[entry.key]
      }
      const activeWorkspaces = groups.filter(group => group.isWorkspace).length
      return {
        ready,
        groups,
        counts,
        activeWorkspaces,
        idleWorkspaceCount: Math.max(0, items.length - activeWorkspaces),
      }
    }

    /* --------------------------------------------------------------------- *
     * Presentation helpers
     * --------------------------------------------------------------------- */

    /**
     * Join the non-zero categories into a localized sentence fragment.
     * @param counts - counts produced by {@link deriveWorkspaceActivity}.
     * @param t - locale function.
     * @returns e.g. "Running 2, Unread 1".
     */
    function countsSummary(counts, t) {
      const parts = []
      for (const entry of COUNT_ENTRIES) {
        if (counts[entry.key] > 0) parts.push(t(entry.label, { n: counts[entry.key] }))
      }
      return parts.join(t('sep'))
    }

    /**
     * Localized pending-interaction copy; unknown plugin domains keep a generic label.
     * @param kind - pending interaction kind.
     * @param t - locale function.
     * @returns the visible label.
     */
    function pendingLabel(kind, t) {
      switch (kind) {
        case 'approval': return t('status.waitingApproval')
        case 'question': return t('status.waitingAnswer')
        case 'plan-review': return t('status.planReview')
        default: return t('status.waiting')
      }
    }

    /**
     * Tags shown under a Session title. Waiting replaces running as the primary
     * state, while unread remains an independent reminder as in the host rows.
     * @param session - active Session facts.
     * @param t - locale function.
     * @returns ordered tag records.
     */
    function sessionStatusTags(session, t) {
      const tags = []
      if (session.waiting) {
        tags.push({ key: 'waiting', kind: 'waiting', tone: 'wait', label: pendingLabel(session.pendingKind, t) })
      } else if (session.running) {
        let label
        if (session.ownRunning) {
          label = session.runningChildren > 0
            ? t(session.runningChildren === 1 ? 'status.runningWithChildren.one' : 'status.runningWithChildren.other',
              { n: session.runningChildren })
            : t('status.running')
        } else {
          label = t(session.runningChildren === 1 ? 'status.childrenOnly.one' : 'status.childrenOnly.other',
            { n: session.runningChildren })
        }
        tags.push({ key: 'running', kind: 'running', tone: 'run', label })
      }
      if (session.unread) {
        tags.push({
          key: 'unread',
          kind: session.failed ? 'failed' : 'unread',
          tone: session.failed ? 'fail' : 'unread',
          label: session.failed ? t('status.failedUnread') : t('status.unread'),
        })
      }
      return tags
    }

    /**
     * Workspace label with the localized automatic first-workspace name.
     * @param title - stored workspace title.
     * @param t - locale function.
     * @returns display label.
     */
    function workspaceLabel(title, t) {
      const trimmed = typeof title === 'string' ? title.trim() : ''
      return trimmed === '' || trimmed === DEFAULT_WORKSPACE_DIRECTORY ? t('workspace.defaultName') : trimmed
    }

    /**
     * Display name of a group or Session.
     * @param group - derived group.
     * @param t - locale function.
     * @returns localized name.
     */
    function groupLabel(group, t) {
      return group.isWorkspace ? workspaceLabel(group.title, t) : t('group.ungrouped')
    }

    /**
     * Title of one Session row.
     * @param session - active Session facts.
     * @param t - locale function.
     * @returns stored title, or the localized unnamed label.
     */
    function sessionLabel(session, t) {
      return session.title !== '' ? session.title : t('session.untitled')
    }

    /**
     * Name of the workspace a scoped popover belongs to, resolved from the
     * active group or, after the group goes idle, from its Workspace record.
     * @param scopeKey - popover scope (null for the all-workspaces overview).
     * @param groups - groups currently rendered in the scoped popover.
     * @param workspaces - Workspace registry snapshot.
     * @param t - locale function.
     * @returns the workspace name, or undefined for an unresolved scope.
     */
    function scopeNameFor(scopeKey, groups, workspaces, t) {
      if (scopeKey === null) return undefined
      if (groups.length > 0) return groupLabel(groups[0], t)
      if (scopeKey === UNGROUPED_KEY) return t('group.ungrouped')
      if (typeof scopeKey === 'string' && scopeKey.startsWith(GROUP_PREFIX)) {
        const id = scopeKey.slice(GROUP_PREFIX.length)
        const items = Array.isArray(workspaces?.items) ? workspaces.items : []
        const owner = items.find(item => String(item.workspaceId) === id)
        if (owner !== undefined) return workspaceLabel(owner.title, t)
      }
      return undefined
    }

    /* --------------------------------------------------------------------- *
     * Components
     * --------------------------------------------------------------------- */

    /**
     * Compact icon-and-count pairs for a workspace header or bar chip.
     * Its parent supplies the accessible name, so the visual parts are hidden
     * from assistive technology to avoid reading bare numbers.
     */
    function CompactCounts({ counts }) {
      return h('span', { className: 'wst-compactCounts', 'aria-hidden': 'true' },
        COUNT_ENTRIES.flatMap((entry) => {
          const value = counts[entry.key]
          if (value <= 0) return []
          return [h('span', { key: entry.key, className: 'wst-mini' },
            h(StatusGlyph, { kind: entry.key, tone: entry.tone }),
            h('span', null, String(value)))]
        }))
    }

    /** Labeled summary chips used at the top of the session-list popover. */
    function StatusSummary({ counts, t }) {
      const entries = COUNT_ENTRIES.filter(entry => counts[entry.key] > 0)
      if (entries.length === 0) return null
      return h('div', { className: 'wst-summary' },
        entries.map(entry => h('span', {
          key: entry.key,
          className: 'wst-stat',
          title: entry.key === 'failed' ? t('count.failedTitle') : undefined,
        },
        h(StatusGlyph, { kind: entry.key, tone: entry.tone }),
        h('span', null, t(entry.label, { n: counts[entry.key] })))))
    }

    /** One clickable active Session row inside the popover. */
    function SessionRow({ session, t, onOpen }) {
      const title = sessionLabel(session, t)
      const tags = sessionStatusTags(session, t)
      return h('button', {
        type: 'button',
        className: 'wst-session',
        'data-wst-session': session.id,
        title,
        onClick: () => onOpen(session.id),
      },
      h('span', { className: 'wst-sessionTitle' }, title),
      h('span', { className: 'wst-tags' },
        tags.map(tag => h('span', { key: tag.key, className: 'wst-tag' },
          h(StatusGlyph, { kind: tag.kind, tone: tag.tone }),
          h('span', null, tag.label)))))
    }

    /** One workspace section of the popover. */
    function GroupSection({ group, t, onOpen }) {
      const name = groupLabel(group, t)
      const details = countsSummary(group.counts, t)
      return h('div', {
        className: 'wst-group',
        'data-wst-group': group.key,
        role: 'group',
        'aria-label': details === '' ? name : `${name}${t('sep')}${details}`,
      },
      h('div', { className: 'wst-groupHead' },
        h('span', { className: 'wst-folder', 'aria-hidden': 'true' }, group.isWorkspace ? h(FolderIcon) : h(ListIcon)),
        h('h3', { className: 'wst-groupName', title: name }, name),
        h('span', { className: 'wst-groupCounts' }, h(CompactCounts, { counts: group.counts }))),
      group.isWorkspace && group.path !== ''
        ? h('div', { className: 'wst-path', title: group.path }, group.path)
        : null,
      h('div', { className: 'wst-sessions' },
        group.sessions.map(session => h(SessionRow, { key: session.id, session, t, onOpen }))))
    }

    /** Empty or loading body of the popover. */
    function EmptyState({ loading, t }) {
      return h('div', { className: 'wst-empty' },
        h('div', { className: 'wst-emptyTitle' }, loading ? t('panel.subLoading') : t('panel.emptyTitle')),
        loading ? null : h('div', { className: 'wst-emptyDesc' }, t('panel.emptyDesc')))
    }

    /**
     * The current Session's Workspace, shown beside its title in the
     * conversation header. Subagent and side conversations use the Workspace of
     * their listed ancestor, matching the row the sidebar shows.
     * @param props - standard Session hooks, session identity, and locale seat.
     * @returns the Workspace pill, or null while the lists are not ready.
     */
    function WorkspaceHeaderLabel({ sessionId, useSessions, useWorkspaces, t }) {
      const rowId = useSessions(snapshot => listedAncestorId(snapshot, sessionId))
      // Select a value signature instead of the whole workspace snapshot, so the
      // header only re-renders when this Session's Workspace or its name/path changes.
      const workspaceInfo = useWorkspaces((snapshot) => {
        if (rowId === undefined || !workspacesReady(snapshot)) return null
        const owner = owningWorkspace(snapshot, rowId)
        return owner === undefined ? '["u"]' : JSON.stringify(['w', owner.title, owner.path])
      })
      if (rowId === undefined || workspaceInfo === null) return null
      let info
      try {
        info = JSON.parse(workspaceInfo)
      } catch {
        return null
      }
      const owner = info[0] === 'w' ? { title: info[1], path: info[2] } : undefined
      const name = owner === undefined ? t('group.ungrouped') : workspaceLabel(owner.title, t)
      return h('span', {
        className: 'wst-header',
        title: owner === undefined ? name : `${name}\n${owner.path}`,
        'data-wst-header': '',
      },
      h('span', { className: 'wst-headerIcon', 'aria-hidden': 'true' }, owner === undefined ? h(ListIcon) : h(FolderIcon)),
      h('span', { className: 'wst-sr' }, t('header.prefix')),
      h('span', { className: 'wst-headerName' }, name))
    }

    /**
     * The frame-wide status bar and its session-list popover.
     * @param props - the slot's standard hooks, injected `openSession`, and locale seat.
     * @returns the bar and, while open, the portaled session list.
     */
    function WorkspaceStatusBar({
      useSessions, useSessionStatus, useWorkspaces, usePanelInfo,
      openSession, revealWorkspace, cancelRevealWorkspace, t,
    }) {
      const sessions = useSessions(snapshot => snapshot)
      const statuses = useSessionStatus(snapshot => snapshot)
      const workspaces = useWorkspaces(snapshot => snapshot)
      const activity = useMemo(
        () => deriveWorkspaceActivity(sessions, statuses, workspaces),
        [sessions, statuses, workspaces],
      )
      const panelActive = usePanelInfo(info => info.activePanelId !== null)
      const rawMainSessionId = panelActive ? undefined : currentMainSessionId(sessions)
      const currentSessionRowId = rawMainSessionId === undefined
        ? undefined
        : listedAncestorId(sessions, rawMainSessionId)
      const revealPlan = useMemo(() => {
        if (!activity.ready || currentSessionRowId === undefined) return null
        return resolveRevealPlan(currentSessionRowId, workspaces)
      }, [activity.ready, currentSessionRowId, workspaces])
      const [panel, setPanel] = useState(null)
      const [anchorName] = useState(() => `--wst-bar-${++sequence}`)
      const [overflowEdge, setOverflowEdge] = useState('none')
      const panelId = useId()
      const titleId = useId()
      const subtitleId = useId()
      const scopeLabelId = useId()
      const barRef = useRef(null)
      const panelRef = useRef(null)
      const closeRef = useRef(null)
      const triggerRef = useRef(null)
      const labelRef = useRef(null)
      const scrollerRef = useRef(null)
      const revealPlanRef = useRef(null)
      const panelOpen = panel !== null
      const revealSignature = revealPlan === null
        ? ''
        : `${String(revealPlan.rowSessionId)}\u0000${String(revealPlan.groupKey)}\u0000${revealPlan.keys.map(String).join('\u0001')}`
      revealPlanRef.current = revealPlan

      const restoreTriggerFocus = useCallback(() => {
        const trigger = triggerRef.current
        const target = trigger !== null && trigger.isConnected ? trigger : labelRef.current
        if (target !== null && target !== undefined && typeof target.focus === 'function') target.focus()
      }, [])

      const closePanel = useCallback((restoreFocus) => {
        setPanel(null)
        if (restoreFocus) restoreTriggerFocus()
      }, [restoreTriggerFocus])

      const openFromTrigger = useCallback((event, scopeKey, triggerKey) => {
        const trigger = event.currentTarget
        if (panel !== null && triggerRef.current === trigger) {
          setPanel(null)
          return
        }
        triggerRef.current = trigger
        setPanel({ scopeKey, triggerKey, seq: ++sequence })
      }, [panel])

      const revealSessionInSidebar = useCallback((sessionId) => {
        if (!sessionsReady(sessions) || !workspacesReady(workspaces)) return
        const rowId = listedAncestorId(sessions, sessionId)
        if (rowId === undefined) return
        revealWorkspace(resolveRevealPlan(rowId, workspaces))
      }, [sessions, workspaces, revealWorkspace])

      const navigateToSession = useCallback((sessionId, trigger) => {
        setPanel(null)
        openSession(sessionId)
        revealSessionInSidebar(sessionId)
        if (typeof requestAnimationFrame !== 'function') return
        requestAnimationFrame(() => {
          const active = document.activeElement
          if (active !== null && active !== document.body) return
          const target = trigger !== null && trigger !== undefined && trigger.isConnected ? trigger : labelRef.current
          if (target !== null && target !== undefined && typeof target.focus === 'function') target.focus()
        })
      }, [openSession, revealSessionInSidebar])

      const openSessionFromPanel = useCallback((sessionId) => {
        navigateToSession(sessionId, triggerRef.current)
      }, [navigateToSession])

      // Any navigation into a Session (the bar, a notification, a deep link,
      // or a restored page) expands its Workspace and ancestors in the sidebar.
      useEffect(() => {
        if (rawMainSessionId === undefined || currentSessionRowId === undefined) return undefined
        const plan = revealPlanRef.current
        if (plan === null) return undefined
        revealWorkspace(plan)
        return cancelRevealWorkspace
      }, [
        rawMainSessionId, currentSessionRowId, revealSignature,
        revealWorkspace, cancelRevealWorkspace,
      ])

      // Closing rules: outside press dismisses without stealing focus; Escape
      // and the Close button return focus to the workspace chip that opened it.
      useEffect(() => {
        if (panel === null) return undefined
        const onPointerDown = (event) => {
          const target = event.target
          if (!(target instanceof Node)) return
          if (panelRef.current?.contains(target) === true) return
          if (barRef.current?.contains(target) === true) return
          closePanel(false)
        }
        const onKeyDown = (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return
          event.preventDefault()
          event.stopPropagation()
          closePanel(true)
        }
        const onFocusIn = (event) => {
          const target = event.target
          if (!(target instanceof Node)) return
          if (panelRef.current?.contains(target) === true) return
          if (barRef.current?.contains(target) === true) return
          closePanel(false)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown)
        document.addEventListener('focusin', onFocusIn)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown)
          document.removeEventListener('focusin', onFocusIn)
        }
      }, [panel, closePanel])

      // A multi-session chip opens its scoped list and focuses its first
      // session; the overview label opens at the Close button instead.
      useEffect(() => {
        if (panel === null) return
        const root = panelRef.current
        if (root === null) return
        let sessionTarget = null
        if (panel.scopeKey !== null) {
          for (const group of root.querySelectorAll('[data-wst-group]')) {
            if (group.getAttribute('data-wst-group') !== panel.scopeKey) continue
            group.scrollIntoView({ block: 'start' })
            sessionTarget = group.querySelector('button[data-wst-session]')
            break
          }
        }
        const target = sessionTarget ?? closeRef.current
        if (target !== null && target !== undefined && typeof target.focus === 'function') {
          target.focus({ preventScroll: true })
        }
      }, [panel])

      // If the focused row disappears while the panel is open, keep keyboard
      // focus inside the panel instead of dropping it on the document body.
      useEffect(() => {
        if (panel === null) return
        const root = panelRef.current
        if (root === null) return
        const active = document.activeElement
        if (active !== null && active !== document.body && active !== document.documentElement) return
        const target = root.querySelector('button[data-wst-session]') ?? closeRef.current
        if (target !== null && target !== undefined && typeof target.focus === 'function') {
          target.focus({ preventScroll: true })
        }
      }, [activity.groups, panel])

      const ready = activity.ready
      const groups = activity.groups
      const hasGroups = groups.length > 0
      const summary = countsSummary(activity.counts, t)
      const barState = ready ? (hasGroups ? null : t('bar.idle')) : t('bar.loading')
      const labelAria = ready && hasGroups
        ? t('bar.labelActive', { details: summary })
        : t('bar.labelIdle', { state: barState })

      // A masked edge signals hidden chips on that side; the always-visible
      // "N active" label remains the complete overview entry point.
      useEffect(() => {
        const scroller = scrollerRef.current
        if (scroller === null) {
          setOverflowEdge('none')
          return undefined
        }
        let cancelled = false
        const measure = () => {
          const max = scroller.scrollWidth - scroller.clientWidth
          let next = 'none'
          if (max > 1) {
            const atStart = scroller.scrollLeft <= 1
            const atEnd = scroller.scrollLeft >= max - 1
            next = atStart ? 'right' : atEnd ? 'left' : 'both'
          }
          setOverflowEdge(current => current === next ? current : next)
        }
        measure()
        scroller.addEventListener('scroll', measure, { passive: true })
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
        observer?.observe(scroller)
        window.addEventListener('resize', measure)
        const fonts = document.fonts
        if (fonts !== undefined && fonts.ready !== undefined && typeof fonts.ready.then === 'function') {
          fonts.ready.then(() => { if (!cancelled) measure() }).catch(() => {})
        }
        return () => {
          cancelled = true
          scroller.removeEventListener('scroll', measure)
          observer?.disconnect()
          window.removeEventListener('resize', measure)
        }
      }, [groups, ready, t])

      const scopeKey = panelOpen ? panel.scopeKey : null
      const panelGroups = scopeKey === null ? groups : groups.filter(group => group.key === scopeKey)
      const panelHasGroups = panelGroups.length > 0
      const panelCounts = scopeKey === null ? activity.counts : (panelGroups[0]?.counts ?? EMPTY_COUNTS)
      const panelSubtitle = !ready
        ? t('panel.subLoading')
        : scopeKey !== null
          ? (panelHasGroups ? t('panel.subWorkspaceScope') : t('panel.workspaceIdle'))
          : (hasGroups ? t('panel.subScope') : t('panel.subIdle'))
      const scopeName = scopeNameFor(scopeKey, panelGroups, workspaces, t)

      return h(React.Fragment, null,
        h('div', {
          ref: barRef,
          className: 'wst-bar',
          role: 'region',
          'aria-label': t('bar.region'),
          style: { anchorName },
        },
        h('button', {
          ref: labelRef,
          type: 'button',
          className: 'wst-label',
          title: labelAria,
          'aria-label': labelAria,
          'aria-haspopup': 'dialog',
          'aria-expanded': panelOpen && panel.triggerKey === 'label',
          'aria-controls': panelOpen && panel.triggerKey === 'label' ? panelId : undefined,
          onClick: event => openFromTrigger(event, null, 'label'),
        },
        h('span', { className: 'wst-labelIcon' }, h(ListIcon)),
        h('span', { className: 'wst-labelText' }, t('title')),
        ready && hasGroups
          ? h('span', { className: 'wst-labelCount', 'aria-hidden': 'true' }, t('label.active', { n: groups.length }))
          : null),
        barState !== null
          ? h('span', { className: 'wst-state' }, barState)
          : h('div', {
            ref: scrollerRef,
            className: 'wst-scroller',
            'data-overflow': overflowEdge === 'none' ? undefined : overflowEdge,
          },
            groups.map((group) => {
              const name = groupLabel(group, t)
              const details = countsSummary(group.counts, t)
              const title = details === '' ? name : `${name} — ${details}`
              const singleSession = group.sessions.length === 1 ? group.sessions[0] : undefined
              const chipTitle = (group.isWorkspace && group.path !== '' ? `${title}\n${group.path}` : title)
                + (singleSession === undefined ? '' : `\n${t('chip.openSingleHint')}`)
              const expanded = panelOpen && panel.triggerKey === group.key
              const summaryDetails = details === '' ? name : details
              return h('button', {
                key: group.key,
                type: 'button',
                className: 'wst-chip',
                title: chipTitle,
                'aria-label': t(singleSession === undefined ? 'chip.aria' : 'chip.ariaSingle', {
                  name,
                  details: summaryDetails,
                }),
                'aria-haspopup': singleSession === undefined ? 'dialog' : undefined,
                'aria-expanded': singleSession === undefined ? expanded : undefined,
                'aria-controls': singleSession === undefined && expanded ? panelId : undefined,
                onClick: (event) => {
                  if (singleSession !== undefined) navigateToSession(singleSession.id, event.currentTarget)
                  else openFromTrigger(event, group.key, group.key)
                },
              },
              h('span', { className: 'wst-chipName' }, name),
              h(CompactCounts, { counts: group.counts }))
            }))),
        panelOpen ? createPortal(
          h('div', {
            ref: panelRef,
            id: panelId,
            className: 'wst-panel',
            role: 'dialog',
            'aria-labelledby': scopeName === undefined ? titleId : `${titleId} ${scopeLabelId}`,
            'aria-describedby': subtitleId,
            style: { positionAnchor: anchorName },
          },
          h('div', { className: 'wst-head' },
            h('div', { className: 'wst-headText' },
              h('h2', { id: titleId, className: 'wst-title' }, t('title')),
              scopeName === undefined
                ? null
                : h('span', { id: scopeLabelId, className: 'wst-sr' }, t('panel.scopedName', { name: scopeName })),
              h('p', { id: subtitleId, className: 'wst-sub' }, panelSubtitle)),
            h('button', {
              ref: closeRef,
              type: 'button',
              className: 'wst-close',
              'aria-label': t('panel.close'),
              title: t('panel.close'),
              onClick: () => closePanel(true),
            }, h(CloseIcon))),
          ready && panelHasGroups ? h(StatusSummary, { counts: panelCounts, t }) : null,
          h('div', { className: 'wst-body' },
            !ready
              ? h(EmptyState, { loading: true, t })
              : !panelHasGroups
                ? h(EmptyState, { loading: false, t })
                : [
                  panelGroups.map(group => h(GroupSection, {
                    key: group.key,
                    group,
                    t,
                    onOpen: openSessionFromPanel,
                  })),
                  scopeKey === null && activity.idleWorkspaceCount > 0
                    ? h('div', { key: 'idle-note', className: 'wst-idleNote' },
                      t('panel.idleMore', { n: activity.idleWorkspaceCount }))
                    : null,
                ])),
          document.body) : null)
    }

    const plugin = {
      inject: ['slots', 'locale', 'uiWorkspace', 'uiSession', 'uiSession.sessionStatus'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'workspace-status: dictionaries')

        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-workspace-status', '')
          style.textContent = STYLE
          document.head.appendChild(style)
          return () => { style.remove() }
        }, 'workspace-status: styles')

        // The active sidebar-row watch belongs to the current navigation. A
        // newer reveal or plugin disposal cancels it.
        let cancelActiveReveal = () => {}
        ctx.effect(() => () => { cancelActiveReveal() }, 'workspace-status: sidebar reveal watch')

        const revealWorkspace = (plan) => {
          cancelActiveReveal()
          cancelActiveReveal = () => {}
          let browser
          try {
            browser = workspaceBrowserStore(ctx.slots)
          } catch {
            // The browser is composition-owned; sync degrades to navigation alone.
          }
          if (browser !== undefined) {
            try {
              const state = browser.getSnapshot() ?? {}
              if (state.groupBy !== 'flat') {
                const keys = state.groupBy === 'workspace-tree' ? plan.keys : [plan.groupKey]
                const expansion = state.groupExpansion ?? {}
                for (const key of keys) {
                  if (expansion[key] === true) continue
                  browser.actions.setGroupExpanded(key, true)
                }
              }
            } catch (error) {
              console.warn('[workspace-status] could not expand the workspace in the sidebar:', error)
            }
          }
          cancelActiveReveal = watchSidebarRow(plan.rowSessionId)
        }
        const cancelRevealWorkspace = () => { cancelActiveReveal() }

        ctx.slots.inject('shell.bottom', () => ctx.slots.register({
          name: 'shell.bottom',
          locale: NS,
          inject: () => ({
            openSession: (sessionId) => {
              try {
                ctx.uiWorkspace.openSession(sessionId)
              } catch (error) {
                console.error('[workspace-status] could not open session:', error)
              }
            },
            revealWorkspace,
            cancelRevealWorkspace,
          }),
        }, WorkspaceStatusBar))

        // The conversation header has no slot for an extra title line; its
        // title-adjacent actions seat is the supported place for this passive
        // workspace chip, ordered before the agent-preset label.
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'workspace-status.header',
          order: -20,
          locale: NS,
        }, WorkspaceHeaderLabel))
      },
    }

    // A narrow test seam for the dependency-free derivation; production never sets the flag.
    if (typeof globalThis !== 'undefined' && globalThis.__DSH_WORKSPACE_STATUS_TEST__ === true) {
      plugin.__test = {
        deriveWorkspaceActivity,
        countsSummary,
        sessionStatusTags,
        pendingLabel,
        listedAncestorId,
        currentMainSessionId,
        currentMainRowSessionId,
        resolveRevealPlan,
        workspaceBrowserStore,
        scopeNameFor,
      }
    }
    return plugin
  },
})
