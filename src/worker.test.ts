import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { LiveSession } from './protocol'
import type { BotChatTitleEntry, FocusNativeChatOptions, OrcaCliAdapter } from './orcaCli'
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
} {
  const sentReplies: { id: string; text: string }[] = []
  const focused: string[] = []
  const focusedBots: { botName: string; sessionId: string }[] = []
  const focusedTabs: string[] = []
  const focusedTabOptions: (FocusNativeChatOptions | undefined)[] = []
  const botTitleCalls: string[] = []
  return {
    sentReplies,
    focused,
    focusedBots,
    focusedTabs,
    focusedTabOptions,
    botTitleCalls,
    async listSessions() {
      return [...sessionsRef.list]
    },
    async listBotChatTitles(botName: string): Promise<Map<string, BotChatTitleEntry>> {
      // The adapter contract: real titles are resolved inside the CLI adapter, so the worker never calls this.
      botTitleCalls.push(botName)
      return new Map()
    },
    async focusSession(s) {
      focused.push(s.id)
      return { ok: true, message: `已打开 ${s.workspace}` }
    },
    async focusBotChat(botName, sessionId) {
      focusedBots.push({ botName, sessionId })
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

  // Agent finishes reply -> automatically moves into persistent review.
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
        updatedAt: 100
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

  // Next poll recovers -> first real snapshot still seeds historical done sessions into Done!
  shouldFail = false
  const recoveredSnap = await worker.request('board.get', { refresh: true })
  assert.equal(recoveredSnap.error, null)
  assert.equal(recoveredSnap.counts.review, 0)
  assert.equal(recoveredSnap.counts.done, 1)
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
        rawState: 'done',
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
        rawState: 'done',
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
