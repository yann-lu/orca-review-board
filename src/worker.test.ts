import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { LiveSession } from './protocol'
import type { BotChatHistoryEntry, BotChatTitleEntry, FocusNativeChatOptions, OrcaCliAdapter } from './orcaCli'
import {
  emptyStore,
  hashText,
  markCardDone,
  STORAGE_SOFT_LIMIT_BYTES,
  storeSerializedByteLength,
  type PersistedReviewStore,
  type StoredSessionRecord
} from './state'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
})

function makeMockCli(sessionsRef: { list: LiveSession[] }): OrcaCliAdapter & {
  sentReplies: { id: string; text: string }[]
  focused: string[]
  focusedBots: { botName: string; sessionId: string }[]
  focusedTabs: string[]
  focusedTabOptions: (FocusNativeChatOptions | undefined)[]
  botTitleCalls: string[]
  botHistory: Map<string, BotChatHistoryEntry>
  botHistoryCalls: number
  completedWorktrees: string[]
  completeWorktreeError: string | null
} {
  const sentReplies: { id: string; text: string }[] = []
  const focused: string[] = []
  const focusedBots: { botName: string; sessionId: string }[] = []
  const focusedTabs: string[] = []
  const focusedTabOptions: (FocusNativeChatOptions | undefined)[] = []
  const botTitleCalls: string[] = []
  const botHistory = new Map<string, BotChatHistoryEntry>()
  const completedWorktrees: string[] = []
  const mock: OrcaCliAdapter & {
    sentReplies: typeof sentReplies
    focused: typeof focused
    focusedBots: typeof focusedBots
    focusedTabs: typeof focusedTabs
    focusedTabOptions: typeof focusedTabOptions
    botTitleCalls: typeof botTitleCalls
    botHistory: typeof botHistory
    botHistoryCalls: number
    completedWorktrees: typeof completedWorktrees
    completeWorktreeError: string | null
  } = {
    sentReplies,
    focused,
    focusedBots,
    focusedTabs,
    focusedTabOptions,
    botTitleCalls,
    botHistory,
    botHistoryCalls: 0,
    completedWorktrees,
    completeWorktreeError: null,
    async listSessions() {
      return sessionsRef.list
    },
    async listBotChatTitles(botName: string): Promise<Map<string, BotChatTitleEntry>> {
      // The adapter contract: real titles are resolved inside the CLI adapter, so the worker never calls this.
      botTitleCalls.push(botName)
      return new Map()
    },
    async listBotChatHistory(): Promise<Map<string, BotChatHistoryEntry>> {
      mock.botHistoryCalls += 1
      return new Map(botHistory)
    },
    async focusSession(s) {
      focused.push(s.id)
      return { ok: true, message: `已打开 ${s.workspace}` }
    },
    async focusBotChat(botName, sessionId) {
      focusedBots.push({ botName, sessionId })
      return { ok: true }
    },
    async completeWorktree(worktreeId) {
      completedWorktrees.push(worktreeId)
      if (mock.completeWorktreeError) {
        return { ok: false, error: mock.completeWorktreeError }
      }
      return { ok: true }
    },
    async focusNativeChatTab(title, options) {
      focusedTabs.push(title)
      focusedTabOptions.push(options)
      return { ok: true, via: 'tab' }
    },
    async sendReply(s, text) {
      sentReplies.push({ id: s.id, text })
      return { ok: true, message: '已发送回复' }
    },
    async readLatestReply(id) {
      const hit = sessionsRef.list.find((s) => s.id === id)
      return { ok: true, text: hit?.lastAssistantMessage || '' }
    }
  }
  return mock
}

