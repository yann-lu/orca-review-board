// Panel <-> Worker typed RPC and push-event contract.
export type RawAgentState = 'working' | 'blocked' | 'waiting' | 'done'
export type ReviewBucket = 'review' | 'working' | 'done'
export type WorkspaceScopeSetting = 'all' | 'focused'

export interface LiveSession {
  id: string
  kind: 'chat' | 'terminal'
  agent: string
  rawState: RawAgentState
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  title: string
  lastAssistantMessage: string
  updatedAt: number
  /** Number of live running subagents, background commands, or orchestrated child workers under this session. */
  activeChildCount?: number
  /** True when this session is a dispatched subordinate worker whose coordinator session is still live. */
  hasLiveParent?: boolean
  /** Bot name when this session belongs to an Orca Bot (from worktree ps `bot` / `repo === 'Bots'`). */
  botName?: string
  /** Activity/tab title reported by Orca worktree ps (may differ from conversationName on Bot home chats). */
  activityTitle?: string
  /** True when this session is a Bot's permanent home chat (excluded entirely from the review board). */
  isBotHomeChat?: boolean
  /** Latest prompt text that triggered this session's current/last turn (from worktree ps). */
  prompt?: string
  /** Epoch ms when the current rawState began (from worktree ps `stateStartedAt`). */
  stateStartedAt?: number
  /** Parsed Orca inter-agent mail type when `prompt` starts with `──── From: ... (<type>) ────`. */
  promptMailType?: string
  /** Sender session id parsed from inter-agent mail envelope, if any. */
  promptMailFromSessionId?: string
  /** Supervising Run id parsed from `From: RUN:RUN_... (run:run_...)` mail envelope (only sent to workers). */
  promptMailFromRunId?: string
  /** True when `prompt` starts with Orca's official supervised worker preamble (`Your task ID is: task_...`). */
  isDispatchedWorkerPrompt?: boolean
  /** True when this session is registered as a supervised worker in `orca orchestration worker-list`. */
  isSupervisedWorker?: boolean
  /** True when this session's current turn prompt contains an explicit agent-delegated launch callback/handoff directive. */
  isAgentLaunchedDelegation?: boolean
  /** Target reviewer session id resolved from an agent-launched delegation prompt, if any. */
  delegatedLaunchTargetSessionId?: string
  /** Latest epoch ms when this session sent status/worker_done/answer/merge_ready to another live session or Bot. */
  lastOutgoingAgentReplyAt?: number
  /** True when the latest outgoing agent reply was addressed to a Bot session. */
  lastOutgoingAgentReplyToIsBot?: boolean
  /** Latest epoch ms when another live session or Bot sent question/handoff/directive/dispatch to this session. */
  lastIncomingDelegationAt?: number
  /** Display name of the live Bot or upstream coordinator reviewing this session's delegated turn. */
  delegatedReviewerName?: string
}

export interface ReviewCard {
  id: string
  kind: 'chat' | 'terminal'
  agent: string
  rawState: RawAgentState
  bucket: ReviewBucket
  needsDecision: boolean
  activeChildCount: number
  waitingForChildren: boolean
  delegatedReviewerName?: string
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  title: string
  replyPreview: string
  updatedAt: number
  /** Bot name when this conversation belongs to an Orca Bot (omitted for ordinary workspace conversations). */
  botName?: string
  /**
   * Epoch ms when this card's current turn/state began (Orca `stateStartedAt`), or null when unknown.
   * Stable for the whole turn — unlike `updatedAt`, which is a heartbeat flushed every few seconds.
   */
  stateStartedAt: number | null
  reviewSinceAt: number | null
  completedAt: number | null
  /** True when this card belongs to a Bot's permanent home chat (never shown on the board). */
  botHome: boolean
  /** True when the user has permanently closed (archived) this completed card. */
  archived: boolean
  /** Epoch ms when the card was archived, or null when it is not archived. */
  archivedAt: number | null
  /** True when「后续关注」was clicked for this conversation (working cards toggle it; persisted). */
  followed?: boolean
}

export interface WorkspaceOption {
  name: string
  repo: string
  reviewCount: number
  workingCount: number
}

export interface BoardSettingsView {
  workspaceScope: WorkspaceScopeSetting
  /** How many recent completed cards to load (0 hides the whole 「最近完成」 block, max 200); the list scrolls. */
  recentCompletedLimit: number
  showLastReply: boolean
  notifyOnReviewReady: boolean
  hiddenWorkspaces: string[]
}

export interface BoardSnapshot {
  cards: ReviewCard[]
  workspaces: WorkspaceOption[]
  focusedWorkspace: string | null
  settings: BoardSettingsView
  counts: {
    review: number
    working: number
    done: number
    /** Completed cards the user has permanently closed (archived). */
    archived: number
  }
  refreshedAt: number
  error: string | null
}

export interface ActionResult {
  ok: boolean
  message?: string
  snapshot?: BoardSnapshot
}

export interface ReplyDetailResult {
  ok: boolean
  text: string
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'board.get': {
      input: { refresh?: boolean }
      output: BoardSnapshot
    }
    'card.complete': {
      input: { id: string }
      output: ActionResult
    }
    'card.reopen': {
      input: { id: string }
      output: ActionResult
    }
    'card.open': {
      input: { id: string }
      output: ActionResult
    }
    'card.archive': {
      input: { id: string }
      output: ActionResult
    }
    'card.unarchive': {
      input: { id: string }
      output: ActionResult
    }
    'card.remove': {
      input: { id: string }
      output: ActionResult
    }
    'card.follow': {
      input: { id: string; followed: boolean }
      output: ActionResult
    }
    'card.reply': {
      input: { id: string; text: string }
      output: ActionResult
    }
    'card.detail': {
      input: { id: string }
      output: ReplyDetailResult
    }
  }
  interface PluginPanelEvents {
    'board.changed': BoardSnapshot
  }
}
