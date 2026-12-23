import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import type { BoardSnapshot } from './protocol'
import * as panelModule from './panel'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

function sampleSnapshot(recentCompletedLimit = 5): BoardSnapshot {
  return {
    cards: [
      {
        id: 'c-review',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        bucket: 'review',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-1',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p-1',
        title: '首页导航改版',
        replyPreview: '首屏方案已经改好，等你确认。',
        updatedAt: 1796400000000,
        stateStartedAt: null,
        reviewSinceAt: 1796400000000,
        completedAt: null,
        botHome: false,
        archived: false,
        archivedAt: null
      },
      {
        id: 'c-working',
        kind: 'chat',
        agent: 'codex',
        rawState: 'working',
        bucket: 'working',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-2',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-2',
        title: '自动化部署流水线重构',
        replyPreview: '',
        updatedAt: 1796400100000,
        stateStartedAt: 1796400000000,
        reviewSinceAt: null,
        completedAt: null,
        botHome: false,
        archived: false,
        archivedAt: null
      },
      {
        id: 'c-done',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        bucket: 'done',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-3',
        workspace: '运维脚本',
        repo: 'infra-ops',
        paneKey: 'p-3',
        title: '日志采集与告警复测',
        replyPreview: '已完成。',
        updatedAt: 1796390000000,
        stateStartedAt: null,
        reviewSinceAt: null,
        completedAt: 1796395000000,
        botHome: false,
        archived: false,
        archivedAt: null
      }
    ],
    workspaces: [
      { name: '前端改版', repo: 'web-client', reviewCount: 1, workingCount: 0 },
      { name: '后端接口服务', repo: 'acme-platform', reviewCount: 0, workingCount: 1 }
    ],
    focusedWorkspace: '前端改版',
    settings: {
      workspaceScope: 'all',
      recentCompletedLimit,
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: { review: 1, working: 1, done: 1, archived: 0 },
    refreshedAt: 1796400100000,
    error: null
  }
}

function findSectionHeading(
  tree: unknown,
  title: string
): { level?: number; textWeight?: string; textTone?: string; textMuted?: boolean } | null {
  if (!tree || typeof tree !== 'object') return null
  const node = tree as {
    type?: string
    props?: Record<string, unknown>
    children?: unknown[]
  }
  if (node.type === 'Heading' && node.props?.level === 3) {
    const child = (node.children ?? []).find((c) => {
      if (!c || typeof c !== 'object') return false
      const textNode = c as { type?: string; props?: Record<string, unknown>; children?: unknown[] }
      return textNode.type === 'Text' && (textNode.children ?? []).some((part) => part === title)
    }) as { props?: Record<string, unknown> } | undefined
    if (child) {
      return {
        level: 3,
        textWeight: child.props?.weight as string | undefined,
        textTone: child.props?.tone as string | undefined,
        textMuted: child.props?.muted as boolean | undefined
      }
    }
  }
  for (const child of node.children ?? []) {
    const hit = findSectionHeading(child, title)
    if (hit) return hit
  }
  return null
}

test('section headings stay level-3 and carry badge-aligned tones with muted counts', async () => {
  const snap = sampleSnapshot()
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  const working = findSectionHeading(panel.tree(), '进行中')
  const review = findSectionHeading(panel.tree(), '待我审查')
  const done = findSectionHeading(panel.tree(), '最近完成')

  assert.ok(working, '进行中 heading present')
  assert.ok(review, '待我审查 heading present')
  assert.ok(done, '最近完成 heading present')
  assert.equal(working!.textWeight, 'semibold')
  assert.equal(review!.textWeight, 'semibold')
  assert.equal(done!.textWeight, 'semibold')
  assert.equal(working!.textTone, 'danger')
  assert.equal(review!.textTone, 'warning')
  assert.equal(done!.textTone, 'success')
  assert.equal(done!.textMuted, undefined)
  // Counts stay muted and do not share the title tone.
  assert.ok(panel.find({ text: /^1 条$/ }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('shows 最近完成 by default and completes a review card on button press', async () => {
  let completedCalled: string | null = null
  const snap = sampleSnapshot()
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.complete': (input: unknown) => {
        const { id } = input as { id: string }
        completedCalled = id
        const next: BoardSnapshot = {
          ...snap,
          cards: snap.cards.map((c) => (c.id === id ? { ...c, bucket: 'done', completedAt: 1796400200000 } : c)),
          counts: { review: 0, working: 1, done: 2, archived: 0 }
        }
        return { ok: true, message: '已确认完成', snapshot: next }
      }
    }
  })

  panel = await mount(panelModule, { host })

  // Working, Review, and the persistent 最近完成 block (with the done card) are all visible.
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.ok(panel.find({ text: /自动化部署流水线重构/ }))
  assert.ok(panel.find({ text: /最近完成/ }))
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))

  // Press 确认完成 -> leaves the review queue (no more 确认完成 button) and lands in 最近完成 without a stale banner.
  await panel.press({ role: 'button', text: /确认完成/ })
  assert.equal(completedCalled, 'c-review')
  assert.equal(panel.find({ role: 'button', text: /确认完成/ }), null)
  assert.equal(panel.find({ text: /已确认完成/ }), null)
  // Two done cards are now listed in 最近完成 (the newly completed one + the sample done card).
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))
  assert.equal(panel.find({ role: 'button', text: /彻底关闭/ })?.text, '彻底关闭')
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('filters cards by workspace selection inside the recent-completed block', async () => {
  const snap = sampleSnapshot()
  const host = mockHost({
    requests: {
      'board.get': () => snap
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /最近完成/ }))
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))

  await panel.select({ label: '筛选工作区' }, '前端改版')
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.equal(panel.find({ text: /自动化部署流水线重构/ }), null)
  // The done card lives in another workspace, so it drops out of the filtered list.
  assert.equal(panel.find({ text: /日志采集与告警复测/ }), null)

  // Selecting a workspace with 0 review cards shows quick jump back to all workspaces.
  await panel.select({ label: '筛选工作区' }, '后端接口服务')
  assert.ok(panel.find({ role: 'button', text: /查看全部工作区（1）/ }))
  await panel.press({ role: 'button', text: /查看全部工作区（1）/ })
  assert.ok(panel.find({ text: /首页导航改版/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('Bot home chats are excluded from every board section', async () => {
  const base = sampleSnapshot(20)
  const botHomeDone = {
    ...base.cards[2],
    id: 'c-bot-home',
    title: '主聊天',
    workspace: '个人杂项助手',
    paneKey: 'p-bot-home',
    completedAt: 1796400090000,
    updatedAt: 1796400090000,
    botHome: true
  }
  const snap: BoardSnapshot = {
    ...base,
    cards: [
      base.cards[0],
      { ...botHomeDone, id: 'c-bot-home-review', bucket: 'review', completedAt: null, reviewSinceAt: 1796400090000 },
      botHomeDone,
      base.cards[2]
    ],
    counts: { review: 2, working: 0, done: 2, archived: 0 }
  }
  const host = mockHost({
    requests: {
      'board.get': () => snap
    }
  })
  panel = await mount(panelModule, { host })

  // The ordinary done card is listed, the Bot home chat is not — even though it is the newest completion.
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))
  assert.equal(panel.find({ text: /主聊天/ }), null)
  assert.ok(panel.find({ text: /最近完成/ }))

  assert.equal(panel.find({ text: /个人杂项助手/ }), null)
  // Header badge derives from filtered cards: only the ordinary review card counts.
  assert.ok(panel.find({ text: /待审 1/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('archiving a recent-completed card hides it and exposes the 已关闭 list with 恢复', async () => {
  let archivedId: string | null = null
  const snap = sampleSnapshot()
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.archive': (input: unknown) => {
        const { id } = input as { id: string }
        archivedId = id
        const archivedAt = 1796400300000
        const next: BoardSnapshot = {
          ...snap,
          cards: snap.cards.map((c) => (c.id === id ? { ...c, archived: true, archivedAt } : c)),
          counts: { ...snap.counts, archived: 1 }
        }
        return { ok: true, message: '已彻底关闭', snapshot: next }
      }
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))

  await panel.press({ role: 'button', text: /彻底关闭/ })
  assert.equal(archivedId, 'c-done')
  // Quiet success: no notice banner, card gone from 最近完成, 已关闭 counter shown.
  assert.equal(panel.find({ text: /日志采集与告警复测/ }), null)
  assert.equal(panel.find({ text: /已彻底关闭/ }), null)
  assert.ok(panel.find({ role: 'button', text: /已关闭 1 条/ }))
  // Archived rows only appear after expanding.
  assert.equal(panel.find({ role: 'button', text: /恢复/ }), null)

  await panel.press({ role: 'button', text: /已关闭 1 条/ })
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))
  assert.ok(panel.find({ role: 'button', text: /恢复/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('recentCompletedLimit 0 hides the whole 最近完成 block', async () => {
  const snap = sampleSnapshot(0)
  const host = mockHost({
    requests: {
      'board.get': () => snap
    }
  })

  panel = await mount(panelModule, { host })
  assert.equal(panel.find({ text: /最近完成/ }), null)
  assert.equal(panel.find({ text: /日志采集与告警复测/ }), null)
  assert.ok(panel.find({ text: /首页导航改版/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

function manyDoneSnapshot(count: number, limit: number): BoardSnapshot {
  const cards: BoardSnapshot['cards'] = []
  for (let i = 0; i < count; i += 1) {
    cards.push({
      id: `c-done-${i}`,
      kind: 'chat',
      agent: 'claude',
      rawState: 'done',
      bucket: 'done',
      needsDecision: false,
      activeChildCount: 0,
      waitingForChildren: false,
      worktreeId: `wt-${i}`,
      workspace: `工作区 ${i}`,
      repo: 'acme-platform',
      paneKey: `p-${i}`,
      title: `已完成对话 ${i}`,
      replyPreview: '已完成。',
      updatedAt: 1796400000000 - i * 1000,
      stateStartedAt: null,
      reviewSinceAt: null,
      completedAt: 1796400000000 - i * 1000,
      botHome: false,
      archived: false,
      archivedAt: null
    })
  }
  return {
    cards,
    workspaces: [],
    focusedWorkspace: null,
    settings: {
      workspaceScope: 'all',
      recentCompletedLimit: limit,
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: { review: 0, working: 0, done: count, archived: 0 },
    refreshedAt: 1796400100000,
    error: null
  }
}

function findScrollBox(tree: unknown, maxHeight: number, scroll: 'y'): boolean {
  if (!tree || typeof tree !== 'object') return false
  const node = tree as { props?: Record<string, unknown>; children?: unknown[] }
  if (node.props?.maxHeight === maxHeight && node.props?.scroll === scroll) return true
  return (node.children ?? []).some((child) => findScrollBox(child, maxHeight, scroll))
}

test('recentCompletedLimit 20 renders more than five completed cards inside a scroll area', async () => {
  const snap = manyDoneSnapshot(12, 20)
  const host = mockHost({ requests: { 'board.get': () => snap } })

  panel = await mount(panelModule, { host })

  assert.ok(panel.find({ text: /最近完成/ }))
  assert.ok(panel.find({ text: /已完成对话 0/ }))
  assert.ok(panel.find({ text: /已完成对话 11/ }))
  assert.ok(panel.findAll({ text: /已完成对话 \d+/ }).length >= 12)
  assert.ok(findScrollBox(panel.tree(), 320, 'y'))
  // The archived list is collapsed, so its own scroll area does not exist yet.
  assert.equal(findScrollBox(panel.tree(), 200, 'y'), false)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('expanded 已关闭 list is wrapped in its own scroll area', async () => {
  const base = manyDoneSnapshot(3, 20)
  const snap: BoardSnapshot = {
    ...base,
    cards: base.cards.map((c, i) => (i === 0 ? { ...c, archived: true, archivedAt: 1796400050000 } : c)),
    counts: { ...base.counts, archived: 1 }
  }
  const host = mockHost({ requests: { 'board.get': () => snap } })

  panel = await mount(panelModule, { host })
  assert.equal(findScrollBox(panel.tree(), 200, 'y'), false)

  await panel.press({ role: 'button', text: /已关闭 1 条/ })
  assert.ok(panel.find({ role: 'button', text: /恢复/ }))
  assert.ok(findScrollBox(panel.tree(), 200, 'y'))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('card subtitle drops the duplicated workspace name when the title falls back to the Bot name', async () => {
  const base = manyDoneSnapshot(1, 20)
  const botCard = { ...base.cards[0], title: '个人杂项助手', workspace: '个人杂项助手', agent: 'cursor' }
  const host = mockHost({
    requests: {
      'board.get': () => ({
        ...base,
        cards: [botCard],
        counts: { review: 0, working: 0, done: 1, archived: 0 }
      })
    }
  })

  panel = await mount(panelModule, { host })

  // Title is drawn once; the subtitle only carries the Agent, never `个人杂项助手 / Cursor`.
  assert.equal(panel.find({ text: /个人杂项助手 \/ Cursor/ }), null)
  assert.ok(panel.find({ text: /^Cursor$/ }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('Bot cards show 来自 <Bot> once and keep workspace only when it differs from the Bot name', async () => {
  const base = sampleSnapshot(20)
  const botSameWorkspace = {
    ...base.cards[0],
    id: 'c-bot-review',
    agent: 'claude',
    workspace: '旅智开发助手',
    title: '报表联动',
    botName: '旅智开发助手'
  }
  const botOtherWorkspace = {
    ...base.cards[1],
    id: 'c-bot-working',
    agent: 'claude',
    workspace: 'customer-es-id',
    title: '客户接口排查',
    botName: '旅智开发助手'
  }
  const botDone = {
    ...base.cards[2],
    id: 'c-bot-done',
    agent: 'claude',
    workspace: '旅智开发助手',
    title: '巡检验收',
    botName: '旅智开发助手'
  }
  const botArchived = {
    ...base.cards[2],
    id: 'c-bot-archived',
    agent: 'cursor',
    workspace: '旅智开发助手',
    title: '已关闭旧任务',
    botName: '旅智开发助手',
    archived: true,
    archivedAt: 1796400060000
  }
  const ordinary = { ...base.cards[0], id: 'c-ordinary' }
  const snap: BoardSnapshot = {
    ...base,
    cards: [botSameWorkspace, botOtherWorkspace, botDone, botArchived, ordinary],
    counts: { review: 2, working: 1, done: 2, archived: 1 }
  }
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  const sameWorkspaceSubtitles = panel.findAll({ text: /^来自 旅智开发助手 \/ Claude$/ })
  assert.equal(sameWorkspaceSubtitles.length, 2)
  for (const node of sameWorkspaceSubtitles) {
    assert.equal(node.props.truncate, true)
  }
  const otherWorkspaceSubtitle = panel.find({ text: /customer-es-id \/ 来自 旅智开发助手 \/ Claude/ })
  assert.ok(otherWorkspaceSubtitle)
  assert.equal(otherWorkspaceSubtitle!.props.truncate, true)
  assert.equal(panel.find({ text: /旅智开发助手 \/ 来自 旅智开发助手/ }), null)
  assert.ok(panel.find({ text: /^前端改版 \/ Antigravity$/ }))
  const boardHighlights = panel.findAll({ text: '来自 旅智开发助手' })
  assert.equal(boardHighlights.length, 3)
  for (const node of boardHighlights) {
    assert.equal(node.type, 'Text')
    assert.equal(node.props.tone, 'accent')
    assert.equal(node.props.weight, 'semibold')
  }
  const workspaceNodes = panel.findAll({ text: 'customer-es-id /' })
  assert.equal(workspaceNodes.length, 1)
  assert.equal(workspaceNodes[0].props.muted, true)
  assert.equal(workspaceNodes[0].props.tone, undefined)
  const agentNodes = panel.findAll({ text: '/ Claude' })
  assert.ok(agentNodes.length > 0)
  for (const node of agentNodes) {
    assert.equal(node.props.muted, true)
    assert.equal(node.props.tone, undefined)
  }

  await panel.press({ role: 'button', text: /已关闭 1 条/ })
  assert.ok(panel.find({ text: /^来自 旅智开发助手 \/ Cursor$/ }))
  const allHighlights = panel.findAll({ text: '来自 旅智开发助手' })
  assert.equal(allHighlights.length, 4)
  for (const node of allHighlights) {
    assert.equal(node.props.tone, 'accent')
    assert.equal(node.props.weight, 'semibold')
  }

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('ordinary cards keep muted 工作区 / Agent subtitles without Bot highlighting', async () => {
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => sampleSnapshot() } }) })

  const reviewSubtitle = panel.find({ text: '前端改版 / Antigravity' })
  const workingSubtitle = panel.find({ text: /^后端接口服务 \/ Codex \/ 已运行 / })
  const doneSubtitle = panel.find({ text: '运维脚本 / Claude' })

  for (const subtitle of [reviewSubtitle, workingSubtitle, doneSubtitle]) {
    assert.ok(subtitle)
    assert.equal(subtitle!.props.muted, true)
    assert.equal(subtitle!.props.tone, undefined)
    assert.equal(subtitle!.props.weight, undefined)
    assert.equal(subtitle!.props.truncate, undefined)
  }
  assert.equal(panel.findAll({ text: /^来自 / }).length, 0)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

function workingSnapshot(cardOverrides: Record<string, unknown> = {}): BoardSnapshot {
  const base = sampleSnapshot()
  const working = { ...base.cards[1], ...cardOverrides }
  return {
    ...base,
    cards: [working],
    counts: { review: 0, working: 1, done: 0, archived: 0 }
  }
}

test('working card shows 已运行 from the stable stateStartedAt instead of a jittering 几秒前', async () => {
  const startedAt = Date.now() - 125_000
  const snap = workingSnapshot({ stateStartedAt: startedAt, updatedAt: Date.now() - 2000 })
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  const row = panel.find({ text: /已运行/ })
  assert.ok(row, 'working card renders the 已运行 duration label')
  // The duration is derived from stateStartedAt (2m), never from the heartbeat updatedAt ("几秒前").
  assert.ok(row!.text.includes('2m'), `expected a 2m duration, got: ${row!.text}`)
  assert.equal(panel.find({ text: /几秒前/ }), null)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('working card falls back to updatedAt when stateStartedAt is missing', async () => {
  const updatedAt = Date.now() - 65_000
  const snap = workingSnapshot({ stateStartedAt: null, updatedAt })
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })

  const row = panel.find({ text: /已运行/ })
  assert.ok(row, 'working card still renders 已运行 from updatedAt')
  assert.ok(row!.text.includes('1m'), `expected a 1m duration, got: ${row!.text}`)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('移出看板 button calls card.remove and shows the removal notice', async () => {
  const base = sampleSnapshot()
  const snap: BoardSnapshot = {
    ...base,
    cards: [base.cards[0]],
    workspaces: [base.workspaces[0]],
    counts: { review: 1, working: 0, done: 0, archived: 0 }
  }
  let removedId: string | null = null
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.remove': (input: unknown) => {
        const { id } = input as { id: string }
        removedId = id
        return {
          ok: true,
          message: '已移出看板',
          snapshot: { ...snap, cards: [], counts: { review: 0, working: 0, done: 0, archived: 0 } }
        }
      }
    }
  })
  panel = await mount(panelModule, { host })

  // The panel explains the「后续关注」flow instead of command messages.
  assert.ok(panel.find({ text: /后续关注/ }))
  await panel.press({ role: 'button', text: /移出看板/ })
  assert.equal(removedId, 'c-review')
  assert.equal(panel.find({ text: /首页导航改版/ }), null)
  assert.ok(panel.find({ text: /已移出看板/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('working card toggles 后续关注 via card.follow and reflects the persisted state', async () => {
  const base = sampleSnapshot()
  let followCalls: { id: string; followed: boolean }[] = []
  const host = mockHost({
    requests: {
      'board.get': () => base,
      'card.follow': (input: unknown) => {
        const { id, followed } = input as { id: string; followed: boolean }
        followCalls.push({ id, followed })
        const snapshot: BoardSnapshot = {
          ...base,
          cards: base.cards.map((c) => (c.id === id ? { ...c, followed } : c))
        }
        return {
          ok: true,
          message: followed ? '已设为「后续关注」，跑完后将进入「待我审查」' : '已取消「后续关注」，跑完后不会进入「待我审查」',
          snapshot
        }
      }
    }
  })
  panel = await mount(panelModule, { host })

  assert.ok(panel.find({ role: 'button', text: /后续关注/ }))
  await panel.press({ role: 'button', text: /后续关注/ })
  assert.deepEqual(followCalls, [{ id: 'c-working', followed: true }])
  assert.ok(panel.find({ role: 'button', text: /已关注/ }))
  assert.ok(panel.find({ role: 'button', text: /取消关注/ }))
  assert.ok(panel.find({ text: /跑完后将进入/ }))

  await panel.press({ role: 'button', text: /取消关注/ })
  assert.deepEqual(followCalls, [
    { id: 'c-working', followed: true },
    { id: 'c-working', followed: false }
  ])
  assert.ok(panel.find({ role: 'button', text: /后续关注/ }))
  assert.ok(panel.find({ text: /跑完后不会进入/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})
