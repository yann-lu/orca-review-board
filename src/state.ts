// Pure state machine for the three-state review board:
// working (进行中, including coordinators still waiting on live child workers/subagents)
// -> review (待我审查, persistent intermediate state only after ALL background work finishes)
// -> done (已完成, explicit manual sign-off).
//
// Every record also keeps a bounded display snapshot (title, workspace, reply preview, ...) so a card
// still renders after Orca stops listing the session (chat window closed / workspace gone). The full
// conversation transcript is never stored: only the fields the card itself draws.
import type { LiveSession, RawAgentState, ReviewBucket, ReviewCard, WorkspaceOption } from './protocol'

/** Fields a card needs that only a live session can supply; persisted so the card survives the session. */
export interface SessionDisplaySnapshot {
  kind: LiveSession['kind']
  agent: string
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  title: string
  /** `compactReply` of the last assistant message (bounded), never the full transcript. */
  replyPreview: string
  updatedAt: number
  stateStartedAt: number | null
  botName?: string
  activityTitle?: string
  isBotHomeChat?: boolean
}

export interface StoredSessionRecord {
  id: string
  bucket: ReviewBucket
  /** Display snapshot refreshed on every reconcile; absent on records written by versions before 0.2.5. */
  snapshot?: SessionDisplaySnapshot
  lastRawState: RawAgentState
  lastUpdatedAt: number
  lastReplyHash: string
  reviewSinceAt: number | null
  completedAt: number | null
  completedTurnAt: number | null
  completedReplyHash: string | null
  pendingReplyAt?: number | null
  pendingBaseUpdatedAt?: number | null
  pendingBaseReplyHash?: string | null
  /** Tracks a coordinator that emitted an interim progress update while child workers were still running. */
  waitingForChildren?: boolean
  waitingChildrenBaseUpdatedAt?: number | null
  waitingChildrenBaseReplyHash?: string | null
  childrenClearedAt?: number | null
  /** Tracks latest observed prompt hash, direct human turn start time, and whether an unanswered human turn is open. */
  lastPromptHash?: string | null
  lastHumanPromptAt?: number | null
  pendingHumanTurn?: boolean
  /** Prompt hash recognized as an agent-launched delegation (survives restarts/transcript scrolling until prompt changes). */
  agentDelegatedPromptHash?: string | null
  manualReopenAt?: number | null
  /** Epoch ms when the user permanently closed (archived) this completed card; cleared on any return to review. */
  archivedAt?: number | null
  /**
   * True when the user clicked「后续关注」on a working card (persisted across polls, restarts, child
   * tasks, and state flapping). Legacy records written before 0.2.15 omitted this field and are
   * treated as followed so already-tracked conversations keep working across the upgrade.
   */
  followed?: boolean
  lastSeenAt: number
}

export interface PersistedReviewStore {
  version: 1
  bootstrapped: boolean
  /** One-time migration flag to clear legacy pre-v2 misclassified `pendingHumanTurn` on active delegated handoffs. */
  delegationMigrationV3?: boolean
  records: Record<string, StoredSessionRecord>
}

/** Offline records are kept this long after their session was last listed, then pruned (existing policy). */
export const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000
/**
 * Soft ceiling for a single `orca.storage.set` payload (hard limit is 262144 bytes).
 * Leave headroom so a concurrent poll cannot race past the hard limit.
 */
export const STORAGE_SOFT_LIMIT_BYTES = 240_000
const QUICK_REPLY_GRACE_MS = 20_000
const CHILD_HANDOFF_GRACE_MS = 45_000
const COLD_AGENT_REPLY_WINDOW_MS = 3 * 60 * 1000
const STALE_DISCOVERY_MS = 10 * 60 * 1000
const TIMESTAMP_JITTER_MS = 5_000

export function emptyStore(): PersistedReviewStore {
  return { version: 1, bootstrapped: false, delegationMigrationV3: true, records: {} }
}

/** UTF-8 byte length of the JSON that would be written to `orca.storage`. */
export function storeSerializedByteLength(store: PersistedReviewStore): number {
  return new TextEncoder().encode(JSON.stringify(store)).length
}

/**
 * Drops oldest `done` records until the serialized store is under `maxBytes`.
 * Eviction order: non-archived done → archived done → any remaining done.
 * Never removes `review` or `working` records to free space.
 */
export function trimStoreForStorage(
  storeInput: PersistedReviewStore,
  maxBytes = STORAGE_SOFT_LIMIT_BYTES
): PersistedReviewStore {
  const store = normalizeStore(storeInput)
  if (storeSerializedByteLength(store) <= maxBytes) return store

  const records: Record<string, StoredSessionRecord> = { ...store.records }
  const build = (): PersistedReviewStore => ({ ...store, records })

  const dropOldestMatching = (predicate: (rec: StoredSessionRecord) => boolean): boolean => {
    let oldest: StoredSessionRecord | null = null
    for (const rec of Object.values(records)) {
      if (!predicate(rec)) continue
      if (
        !oldest ||
        rec.lastSeenAt < oldest.lastSeenAt ||
        (rec.lastSeenAt === oldest.lastSeenAt && rec.id < oldest.id)
      ) {
        oldest = rec
      }
    }
    if (!oldest) return false
    delete records[oldest.id]
    return true
  }

  // Prefer dropping completed cards the user has not archived.
  while (storeSerializedByteLength(build()) > maxBytes) {
    if (!dropOldestMatching((r) => r.bucket === 'done' && !r.archivedAt)) break
  }
  // Then drop archived completed cards (already hidden from「最近完成」).
  while (storeSerializedByteLength(build()) > maxBytes) {
    if (!dropOldestMatching((r) => r.bucket === 'done' && Boolean(r.archivedAt))) break
  }
  // Last resort: any remaining done (covers edge cases / partial archivedAt shapes).
  while (storeSerializedByteLength(build()) > maxBytes) {
    if (!dropOldestMatching((r) => r.bucket === 'done')) break
  }
  // All done records are gone but the store is still oversized. Never drop working/review records:
  // `working` snapshots are never drawn offline (the live session supplies display fields), so strip
  // them to reclaim space while keeping the records themselves and their「后续关注」flags.
  if (storeSerializedByteLength(build()) > maxBytes) {
    for (const rec of Object.values(records)) {
      if (rec.bucket !== 'working' || !rec.snapshot) continue
      const { snapshot: _dropped, ...rest } = rec
      records[rec.id] = rest
      if (storeSerializedByteLength(build()) <= maxBytes) break
    }
  }

  return build()
}

