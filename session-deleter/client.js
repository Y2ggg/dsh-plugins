/**
 * Client half of `@william-yang/dsh-session-deleter`.
 *
 * Two slot contributions, both owned by this package:
 *
 * - `sidebar.workspaces.session.menu.item` — the destructive row, rendered after
 *   the shipped rows (pin 100 … copy-id 450) and styled like them, with the
 *   host's danger colour for destructive menu items.
 * - `shell.overlay` — the confirmation dialog. The row menu unmounts as soon as
 *   it closes, so the dialog cannot live inside the row; both halves share a
 *   tiny request store instead.
 *
 * The dialog is the only caller of the Host delete route (`index.js`); the
 * confirmation it collects is what authorizes an irreversible deletion. The
 * Client also reads Host tombstones and watches the session list so a deleted
 * session's browser draft is removed and a still-live Host Agent cannot bring
 * its ghost row back after a page refresh.
 */
window.__ModuleLoader__.load({
  id: '@william-yang/dsh-session-deleter',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const NS = 'local.sessionDeleter'
    const ENDPOINT = '/api/session-deleter/delete'
    const TOMBSTONES_ENDPOINT = '/api/session-deleter/tombstones'
    const TOMBSTONE_REFRESH_MS = 3_000
    const TOMBSTONE_LATE_REFRESH_MS = 8_000

    const S = {
      itemWrap: 'sd-item-wrap',
      separator: 'sd-separator',
      item: 'sd-item',
      itemIcon: 'sd-item-icon',
      itemLabel: 'sd-item-label',
      danger: 'sd-danger',
      overlay: 'sd-overlay',
      mask: 'sd-mask',
      dialog: 'sd-dialog',
      content: 'sd-content',
      header: 'sd-header',
      title: 'sd-title',
      close: 'sd-close',
      description: 'sd-description',
      body: 'sd-body',
      footer: 'sd-footer',
      button: 'sd-button',
      buttonOutline: 'sd-button-outline',
      buttonDanger: 'sd-button-danger',
      status: 'sd-status',
      error: 'sd-error',
    }

    // Rules mirror the shipped primitives (menu item, modal, button) with the
    // package's own class prefix; colours come from theme tokens only.
    const STYLE = `
.sd-item-wrap{position:relative}
.sd-separator{height:.5px;margin:3px 2px;background:var(--dsw-alias-border-l2, color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent))}
.sd-item-wrap:first-child>.sd-separator{display:none}
.sd-item{display:flex;align-items:center;gap:6px;width:100%;min-height:34px;padding:6px 8px;border:none;border-radius:var(--dsw-radius-md, 8px);background:transparent;cursor:pointer;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);text-align:left}
.sd-item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent))}
.sd-item:focus-visible:not(:disabled){background:var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent));outline:none}
.sd-item:disabled{opacity:.4;cursor:not-allowed}
.sd-item-icon{display:inline-flex;flex:none;width:14px;height:14px;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary)}
.sd-item-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sd-danger,.sd-danger .sd-item-icon{color:var(--dsw-alias-state-error-primary)}
.sd-overlay{pointer-events:auto;position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px}
.sd-mask{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1, rgb(0 0 0 / 32%))}
.sd-dialog{box-sizing:border-box;position:relative;z-index:1;display:flex;flex-direction:column;gap:20px;width:min(440px,100%);padding:0 0 24px;overflow:hidden;border:0;border-radius:var(--dsw-radius-panel, 16px);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent, 0 16px 48px color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent));animation:sd-fade .16s ease}
.sd-dialog:focus{outline:none}
@keyframes sd-fade{0%{opacity:0}to{opacity:1}}
.sd-content{display:flex;flex-direction:column;width:100%}
.sd-header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:22px 14px 12px 24px}
.sd-title{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}
.sd-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:none;border-radius:var(--dsw-radius-sm, 6px);background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary)}
.sd-close:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent)}
.sd-description{margin:0;padding:0 24px;font-size:14px;line-height:22px;font-weight:400;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.sd-body{display:flex;flex-direction:column;min-width:0;margin-top:20px;padding:0 24px}
.sd-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:0 24px}
.sd-button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:36px;padding:0 14px;border:none;border-radius:var(--dsw-radius-md, 8px);background:transparent;cursor:pointer;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary)}
.sd-button:disabled{cursor:not-allowed;opacity:.4}
.sd-button-outline{border:.5px solid var(--dsw-alias-border-l2)}
.sd-button-outline:hover:not(:disabled){background:color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent)}
.sd-button-danger:not(:disabled){color:var(--dsw-alias-state-error-primary)}
.sd-button:focus-visible,.sd-close:focus-visible{outline:var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));outline-offset:2px}
.sd-status{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.sd-error{color:var(--dsw-alias-state-error-primary);margin-top:8px;font-size:12px;line-height:18px;overflow-wrap:anywhere}
@media (prefers-reduced-motion:reduce){.sd-dialog{animation:none}}
`

    const en = {
      'action.delete': 'Delete session',
      'untitled': 'Untitled session',
      'dialog.title': 'Delete session',
      'dialog.description': 'Delete “{title}” permanently? Its stored history, derived subagent and side conversations, workspace/archive/pin entries, projection cache, and this browser’s draft will be removed from this computer and cannot be restored. Running work is stopped first. Shared attachments are kept; the session_cleanup tool can reclaim unreferenced ones.',
      'dialog.cancel': 'Cancel',
      'dialog.confirm': 'Delete permanently',
      'dialog.pending': 'Deleting…',
      'dialog.close': 'Close',
      'error.inUse': 'This session is still running or held open by another process. Stop it or close the DSH that holds it, then try again.',
      'error.subagent': 'A subagent session can only be deleted together with the session that created it.',
      'error.unsupported': 'The configured session store does not support permanent deletion.',
      'error.incomplete': 'The deletion did not finish and some content remains: {message}',
      'error.remaining': 'Still on disk: {ids}.',
      'error.notFound': 'This session no longer exists.',
      'error.storage': 'The session store could not be read or located.',
      'error.invalid': 'This session cannot be deleted.',
      'error.forbidden': 'The local service refused the request.',
      'error.network': 'Could not reach the local service. Nothing was deleted.',
      'error.unknown': 'The session could not be deleted: {message}',
    }

    const zh = {
      'action.delete': '删除会话',
      'untitled': '未命名会话',
      'dialog.title': '删除会话',
      'dialog.description': '确定要永久删除「{title}」吗？该会话的完整日志、派生的子 agent 与侧边对话、工作区/归档/置顶引用、投影缓存以及本浏览器中的草稿都将从本机移除，删除后无法恢复；运行中的工作会先被停止。共享附件不会被删除，可用 session_cleanup 工具回收不再被任何会话引用的附件。',
      'dialog.cancel': '取消',
      'dialog.confirm': '永久删除',
      'dialog.pending': '正在删除…',
      'dialog.close': '关闭',
      'error.inUse': '该会话正在运行，或仍被其他进程占用。请先停止运行或关闭占用它的 DSH，再重试。',
      'error.subagent': '子 agent 会话只能随创建它的会话一起删除。',
      'error.unsupported': '当前会话存储后端不支持永久删除。',
      'error.incomplete': '删除未完成，部分内容仍保留：{message}',
      'error.remaining': '仍保留在磁盘上的会话：{ids}。',
      'error.notFound': '该会话已不存在。',
      'error.storage': '无法读取或定位会话存储目录。',
      'error.invalid': '该会话无法删除。',
      'error.forbidden': '本地服务拒绝了该请求。',
      'error.network': '无法连接本地服务，未执行删除。',
      'error.unknown': '删除失败：{message}',
    }

    /** A minimal observable source; the slot renderer binds it to a selector Hook. */
    function createStore(initial) {
      let value = initial
      const listeners = new Set()
      return {
        getSnapshot: () => value,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        set(next) {
          if (Object.is(next, value)) return
          value = next
          for (const listener of [...listeners]) listener()
        },
      }
    }

    const deleteRequest = createStore(null)

    /** Remove a deleted session's unsent draft and saved view preference. */
    function removeConversationDraft(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      try {
        localStorage.removeItem(`dsh.conversation.${sessionId}`)
      } catch {
        // Storage can be unavailable; draft cleanup is best-effort.
      }
    }

    /**
     * Create the in-memory tombstone store. Deletion time lets a recycled
     * session id be distinguished from the deleted lifecycle.
     * @returns tombstone store.
     */
    function createTombstones() {
      return { ids: new Set(), deletedAt: new Map() }
    }

    /**
     * Add session ids to the in-memory tombstone store and drop their drafts.
     * @param tombstones - deletion tombstone store.
     * @param ids - deleted session ids.
     * @param when - deletion time in epoch milliseconds.
     * @returns whether the tombstone set changed.
     */
    function rememberDeletedIds(tombstones, ids, when = Date.now()) {
      let changed = false
      for (const id of ids) {
        if (typeof id !== 'string' || id === '') continue
        if (!tombstones.ids.has(id)) {
          tombstones.ids.add(id)
          tombstones.deletedAt.set(id, when)
          changed = true
        }
        removeConversationDraft(id)
      }
      return changed
    }

    /**
     * Forget one tombstone, e.g. when a new session recycled the id.
     * @param tombstones - deletion tombstone store.
     * @param id - session id.
     */
    function forgetDeletedId(tombstones, id) {
      tombstones.ids.delete(id)
      tombstones.deletedAt.delete(id)
    }

    /** Read the Host's tombstone set; failures leave cleanup to list events. */
    async function fetchTombstoneIds() {
      try {
        const response = await fetch(new URL(TOMBSTONES_ENDPOINT, window.location.href).toString(), {
          method: 'GET',
          headers: { 'x-session-deleter': '1' },
          credentials: 'same-origin',
          cache: 'no-store',
        })
        if (!response.ok) return null
        const payload = await response.json()
        if (payload === null || typeof payload !== 'object' || payload.ok !== true || !Array.isArray(payload.sessionIds)) {
          return null
        }
        return payload.sessionIds.filter((id) => typeof id === 'string' && id !== '')
      } catch {
        return null
      }
    }

    /**
     * Watch the session list for deleted sessions. A draft is removed when a
     * previously listed session disappears. Host tombstones hide rows that a
     * still-live Host Agent reintroduces after a page refresh.
     * @param ctx - Client plugin context.
     * @param tombstones - shared deletion tombstone store.
     * @returns a disposer that stops list and timer work.
     */
    function installRemovedSessionHandling(ctx, tombstones) {
      let disposed = false
      let seen = null
      let stopList = () => {}
      const attempted = new Set()

      const scan = () => {
        if (disposed) return
        let snapshot
        try {
          snapshot = ctx.sessions?.list?.getSnapshot?.()
        } catch {
          return
        }
        if (snapshot === undefined || snapshot === null || snapshot.phase !== 'ready') return
        const ids = Array.isArray(snapshot.ids) ? snapshot.ids : []
        const byId = snapshot.byId !== null && typeof snapshot.byId === 'object' ? snapshot.byId : {}
        const present = new Set([...ids, ...Object.keys(byId)])
        if (seen !== null) {
          for (const id of seen) {
            if (!present.has(id)) removeConversationDraft(id)
          }
        }
        seen = present
        for (const id of [...attempted]) {
          if (!present.has(id)) attempted.delete(id)
        }
        for (const id of [...tombstones.ids]) {
          if (disposed) return
          // Re-read the snapshot: handling one ghost row can synchronously
          // remove it and publish a new list, so the outer snapshot is stale.
          let current
          try {
            current = ctx.sessions?.list?.getSnapshot?.()
          } catch {
            continue
          }
          if (current === undefined || current === null || current.phase !== 'ready') continue
          const currentIds = Array.isArray(current.ids) ? current.ids : []
          const currentById = current.byId !== null && typeof current.byId === 'object' ? current.byId : {}
          const row = currentById[id]
          if (!currentIds.includes(id) && row === undefined) {
            attempted.delete(id)
            continue
          }
          // Subagent and side rows are not sidebar rows and may still belong
          // to an open parent view; leave those to the Host.
          if (row?.origin === 'subagent' || row?.origin === 'side') continue
          // A newly created session may recycle a preallocated id. Its
          // creation time is newer than the deletion, so it is not a ghost.
          const deletedAt = tombstones.deletedAt.get(id)
          if (deletedAt !== undefined && typeof row?.updatedAt === 'number' && row.updatedAt > deletedAt) {
            forgetDeletedId(tombstones, id)
            attempted.delete(id)
            continue
          }
          if (attempted.has(id)) continue
          attempted.add(id)
          removeConversationDraft(id)
          try {
            ctx.sessions?.handleSessionRemoved?.(id)
          } catch {
            // The periodic tombstone refresh retries after a transient failure.
          }
        }
      }

      const refresh = async () => {
        const ids = await fetchTombstoneIds()
        if (disposed || ids === null) return
        rememberDeletedIds(tombstones, ids)
        // A successful refresh is also the retry point for rows whose hide
        // attempt failed transiently.
        for (const id of tombstones.ids) attempted.delete(id)
        scan()
      }

      if (typeof ctx.sessions?.list?.subscribe === 'function') {
        stopList = ctx.sessions.list.subscribe(scan)
      }
      scan()
      void refresh()
      // The Host runs its startup sweep shortly after activation; refresh again
      // so its tombstones also reach a page loaded immediately. The late pass
      // covers a slow startup sweep or a large session store.
      const timers = [
        setTimeout(() => { void refresh() }, TOMBSTONE_REFRESH_MS),
        setTimeout(() => { void refresh() }, TOMBSTONE_LATE_REFRESH_MS),
      ]

      return {
        scan,
        dispose() {
          disposed = true
          for (const timer of timers) clearTimeout(timer)
          stopList()
        },
      }
    }

    function TrashIcon() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.3,
        strokeLinecap: 'round', strokeLinejoin: 'round',
      },
      h('path', { d: 'M2.75 4.25h10.5' }),
      h('path', { d: 'M6.25 4.25V2.9h3.5v1.35' }),
      h('path', { d: 'M4.25 4.25l.7 8.35a1 1 0 0 0 1 .9h4.1a1 1 0 0 0 1-.9l.7-8.35' }),
      h('path', { d: 'M6.9 6.9v4.1M9.1 6.9v4.1' }))
    }

    function CloseIcon() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round',
      },
      h('path', { d: 'M4 4l8 8M12 4l-8 8' }))
    }

    /** One dialog surface equivalent to the host primitive's markup. */
    function Modal({ title, closeLabel, description, onClose, footer, children }) {
      const dialogRef = useRef(null)
      const closeRef = useRef(onClose)
      closeRef.current = onClose

      useEffect(() => {
        const dialog = dialogRef.current
        const previous = document.activeElement
        const target = dialog?.querySelector('[data-modal-autofocus]')
          ?? dialog?.querySelector('button')
          ?? dialog
        if (target !== null && target !== undefined && typeof target.focus === 'function') target.focus()
        const onKeyDown = (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return
          event.preventDefault()
          closeRef.current()
        }
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('keydown', onKeyDown)
          if (previous !== null && previous !== undefined && typeof previous.focus === 'function') previous.focus()
        }
      }, [])

      return h('div', { className: S.overlay, role: 'presentation' },
        h('div', { className: S.mask, 'aria-hidden': 'true', onClick: onClose }),
        h('div', {
          ref: dialogRef,
          tabIndex: -1,
          className: S.dialog,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': title,
        },
          h('div', { className: S.content },
            h('div', { className: S.header },
              h('h2', { className: S.title }, title),
              h('button', {
                type: 'button',
                className: S.close,
                'aria-label': closeLabel,
                onClick: onClose,
              }, h(CloseIcon))),
            description === undefined ? null : h('p', { className: S.description }, description),
            children === undefined ? null : h('div', { className: S.body }, children)),
          footer === undefined ? null : h('div', { className: S.footer }, footer)))
    }

    /** The host's button geometry and variants, without the primitives package. */
    function Button({ variant, danger, disabled, autofocus, onClick, children }) {
      const classes = [S.button]
      if (variant === 'outline') classes.push(S.buttonOutline)
      if (danger === true) classes.push(S.buttonDanger)
      return h('button', {
        type: 'button',
        className: classes.join(' '),
        disabled,
        'data-modal-autofocus': autofocus === true ? '' : undefined,
        onClick,
      }, children)
    }

    /** The permanent-delete row in one session's "..." menu. */
    function DeleteSessionMenuItem({ sessionId, displayTitle, useMenuOpenState, requestSessionDelete, t }) {
      const [, setMenuOpen] = useMenuOpenState()
      return h('div', { className: S.itemWrap },
        h('div', { className: S.separator, role: 'separator' }),
        h('button', {
          type: 'button',
          role: 'menuitem',
          className: `${S.item} ${S.danger}`,
          onClick: () => {
            setMenuOpen(false)
            requestSessionDelete(sessionId, displayTitle)
          },
        },
          h('span', { className: S.itemIcon }, h(TrashIcon)),
          h('span', { className: S.itemLabel }, t('action.delete'))))
    }

    /** The `shell.overlay` entry; nothing while no deletion is requested. */
    function DeleteSessionDialog({ useDeleteRequest, useSessions, settleDeleteRequest, deleteStoredSession, markDeletedSession, leaveDeletedSession, t }) {
      const request = useDeleteRequest((pending) => pending)
      if (request === null) return null
      return h(DeleteSessionForm, {
        key: request.token,
        request,
        useSessions,
        settle: settleDeleteRequest,
        deleteStoredSession,
        markDeletedSession,
        leaveDeletedSession,
        t,
      })
    }

    /** One request's confirmation; in-flight and error state die with the dialog. */
    function DeleteSessionForm({ request, useSessions, settle, deleteStoredSession, markDeletedSession, leaveDeletedSession, t }) {
      const [deleting, setDeleting] = useState(false)
      const [error, setError] = useState(null)
      const title = request.title === undefined || request.title === '' ? t('untitled') : request.title
      // Captured when the confirmation is raised: deleting the conversation that
      // is open on screen must close that view instead of leaving a dead one.
      const isMainView = useSessions((state) => {
        const row = state.byId[request.sessionId]
        return row === undefined ? false : (row.retainedBy?.mainView ?? 0) > 0
      })

      const close = () => {
        if (deleting) return
        settle()
      }

      const confirm = () => {
        if (deleting) return
        setDeleting(true)
        setError(null)
        deleteStoredSession(request.sessionId).then((result) => {
          const deletedIds = Array.isArray(result?.deletedSessionIds) && result.deletedSessionIds.length > 0
            ? result.deletedSessionIds
            : [request.sessionId]
          // Leave a still-open view first so the removed mark never flashes on
          // screen, then drop the row (the Host's forwarded event does the same).
          if (isMainView) leaveDeletedSession()
          for (const id of deletedIds) markDeletedSession(id)
          setDeleting(false)
          settle()
        }).catch((reason) => {
          const removed = Array.isArray(reason?.deletedSessionIds) ? reason.deletedSessionIds : []
          for (const id of removed) markDeletedSession(id)
          setDeleting(false)
          setError(messageFor(reason, t))
        })
      }

      const footer = [
        h(Button, {
          key: 'cancel',
          variant: 'outline',
          disabled: deleting,
          autofocus: true,
          onClick: close,
        }, t('dialog.cancel')),
        h(Button, {
          key: 'confirm',
          variant: 'outline',
          danger: true,
          disabled: deleting,
          onClick: confirm,
        }, t('dialog.confirm')),
      ]

      const body = []
      if (deleting) body.push(h('div', { key: 'pending', className: S.status, role: 'status' }, t('dialog.pending')))
      if (error !== null) body.push(h('div', { key: 'error', className: S.error, role: 'alert' }, error))

      return h(Modal, {
        title: t('dialog.title'),
        closeLabel: t('dialog.close'),
        description: t('dialog.description', { title }),
        onClose: close,
        footer,
      }, body.length === 0 ? undefined : body)
    }

    /** Map a Host refusal to a localized line, falling back to its own message. */
    function messageFor(error, t) {
      const code = error !== null && typeof error === 'object' ? error.code : undefined
      const detail = error instanceof Error && error.message !== '' ? error.message : String(error)
      if (code === 'delete-failed') {
        const remaining = Array.isArray(error?.remainingSessionIds)
          ? error.remainingSessionIds.filter((id) => typeof id === 'string' && id !== '')
          : []
        const base = t('error.incomplete', { message: detail })
        return remaining.length > 0 ? `${base} ${t('error.remaining', { ids: remaining.join(', ') })}` : base
      }
      const known = code === undefined ? undefined : {
        'session-in-use': 'error.inUse',
        'session-not-found': 'error.notFound',
        'storage-unavailable': 'error.storage',
        'storage-error': 'error.storage',
        'activity-check-failed': 'error.storage',
        'invalid-session-id': 'error.invalid',
        'subagent-session': 'error.subagent',
        'delete-unsupported': 'error.unsupported',
        forbidden: 'error.forbidden',
        network: 'error.network',
      }[code]
      if (known !== undefined) return t(known)
      return t('error.unknown', { message: detail })
    }

    /** Post the one deletion request and normalize every failure to `{ code }`. */
    async function postDelete(sessionId) {
      let response
      try {
        response = await fetch(new URL(ENDPOINT, window.location.href).toString(), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-session-deleter': '1',
          },
          body: JSON.stringify({ sessionId }),
          credentials: 'same-origin',
          cache: 'no-store',
        })
      } catch (cause) {
        const error = new Error(cause instanceof Error ? cause.message : String(cause))
        error.code = 'network'
        throw error
      }

      let payload
      try {
        payload = await response.json()
      } catch {
        payload = undefined
      }
      if (response.ok && payload !== undefined && payload !== null && payload.ok === true) return payload

      const error = new Error(
        payload !== undefined && payload !== null && typeof payload.message === 'string'
          ? payload.message
          : `HTTP ${response.status}`,
      )
      error.code = payload !== undefined && payload !== null && typeof payload.code === 'string'
        ? payload.code
        : `http-${response.status}`
      for (const field of ['remainingSessionIds', 'deletedSessionIds', 'activity']) {
        if (payload !== undefined && payload !== null && field in payload) error[field] = payload[field]
      }
      throw error
    }

    return {
      inject: ['slots', 'locale', 'sessions'],
      apply(ctx) {
        const tombstones = createTombstones()
        const markDeletedSession = (sessionId) => {
          if (typeof sessionId !== 'string' || sessionId === '') return
          rememberDeletedIds(tombstones, [sessionId])
          // Belt and braces for this client: the Host also forwards
          // `api-session/removed`, which the session service would apply by
          // itself; calling the same entry point keeps the row disappearing
          // even if that frame is missed. It never re-reads the Host catalog,
          // so a still-live Agent cannot resurrect the row.
          try {
            ctx.sessions?.handleSessionRemoved?.(sessionId)
          } catch {
            // A different client release leaves the row to the Host event.
          }
        }

        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'session-deleter: dictionaries')

        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-session-deleter', '')
          style.textContent = STYLE
          document.head.appendChild(style)
          return () => { style.remove() }
        }, 'session-deleter: styles')

        ctx.effect(() => {
          const handling = installRemovedSessionHandling(ctx, tombstones)
          return () => { handling.dispose() }
        }, 'session-deleter: removed-session cleanup')

        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: 'session-deleter.delete',
          // After the shipped copy-id row (450), in its own separated group.
          order: 1000,
          locale: NS,
          inject: () => ({
            requestSessionDelete: (sessionId, displayTitle) => {
              deleteRequest.set({
                sessionId,
                title: typeof displayTitle === 'string' ? displayTitle : '',
                token: `${sessionId}:${Date.now()}:${Math.random()}`,
              })
            },
          }),
        }, DeleteSessionMenuItem))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'session-deleter.delete-dialog',
          locale: NS,
          inject: () => ({
            hooks: { deleteRequest },
            settleDeleteRequest: () => { deleteRequest.set(null) },
            deleteStoredSession: (sessionId) => postDelete(sessionId),
            markDeletedSession,
            leaveDeletedSession: () => {
              // The deleted conversation may still be the open one; opening a
              // fresh conversation releases its reference so no dead view (and
              // no live Agent writing into an unlinked log) stays behind.
              try {
                ctx.get('uiWorkspace')?.startSession?.()
              } catch {
                // Navigation is best-effort; the deletion already happened.
              }
            },
          }),
        }, DeleteSessionDialog))
      },
    }
  },
})
