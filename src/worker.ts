// Background worker for local.review-board:
// - Persists review states (plus a bounded display snapshot per session) in orca.storage (`storage:own`)
// - Reconciles live Orca sessions on agent/workspace events and light background polling
// - Updates the Orca status bar badge and optionally sends desktop notifications
// - Answers panel RPC requests for complete, reopen, open workspace, reply detail, and quick reply,
//   including cards whose chat window was already closed (actions run from the persisted snapshot)
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  ActionResult,
  BoardSettingsView,
  BoardSnapshot,
  LiveSession,
  WorkspaceScopeSetting
} from './protocol'
import { bareSessionId, createOrcaCliAdapter, normalizeWorktreeSelector, type OrcaCliAdapter } from './orcaCli'
import {
  archiveCard,
  buildCards,
  compactReply,
  isWorkspaceHidden,
  markCardDone,
  markCardWorking,
  markStoredCardDone,
  normalizeStore,
  parseHiddenWorkspaces,
  PRUNE_AFTER_MS,
  reconcileSessions,
  removeCardFromBoard,
  reopenCardToReview,
  setCardFollowed,
  reopenStoredCardToReview,
  STORAGE_SOFT_LIMIT_BYTES,
  storeSerializedByteLength,
  storedSessionFor,
  trimStoreForStorage,
  unarchiveCard,
  type PersistedReviewStore,
  type StoredSessionRecord
} from './state'

const STORE_KEY = 'review-store-v1'
const POLL_INTERVAL_MS = 15_000
const DEBOUNCE_MS = 400

let injectedAdapter: OrcaCliAdapter | null = null
let activeStop: (() => void) | null = null

/** Test/check hook: inject a mock Orca CLI adapter so tests and `plugin check` never spawn real CLI processes. */
export function __setCliAdapterForTests(adapter: OrcaCliAdapter | null): void {
  injectedAdapter = adapter
}