/** Builds the bounded display snapshot a card needs from a live session (never the full transcript). */
export function snapshotFromSession(s: LiveSession): SessionDisplaySnapshot {
  const snapshot: SessionDisplaySnapshot = {
    kind: s.kind,
    agent: s.agent,
    worktreeId: s.worktreeId,
    workspace: s.workspace,
    repo: s.repo,
    paneKey: s.paneKey,
    title: s.title,
    replyPreview: compactReply(s.lastAssistantMessage),
    updatedAt: s.updatedAt,
    stateStartedAt: s.stateStartedAt && s.stateStartedAt > 0 ? s.stateStartedAt : null
  }
  if (s.botName) snapshot.botName = s.botName
  if (s.activityTitle) snapshot.activityTitle = s.activityTitle
  if (s.isBotHomeChat) snapshot.isBotHomeChat = true
  return snapshot
}

/**
 * Validates a persisted snapshot (old stores and hand-edited storage can hold anything).
 * Returns null when the record could not produce a readable card at all.
 */
function readSnapshot(raw: unknown): SessionDisplaySnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const text = (v: unknown): string => (typeof v === 'string' ? v : '')
  const time = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const workspace = text(r.workspace)
  const title = text(r.title)
  if (!workspace && !title) return null
  const snapshot: SessionDisplaySnapshot = {
    kind: r.kind === 'terminal' ? 'terminal' : 'chat',
    agent: text(r.agent),
    worktreeId: text(r.worktreeId),
    workspace,
    repo: text(r.repo),
    paneKey: text(r.paneKey),
    title,
    replyPreview: text(r.replyPreview),
    updatedAt: time(r.updatedAt),
    stateStartedAt: time(r.stateStartedAt) > 0 ? time(r.stateStartedAt) : null
  }
  if (text(r.botName)) snapshot.botName = text(r.botName)
  if (text(r.activityTitle)) snapshot.activityTitle = text(r.activityTitle)
  if (r.isBotHomeChat === true) snapshot.isBotHomeChat = true
  return snapshot
}

/**
 * Repairs one persisted record just enough to keep every later read total: a malformed entry is
 * dropped instead of crashing reconcile, and a malformed snapshot is dropped instead of
 * pretending a card can be drawn from it.
 */
function normalizeRecord(key: string, raw: unknown): StoredSessionRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const { snapshot: rawSnapshot, followed: rawFollowed, ...rest } = raw as Record<string, unknown>
  // The store is keyed by session id; the key stays authoritative if a hand-edited record disagrees.
  const id = key || (typeof rest.id === 'string' ? rest.id.trim() : '')
  if (!id) return null
  const bucket: ReviewBucket =
    rest.bucket === 'review' || rest.bucket === 'working' || rest.bucket === 'done' ? rest.bucket : 'done'
  const lastSeenAt = typeof rest.lastSeenAt === 'number' && Number.isFinite(rest.lastSeenAt) ? rest.lastSeenAt : 0
  const snapshot = readSnapshot(rawSnapshot)
  return {
    ...(rest as unknown as StoredSessionRecord),
    id,
    bucket,
    lastSeenAt,
    ...(typeof rawFollowed === 'boolean' ? { followed: rawFollowed } : {}),
    ...(snapshot ? { snapshot } : {})
  }
}

/**
 * Session-shaped view of a persisted record, so card actions that only need identity/placement
 * (open workspace, focus chat tab) keep working after Orca stops listing the session.
 * Returns null for `working` records (a session that vanished mid-run must not look live) and for
 * records written before display snapshots existed (their title/workspace was never stored).
 */
export function storedSessionFor(store: PersistedReviewStore, sessionId: string): LiveSession | null {
  const rec = store.records[sessionId]
  if (!rec || rec.bucket === 'working') return null
  const snap = readSnapshot(rec.snapshot)
  if (!snap) return null
  return {
    id: rec.id,
    kind: snap.kind,
    agent: snap.agent,
    rawState: 'done',
    worktreeId: snap.worktreeId,
    workspace: snap.workspace || '未分组工作区',
    repo: snap.repo,
    paneKey: snap.paneKey,
    title: snap.title || snap.workspace || '未命名对话',
    lastAssistantMessage: '',
    updatedAt: snap.updatedAt,
    ...(snap.botName ? { botName: snap.botName } : {}),
    ...(snap.activityTitle ? { activityTitle: snap.activityTitle } : {}),
    ...(snap.isBotHomeChat ? { isBotHomeChat: true } : {})
  }
}

export function normalizeStore(raw: unknown): PersistedReviewStore {
  if (!raw || typeof raw !== 'object') return emptyStore()
  const v = raw as Partial<PersistedReviewStore>
  if (v.version !== 1 || !v.records || typeof v.records !== 'object') return emptyStore()
  const records: Record<string, StoredSessionRecord> = {}
  for (const [id, rec] of Object.entries(v.records as Record<string, unknown>)) {
    const normalized = normalizeRecord(id, rec)
    if (normalized) records[id] = normalized
  }
  return {
    version: 1,
    bootstrapped: Boolean(v.bootstrapped),
    ...(v.delegationMigrationV3 ? { delegationMigrationV3: true } : {}),
    records
  }
}

/** Legacy records (pre-0.2.15, no `followed` field) were explicitly tracked, so default them to followed. */
export function isFollowedRecord(record: Pick<StoredSessionRecord, 'followed'> | undefined): boolean {
  return record ? record.followed !== false : false
}

/** Deterministic lightweight hash to detect a new assistant reply even if timestamps match or are absent. */
export function hashText(text: string): string {
  const input = (text || '').trim()
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `${input.length}:${(h >>> 0).toString(36)}`
}