test('worker transitions working -> review, supports complete/reopen/reply, and opens folder workspace natively', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-frontend',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p1',
        title: '首页导航改版',
        lastAssistantMessage: '',
        updatedAt: 1000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-frontend', branch: '', displayName: '前端改版', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'wt-frontend', kind: 'folder', name: '前端改版', project: 'web-client', path: '/tmp/web-client', branch: null, hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.working, 1)
  assert.equal(snap1.counts.review, 0)

  // Mark 后续关注 while running so the finished reply enters persistent review.
  const followS1 = await worker.request('card.follow', { id: 's1', followed: true })
  assert.equal(followS1.ok, true)

  // Agent finishes reply -> moves into persistent review.
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '首屏改版已就绪，请看。', updatedAt: 2000 }
  ]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.counts.review, 1)
  assert.equal(snap2.cards[0].bucket, 'review')

  // Opening workspace + focusing exact native chat tab does NOT clear review state.
  const openRes = await worker.request('card.open', { id: 's1' })
  assert.equal(openRes.ok, true)
  assert.equal(openRes.message, undefined)
  assert.equal(worker.host.callsOf('workspace.open').length, 1)
  assert.deepEqual(cli.focusedTabs, ['首页导航改版'])
  assert.deepEqual(cli.focusedTabOptions, [{ initialDelayMs: 180 }])

  const snapAfterOpen = await worker.request('board.get', {})
  assert.equal(snapAfterOpen.cards[0].bucket, 'review')

  // Quick reply moves it back to working.
  const replyRes = await worker.request('card.reply', { id: 's1', text: '把按钮文案再缩短一点' })
  assert.equal(replyRes.ok, true)
  assert.equal(cli.sentReplies.length, 1)
  assert.equal(replyRes.snapshot?.counts.working, 1)

  // Next reply moves back to review, then explicit complete moves to done.
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '按钮文案已缩短。', updatedAt: 4000 }
  ]
  await worker.request('board.get', { refresh: true })
  const doneRes = await worker.request('card.complete', { id: 's1' })
  assert.equal(doneRes.ok, true)
  assert.equal(doneRes.snapshot?.counts.review, 0)
  assert.equal(doneRes.snapshot?.counts.done, 1)

  // Reopen brings it back to review.
  const reopenRes = await worker.request('card.reopen', { id: 's1' })
  assert.equal(reopenRes.ok, true)
  assert.equal(reopenRes.snapshot?.counts.review, 1)

  // Complete again, then 彻底关闭 -> archived count rises and the card stays in done.
  await worker.request('card.complete', { id: 's1' })
  const archiveRes = await worker.request('card.archive', { id: 's1' })
  assert.equal(archiveRes.ok, true)
  assert.equal(archiveRes.message, '已彻底关闭')
  assert.equal(archiveRes.snapshot?.counts.archived, 1)
  const archivedCard = archiveRes.snapshot?.cards.find((c) => c.id === 's1')
  assert.equal(archivedCard?.bucket, 'done')
  assert.equal(archivedCard?.archived, true)
  // Polling again with the same reply must keep the archive marker (no bounce back to review).
  const afterPoll = await worker.request('board.get', { refresh: true })
  assert.equal(afterPoll.cards.find((c) => c.id === 's1')?.archived, true)
  assert.equal(afterPoll.counts.review, 0)

  const unarchiveRes = await worker.request('card.unarchive', { id: 's1' })
  assert.equal(unarchiveRes.ok, true)
  assert.equal(unarchiveRes.message, '已恢复到最近完成')
  assert.equal(unarchiveRes.snapshot?.counts.archived, 0)
  assert.equal(unarchiveRes.snapshot?.cards.find((c) => c.id === 's1')?.archived, false)

  // Unknown ids report the standard closed-session message.
  const missing = await worker.request('card.archive', { id: 'nope' })
  assert.equal(missing.ok, false)
  assert.equal(missing.message, '该对话已关闭或不存在')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a confirmed card survives closing the chat window, and offline archive/unarchive/reopen all still work', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's-gone',
        kind: 'chat',
        agent: 'codex',
        rawState: 'working',
        worktreeId: 'wt-ops',
        workspace: '运维脚本',
        repo: 'infra-ops',
        paneKey: 'p-gone',
        title: '容器镜像构建提速排查',
        lastAssistantMessage: '',
        updatedAt: 1000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, { host: mockHost() })
  await worker.request('board.get', { refresh: true })
  await worker.request('card.follow', { id: 's-gone', followed: true })

  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '构建耗时已从 8 分钟降到 90 秒。', updatedAt: 2000 }
  ]
  const reviewSnap = await worker.request('board.get', { refresh: true })
  assert.equal(reviewSnap.counts.review, 1)

  const doneRes = await worker.request('card.complete', { id: 's-gone' })
  assert.equal(doneRes.ok, true)
  assert.equal(doneRes.snapshot?.counts.done, 1)

  // Closing the conversation window removes it from `orca agent list`.
  sessionsRef.list = []
  const afterClose = await worker.request('board.get', { refresh: true })
  assert.equal(afterClose.counts.done, 1)
  const goneCard = afterClose.cards.find((c) => c.id === 's-gone')
  assert.equal(goneCard?.bucket, 'done')
  assert.equal(goneCard?.title, '容器镜像构建提速排查')
  assert.equal(goneCard?.workspace, '运维脚本')
  assert.equal(goneCard?.replyPreview, '构建耗时已从 8 分钟降到 90 秒。')
  assert.equal(goneCard?.archived, false)

  // 彻底关闭 / 恢复 work from the persisted snapshot alone.
  const archiveRes = await worker.request('card.archive', { id: 's-gone' })
  assert.equal(archiveRes.ok, true)
  assert.equal(archiveRes.snapshot?.counts.archived, 1)
  assert.equal(archiveRes.snapshot?.cards.find((c) => c.id === 's-gone')?.archived, true)

  const unarchiveRes = await worker.request('card.unarchive', { id: 's-gone' })
  assert.equal(unarchiveRes.ok, true)
  assert.equal(unarchiveRes.snapshot?.counts.archived, 0)
  assert.equal(unarchiveRes.snapshot?.cards.find((c) => c.id === 's-gone')?.archived, false)

  // 移回待审 keeps the offline card visible in review; confirming it done again completes it offline.
  const reopenRes = await worker.request('card.reopen', { id: 's-gone' })
  assert.equal(reopenRes.ok, true)
  assert.equal(reopenRes.snapshot?.counts.review, 1)
  const reopenedCard = reopenRes.snapshot?.cards.find((c) => c.id === 's-gone')
  assert.equal(reopenedCard?.bucket, 'review')
  assert.equal(reopenedCard?.completedAt, null)

  const completedAgain = await worker.request('card.complete', { id: 's-gone' })
  assert.equal(completedAgain.ok, true)
  assert.equal(completedAgain.snapshot?.counts.done, 1)
  assert.equal(completedAgain.snapshot?.counts.review, 0)

  // Unknown ids keep the standard closed-session message.
  const missing = await worker.request('card.unarchive', { id: 'nope' })
  assert.equal(missing.ok, false)
  assert.equal(missing.message, '该对话已关闭或不存在')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('去查看 on a closed Bot chat reuses the Bot-chat focus path from the persisted snapshot', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-closed',
        kind: 'chat',
        agent: 'cursor',
        rawState: 'working',
        worktreeId: 'folder:bot-home',
        workspace: '个人杂项助手',
        repo: 'Bots',
        paneKey: 'p-bot-closed',
        title: '报表联动收尾',
        botName: '个人杂项助手',
        lastAssistantMessage: '',
        updatedAt: 1000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, { host: mockHost() })
  await worker.request('board.get', { refresh: true })
  await worker.request('card.follow', { id: 'bot-closed', followed: true })
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '报表联动已改完。', updatedAt: 2000 }
  ]
  await worker.request('board.get', { refresh: true })
  await worker.request('card.complete', { id: 'bot-closed' })

  sessionsRef.list = []
  await worker.request('board.get', { refresh: true })
  const res = await worker.request('card.open', { id: 'bot-closed' })
  assert.equal(res.ok, true)
  assert.equal(res.message, undefined)
  assert.deepEqual(cli.focusedBots, [{ botName: '个人杂项助手', sessionId: 'bot-closed' }])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a legacy store without display snapshots neither resets nor crashes, and a returning live session backfills it', async () => {
  const now = Date.now()
  const legacyReply = '旧的回复内容。'
  const legacyHash = hashText(legacyReply)
  const legacyRecord = {
    id: 'legacy-live',
    bucket: 'done',
    lastRawState: 'done',
    lastUpdatedAt: now - 120_000,
    lastReplyHash: legacyHash,
    reviewSinceAt: null,
    completedAt: now - 120_000,
    completedTurnAt: now - 120_000,
    completedReplyHash: legacyHash,
    pendingReplyAt: null,
    pendingBaseUpdatedAt: null,
    pendingBaseReplyHash: null,
    waitingForChildren: false,
    waitingChildrenBaseUpdatedAt: null,
    waitingChildrenBaseReplyHash: null,
    childrenClearedAt: null,
    lastPromptHash: null,
    lastHumanPromptAt: null,
    pendingHumanTurn: false,
    agentDelegatedPromptHash: null,
    manualReopenAt: null,
    lastSeenAt: now - 60_000
  }
  const legacyStore = { version: 1, bootstrapped: true, records: { 'legacy-live': legacyRecord } }
  const sessionsRef: { list: LiveSession[] } = { list: [] }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ storage: { 'review-store-v1': legacyStore } })

  const worker = await mountWorker(workerModule, { host })
  // Nothing can be drawn for a snapshot-less offline record, yet the store (and its sibling records) survives.
  const emptySnap = await worker.request('board.get', { refresh: true })
  assert.equal(emptySnap.error, null)
  assert.equal(emptySnap.cards.length, 0)
  const keptStore = host.data().storage['review-store-v1'] as {
    bootstrapped: boolean
    records: Record<string, unknown>
  }
  assert.equal(keptStore.bootstrapped, true)
  assert.ok(keptStore.records['legacy-live'])

  // The same session reappears live: reconcile backfills its display snapshot.
  sessionsRef.list = [
    {
      id: 'legacy-live',
      kind: 'chat',
      agent: 'claude',
      rawState: 'done',
      worktreeId: 'wt-legacy',
      workspace: '历史工作区',
      repo: 'legacy-repo',
      paneKey: 'p-legacy',
      title: '历史对话',
      lastAssistantMessage: legacyReply,
      updatedAt: now - 30_000
    }
  ]
  const liveSnap = await worker.request('board.get', { refresh: true })
  assert.equal(liveSnap.cards.find((c) => c.id === 'legacy-live')?.title, '历史对话')

  // Closing it again keeps the completed card from the snapshot captured while it was listed.
  sessionsRef.list = []
  const offlineSnap = await worker.request('board.get', { refresh: true })
  const backfilledCard = offlineSnap.cards.find((c) => c.id === 'legacy-live')
  assert.equal(backfilledCard?.bucket, 'done')
  assert.equal(backfilledCard?.title, '历史对话')
  assert.equal(backfilledCard?.workspace, '历史工作区')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('legacy snapshot-less records recover closed Bot chats and drop legacy home chats', async () => {
  const now = Date.now()
  const botChat = {
    id: 'bot-legacy-1',
    bucket: 'done',
    lastRawState: 'done',
    lastUpdatedAt: now - 2 * 60 * 60 * 1000,
    lastReplyHash: 'x',
    reviewSinceAt: null,
    completedAt: now - 2 * 60 * 60 * 1000,
    completedTurnAt: now - 2 * 60 * 60 * 1000,
    completedReplyHash: 'x',
    lastSeenAt: now - 60 * 60 * 1000
  }
  const botHome = {
    ...botChat,
    id: 'bot-legacy-home',
    completedAt: now - 3 * 60 * 60 * 1000,
    lastSeenAt: now - 90 * 60 * 1000
  }
  const plain = {
    ...botChat,
    id: 'plain-legacy',
    completedAt: now - 60 * 60 * 1000
  }
  const legacyStore = {
    version: 1,
    bootstrapped: true,
    records: { 'bot-legacy-1': botChat, 'bot-legacy-home': botHome, 'plain-legacy': plain }
  }
  const sessionsRef: { list: LiveSession[] } = { list: [] }
  const cli = makeMockCli(sessionsRef)
  cli.botHistory.set('bot-legacy-1', {
    botName: '个人杂项助手',
    agent: 'cursor',
    title: '报表联动收尾',
    home: false,
    lastActivityAt: now - 30 * 60 * 1000,
    lastSaid: '报表联动已改完，等你验收。',
    lastAsked: '改一下报表联动'
  })
  cli.botHistory.set('bot-legacy-home', {
    botName: '个人学习助手',
    agent: 'claude',
    title: 'Home',
    home: true,
    lastActivityAt: now - 4 * 60 * 60 * 1000,
    lastSaid: '主聊天回复。',
    lastAsked: '今天学什么'
  })
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({ storage: { 'review-store-v1': legacyStore } })
  const worker = await mountWorker(workerModule, { host })
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.error, null)
  // Only the ordinary Bot chat renders; the home chat is purged and the plain chat has no recoverable snapshot.
  assert.equal(snap.cards.length, 1)
  const recovered = snap.cards.find((c) => c.id === 'bot-legacy-1')
  assert.equal(recovered?.bucket, 'done')
  assert.equal(recovered?.title, '报表联动收尾')
  assert.equal(recovered?.workspace, '个人杂项助手')
  assert.equal(recovered?.repo, 'Bots')
  assert.equal(recovered?.botName, '个人杂项助手')
  assert.equal(recovered?.replyPreview, '报表联动已改完，等你验收。')
  assert.equal(recovered?.botHome, false)
  assert.equal(snap.cards.find((c) => c.id === 'bot-legacy-home'), undefined)
  assert.equal(snap.cards.find((c) => c.id === 'plain-legacy'), undefined)
  const saved = host.data().storage['review-store-v1'] as PersistedReviewStore
  assert.equal(saved.records['bot-legacy-home'], undefined)
  assert.ok(saved.records['bot-legacy-1'])
  // Attempted once per worker start, not on every poll.
  assert.equal(cli.botHistoryCalls, 1)
  await worker.request('board.get', { refresh: true })
  assert.equal(cli.botHistoryCalls, 1)

  // Offline actions and 去查看 keep working on the recovered snapshot.
  const openRes = await worker.request('card.open', { id: 'bot-legacy-1' })
  assert.equal(openRes.ok, true)
  assert.deepEqual(cli.focusedBots, [{ botName: '个人杂项助手', sessionId: 'bot-legacy-1' }])
  const archiveRes = await worker.request('card.archive', { id: 'bot-legacy-1' })
  assert.equal(archiveRes.ok, true)
  assert.equal(archiveRes.snapshot?.cards.find((c) => c.id === 'bot-legacy-1')?.archived, true)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('oversized review-store-v1 is trimmed below the soft limit on load while keeping review and working', async () => {
  const now = Date.now()
  function fatDone(id: string, lastSeenAt: number): StoredSessionRecord {
    return {
      id,
      bucket: 'done',
      snapshot: {
        kind: 'chat',
        agent: 'cursor',
        worktreeId: 'wt',
        workspace: `工作区-${id}`,
        repo: 'repo',
        paneKey: `pane-${id}`,
        title: `标题-${id}`,
        replyPreview: 'y'.repeat(8_000),
        updatedAt: lastSeenAt,
        stateStartedAt: null
      },
      lastRawState: 'done',
      lastUpdatedAt: lastSeenAt,
      lastReplyHash: '1:a',
      reviewSinceAt: null,
      completedAt: lastSeenAt,
      completedTurnAt: lastSeenAt,
      completedReplyHash: '1:a',
      lastSeenAt
    }
  }
  const slim = (id: string, bucket: 'review' | 'working', lastSeenAt: number): StoredSessionRecord => ({
    id,
    bucket,
    snapshot: {
      kind: 'chat',
      agent: 'cursor',
      worktreeId: 'wt',
      workspace: `工作区-${id}`,
      repo: 'repo',
      paneKey: `pane-${id}`,
      title: `标题-${id}`,
      replyPreview: '短',
      updatedAt: lastSeenAt,
      stateStartedAt: null
    },
    lastRawState: bucket === 'working' ? 'working' : 'done',
    lastUpdatedAt: lastSeenAt,
    lastReplyHash: '1:b',
    reviewSinceAt: bucket === 'review' ? lastSeenAt : null,
    completedAt: null,
    completedTurnAt: null,
    completedReplyHash: null,
    lastSeenAt
  })

  const records: Record<string, StoredSessionRecord> = {
    'keep-review': slim('keep-review', 'review', now - 60_000),
    'keep-working': slim('keep-working', 'working', now - 50_000)
  }
  for (let i = 0; i < 40; i += 1) {
    const id = `fat-${String(i).padStart(3, '0')}`
    records[id] = fatDone(id, now - 40 * 60_000 + i * 60_000)
  }
  const oversized: PersistedReviewStore = { version: 1, bootstrapped: true, records }
  assert.ok(storeSerializedByteLength(oversized) > STORAGE_SOFT_LIMIT_BYTES)

  const sessionsRef: { list: LiveSession[] } = { list: [] }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ storage: { 'review-store-v1': oversized } })
  const worker = await mountWorker(workerModule, { host })

  await worker.request('board.get', { refresh: true })
  const saved = host.data().storage['review-store-v1'] as PersistedReviewStore
  assert.ok(storeSerializedByteLength(saved) <= STORAGE_SOFT_LIMIT_BYTES)
  assert.ok(saved.records['keep-review'])
  assert.ok(saved.records['keep-working'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('transient listSessions failure on first run does not bootstrap empty store and flood historical chats later', async () => {
  let shouldFail = true
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'old-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-old',
        title: '历史旧对话',
        lastAssistantMessage: '很久以前的回复',
        updatedAt: 100,
        prompt: '很久以前的问题'
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessions() {
      if (shouldFail) throw new Error('Orca busy')
      return baseCli.listSessions()
    }
  })

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const failedSnap = await worker.request('board.get', { refresh: true })
  assert.ok(failedSnap.error?.includes('Orca busy'))

  // Next poll recovers -> manual-follow mode does not flood historical chats that were never watched.
  shouldFail = false
  const recoveredSnap = await worker.request('board.get', { refresh: true })
  assert.equal(recoveredSnap.error, null)
  assert.equal(recoveredSnap.counts.review, 0)
  assert.equal(recoveredSnap.counts.done, 0)
  assert.equal(recoveredSnap.cards.length, 0)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.open routes bot sessions directly through native focusBotChat without fallback banner', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-101',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'folder:bot-home',
        workspace: '总控助手',
        repo: 'Bots',
        paneKey: 'p-bot',
        title: '总控助手',
        botName: '总控助手',
        activityTitle: '日常统筹主聊天',
        lastAssistantMessage: '我是常驻侧栏的总控入口。',
        updatedAt: 5000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const snap = await worker.request('board.get', { refresh: true })
  // No real chat title available -> the Bot name is kept (never blanked).
  assert.equal(snap.cards[0].title, '总控助手')
  const res = await worker.request('card.open', { id: 'bot-101' })

  assert.equal(res.ok, true)
  assert.equal(res.message, undefined)
  assert.deepEqual(cli.focusedBots, [{ botName: '总控助手', sessionId: 'bot-101' }])
  assert.deepEqual(cli.focusedTabs, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('Bot chat cards use the real conversation title resolved by the CLI adapter, keeping the Bot name as workspace', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'd00112ae-7763-4d3f-afd5-43e1da0f4c63',
        kind: 'chat',
        agent: 'cursor',
        rawState: 'working',
        worktreeId: 'folder:bot-home',
        workspace: '个人杂项助手',
        repo: 'Bots',
        paneKey: 'structured-agent-session-d00112ae-7763-4d3f-afd5-43e1da0f4c63:a2ce6f99',
        // `orca agent list` reports the Bot's own name; the adapter has already replaced it with the real chat title.
        title: 'ecms报表联动crs的改动',
        botName: '个人杂项助手',
        lastAssistantMessage: '报表联动已经改完，等你验收。',
        updatedAt: 6000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const snap = await worker.request('board.get', { refresh: true })
  const card = snap.cards.find((c) => c.id === 'd00112ae-7763-4d3f-afd5-43e1da0f4c63')

  assert.equal(card?.title, 'ecms报表联动crs的改动')
  assert.equal(card?.workspace, '个人杂项助手')
  // Titles come from the adapter's `listSessions`, so the worker itself never runs a second CLI pass.
  assert.deepEqual(cli.botTitleCalls, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('Bot home chats never appear on the board, notify, and persisted home records are removed on refresh', async () => {
  const now = Date.now()
  const persistedHome = markCardDone(
    emptyStore(),
    {
      id: 'bot-home',
      kind: 'chat',
      agent: 'claude',
      rawState: 'done',
      worktreeId: 'folder:bot-home-wt',
      workspace: '个人学习助手',
      repo: 'Bots',
      paneKey: 'p-bot-home',
      title: '主聊天',
      lastAssistantMessage: '旧主聊天回复',
      updatedAt: now - 5000,
      botName: '个人学习助手',
      isBotHomeChat: true
    },
    now - 4000
  )
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-home',
        kind: 'chat',
        agent: 'claude',
        rawState: 'working',
        worktreeId: 'folder:bot-home-wt',
        workspace: '个人学习助手',
        repo: 'Bots',
        paneKey: 'p-bot-home',
        title: '主聊天',
        lastAssistantMessage: '',
        updatedAt: now - 1000,
        botName: '个人学习助手',
        isBotHomeChat: true
      },
      {
        id: 'bot-normal',
        kind: 'chat',
        agent: 'cursor',
        rawState: 'working',
        worktreeId: 'folder:bot-normal-wt',
        workspace: '个人杂项助手',
        repo: 'Bots',
        paneKey: 'p-bot-normal',
        title: '报表联动收尾',
        lastAssistantMessage: '',
        updatedAt: now - 1000,
        botName: '个人杂项助手'
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({
    storage: { 'review-store-v1': { version: 1, bootstrapped: true, records: persistedHome.records } },
    settings: { notifyOnReviewReady: true }
  })
  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.cards.some((c) => c.id === 'bot-home'), false)
  assert.equal(snap1.counts.working, 1)
  assert.equal(snap1.counts.review, 0)
  assert.equal(snap1.counts.done, 0)
  assert.equal(snap1.workspaces.some((w) => w.name === '个人学习助手'), false)
  assert.equal(snap1.cards.find((c) => c.id === 'bot-normal')?.botName, '个人杂项助手')
  const saved = host.data().storage['review-store-v1'] as PersistedReviewStore
  assert.equal(saved.records['bot-home'], undefined)
  assert.ok(saved.records['bot-normal'])
  assert.equal(host.callsOf('notifications.show').length, 0)

  // Home chat finishes with a new reply: still excluded and still no notification.
  sessionsRef.list = sessionsRef.list.map((s) =>
    s.id === 'bot-home'
      ? { ...s, rawState: 'done', lastAssistantMessage: '主聊天已回复', updatedAt: now + 1000 }
      : s
  )
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.cards.some((c) => c.id === 'bot-home'), false)
  assert.equal(snap2.counts.review, 0)
  assert.equal(host.callsOf('notifications.show').length, 0)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('confirming a card syncs native completed status only once no other review/working card shares the worktree', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'wt-shared-a',
        kind: 'chat',
        agent: 'claude',
        rawState: 'working',
        worktreeId: 'repo-1::/path/shared',
        workspace: '共享工作区',
        repo: 'repo-1',
        paneKey: 'p-a',
        title: '共享任务 A',
        lastAssistantMessage: 'A 已完成',
        updatedAt: 2000
      },
      {
        id: 'wt-shared-b',
        kind: 'chat',
        agent: 'claude',
        rawState: 'working',
        worktreeId: 'repo-1::/path/shared',
        workspace: '共享工作区',
        repo: 'repo-1',
        paneKey: 'p-b',
        title: '共享任务 B',
        lastAssistantMessage: 'B 已完成',
        updatedAt: 3000
      },
      {
        id: 'wt-folder-c',
        kind: 'chat',
        agent: 'cursor',
        rawState: 'working',
        worktreeId: 'folder:other-wt',
        workspace: '另一工作区',
        repo: '',
        paneKey: 'p-c',
        title: '文件夹任务 C',
        lastAssistantMessage: 'C 已完成',
        updatedAt: 4000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, {
    host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  })
  await worker.request('board.get', { refresh: true })

  const first = await worker.request('card.complete', { id: 'wt-shared-a' })
  assert.equal(first.ok, true)
  assert.deepEqual(cli.completedWorktrees, [])

  const second = await worker.request('card.complete', { id: 'wt-shared-b' })
  assert.equal(second.ok, true)
  assert.deepEqual(cli.completedWorktrees, ['repo-1::/path/shared'])

  // A pending card in a different worktree does not block this worktree's completion sync.
  const third = await worker.request('card.complete', { id: 'wt-folder-c' })
  assert.equal(third.ok, true)
  assert.deepEqual(cli.completedWorktrees, ['repo-1::/path/shared', 'folder:other-wt'])
  assert.equal(second.message, '已确认完成')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('native worktree sync failure never blocks confirming the card', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'sync-fail',
        kind: 'chat',
        agent: 'codex',
        rawState: 'working',
        worktreeId: 'folder:sync-wt',
        workspace: '同步失败测试',
        repo: '',
        paneKey: 'p-sync',
        title: '同步失败仍完成',
        lastAssistantMessage: '完成了',
        updatedAt: 2000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  cli.completeWorktreeError = 'Orca CLI 不可用'
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, {
    host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  })
  await worker.request('board.get', { refresh: true })

  const res = await worker.request('card.complete', { id: 'sync-fail' })
  assert.equal(res.ok, true)
  assert.equal(res.snapshot?.cards.find((c) => c.id === 'sync-fail')?.bucket, 'done')
  assert.equal(res.snapshot?.counts.review, 0)
  assert.equal(res.snapshot?.counts.done, 1)
  assert.ok(res.message?.includes('Orca 原生状态同步失败'))
  assert.deepEqual(cli.completedWorktrees, ['folder:sync-wt'])

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('offline confirmation uses the persisted snapshot worktreeId for native status sync', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'offline-sync',
        kind: 'chat',
        agent: 'claude',
        rawState: 'working',
        worktreeId: 'folder:offline-wt',
        workspace: '离线同步',
        repo: '',
        paneKey: 'p-offline',
        title: '离线确认',
        lastAssistantMessage: '完成了',
        updatedAt: 2000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, {
    host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  })
  await worker.request('board.get', { refresh: true })
  await worker.request('card.follow', { id: 'offline-sync', followed: true })
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '完成了', updatedAt: 3000 }
  ]
  await worker.request('board.get', { refresh: true })
  sessionsRef.list = []
  await worker.request('board.get', { refresh: true })
  const res = await worker.request('card.complete', { id: 'offline-sync' })
  assert.equal(res.ok, true)
  assert.deepEqual(cli.completedWorktrees, ['folder:offline-wt'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('running conversations appear automatically; only 后续关注 ones enter review while unfollowed ones vanish', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'run-plain',
        kind: 'chat',
        agent: 'claude',
        rawState: 'working',
        worktreeId: 'wt-plain',
        workspace: '普通对话区',
        repo: 'repo',
        paneKey: 'pane-plain',
        title: '普通运行对话',
        lastAssistantMessage: '',
        updatedAt: 1000,
        stateStartedAt: 900
      },
      {
        id: 'run-follow',
        kind: 'chat',
        agent: 'kimi',
        rawState: 'working',
        worktreeId: 'wt-follow',
        workspace: '关注区',
        repo: 'repo',
        paneKey: 'pane-follow',
        title: '要后续审查的对话',
        lastAssistantMessage: '',
        updatedAt: 1000,
        stateStartedAt: 900
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, { host: mockHost() })

  // All running conversations appear in 进行中 without sending any chat command.
  const snap1 = await worker.request('board.get', { refresh: true })
  assert.deepEqual(
    snap1.cards.map((c) => c.id).sort(),
    ['run-follow', 'run-plain']
  )
  assert.equal(snap1.counts.working, 2)
  assert.equal(snap1.counts.review, 0)
  assert.equal(snap1.cards.every((c) => c.followed === false), true)

  // Click「后续关注」on run-follow only.
  const followRes = await worker.request('card.follow', { id: 'run-follow', followed: true })
  assert.equal(followRes.ok, true)
  assert.equal(followRes.message, '已设为「后续关注」，跑完后将进入「待我审查」')
  assert.equal(followRes.snapshot?.cards.find((c) => c.id === 'run-follow')?.followed, true)
  assert.equal(followRes.snapshot?.cards.find((c) => c.id === 'run-plain')?.followed, false)

  // Both finish: followed -> 待我审查, unfollowed -> quietly gone (not review/done/archived).
  sessionsRef.list = sessionsRef.list.map((s) => ({
    ...s,
    rawState: 'done',
    lastAssistantMessage: '回复完成',
    updatedAt: 2000
  }))
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.deepEqual(
    snap2.cards.map((c) => c.id),
    ['run-follow']
  )
  assert.equal(snap2.cards[0].bucket, 'review')
  assert.equal(snap2.counts.review, 1)
  assert.equal(snap2.counts.done, 0)

  // Unfollowed card's record is dropped from storage too, and repeated polls keep it gone.
  const saved = worker.host.data().storage['review-store-v1'] as PersistedReviewStore
  assert.equal(saved.records['run-plain'], undefined)
  const snap3 = await worker.request('board.get', { refresh: true })
  assert.deepEqual(
    snap3.cards.map((c) => c.id),
    ['run-follow']
  )

  // Confirming the followed card moves it to 最近完成 as before.
  const doneRes = await worker.request('card.complete', { id: 'run-follow' })
  assert.equal(doneRes.ok, true)
  assert.equal(doneRes.snapshot?.counts.done, 1)
  assert.equal(doneRes.snapshot?.counts.review, 0)

  // Cancelling 后续关注 while running means a later finish vanishes too.
  sessionsRef.list = [
    {
      ...sessionsRef.list[0],
      id: 'run-cancel',
      rawState: 'working',
      lastAssistantMessage: '',
      updatedAt: 3000,
      stateStartedAt: 3000
    }
  ]
  const snap4 = await worker.request('board.get', { refresh: true })
  assert.equal(snap4.cards.find((c) => c.id === 'run-cancel')?.bucket, 'working')
  await worker.request('card.follow', { id: 'run-cancel', followed: true })
  const cancelRes = await worker.request('card.follow', { id: 'run-cancel', followed: false })
  assert.equal(cancelRes.ok, true)
  sessionsRef.list = [{ ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '完成了', updatedAt: 4000 }]
  const snap5 = await worker.request('board.get', { refresh: true })
  assert.deepEqual(snap5.cards.map((c) => c.id), ['run-follow'])

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('legacy auto-collected records stay on the board and can be removed without re-adding on normal prompts', async () => {
  const now = Date.now()
  const legacyRecord = {
    id: 'legacy-card',
    bucket: 'review',
    lastRawState: 'done',
    lastUpdatedAt: now - 60_000,
    lastReplyHash: 'x',
    reviewSinceAt: now - 60_000,
    completedAt: null,
    completedTurnAt: null,
    completedReplyHash: null,
    lastSeenAt: now - 30_000
  }
  const legacyStore = { version: 1, bootstrapped: true, records: { 'legacy-card': legacyRecord } }
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'legacy-card',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'wt-legacy',
        workspace: '历史工作区',
        repo: 'repo',
        paneKey: 'pane-legacy',
        title: '历史自动收录对话',
        lastAssistantMessage: '旧回复',
        updatedAt: now - 60_000,
        prompt: '旧的普通问题',
        stateStartedAt: now - 90_000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ storage: { 'review-store-v1': legacyStore } })
  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.cards.find((c) => c.id === 'legacy-card')?.bucket, 'review')

  const removeRes = await worker.request('card.remove', { id: 'legacy-card' })
  assert.equal(removeRes.ok, true)
  assert.equal(removeRes.snapshot?.cards.length, 0)
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.cards.length, 0)
  const saved = host.data().storage['review-store-v1'] as PersistedReviewStore
  assert.equal(saved.records['legacy-card'], undefined)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