export default function activate(orca: OrcaWorkerApi): void {
  // Defensive cleanup in case Orca re-activates without calling deactivate().
  activeStop?.()
  activeStop = null

  const cli = injectedAdapter ?? createOrcaCliAdapter()
  const isTestAdapter = injectedAdapter !== null

  let liveSessions: LiveSession[] = []
  let focusedWorkspace: string | null = null
  let lastError: string | null = null
  let refreshedAt = 0
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let refreshInFlight = false
  let refreshPending = false
  let disposed = false

  // Serialize all read-modify-write mutations to storage.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  async function readSettings(): Promise<BoardSettingsView & { seedExistingDoneOnFirstRun: boolean }> {
    try {
      const all = await orca.settings.get()
      const scope: WorkspaceScopeSetting = all.workspaceScope === 'focused' ? 'focused' : 'all'
      // Missing/unparsable -> default 20; clamp to 0..200 (the manifest cannot declare min/max on a setting).
      const numericLimit = Number(all.recentCompletedLimit ?? 20)
      const limit = Number.isFinite(numericLimit) ? Math.floor(numericLimit) : 20
      return {
        workspaceScope: scope,
        recentCompletedLimit: Math.min(200, Math.max(0, limit)),
        showLastReply: all.showLastReply !== false,
        notifyOnReviewReady: all.notifyOnReviewReady === true,
        seedExistingDoneOnFirstRun: all.seedExistingDoneOnFirstRun !== false,
        hiddenWorkspaces: parseHiddenWorkspaces(all.hiddenWorkspaces)
      }
    } catch {
      return {
        workspaceScope: 'all',
        recentCompletedLimit: 20,
        showLastReply: true,
        notifyOnReviewReady: false,
        seedExistingDoneOnFirstRun: true,
        hiddenWorkspaces: []
      }
    }
  }

  /** Persist after trimming so a single `orca.storage.set` never exceeds the soft byte ceiling. */
  async function saveStore(store: PersistedReviewStore): Promise<PersistedReviewStore> {
    const trimmed = trimStoreForStorage(store)
    await orca.storage.set(STORE_KEY, trimmed as unknown as Record<string, never>)
    return trimmed
  }

  async function loadStore(): Promise<PersistedReviewStore> {
    const store = normalizeStore(await orca.storage.get(STORE_KEY))
    // An already-oversized store (written before the soft limit existed) must shrink before the next set.
    if (storeSerializedByteLength(store) > STORAGE_SOFT_LIMIT_BYTES) {
      orca.log(
        `review-store-v1 oversized (${storeSerializedByteLength(store)} bytes); trimming oldest done records before write-back`
      )
      return saveStore(store)
    }
    return store
  }

  let legacyBackfillAttempted = false

  /**
   * One-time, bounded backfill for records written by versions before 0.2.5 (no display snapshot).
   * A closed conversation cannot be looked up by session id, but a Bot's own chat list (`bot list` +
   * `bot chats --all`) still names every chat it ever had. Exact-id matches persist the display
   * fields, so those completed Bot chats render again. Matches that turn out to be a Bot's permanent
   * home chat are dropped instead, since home chats never belong on the board. Non-Bot legacy records
   * stay untouched and are pruned by the existing 7-day rule; they have no recoverable title/workspace
   * anywhere.
   */
  async function backfillLegacyCardSnapshots(
    store: PersistedReviewStore,
    now: number
  ): Promise<PersistedReviewStore> {
    if (legacyBackfillAttempted) return store
    const candidates = Object.values(store.records).filter(
      (rec) => !rec.snapshot && rec.bucket !== 'working' && now - rec.lastSeenAt <= PRUNE_AFTER_MS
    )
    legacyBackfillAttempted = true
    if (candidates.length === 0) return store
    try {
      const history = await cli.listBotChatHistory()
      const records: Record<string, StoredSessionRecord> = { ...store.records }
      let restored = 0
      let removedHome = 0
      for (const rec of candidates) {
        const hit = history.get(bareSessionId(rec.id))
        if (!hit) continue
        if (hit.home) {
          delete records[rec.id]
          removedHome += 1
          continue
        }
        const title = hit.title || hit.botName
        records[rec.id] = {
          ...rec,
          snapshot: {
            kind: 'chat',
            agent: hit.agent,
            worktreeId: '',
            workspace: hit.botName,
            repo: 'Bots',
            paneKey: '',
            title,
            replyPreview: compactReply(hit.lastSaid || hit.lastAsked),
            updatedAt: hit.lastActivityAt || rec.lastUpdatedAt || now,
            stateStartedAt: null,
            botName: hit.botName
          }
        }
        restored += 1
      }
      if (restored === 0 && removedHome === 0) {
        orca.log(
          `legacy card backfill: ${candidates.length} snapshot-less record(s), none belongs to a reachable Bot chat`
        )
        return store
      }
      const nextStore: PersistedReviewStore = { ...store, records }
      const saved = await saveStore(nextStore)
      const parts: string[] = []
      if (restored > 0) parts.push(`restored ${restored} closed Bot chat card(s) from bot history`)
      if (removedHome > 0) parts.push(`removed ${removedHome} legacy Bot home chat record(s)`)
      orca.log(`legacy card backfill: ${parts.join('; ')}`)
      return saved
    } catch (err) {
      orca.log(`legacy card backfill skipped: ${(err as Error).message}`)
      return store
    }
  }

  async function readFocusedWorkspace(): Promise<string | null> {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      return ctx?.displayName || null
    } catch {
      return null
    }
  }

  async function updateStatusBar(counts: { review: number; working: number }): Promise<void> {
    try {
      if (counts.review > 0) {
        const suffix = counts.working > 0 ? ` / 进行中 ${counts.working}` : ''
        await orca.host.call('statusBar.update', {
          id: 'review-badge',
          text: `待审查 ${counts.review}${suffix}`,
          icon: 'bell',
          tone: 'warning',
          tooltip: `有 ${counts.review} 条对话等待你审查，点击打开审查看板`,
          visible: true
        })
      } else if (counts.working > 0) {
        await orca.host.call('statusBar.update', {
          id: 'review-badge',
          text: `进行中 ${counts.working}`,
          icon: 'activity',
          tone: 'accent',
          tooltip: `有 ${counts.working} 条对话正在运行，点击打开审查看板`,
          visible: true
        })
      } else {
        await orca.host.call('statusBar.update', {
          id: 'review-badge',
          text: '审查看板',
          icon: 'check',
          tone: 'success',
          tooltip: '当前没有待审查对话，点击打开审查看板',
          visible: true
        })
      }
    } catch {
      // Ignore status bar update errors in headless or test environments.
    }
  }

  async function buildSnapshot(store: PersistedReviewStore): Promise<BoardSnapshot> {
    const fullSettings = await readSettings()
    const { cards, workspaces, counts } = buildCards(store, liveSessions, fullSettings.hiddenWorkspaces)
    return {
      cards,
      workspaces,
      focusedWorkspace,
      settings: {
        workspaceScope: fullSettings.workspaceScope,
        recentCompletedLimit: fullSettings.recentCompletedLimit,
        showLastReply: fullSettings.showLastReply,
        notifyOnReviewReady: fullSettings.notifyOnReviewReady,
        hiddenWorkspaces: fullSettings.hiddenWorkspaces
      },
      counts,
      refreshedAt,
      error: lastError
    }
  }

  /**
   * Best-effort sync of Orca's workspace-level status after a card is confirmed complete.
   * Only marks the worktree completed when no other review/working card shares it.
   */
  async function syncWorktreeCompletedAfterConfirm(
    store: PersistedReviewStore,
    completedId: string,
    worktreeId: string
  ): Promise<string | null> {
    const rawWorktreeId = (worktreeId || '').trim()
    if (!rawWorktreeId) {
      orca.log(`worktree status sync skipped for ${completedId}: no worktreeId`)
      return '未找到对应工作区'
    }
    const selector = normalizeWorktreeSelector(rawWorktreeId)
    if (!selector) {
      orca.log(`worktree status sync skipped for ${completedId}: invalid worktreeId`)
      return '工作区编号无效'
    }
    const { cards } = buildCards(store, liveSessions, [])
    const hasOtherPending = cards.some(
      (card) =>
        card.id !== completedId &&
        (card.bucket === 'review' || card.bucket === 'working') &&
        normalizeWorktreeSelector(card.worktreeId) === selector
    )
    if (hasOtherPending) {
      orca.log(`worktree status sync skipped for ${selector}: other review/working cards remain`)
      return null
    }
    try {
      const res = await cli.completeWorktree(rawWorktreeId)
      if (!res.ok) {
        const reason = res.error || '未知错误'
        orca.log(`worktree status sync failed for ${selector}: ${reason}`)
        return reason
      }
      orca.log(`worktree status synced to completed: ${selector}`)
      return null
    } catch (err) {
      const reason = (err as Error).message || '未知错误'
      orca.log(`worktree status sync failed for ${selector}: ${reason}`)
      return reason
    }
  }

  async function publish(store: PersistedReviewStore): Promise<BoardSnapshot> {
    const snapshot = await buildSnapshot(store)
    await updateStatusBar(snapshot.counts)
    orca.panels.post('board.changed', snapshot)
    return snapshot
  }

  async function refreshInternal(push = true): Promise<BoardSnapshot> {
    const fullSettings = await readSettings()
    focusedWorkspace = await readFocusedWorkspace()
    let fetchFailed = false
    try {
      liveSessions = await cli.listSessions()
      lastError = null
    } catch (err) {
      fetchFailed = true
      lastError = (err as Error).message || '读取 Orca 会话列表失败'
      orca.log(`listSessions failed: ${lastError}`)
    }

    const now = Date.now()
    let prevStore = await loadStore()
    prevStore = await backfillLegacyCardSnapshots(prevStore, now)
    if (fetchFailed) {
      // Do not reconcile or bump refreshedAt when CLI listing fails; a legacy snapshot backfill may
      // still have landed above, so the board can keep showing what was already persisted.
      const snapshot = await buildSnapshot(prevStore)
      if (push) orca.panels.post('board.changed', snapshot)
      return snapshot
    }

    const { store: reconciledStore, newlyInReview } = reconcileSessions(prevStore, liveSessions, {
      now,
      seedExistingDoneOnFirstRun: fullSettings.seedExistingDoneOnFirstRun
    })
    const nextStore: PersistedReviewStore = reconciledStore
    refreshedAt = now
    const savedStore = await saveStore(nextStore)

    if (fullSettings.notifyOnReviewReady && newlyInReview.length > 0) {
      const visibleNew = newlyInReview.filter(
        (s) => !s.isBotHomeChat && !isWorkspaceHidden(s.workspace, fullSettings.hiddenWorkspaces)
      )
      if (visibleNew.length === 1) {
        const one = visibleNew[0]
        void orca.host
          .call('notifications.show', {
            title: `待你审查：${one.title}`,
            body: `工作区「${one.workspace}」已回复，等待你确认。`
          })
          .catch(() => undefined)
      } else if (visibleNew.length > 1) {
        void orca.host
          .call('notifications.show', {
            title: `有 ${visibleNew.length} 条新回复待你审查`,
            body: visibleNew
              .slice(0, 3)
              .map((s) => s.title)
              .join('、')
          })
          .catch(() => undefined)
      }
    }

    const snapshot = await buildSnapshot(savedStore)
    await updateStatusBar(snapshot.counts)
    if (push) orca.panels.post('board.changed', snapshot)
    return snapshot
  }

  function enqueueCoalescedRefresh(): void {
    if (disposed) return
    if (refreshInFlight) {
      refreshPending = true
      return
    }
    refreshInFlight = true
    void serial(() => refreshInternal(true)).finally(() => {
      refreshInFlight = false
      if (refreshPending && !disposed) {
        refreshPending = false
        enqueueCoalescedRefresh()
      }
    })
  }

  function scheduleRefresh(): void {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      enqueueCoalescedRefresh()
    }, DEBOUNCE_MS)
  }

  orca.panels.handle('board.get', (input) =>
    serial(async () => {
      if (input?.refresh || refreshedAt === 0) {
        return refreshInternal(false)
      }
      focusedWorkspace = await readFocusedWorkspace()
      const store = await loadStore()
      const snapshot = await buildSnapshot(store)
      await updateStatusBar(snapshot.counts)
      return snapshot
    })
  )

  orca.panels.handle('card.complete', ({ id }): Promise<ActionResult> =>
    serial(async () => {
      if (refreshedAt === 0) await refreshInternal(false)
      const store = await loadStore()
      if (!store.records[id]) return { ok: false, message: '该对话不在看板中或已移出' }
      const session = liveSessions.find((s) => s.id === id)
      if (session) {
        if (session.rawState === 'blocked' || session.rawState === 'waiting') {
          return { ok: false, message: '该对话正在等你拍板处理，请先点「去查看」回复或放行' }
        }
        const worktreeId =
          (session.worktreeId || '').trim() || store.records[id]?.snapshot?.worktreeId || ''
        const nextStore = await saveStore(markCardDone(store, session, Date.now()))
        const syncError = await syncWorktreeCompletedAfterConfirm(nextStore, id, worktreeId)
        const snapshot = await publish(nextStore)
        return {
          ok: true,
          message: syncError ? `已确认完成（Orca 原生状态同步失败：${syncError}）` : '已确认完成',
          snapshot
        }
      }
      const record = store.records[id]
      if (!record || record.bucket === 'working') return { ok: false, message: '该对话已关闭或不存在' }
      if (record.lastRawState === 'blocked' || record.lastRawState === 'waiting') {
        return { ok: false, message: '该对话正在等你拍板处理，请先点「去查看」回复或放行' }
      }
      const worktreeId = (record.snapshot?.worktreeId || '').trim()
      const nextStore = await saveStore(markStoredCardDone(store, id, Date.now()))
      const syncError = await syncWorktreeCompletedAfterConfirm(nextStore, id, worktreeId)
      const snapshot = await publish(nextStore)
      return {
        ok: true,
        message: syncError ? `已确认完成（Orca 原生状态同步失败：${syncError}）` : '已确认完成',
        snapshot
      }
    })
  )

  orca.panels.handle('card.reopen', ({ id }): Promise<ActionResult> =>
    serial(async () => {
      if (refreshedAt === 0) await refreshInternal(false)
      const store = await loadStore()
      if (!store.records[id]) return { ok: false, message: '该对话不在看板中或已移出' }
      const session = liveSessions.find((s) => s.id === id)
      if (session) {
        const nextStore = await saveStore(reopenCardToReview(store, session, Date.now()))
        const snapshot = await publish(nextStore)
        return { ok: true, message: '已移回待我审查', snapshot }
      }
      if (!store.records[id] || store.records[id].bucket === 'working') {
        return { ok: false, message: '该对话已关闭或不存在' }
      }
      const nextStore = await saveStore(reopenStoredCardToReview(store, id, Date.now()))
      const snapshot = await publish(nextStore)
      return { ok: true, message: '已移回待我审查', snapshot }
    })
  )

  orca.panels.handle('card.archive', ({ id }): Promise<ActionResult> =>
    serial(async () => {
      if (refreshedAt === 0) await refreshInternal(false)
      const store = await loadStore()
      const session = liveSessions.find((s) => s.id === id)
      if (!session && !store.records[id]) return { ok: false, message: '该对话已关闭或不存在' }
      if (!store.records[id]) return { ok: false, message: '该对话不在看板中或已移出' }
      const nextStore = await saveStore(archiveCard(store, session ?? id, Date.now()))
      const snapshot = await publish(nextStore)
      return { ok: true, message: '已彻底关闭', snapshot }
    })
  )

  orca.panels.handle('card.unarchive', ({ id }): Promise<ActionResult> =>
    serial(async () => {
      if (refreshedAt === 0) await refreshInternal(false)
      const store = await loadStore()
      if (!store.records[id]) return { ok: false, message: '该对话已关闭或不存在' }
      const nextStore = await saveStore(unarchiveCard(store, id, Date.now()))
      const snapshot = await publish(nextStore)
      return { ok: true, message: '已恢复到最近完成', snapshot }
    })
  )

  orca.panels.handle('card.remove', ({ id }): Promise<ActionResult> =>
    serial(async () => {
      if (refreshedAt === 0) await refreshInternal(false)
      const store = await loadStore()
      if (!store.records[id]) return { ok: false, message: '该对话不在看板中或已移出' }
      const nextStore = await saveStore(removeCardFromBoard(store, id, Date.now()))
      const snapshot = await publish(nextStore)
      return {
        ok: true,
        message: '已移出看板',
        snapshot
      }
    })
  )

  orca.panels.handle('card.follow', ({ id, followed }): Promise<ActionResult> =>
    serial(async () => {
      if (refreshedAt === 0) await refreshInternal(false)
      const store = await loadStore()
      const session = liveSessions.find((s) => s.id === id)
      const record = store.records[id]
      if (!record && !session) return { ok: false, message: '该对话已关闭或不存在' }
      if (record && record.bucket !== 'working') {
        return { ok: false, message: '仅进行中的对话可设置「后续关注」' }
      }
      const nextStore = await saveStore(setCardFollowed(store, id, followed === true, session, Date.now()))
      const snapshot = await publish(nextStore)
      return {
        ok: true,
        message: followed === true ? '已设为「后续关注」，跑完后将进入「待我审查」' : '已取消「后续关注」，跑完后不会进入「待我审查」',
        snapshot
      }
    })
  )

  // Keep `card.open` outside `serial()` so slow UI tab focus never blocks complete/reply/refresh actions.
  orca.panels.handle('card.open', async ({ id }): Promise<ActionResult> => {
    if (refreshedAt === 0) await serial(() => refreshInternal(false))
    const live = liveSessions.find((s) => s.id === id)
    // Closed chat windows keep their card (最近完成) but disappear from `listSessions`; rebuild the
    // identity/placement it left behind so the same Bot-chat / workspace / native-tab paths still run.
    const session = live ?? storedSessionFor(await loadStore(), id)
    if (!session) return { ok: false, message: '该对话已关闭或不存在' }
    // Never auto-complete on open: card stays in Review until user replies or confirms done.
    if (session.botName) {
      const botFocused = await cli.focusBotChat(session.botName, session.id)
      if (botFocused.ok) {
        return { ok: true }
      }
      orca.log(`focusBotChat fallback (${session.botName}/${session.id}): ${botFocused.error || 'failed'}`)
    }
    if (session.kind === 'terminal') {
      const focused = await cli.focusSession(session)
      if (focused.ok) return focused
    }
    let openedWorkspace = false
    try {
      const listed = await orca.host.call('workspace.list')
      const target =
        listed.workspaces.find((w) => w.id === session.worktreeId || w.id === `folder:${session.worktreeId}`) ??
        listed.workspaces.find(
          (w) => w.name === session.workspace && Boolean(session.repo) && w.project === session.repo
        ) ??
        listed.workspaces.find((w) => w.name === session.workspace)
      if (target) {
        await orca.host.call('workspace.open', { workspaceId: target.id })
        openedWorkspace = true
      }
    } catch (err) {
      orca.log(`workspace.open failed: ${(err as Error).message}`)
    }

    if (session.kind === 'chat') {
      const candidateTitles = [session.title, session.activityTitle].filter(
        (t, i, arr): t is string => Boolean(t && t.trim()) && arr.indexOf(t) === i
      )
      for (let i = 0; i < candidateTitles.length; i += 1) {
        const candidate = candidateTitles[i]
        // Give Orca's renderer a brief settle delay after switching workspaces so the new tab bar mounts before snapshot.
        const tabFocus = await cli.focusNativeChatTab(
          candidate,
          openedWorkspace && i === 0 ? { initialDelayMs: 180 } : undefined
        )
        if (tabFocus.ok) {
          return { ok: true }
        }
        orca.log(`focusNativeChatTab fallback (${candidate}): ${tabFocus.error || 'not found'}`)
      }
    }

    if (openedWorkspace) {
      return {
        ok: true,
        message: live
          ? `已切到工作区「${session.workspace}」，点击「${session.title}」即可继续`
          : `已切到工作区「${session.workspace}」；该对话窗口已关闭，无法自动定位原标签，请在 Orca 中重新打开「${session.title}」`
      }
    }
    const focused = await cli.focusSession(session)
    if (!live && focused.ok && focused.message) {
      // `focusSession` only reached the workspace: report the closed window instead of implying it opened.
      return {
        ok: true,
        message: `已定位到工作区「${session.workspace}」；该对话窗口已关闭，请在 Orca 中重新打开「${session.title}」`
      }
    }
    return focused
  })

  orca.panels.handle('card.reply', ({ id, text }): Promise<ActionResult> =>
    serial(async () => {
      if (refreshedAt === 0) await refreshInternal(false)
      const original = liveSessions.find((s) => s.id === id)
      const existingStore = await loadStore()
      if (!existingStore.records[id]) return { ok: false, message: '该对话不在看板中或已移出' }
      if (!original) {
        const known = existingStore.records[id]
        return {
          ok: false,
          message: known
            ? '该对话窗口已关闭，无法直接回复；请点「去查看」重新打开后再回复'
            : '该对话已关闭或不存在'
        }
      }
      const sent = await cli.sendReply(original, text)
      if (!sent.ok) return sent
      const now = Date.now()
      // Pass ORIGINAL session to markCardWorking so pre-reply updatedAt and replyHash are preserved.
      const nextStore = markCardWorking(existingStore, original, now)
      liveSessions = liveSessions.map((s) =>
        s.id === id
          ? {
              ...s,
              rawState: 'working',
              updatedAt: now,
              stateStartedAt: now,
              prompt: text.trim(),
              promptMailType: undefined,
              isAgentLaunchedDelegation: undefined,
              delegatedLaunchTargetSessionId: undefined,
              delegatedReviewerName: undefined
            }
          : s
      )
      const savedStore = await saveStore(nextStore)
      const snapshot = await publish(savedStore)
      return { ok: true, message: sent.message, snapshot }
    })
  )

  orca.panels.handle('card.detail', async ({ id }) => {
    return cli.readLatestReply(id)
  })

  orca.commands.register('refresh', async () => {
    const snap = await serial(() => refreshInternal(true))
    return `待审查 ${snap.counts.review}，进行中 ${snap.counts.working}`
  })

  const subAgent = orca.events.on('agent.status.changed', () => {
    scheduleRefresh()
  })

  const subWs = orca.events.on('workspace.changed', (ev) => {
    focusedWorkspace = ev.context?.displayName || null
    // Publish immediately so "跟随当前工作区" updates without waiting for CLI refresh.
    if (refreshedAt > 0) {
      void serial(async () => publish(await loadStore()))
    }
    scheduleRefresh()
  })

  const subSettings = orca.settings.onDidChange(() => {
    void serial(async () => publish(await loadStore()))
  })

  if (!isTestAdapter) {
    enqueueCoalescedRefresh()
    pollTimer = setInterval(() => {
      enqueueCoalescedRefresh()
    }, POLL_INTERVAL_MS)
  }

  activeStop = () => {
    disposed = true
    if (debounceTimer) clearTimeout(debounceTimer)
    if (pollTimer) clearInterval(pollTimer)
    subAgent.dispose()
    subWs.dispose()
    subSettings.dispose()
  }
}

export function deactivate(): void {
  activeStop?.()
  activeStop = null
}