export function compactReply(text: string, maxLen = 140): string {
  const cleaned = (text || '')
    .replace(/```[\s\S]*?```/g, ' [代码段] ')
    .replace(/```[\s\S]*$/g, ' [代码段] ')
    // Linear-time markdown link stripping (angle-bracket paths, nested parens, and truncated unclosed links).
    .replace(/\[([^\]]+)\]\(<[^>\n]+>\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\n]*$/g, '$1')
    // Strip any stray raw file:// URIs or angle-bracket file paths.
    .replace(/file:\/\/\/\S+/gi, '')
    .replace(/<[^>]*\/[^>]*>/g, '')
    .replace(/[#>*_`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).trimEnd()}...` : cleaned
}

export function parseHiddenWorkspaces(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  return raw
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function isWorkspaceHidden(workspaceName: string, hiddenWorkspaces: readonly string[]): boolean {
  const target = workspaceName.trim().toLowerCase()
  if (!target) return false
  return hiddenWorkspaces.some((w) => w.trim().toLowerCase() === target)
}

function hasReplyTextChanged(
  session: LiveSession,
  replyHash: string,
  baseReplyHash: string | null | undefined
): boolean {
  return (
    baseReplyHash !== null &&
    baseReplyHash !== undefined &&
    replyHash !== baseReplyHash &&
    session.lastAssistantMessage.trim() !== ''
  )
}

function hasNewerReply(
  session: LiveSession,
  replyHash: string,
  baseUpdatedAt: number | null | undefined,
  baseReplyHash: string | null | undefined,
  promptChanged = false
): boolean {
  if (session.lastAssistantMessage.trim() === '') return false
  if (hasReplyTextChanged(session, replyHash, baseReplyHash)) return true
  // Guard against 1-ms timestamp jitter when Orca reopens a sleeping historical session with identical reply text:
  // only resurrect on timestamp alone if time advanced meaningfully (>5s) AND the prompt changed (or no base hash exists).
  const timeAdvancedSignificantly =
    baseUpdatedAt !== null &&
    baseUpdatedAt !== undefined &&
    baseUpdatedAt > 0 &&
    session.updatedAt > 0 &&
    session.updatedAt - baseUpdatedAt > TIMESTAMP_JITTER_MS
  if (!timeAdvancedSignificantly) return false
  return promptChanged || !baseReplyHash
}

export interface ReconcileOptions {
  now: number
  /** Kept for backwards compatibility with persisted settings; new conversations need「后续关注」. */
  seedExistingDoneOnFirstRun?: boolean
}

export interface ReconcileResult {
  store: PersistedReviewStore
  newlyInReview: LiveSession[]
}

function clearPendingFields(): Pick<
  StoredSessionRecord,
  | 'pendingReplyAt'
  | 'pendingBaseUpdatedAt'
  | 'pendingBaseReplyHash'
  | 'waitingForChildren'
  | 'waitingChildrenBaseUpdatedAt'
  | 'waitingChildrenBaseReplyHash'
  | 'childrenClearedAt'
  | 'archivedAt'
> {
  return {
    pendingReplyAt: null,
    pendingBaseUpdatedAt: null,
    pendingBaseReplyHash: null,
    waitingForChildren: false,
    waitingChildrenBaseUpdatedAt: null,
    waitingChildrenBaseReplyHash: null,
    childrenClearedAt: null,
    // Every path that re-enters review/working or lands a brand-new completion also drops any archive marker.
    archivedAt: null
  }
}

function computeHumanTurnTracking(
  s: LiveSession,
  old: StoredSessionRecord | undefined,
  now: number,
  runLegacyDelegationMigration = false
): {
  promptHash: string | null
  humanPromptAt: number | null
  pendingHumanTurn: boolean
  agentDelegatedPromptHash: string | null
  manualReopenAt: number | null
  promptChanged: boolean
} {
  const promptText = (s.prompt || '').trim()
  const promptHash = promptText ? hashText(promptText) : (old?.lastPromptHash ?? null)
  const promptChanged = Boolean(old?.lastPromptHash && promptHash && old.lastPromptHash !== promptHash)
  const isMailPrompt = Boolean(s.promptMailType)
  const isWorkerPrompt = Boolean(s.isDispatchedWorkerPrompt)
  const persistedDelegatedPrompt = Boolean(
    !promptChanged && old?.agentDelegatedPromptHash && promptHash && old.agentDelegatedPromptHash === promptHash
  )
  const isAgentDelegatedPrompt = Boolean(s.isAgentLaunchedDelegation) || persistedDelegatedPrompt
  let humanPromptAt = old?.lastHumanPromptAt ?? null
  // Only carry `pendingHumanTurn` when a real human prompt/reopen was recorded (`humanPromptAt !== null`),
  // so an agent-reviewed worker that previously slipped into `review` can be cleanly evicted on reload.
  let pendingHumanTurn = Boolean(old?.pendingHumanTurn && humanPromptAt !== null)
  const manualReopenAt = old?.manualReopenAt ?? null

  if (isAgentDelegatedPrompt && !promptChanged && !manualReopenAt) {
    // Clean up legacy misclassified `pendingHumanTurn` on an agent-launched delegation session (same prompt hash).
    pendingHumanTurn = false
    humanPromptAt = null
  }

  // One-time upgrade migration: clear pre-v2 stale `pendingHumanTurn` on a non-Bot session that was launched via
  // `agent launch` before launch-prompt detection existed and is now actively running a Bot/coordinator `handoff`
  // (having already reported back to its upstream Bot/coordinator with no manual reopen).
  if (
    runLegacyDelegationMigration &&
    pendingHumanTurn &&
    !manualReopenAt &&
    !s.botName &&
    (s.rawState === 'working' || (s.activeChildCount ?? 0) > 0) &&
    (s.promptMailType || '').toLowerCase() === 'handoff' &&
    (s.lastOutgoingAgentReplyAt ?? 0) >= (humanPromptAt ?? 0)
  ) {
    pendingHumanTurn = false
    humanPromptAt = null
  }

  if (promptText && !isMailPrompt && !isWorkerPrompt && !isAgentDelegatedPrompt) {
    const repeatFastTurn =
      Boolean(old) &&
      old!.lastRawState === 'done' &&
      s.rawState === 'done' &&
      s.updatedAt - (old?.lastUpdatedAt ?? 0) > TIMESTAMP_JITTER_MS &&
      s.lastAssistantMessage.trim() !== ''
    if (s.rawState === 'working') {
      const started = s.stateStartedAt && s.stateStartedAt > 0 ? s.stateStartedAt : now
      if (humanPromptAt === null || started > humanPromptAt || promptChanged) {
        humanPromptAt = started
      }
      pendingHumanTurn = true
    } else if (promptChanged || repeatFastTurn) {
      const turnTs = s.updatedAt > 0 ? s.updatedAt : now
      if (humanPromptAt === null || turnTs > humanPromptAt) {
        humanPromptAt = turnTs
      }
      pendingHumanTurn = true
    }
  }
  return {
    promptHash,
    humanPromptAt,
    pendingHumanTurn,
    agentDelegatedPromptHash: isAgentDelegatedPrompt ? promptHash : null,
    manualReopenAt,
    promptChanged
  }
}

/**
 * Determines whether a finished (`done`) turn is owned by another live Bot/coordinator
 * (so the Bot/coordinator reviews it rather than pushing a duplicate card to the user's review queue).
 */
export function isAgentReviewedTurn(
  s: LiveSession,
  lastHumanPromptAt: number | null,
  pendingHumanTurn = false,
  manualReopenAt: number | null = null,
  persistedAgentDelegatedPrompt = false
): boolean {
  const outReplyAt = s.lastOutgoingAgentReplyAt ?? 0
  const inDelegAt = s.lastIncomingDelegationAt ?? 0
  const humanAt = lastHumanPromptAt ?? 0

  // 0a. Manual reopen always wins until a newer reply/update supersedes it.
  if (manualReopenAt && manualReopenAt >= Math.max(s.updatedAt, outReplyAt, inDelegAt)) {
    return false
  }

  // Did this session send an outgoing status/worker_done/answer/merge_ready report for THIS turn?
  // Strict `outReplyAt >= humanAt` (no backward slack) so a quick human follow-up right after a report is never swallowed.
  const sentReplyThisTurn =
    outReplyAt > 0 &&
    (humanAt > 0
      ? outReplyAt >= humanAt
      : s.updatedAt > 0
        ? s.updatedAt >= outReplyAt - 5_000 && s.updatedAt - outReplyAt <= COLD_AGENT_REPLY_WINDOW_MS
        : false)

  // 0b. Direct human turn vs agent-launched session reporting back to Bot/coordinator:
  // - If an upstream delegation interleaved AFTER the human started typing (`inDelegAt > humanAt`),
  //   NEVER swallow the user's unanswered direct question (even if the agent replied to the injected mail).
  // - Otherwise, if a non-Bot session that started with a plain non-mail prompt (e.g. `agent launch` by a coordinator Bot)
  //   explicitly sent an upward status/worker_done/answer/merge_ready report during THIS turn,
  //   route review to the upstream recipient instead of trapping it in the human review queue.
  const hasInterleavedDelegation = humanAt > 0 && inDelegAt > humanAt
  if (pendingHumanTurn && humanAt > 0) {
    if (!s.botName && sentReplyThisTurn && !hasInterleavedDelegation) {
      return true
    }
    return false
  }

  // 1. Direct orchestrated child worker, supervised worker registered in `worker-list`,
  //    agent-launched delegated turn, or permanent worker signatures surviving restarts/inbox eviction.
  if (
    s.hasLiveParent ||
    s.isSupervisedWorker ||
    s.isAgentLaunchedDelegation ||
    persistedAgentDelegatedPrompt ||
    s.promptMailFromRunId ||
    s.isDispatchedWorkerPrompt
  ) {
    return true
  }

  // 2. Bots (e.g. a home coordinator Bot) are top-level human review surfaces unless they explicitly replied to ANOTHER Bot.
  if (s.botName) {
    return Boolean(s.lastOutgoingAgentReplyToIsBot && sentReplyThisTurn)
  }

  if (sentReplyThisTurn) return true

  // 3. Current turn was triggered by an Orca inter-agent mail envelope (`──── From: ... (<type>) ────`).
  const mailType = (s.promptMailType || '').toLowerCase()
  if (mailType) {
    // 3a. Direct question/handoff/directive/dispatch from another agent/Bot -> requester reviews it.
    if (mailType === 'question' || mailType === 'handoff' || mailType === 'directive' || mailType === 'dispatch') {
      if (humanAt <= Math.max(inDelegAt, outReplyAt, s.updatedAt)) {
        return true
      }
    }
    // 3b. Status/answer/worker_done callback from a downstream peer:
    //     Only treat as agent-reviewed when this session itself is operating under a live upstream
    //     Bot/coordinator delegation with no newer direct human turn since that delegation.
    const latestUpstreamAt = Math.max(inDelegAt, outReplyAt)
    if (latestUpstreamAt > 0 && latestUpstreamAt >= humanAt) {
      return true
    }
  }

  return false
}

/**
 * Reconciles live Orca sessions with persisted review decisions.
 *
 * Core invariants:
 * 1. `working` OR having any active child worker/subagent/delegated peer (`activeChildCount > 0`) ALWAYS stays in `working`
 *    (even if the coordinator emitted an interim progress update and went idle waiting for children).
 * 2. When `activeChildCount` drops to 0 while the coordinator still shows the interim reply,
 *    hold in `working` for a short handoff grace window (`CHILD_HANDOFF_GRACE_MS`) so Orca can wake
 *    the coordinator to produce its final summary before entering `review`.
 * 3. `blocked` / `waiting` ALWAYS enters `review` (needs human decision immediately).
 * 4. Dispatched workers and agent/Bot-delegated turns report back to their Bot or upstream coordinator
 *    rather than cluttering the user's `review` queue; direct human turns on the same session still enter `review`.
 * 5. `done` human-owned sessions and top-level Bots stay in `review` until the user explicitly clicks「确认完成」.
 * 6. Viewing/focusing a session NEVER clears `review`.
 * 7. Bot home chats (`isBotHomeChat`) never enter the board or persist as review/working/done records.
 */
export function reconcileSessions(
  prevInput: PersistedReviewStore,
  sessions: readonly LiveSession[],
  options: ReconcileOptions
): ReconcileResult {
  const prev = normalizeStore(prevInput)
  const nextRecords: Record<string, StoredSessionRecord> = {}
  const liveIds = new Set<string>()
  const homeLiveIds = new Set<string>()
  const newlyInReview: LiveSession[] = []
  const isFirstRun = !prev.bootstrapped
  const runLegacyDelegationMigration = !prev.delegationMigrationV3 && sessions.length > 0

  for (const s of sessions) {
    if (s.isBotHomeChat) {
      homeLiveIds.add(s.id)
      homeLiveIds.add(s.id.toLowerCase())
      continue
    }
    liveIds.add(s.id)
    liveIds.add(s.id.toLowerCase())
    const old = prev.records[s.id]
    const replyHash = hashText(s.lastAssistantMessage)
    const activeChildren = s.activeChildCount ?? 0
    const { promptHash, humanPromptAt, pendingHumanTurn, agentDelegatedPromptHash, manualReopenAt, promptChanged } =
      computeHumanTurnTracking(s, old, options.now, runLegacyDelegationMigration)
    const promptMeta = {
      lastPromptHash: promptHash,
      lastHumanPromptAt: humanPromptAt,
      pendingHumanTurn,
      agentDelegatedPromptHash,
      manualReopenAt
    }
    let record: StoredSessionRecord | null = null
    // Legacy records without the `followed` field were explicitly tracked before 0.2.15; treat them as followed.
    // Brand-new running conversations start unfollowed and only enter 待我审查 after clicking「后续关注」.
    const followed = old ? old.followed !== false : false

    // Rule A: Blocked / waiting always needs human attention immediately (even on a subordinate/delegated session).
    if (s.rawState === 'blocked' || s.rawState === 'waiting') {
      const enteredReview = !old || old.bucket !== 'review'
      record = {
        id: s.id,
        bucket: 'review',
        lastRawState: s.rawState,
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: replyHash,
        reviewSinceAt: old?.bucket === 'review' ? (old.reviewSinceAt ?? options.now) : options.now,
        completedAt: null,
        completedTurnAt: null,
        completedReplyHash: null,
        ...clearPendingFields(),
        ...promptMeta,
        followed,
        lastSeenAt: options.now
      }
      if (enteredReview && !isFirstRun) newlyInReview.push(s)
      nextRecords[s.id] = { ...record, snapshot: snapshotFromSession(s) }
      continue
    }

    // Rule B: Actively running OR still waiting on live child workers/subagents/delegated peers -> ALWAYS `working`!
    if (s.rawState === 'working' || activeChildren > 0) {
      const waitingOnly = s.rawState !== 'working' && activeChildren > 0
      record = {
        id: s.id,
        bucket: 'working',
        lastRawState: s.rawState,
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: replyHash,
        reviewSinceAt: null,
        completedAt: null,
        completedTurnAt: null,
        completedReplyHash: null,
        pendingReplyAt: null,
        pendingBaseUpdatedAt: null,
        pendingBaseReplyHash: null,
        waitingForChildren: waitingOnly,
        waitingChildrenBaseUpdatedAt: waitingOnly ? s.updatedAt : null,
        waitingChildrenBaseReplyHash: waitingOnly ? replyHash : null,
        childrenClearedAt: null,
        archivedAt: null,
        ...promptMeta,
        followed,
        lastSeenAt: options.now
      }
      nextRecords[s.id] = { ...record, snapshot: snapshotFromSession(s) }
      continue
    }

    // From here on: s.rawState === 'done' AND activeChildren === 0.

    // Rule C: Subordinate worker or Bot/upstream-delegated reply turn -> reviewed by its Bot/coordinator, not user queue.
    if (isAgentReviewedTurn(s, humanPromptAt, pendingHumanTurn, manualReopenAt, Boolean(agentDelegatedPromptHash))) {
      // Rule C rebuilds the record from scratch on every poll, so carry an existing archive marker over explicitly;
      // a genuinely newer reply (or any other branch here) still drops it through `clearPendingFields()`.
      const keepArchived =
        old?.bucket === 'done' &&
        Boolean(old.archivedAt) &&
        !hasNewerReply(s, replyHash, old.completedTurnAt, old.completedReplyHash, promptChanged)
      record = {
        id: s.id,
        bucket: 'done',
        lastRawState: 'done',
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: replyHash,
        reviewSinceAt: null,
        completedAt: old?.completedAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
        completedTurnAt: s.updatedAt,
        completedReplyHash: replyHash,
        ...clearPendingFields(),
        ...promptMeta,
        pendingHumanTurn: false,
        followed,
        ...(keepArchived ? { archivedAt: old?.archivedAt ?? null } : {}),
        lastSeenAt: options.now
      }
      nextRecords[s.id] = { ...record, snapshot: snapshotFromSession(s) }
      continue
    }

    if (!old) {
      // A finished conversation that was never followed (no record / never clicked「后续关注」) stays
      // off the board entirely: no 待我审查, no 最近完成, no 已关闭 entry.
      continue
    }

    if (old.bucket === 'done') {
      if (hasNewerReply(s, replyHash, old.completedTurnAt, old.completedReplyHash, promptChanged)) {
        if (!followed) continue
        record = {
          ...old,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          reviewSinceAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          completedAt: null,
          completedTurnAt: null,
          completedReplyHash: null,
          ...clearPendingFields(),
          ...promptMeta,
          followed: true,
          lastSeenAt: options.now
        }
        newlyInReview.push(s)
      } else {
        record = {
          ...old,
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          ...promptMeta,
          lastSeenAt: options.now
        }
      }
    } else if (old.bucket === 'working') {
      if (old.waitingForChildren) {
        // Coordinator's children just finished: wait briefly for Orca to wake coordinator for final synthesis.
        // Require actual assistant reply text change so metadata/mail-delivery `updatedAt` bumps cannot bust the grace window!
        const gotFinalReply = hasReplyTextChanged(s, replyHash, old.waitingChildrenBaseReplyHash)
        const clearedAt = old.childrenClearedAt ?? options.now
        if (gotFinalReply) {
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: replyHash,
            reviewSinceAt: options.now,
            completedAt: null,
            completedTurnAt: null,
            completedReplyHash: null,
            ...clearPendingFields(),
            ...promptMeta,
            lastSeenAt: options.now
          }
          newlyInReview.push(s)
        } else if (options.now - clearedAt < CHILD_HANDOFF_GRACE_MS) {
          record = {
            ...old,
            bucket: 'working',
            lastRawState: 'done',
            childrenClearedAt: clearedAt,
            ...promptMeta,
            lastSeenAt: options.now
          }
        } else {
          // Coordinator never woke after children exited: surface cleanly into review so nothing is lost.
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: replyHash,
            reviewSinceAt: options.now,
            completedAt: null,
            completedTurnAt: null,
            completedReplyHash: null,
            ...clearPendingFields(),
            ...promptMeta,
            lastSeenAt: options.now
          }
          newlyInReview.push(s)
        }
      } else if (old.pendingReplyAt != null) {
        // Quick-reply grace window: require actual new assistant reply text (not mere user-message `updatedAt` bump).
        const gotNewReply = hasReplyTextChanged(s, replyHash, old.pendingBaseReplyHash)
        if (gotNewReply) {
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: replyHash,
            reviewSinceAt: options.now,
            completedAt: null,
            completedTurnAt: null,
            completedReplyHash: null,
            ...clearPendingFields(),
            ...promptMeta,
            lastSeenAt: options.now
          }
          newlyInReview.push(s)
        } else if (options.now - old.pendingReplyAt < QUICK_REPLY_GRACE_MS) {
          record = {
            ...old,
            bucket: 'working',
            lastRawState: 'working',
            ...promptMeta,
            lastSeenAt: options.now
          }
        } else {
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: replyHash,
            reviewSinceAt: old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
            ...clearPendingFields(),
            ...promptMeta,
            lastSeenAt: options.now
          }
        }
      } else {
        // Real transition from working -> done (with zero active children): enters persistent review state
        // ONLY if the user followed it (clicked「后续关注」). Unfollowed runs vanish quietly below.
        record = {
          ...old,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          reviewSinceAt: options.now,
          completedAt: null,
          completedTurnAt: null,
          completedReplyHash: null,
          ...clearPendingFields(),
          ...promptMeta,
          lastSeenAt: options.now
        }
        newlyInReview.push(s)
      }
    } else {
      // Already in `review`: remain in `review` until explicit manual completion or user reply.
      const replyChanged = replyHash !== old.lastReplyHash && s.lastAssistantMessage.trim() !== ''
      record = {
        ...old,
        bucket: 'review',
        lastRawState: 'done',
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: replyHash,
        reviewSinceAt: replyChanged ? options.now : (old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now)),
        ...clearPendingFields(),
        ...promptMeta,
        lastSeenAt: options.now
      }
    }

    if (!record) continue
    if (old.bucket === 'working' && !followed && record.bucket === 'review') {
      // An unfollowed run finished: drop its working record so it disappears without clutter or notifications.
      const notifyIdx = newlyInReview.findIndex((x) => x.id === s.id)
      if (notifyIdx >= 0) newlyInReview.splice(notifyIdx, 1)
      continue
    }
    nextRecords[s.id] = { ...record, snapshot: snapshotFromSession(s) }
  }

  for (const [id, rec] of Object.entries(prev.records)) {
    if (liveIds.has(id) || liveIds.has(id.toLowerCase())) continue
    // Bot home chats never enter the board: drop persisted records instead of retaining them as closed cards.
    if (homeLiveIds.has(id) || homeLiveIds.has(id.toLowerCase())) continue
    if (rec.snapshot?.isBotHomeChat === true) continue
    if (options.now - rec.lastSeenAt <= PRUNE_AFTER_MS) {
      nextRecords[id] = rec
    }
  }

  return {
    store: {
      version: 1,
      bootstrapped: prev.bootstrapped || sessions.length > 0,
      delegationMigrationV3: Boolean(prev.delegationMigrationV3 || sessions.length > 0),
      records: nextRecords
    },
    newlyInReview
  }
}

export function markCardDone(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const replyHash = hashText(session.lastAssistantMessage)
  const existing = prev.records[session.id]
  const nextRecord: StoredSessionRecord = {
    id: session.id,
    bucket: 'done',
    snapshot: snapshotFromSession(session),
    lastRawState: session.rawState,
    lastUpdatedAt: session.updatedAt,
    lastReplyHash: replyHash,
    reviewSinceAt: null,
    completedAt: now,
    completedTurnAt: session.updatedAt,
    completedReplyHash: replyHash,
    ...clearPendingFields(),
    lastPromptHash: session.prompt?.trim() ? hashText(session.prompt) : (existing?.lastPromptHash ?? null),
    pendingHumanTurn: false,
    manualReopenAt: null,
    followed: true,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [session.id]: existing ? { ...existing, ...nextRecord } : nextRecord
    }
  }
}

/**
 * Confirms a card whose session Orca no longer lists (chat window closed). Uses the persisted
 * record as the turn fingerprint, so a session that reappears with the same reply stays `done`
 * instead of bouncing back into `review`.
 */
export function markStoredCardDone(
  prevInput: PersistedReviewStore,
  sessionId: string,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const existing = prev.records[sessionId]
  if (!existing) return prev
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [sessionId]: {
        ...existing,
        bucket: 'done',
        lastRawState: 'done',
        completedAt: now,
        completedTurnAt: existing.lastUpdatedAt,
        completedReplyHash: existing.lastReplyHash,
        ...clearPendingFields(),
        pendingHumanTurn: false,
        manualReopenAt: null,
        followed: true,
        lastSeenAt: now
      }
    }
  }
}

export function reopenCardToReview(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const replyHash = hashText(session.lastAssistantMessage)
  const existing = prev.records[session.id]
  const nextRecord: StoredSessionRecord = {
    id: session.id,
    bucket: 'review',
    snapshot: snapshotFromSession(session),
    lastRawState: session.rawState,
    lastUpdatedAt: session.updatedAt,
    lastReplyHash: replyHash,
    reviewSinceAt: now,
    completedAt: null,
    completedTurnAt: null,
    completedReplyHash: null,
    ...clearPendingFields(),
    lastPromptHash: session.prompt?.trim() ? hashText(session.prompt) : (existing?.lastPromptHash ?? null),
    lastHumanPromptAt: now,
    pendingHumanTurn: true,
    manualReopenAt: now,
    followed: true,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [session.id]: existing ? { ...existing, ...nextRecord } : nextRecord
    }
  }
}

/**
 * Moves a completed card whose session Orca no longer lists back into「待我审查」.
 * The record keeps its own last reply as the completion fingerprint, so returning to `review`
 * never looks like a new reply and never re-fires a duplicate "new reply" notification.
 */
export function reopenStoredCardToReview(
  prevInput: PersistedReviewStore,
  sessionId: string,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const existing = prev.records[sessionId]
  if (!existing) return prev
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [sessionId]: {
        ...existing,
        bucket: 'review',
        lastRawState: 'done',
        reviewSinceAt: now,
        completedAt: null,
        completedTurnAt: null,
        completedReplyHash: null,
        ...clearPendingFields(),
        lastHumanPromptAt: now,
        pendingHumanTurn: true,
        manualReopenAt: now,
        followed: true,
        lastSeenAt: now
      }
    }
  }
}

/**
 * Permanently closes (archives) a completed card: it disappears from「最近完成」but stays recoverable from
 * the「已关闭 N 条」list. Never touches `completedTurnAt` / `completedReplyHash` so the next reconcile
 * does not mistake archiving for a new reply and bounce the card back into `review`.
 *
 * Accepts the live session (refreshing the display snapshot on the way) or just the session id, so a
 * card whose chat window was already closed can still be archived.
 */
export function archiveCard(
  prevInput: PersistedReviewStore,
  session: LiveSession | string,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const id = typeof session === 'string' ? session : session.id
  const existing = prev.records[id]
  if (!existing) return prev
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [id]: {
        ...existing,
        ...(typeof session === 'string' ? {} : { snapshot: snapshotFromSession(session) }),
        bucket: 'done',
        completedAt: existing.completedAt ?? now,
        archivedAt: now,
        pendingHumanTurn: false,
        lastSeenAt: now
      }
    }
  }
}

/** Restores an archived card back into「最近完成」by only clearing `archivedAt`. */
export function unarchiveCard(
  prevInput: PersistedReviewStore,
  sessionId: string,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const existing = prev.records[sessionId]
  if (!existing) return prev
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [sessionId]: {
        ...existing,
        archivedAt: null,
        lastSeenAt: now
      }
    }
  }
}

/**
 * Optimistically moves a session to `working` after quick-reply while preserving
 * the pre-reply `session.updatedAt` and reply hash so a stale poll cannot bounce it back.
 */
export function markCardWorking(
  prevInput: PersistedReviewStore,
  originalSession: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const baseReplyHash = hashText(originalSession.lastAssistantMessage)
  const existing = prev.records[originalSession.id]
  const nextRecord: StoredSessionRecord = {
    id: originalSession.id,
    bucket: 'working',
    snapshot: snapshotFromSession(originalSession),
    lastRawState: 'working',
    lastUpdatedAt: now,
    lastReplyHash: baseReplyHash,
    reviewSinceAt: existing?.reviewSinceAt ?? null,
    completedAt: null,
    completedTurnAt: null,
    completedReplyHash: null,
    pendingReplyAt: now,
    pendingBaseUpdatedAt: originalSession.updatedAt,
    pendingBaseReplyHash: baseReplyHash,
    waitingForChildren: false,
    waitingChildrenBaseUpdatedAt: null,
    waitingChildrenBaseReplyHash: null,
    childrenClearedAt: null,
    archivedAt: null,
    lastPromptHash: originalSession.prompt?.trim() ? hashText(originalSession.prompt) : (existing?.lastPromptHash ?? null),
    lastHumanPromptAt: now,
    pendingHumanTurn: true,
    agentDelegatedPromptHash: null,
    manualReopenAt: null,
    followed: true,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [originalSession.id]: existing ? { ...existing, ...nextRecord } : nextRecord
    }
  }
}

/**
 * Sets the「后续关注」flag on a working conversation. Persisted so the flag survives polls,
 * restarts, child tasks, and state flapping; only followed conversations enter 待我审查 when done.
 */
export function setCardFollowed(
  prevInput: PersistedReviewStore,
  sessionId: string,
  followed: boolean,
  session: LiveSession | undefined,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const existing = prev.records[sessionId]
  if (!existing) {
    if (!session) return prev
    const activeChildren = session.activeChildCount ?? 0
    const isRunning = session.rawState === 'working' || activeChildren > 0
    if (!isRunning) return prev
    const waitingOnly = session.rawState !== 'working' && activeChildren > 0
    const replyHash = hashText(session.lastAssistantMessage)
    const nextRecord: StoredSessionRecord = {
      id: session.id,
      bucket: 'working',
      snapshot: snapshotFromSession(session),
      lastRawState: session.rawState,
      lastUpdatedAt: session.updatedAt,
      lastReplyHash: replyHash,
      reviewSinceAt: null,
      completedAt: null,
      completedTurnAt: null,
      completedReplyHash: null,
      pendingReplyAt: null,
      pendingBaseUpdatedAt: null,
      pendingBaseReplyHash: null,
      waitingForChildren: waitingOnly,
      waitingChildrenBaseUpdatedAt: waitingOnly ? session.updatedAt : null,
      waitingChildrenBaseReplyHash: waitingOnly ? replyHash : null,
      childrenClearedAt: null,
      archivedAt: null,
      followed,
      lastSeenAt: now
    }
    return {
      ...prev,
      bootstrapped: true,
      records: { ...prev.records, [session.id]: nextRecord }
    }
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [sessionId]: {
        ...existing,
        ...(session ? { snapshot: snapshotFromSession(session) } : {}),
        followed,
        lastSeenAt: now
      }
    }
  }
}

/**
 * Removes a card from the board without touching Orca native conversation state. A still-running
 * conversation may reappear in「进行中」on the next poll (all running conversations are shown);
 * a finished unfollowed one simply stays gone.
 */
export function removeCardFromBoard(
  prevInput: PersistedReviewStore,
  sessionId: string,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  if (!prev.records[sessionId]) return prev
  const records: Record<string, StoredSessionRecord> = { ...prev.records }
  delete records[sessionId]
  return { ...prev, bootstrapped: true, records }
}

const BUCKET_RANK: Record<ReviewBucket, number> = { review: 0, working: 1, done: 2 }

/** Plain code-unit string comparison so ordering never depends on locale collation. */
function compareIds(a: ReviewCard, b: ReviewCard): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Stable card ordering: every bucket has its own *stable* sort key plus an `id` tiebreak, so a
 * heartbeat-only `updatedAt` bump can never reshuffle the list between two polls.
 *
 * - review: needsDecision first, then newest `reviewSinceAt ?? updatedAt`, then id.
 * - working: newest turn start `stateStartedAt ?? updatedAt` (never the heartbeat alone), then id.
 * - done: newest `completedAt ?? updatedAt`, then id.
 * - buckets themselves always render review -> working -> done.
 */
function compareCards(a: ReviewCard, b: ReviewCard): number {
  if (a.bucket !== b.bucket) return BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket]
  if (a.bucket === 'review') {
    if (a.needsDecision !== b.needsDecision) return a.needsDecision ? -1 : 1
    const diff = (b.reviewSinceAt ?? b.updatedAt) - (a.reviewSinceAt ?? a.updatedAt)
    return diff !== 0 ? diff : compareIds(a, b)
  }
  if (a.bucket === 'working') {
    const diff = (b.stateStartedAt ?? b.updatedAt) - (a.stateStartedAt ?? a.updatedAt)
    return diff !== 0 ? diff : compareIds(a, b)
  }
  const diff = (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt)
  return diff !== 0 ? diff : compareIds(a, b)
}

export function buildCards(
  store: PersistedReviewStore,
  sessions: readonly LiveSession[],
  hiddenWorkspaces: readonly string[]
): {
  cards: ReviewCard[]
  workspaces: WorkspaceOption[]
  counts: { review: number; working: number; done: number; archived: number }
} {
  const cards: ReviewCard[] = []
  const wsMap = new Map<string, WorkspaceOption>()
  const homeLiveIds = new Set<string>()

  const recordWorkspace = (name: string, repo: string, bucket: ReviewBucket): void => {
    const ws = wsMap.get(name) ?? { name, repo, reviewCount: 0, workingCount: 0 }
    if (bucket === 'review') ws.reviewCount += 1
    if (bucket === 'working') ws.workingCount += 1
    wsMap.set(name, ws)
  }

  for (const s of sessions) {
    if (s.isBotHomeChat) {
      homeLiveIds.add(s.id)
      homeLiveIds.add(s.id.toLowerCase())
      continue
    }
    if (isWorkspaceHidden(s.workspace, hiddenWorkspaces)) continue
    const rec = store.records[s.id]
    const activeChildCount = s.activeChildCount ?? 0
    const needsDecision = s.rawState === 'blocked' || s.rawState === 'waiting'
    const isRunning = s.rawState === 'working' || activeChildCount > 0
    if (!rec && !isRunning && !needsDecision) continue
    // Agent-reviewed / unfollowed bookkeeping records stay out of 最近完成 and 已关闭.
    if (rec && rec.followed === false && rec.bucket === 'done' && !isRunning && !needsDecision) continue
    const bucket: ReviewBucket = rec ? rec.bucket : needsDecision ? 'review' : 'working'
    const waitingForChildren = bucket === 'working' && (activeChildCount > 0 || Boolean(rec?.waitingForChildren))
    const delegatedReviewerName =
      bucket === 'working' && !rec?.pendingHumanTurn ? s.delegatedReviewerName : undefined
    const botName = (s.botName || '').trim()
    cards.push({
      id: s.id,
      kind: s.kind,
      agent: s.agent,
      rawState: s.rawState,
      bucket,
      needsDecision,
      activeChildCount,
      waitingForChildren,
      ...(delegatedReviewerName ? { delegatedReviewerName } : {}),
      worktreeId: s.worktreeId,
      workspace: s.workspace,
      repo: s.repo,
      paneKey: s.paneKey,
      title: s.title || s.workspace || '未命名对话',
      replyPreview: compactReply(s.lastAssistantMessage),
      updatedAt: s.updatedAt,
      ...(botName ? { botName } : {}),
      stateStartedAt: s.stateStartedAt && s.stateStartedAt > 0 ? s.stateStartedAt : null,
      reviewSinceAt: rec?.reviewSinceAt ?? null,
      completedAt: rec?.completedAt ?? null,
      botHome: Boolean(s.isBotHomeChat),
      archived: Boolean(rec?.archivedAt),
      archivedAt: rec?.archivedAt ?? null,
      followed: rec ? rec.followed !== false : false
    })
    recordWorkspace(s.workspace, s.repo, bucket)
  }

  // Cards whose session Orca no longer lists (chat window closed, workspace gone). Live data always wins:
  // an id present in `sessions` above is skipped here, so a card is never drawn twice.
  const liveIds = new Set<string>()
  for (const s of sessions) {
    if (s.isBotHomeChat) continue
    liveIds.add(s.id)
    liveIds.add(s.id.toLowerCase())
  }
  for (const rec of Object.values(store.records)) {
    if (liveIds.has(rec.id) || liveIds.has(rec.id.toLowerCase())) continue
    if (homeLiveIds.has(rec.id) || homeLiveIds.has(rec.id.toLowerCase())) continue
    // A `working` record whose session vanished must not pose as a live run: nothing is running.
    if (rec.bucket === 'working') continue
    // Unfollowed bookkeeping records never surface as completed/archived cards.
    if (rec.followed === false && rec.bucket === 'done') continue
    // Records written before 0.2.5 kept no display snapshot; there is no title/workspace to draw from.
    const snap = readSnapshot(rec.snapshot)
    if (!snap || snap.isBotHomeChat) continue
    const workspace = snap.workspace || '未分组工作区'
    if (isWorkspaceHidden(workspace, hiddenWorkspaces)) continue
    const botName = (snap.botName || '').trim()
    cards.push({
      id: rec.id,
      kind: snap.kind,
      agent: snap.agent,
      rawState: rec.lastRawState,
      bucket: rec.bucket,
      needsDecision: rec.lastRawState === 'blocked' || rec.lastRawState === 'waiting',
      activeChildCount: 0,
      waitingForChildren: false,
      worktreeId: snap.worktreeId,
      workspace,
      repo: snap.repo,
      paneKey: snap.paneKey,
      title: snap.title || workspace || '未命名对话',
      replyPreview: snap.replyPreview,
      updatedAt: snap.updatedAt || rec.lastUpdatedAt || 0,
      ...(botName ? { botName } : {}),
      stateStartedAt: snap.stateStartedAt,
      reviewSinceAt: rec.reviewSinceAt ?? null,
      completedAt: rec.completedAt ?? null,
      botHome: Boolean(snap.isBotHomeChat),
      archived: Boolean(rec.archivedAt),
      archivedAt: rec.archivedAt ?? null,
      followed: rec.followed !== false
    })
    recordWorkspace(workspace, snap.repo, rec.bucket)
  }

  cards.sort(compareCards)

  const workspaces = [...wsMap.values()].sort((a, b) => {
    if (b.reviewCount !== a.reviewCount) return b.reviewCount - a.reviewCount
    if (b.workingCount !== a.workingCount) return b.workingCount - a.workingCount
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })

  const counts = { review: 0, working: 0, done: 0, archived: 0 }
  for (const c of cards) {
    counts[c.bucket] += 1
    if (c.bucket === 'done' && c.archived) counts.archived += 1
  }

  return { cards, workspaces, counts }
}
