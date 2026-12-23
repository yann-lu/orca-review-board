// Orca right-sidebar Review Board panel (Chinese, high information scent).
// Primary view shows「进行中」and「待我审查」, followed by a compact「最近完成」list
// where each row can be reopened, permanently closed (archived), or opened.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  EmptyState,
  Heading,
  IconButton,
  Input,
  Markdown,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  update,
  type PanelContext
} from 'orca'
import type { BoardSnapshot, ReviewCard, WorkspaceScopeSetting } from './protocol'

const ALL_WORKSPACES = '__all__'
const FOCUSED_WORKSPACE = '__focused__'

const board = atom<BoardSnapshot | null>(null)
const loading = atom<boolean>(true)
const workspaceFilter = atom<string>('workspaceFilter', ALL_WORKSPACES, { persist: 'plugin' })
const lastSettingsScope = atom<WorkspaceScopeSetting | null>('lastSettingsScope', null, { persist: 'plugin' })
const notice = atom<{ tone: 'success' | 'warning' | 'danger' | 'neutral'; text: string } | null>(null)
const replyingId = atom<string | null>(null)
const replyDraft = atom<string>('')
const busyIds = atom<Record<string, boolean>>({})
const expandedId = atom<string | null>(null)
const expandedUpdatedAt = atom<number>(0)
const expandedText = atom<string>('')
const loadingDetail = atom<boolean>(false)
const archivedExpanded = atom<boolean>(false)

let detailSeq = 0

function setBusy(id: string, flag: boolean): void {
  update(busyIds, (prev) => {
    const next = { ...prev }
    if (flag) next[id] = true
    else delete next[id]
    return next
  })
}

function agentLabel(agent: string): string {
  const map: Record<string, string> = {
    antigravity: 'Antigravity',
    codex: 'Codex',
    claude: 'Claude',
    opencode: 'OpenCode',
    cursor: 'Cursor'
  }
  return map[agent.toLowerCase()] || agent
}

/**
 * Card subtitle. Ordinary conversations keep the muted `工作区 / Agent` line (or just `Agent` when
 * the title already IS the workspace name). Bot conversations keep workspace and Agent muted while
 * highlighting `来自 <Bot名>` with the theme accent, and omit the workspace when it matches the Bot.
 */
function CardSubtitle({ card, runningAt }: { card: ReviewCard; runningAt?: number }) {
  const agent = agentLabel(card.agent)
  const botName = (card.botName || '').trim()
  const workspace = (card.workspace || '').trim()
  const running =
    runningAt && runningAt > 0 ? (
      <>
        {' / 已运行 '}
        <RelativeTime at={runningAt} format="duration" muted />
      </>
    ) : null

  if (!botName) {
    return (
      <Text size="xs" muted>
        {card.title === card.workspace ? agent : `${card.workspace} / ${agent}`}
        {running}
      </Text>
    )
  }

  const showWorkspace = Boolean(workspace) && workspace.toLowerCase() !== botName.toLowerCase()
  return (
    <Text size="xs" truncate>
      {showWorkspace ? <Text muted>{`${workspace} / `}</Text> : null}
      <Text tone="accent" weight="semibold">
        {`来自 ${botName}`}
      </Text>
      {agent ? <Text muted>{` / ${agent}`}</Text> : null}
      {running ? <Text muted>{running}</Text> : null}
    </Text>
  )
}

function syncScopeSetting(snap: BoardSnapshot): void {
  const nextScope = snap.settings.workspaceScope
  const prevScope = read(lastSettingsScope)
  if (prevScope === nextScope) return
  set(lastSettingsScope, nextScope)
  const current = read(workspaceFilter)
  if (current === ALL_WORKSPACES || current === FOCUSED_WORKSPACE) {
    set(workspaceFilter, nextScope === 'focused' ? FOCUSED_WORKSPACE : ALL_WORKSPACES)
  }
}

function reconcileTransientUi(snap: BoardSnapshot): void {
  const repId = read(replyingId)
  if (repId) {
    const card = snap.cards.find((c) => c.id === repId)
    // Only discard an unsent reply draft if the card is gone or explicitly completed (preserve draft during transient flickers).
    if (!card || card.bucket === 'done') {
      set(replyingId, null)
      set(replyDraft, '')
    }
  }
  const expId = read(expandedId)
  if (expId) {
    const card = snap.cards.find((c) => c.id === expId)
    if (!card || card.bucket !== 'review' || (card.updatedAt > 0 && card.updatedAt !== read(expandedUpdatedAt))) {
      set(expandedId, null)
      set(expandedUpdatedAt, 0)
      set(expandedText, '')
      set(loadingDetail, false)
    }
  }
}

function applySnapshot(snap: BoardSnapshot): void {
  set(board, snap)
  syncScopeSetting(snap)
  reconcileTransientUi(snap)
  set(loading, false)
}

async function fetchBoard(refresh: boolean): Promise<void> {
  if (!read(board)) set(loading, true)
  try {
    const snap = await plugin.request('board.get', { refresh })
    applySnapshot(snap)
    if (refresh) set(notice, null)
  } catch (err) {
    set(notice, { tone: 'danger', text: `刷新失败：${(err as Error).message}` })
    set(loading, false)
  }
}

async function handleComplete(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.complete', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, null)
    } else {
      set(notice, { tone: 'danger', text: res.message || '确认完成失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `确认完成失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleReopen(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.reopen', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, null)
    } else {
      set(notice, { tone: 'danger', text: res.message || '移回待审失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `移回待审失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleArchive(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.archive', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    // Silent on success (same as「确认完成」) to avoid banner noise.
    if (res.ok) {
      set(notice, null)
    } else {
      set(notice, { tone: 'danger', text: res.message || '彻底关闭失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `彻底关闭失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleUnarchive(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.unarchive', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, null)
    } else {
      set(notice, { tone: 'danger', text: res.message || '恢复失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `恢复失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleRemove(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.remove', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, { tone: 'success', text: res.message || '已移出看板' })
    } else {
      set(notice, { tone: 'danger', text: res.message || '移出看板失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `移出看板失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleFollow(id: string, followed: boolean): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.follow', { id, followed })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, {
        tone: 'success',
        text:
          res.message ||
          (followed ? '已设为「后续关注」，跑完后将进入「待我审查」' : '已取消「后续关注」')
      })
    } else {
      set(notice, { tone: 'danger', text: res.message || '设置后续关注失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `设置后续关注失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleOpen(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.open', { id })
    if (res.message) {
      set(notice, { tone: res.ok ? 'neutral' : 'warning', text: res.message })
    } else if (res.ok) {
      set(notice, null)
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `打开工作区失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleToggleDetail(card: ReviewCard): Promise<void> {
  if (read(expandedId) === card.id) {
    detailSeq += 1
    set(expandedId, null)
    set(expandedUpdatedAt, 0)
    set(expandedText, '')
    set(loadingDetail, false)
    return
  }
  const reqId = ++detailSeq
  set(expandedId, card.id)
  set(expandedUpdatedAt, card.updatedAt)
  set(expandedText, card.replyPreview)
  set(loadingDetail, true)
  try {
    const res = await plugin.request('card.detail', { id: card.id })
    if (detailSeq === reqId && read(expandedId) === card.id) {
      set(expandedText, res.ok ? res.text : res.error || card.replyPreview || '读取失败')
    }
  } catch (err) {
    if (detailSeq === reqId && read(expandedId) === card.id) {
      set(expandedText, `读取失败：${(err as Error).message}`)
    }
  } finally {
    if (detailSeq === reqId) {
      set(loadingDetail, false)
    }
  }
}

async function handleSendReply(id: string): Promise<void> {
  const text = read(replyDraft).trim()
  if (!text) return
  setBusy(id, true)
  try {
    const res = await plugin.request('card.reply', { id, text })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(replyingId, null)
      set(replyDraft, '')
      set(notice, null)
    } else {
      set(notice, { tone: 'danger', text: res.message || '发送回复失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `发送回复失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('board.changed', (snap) => {
      applySnapshot(snap)
    })
  )
  void fetchBoard(true)
}

function ReviewCardView({
  card,
  showLastReply
}: {
  card: ReviewCard
  showLastReply: boolean
}) {
  const isBusy = Boolean(read(busyIds)[card.id])
  const isReplying = read(replyingId) === card.id
  const isExpanded = read(expandedId) === card.id
  const detail = read(expandedText)
  const detailLoading = read(loadingDetail)
  const draft = read(replyDraft)
  const displayTime = card.reviewSinceAt ?? card.updatedAt

  return (
    <Box
      direction="column"
      gap="xs"
      padding="sm"
      border={card.needsDecision ? 'danger' : 'warning'}
      radius="md"
      background="card"
    >
      <Row justify="between" align="center" gap="xs">
        <Box grow shrink minWidth={0}>
          <Text weight="semibold" truncate>
            {card.title}
          </Text>
        </Box>
        <Box direction="row" gap="xs" align="center" shrink={false}>
          <Badge tone={card.needsDecision ? 'danger' : 'warning'}>
            {card.needsDecision ? '需你拍板' : '待审查'}
          </Badge>
        </Box>
      </Row>

      <Row justify="between" align="center" gap="xs" wrap>
        <Box grow shrink minWidth={0}>
          <CardSubtitle card={card} />
        </Box>
        {displayTime > 0 ? (
          <Text size="xs" muted>
            <RelativeTime at={displayTime} muted />
          </Text>
        ) : null}
      </Row>

      {showLastReply && (isExpanded || card.replyPreview) ? (
        isExpanded ? (
          <Box direction="column" gap="xs" padding="xs" background="muted" radius="sm" maxHeight={260} scroll="y">
            {detailLoading ? <Spinner label="读取完整回复" /> : <Markdown content={detail} />}
          </Box>
        ) : (
          <Text size="xs" muted>
            {card.replyPreview}
          </Text>
        )
      ) : null}

      <Row gap="xs" wrap align="center">
        {!card.needsDecision ? (
          <Button
            size="xs"
            tone="success"
            variant="solid"
            icon="check"
            disabled={isBusy}
            onPress={() => handleComplete(card.id)}
          >
            确认完成
          </Button>
        ) : null}
        <Button
          size="xs"
          tone={card.needsDecision ? 'danger' : undefined}
          variant={card.needsDecision ? 'solid' : 'outline'}
          icon="open-external"
          disabled={isBusy}
          onPress={() => handleOpen(card.id)}
        >
          {card.needsDecision ? '去处理' : '去查看'}
        </Button>
        {card.kind === 'chat' ? (
          <Button
            size="xs"
            variant="ghost"
            icon="edit"
            disabled={isBusy}
            onPress={() => {
              if (isReplying) {
                set(replyingId, null)
                set(replyDraft, '')
              } else {
                set(replyingId, card.id)
                set(replyDraft, '')
              }
            }}
          >
            {isReplying ? '收起' : '回复'}
          </Button>
        ) : null}
        {showLastReply ? (
          <Button size="xs" variant="ghost" disabled={isBusy} onPress={() => handleToggleDetail(card)}>
            {isExpanded ? '收起摘要' : '看全文'}
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          disabled={isBusy}
          tooltip="仅从看板移除这条记录"
          onPress={() => handleRemove(card.id)}
        >
          移出看板
        </Button>
      </Row>

      {isReplying ? (
        <Row gap="xs" align="center">
          <Box grow>
            <Input
              label="快捷回复"
              labelHidden
              placeholder="输入回复，回车发送"
              value={draft}
              disabled={isBusy}
              onChange={(val) => set(replyDraft, val)}
              onSubmit={() => handleSendReply(card.id)}
            />
          </Box>
          <Button
            size="xs"
            tone="accent"
            variant="solid"
            disabled={isBusy || !draft.trim()}
            onPress={() => handleSendReply(card.id)}
          >
            发送
          </Button>
        </Row>
      ) : null}
    </Box>
  )
}

function WorkingCardView({ card }: { card: ReviewCard }) {
  const isBusy = Boolean(read(busyIds)[card.id])
  // `stateStartedAt` is stable for the whole turn; `updatedAt` is just a heartbeat that every few
  // seconds jumps to "now", which made the label flash like a resetting countdown.
  const startedAt = card.stateStartedAt ?? card.updatedAt
  const reviewerTag = card.delegatedReviewerName
    ? card.delegatedReviewerName.length <= 8
      ? `交 ${card.delegatedReviewerName} 审`
      : '交上游主控审'
    : null
  const statusLabel =
    card.activeChildCount > 0 && card.rawState !== 'working'
      ? `等 ${card.activeChildCount} 个子任务`
      : card.waitingForChildren && card.rawState !== 'working'
        ? '子任务收尾中'
        : card.activeChildCount > 0
          ? `进行中 / ${card.activeChildCount} 子任务`
          : reviewerTag ?? '进行中'
  return (
    <Box direction="column" gap="xs" padding="sm" border radius="md" background="muted">
      <Row justify="between" align="center" gap="xs">
        <Box grow shrink minWidth={0}>
          <Text weight="medium" truncate>
            {card.title}
          </Text>
        </Box>
        <Box direction="row" gap="xs" align="center" shrink={false}>
          <Badge tone="accent">{statusLabel}</Badge>
        </Box>
      </Row>
      <Row justify="between" align="center" gap="xs" wrap>
        <Box grow shrink minWidth={0}>
          <CardSubtitle card={card} runningAt={startedAt > 0 ? startedAt : undefined} />
        </Box>
        <Box direction="row" gap="xs" align="center" shrink={false} wrap>
          <Button
            size="xs"
            tone={card.followed ? 'success' : 'accent'}
            variant={card.followed ? 'outline' : 'solid'}
            icon={card.followed ? 'check' : 'bell'}
            disabled={isBusy}
            tooltip={
              card.followed
                ? '已关注：跑完后会进入「待我审查」，点击可取消关注'
                : '点击「后续关注」：跑完后会进入「待我审查」'
            }
            onPress={() => handleFollow(card.id, card.followed !== true)}
          >
            {card.followed ? '已关注 · 取消关注' : '后续关注'}
          </Button>
          <Button size="xs" variant="ghost" icon="open-external" disabled={isBusy} onPress={() => handleOpen(card.id)}>
            去查看
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={isBusy}
            tooltip="仅从看板移除这条记录"
            onPress={() => handleRemove(card.id)}
          >
            移出看板
          </Button>
        </Box>
      </Row>
    </Box>
  )
}

function RecentCompletedRow({ card }: { card: ReviewCard }) {
  const isBusy = Boolean(read(busyIds)[card.id])
  const completedAt = card.completedAt ?? card.updatedAt
  return (
    <Box direction="column" gap="xs" padding="sm" border radius="md">
      <Row justify="between" align="center" gap="xs" wrap>
        <Box grow shrink minWidth={0}>
          <Text weight="medium" truncate>
            {card.title}
          </Text>
        </Box>
        <Box direction="row" gap="xs" align="center" shrink={false} wrap>
          <Button size="xs" variant="ghost" disabled={isBusy} onPress={() => handleReopen(card.id)}>
            移回待审
          </Button>
          <Button size="xs" variant="ghost" disabled={isBusy} onPress={() => handleArchive(card.id)}>
            彻底关闭
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={isBusy}
            tooltip="仅从看板移除这条记录"
            onPress={() => handleRemove(card.id)}
          >
            移出看板
          </Button>
          <Button
            size="xs"
            variant="ghost"
            icon="open-external"
            disabled={isBusy}
            onPress={() => handleOpen(card.id)}
          >
            去查看
          </Button>
        </Box>
      </Row>
      <Row justify="between" align="center" gap="xs" wrap>
        <Box grow shrink minWidth={0}>
          <CardSubtitle card={card} />
        </Box>
        {completedAt > 0 ? (
          <Text size="xs" muted>
            <RelativeTime at={completedAt} muted />
          </Text>
        ) : null}
      </Row>
    </Box>
  )
}

function ArchivedRow({ card }: { card: ReviewCard }) {
  const isBusy = Boolean(read(busyIds)[card.id])
  return (
    <Row justify="between" align="center" gap="xs">
      <Box grow shrink minWidth={0}>
        <Text size="xs" truncate>
          {card.title}
        </Text>
        {card.botName ? (
          <CardSubtitle card={card} />
        ) : null}
      </Box>
      <Box direction="row" shrink={false} gap="xs">
        <Button
          size="xs"
          variant="ghost"
          disabled={isBusy}
          tooltip="仅从看板移除这条记录"
          onPress={() => handleRemove(card.id)}
        >
          移出看板
        </Button>
        <Button size="xs" variant="ghost" disabled={isBusy} onPress={() => handleUnarchive(card.id)}>
          恢复
        </Button>
      </Box>
    </Row>
  )
}

/**
 * Section header: keep Heading level=3 for check/summary, but nest a semibold Text so the
 * label can take a badge-aligned tone (Heading itself has no tone/weight props).
 * Working=danger, review=warning, done=success; count stays muted so it never competes.
 */
function SectionHeading({
  title,
  count,
  tone,
  muted
}: {
  title: string
  count: number
  tone?: 'accent' | 'warning' | 'success' | 'neutral' | 'danger'
  muted?: boolean
}) {
  return (
    <Row justify="between" align="center" gap="xs">
      <Heading level={3}>
        <Text weight="semibold" tone={tone} muted={muted}>
          {title}
        </Text>
      </Heading>
      <Text size="xs" muted>
        {count} 条
      </Text>
    </Row>
  )
}

export default function Panel() {
  const snap = read(board)
  const isLoading = read(loading)
  const selectedWs = read(workspaceFilter)
  const msg = read(notice)

  if (isLoading && !snap) {
    return (
      <Stack gap="md">
        <Row gap="sm" align="center">
          <Spinner label="加载审查看板" />
          <Text muted>正在同步各工作区对话...</Text>
        </Row>
      </Stack>
    )
  }

  const data: BoardSnapshot = snap ?? {
    cards: [],
    workspaces: [],
    focusedWorkspace: null,
    settings: {
      workspaceScope: 'all',
      recentCompletedLimit: 20,
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: { review: 0, working: 0, done: 0, archived: 0 },
    refreshedAt: 0,
    error: null
  }

  const wsOptions = [
    { value: ALL_WORKSPACES, label: `全部工作区（待审 ${data.counts.review} / 运行 ${data.counts.working}）` },
    {
      value: FOCUSED_WORKSPACE,
      label: data.focusedWorkspace ? `跟随当前工作区：${data.focusedWorkspace}` : '跟随当前工作区'
    },
    ...data.workspaces.map((w) => {
      const stats: string[] = []
      if (w.reviewCount > 0) stats.push(`待审 ${w.reviewCount}`)
      if (w.workingCount > 0) stats.push(`运行 ${w.workingCount}`)
      const suffix = stats.length > 0 ? `（${stats.join(' / ')}）` : ''
      return { value: w.name, label: `${w.name}${suffix}` }
    })
  ]

  // Derive effectiveWorkspace strictly from validFilter so dropdown and list never disagree.
  const validFilter = wsOptions.some((o) => o.value === selectedWs) ? selectedWs : ALL_WORKSPACES
  const effectiveWorkspace =
    validFilter === FOCUSED_WORKSPACE
      ? data.focusedWorkspace
      : validFilter === ALL_WORKSPACES
        ? null
        : validFilter

  // Bot home chats never reach the board; filtering here also keeps stale snapshots out.
  const nonHomeCards = data.cards.filter((c) => !c.botHome)
  const visibleCards = effectiveWorkspace
    ? nonHomeCards.filter((c) => c.workspace === effectiveWorkspace)
    : nonHomeCards

  const reviewCards = visibleCards.filter((c) => c.bucket === 'review')
  const workingCards = visibleCards.filter((c) => c.bucket === 'working')
  const doneCards = visibleCards.filter((c) => c.bucket === 'done')
  // Keep the guard for stale snapshots so Bot home chats never show up in 最近完成 / 已关闭.
  const closableDoneCards = doneCards.filter((c) => !c.botHome)
  const archivedCards = closableDoneCards.filter((c) => c.archived)
  const recentLimit = data.settings.recentCompletedLimit
  const recentCompletedCards =
    recentLimit > 0
      ? closableDoneCards
          .filter((c) => !c.archived)
          .sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt))
          .slice(0, recentLimit)
      : []
  const showArchivedToggle = archivedCards.length > 0

  return (
    <Box direction="column" minWidth={0}>
      <Stack gap="md">
        <Row justify="between" align="center" gap="xs">
          <Box grow shrink minWidth={0}>
            <Row gap="xs" align="center" wrap>
              <Heading level={2}>审查看板</Heading>
              <Badge tone={reviewCards.length > 0 ? 'warning' : 'success'}>待审 {reviewCards.length}</Badge>
              {workingCards.length > 0 ? <Badge tone="accent">进行中 {workingCards.length}</Badge> : null}
            </Row>
          </Box>
          <Box direction="row" shrink={false}>
            <IconButton
              icon="refresh"
              label="刷新看板"
              tooltip="立即重新同步对话状态"
              size="xs"
              variant="ghost"
              onPress={() => fetchBoard(true)}
            />
          </Box>
        </Row>

        <Select
          label="筛选工作区"
          labelHidden
          value={validFilter}
          options={wsOptions}
          onChange={(val) => {
            set(workspaceFilter, val)
            set(notice, null)
          }}
        />

        <Text size="xs" muted>
          正在运行的对话会自动出现在「进行中」；点击卡片上的「后续关注」后，跑完才会进入「待我审查」，未关注的跑完后自动从看板消失。
        </Text>

        {data.error ? (
          <Callout tone="danger" title="同步受阻" icon="error">
            <Text size="xs">{data.error}</Text>
          </Callout>
        ) : null}

        {msg ? (
          <Callout tone={msg.tone} icon={msg.tone === 'danger' ? 'error' : msg.tone === 'success' ? 'check' : 'info'}>
            <Row justify="between" align="center" gap="xs">
              <Box grow shrink minWidth={0}>
                <Text size="xs">{msg.text}</Text>
              </Box>
              <IconButton icon="close" label="关闭提示" size="xs" variant="ghost" onPress={() => set(notice, null)} />
            </Row>
          </Callout>
        ) : null}

        <Stack gap="sm">
          <SectionHeading title="进行中" count={workingCards.length} tone="danger" />

          {workingCards.length === 0 ? (
            <Text size="xs" muted>
              当前没有正在运行的对话；新开始的运行会自动出现在这里。
            </Text>
          ) : (
            <Stack gap="xs">
              {workingCards.map((card) => (
                <WorkingCardView key={card.id} card={card} />
              ))}
            </Stack>
          )}
        </Stack>

        <Separator />

        <Stack gap="sm">
          <SectionHeading title="待我审查" count={reviewCards.length} tone="warning" />

          {reviewCards.length === 0 ? (
            <EmptyState
              icon="check"
              title={effectiveWorkspace ? `「${effectiveWorkspace}」暂无待审查` : '暂无待审查对话'}
              description={
                effectiveWorkspace && data.counts.review > 0
                  ? `其他工作区还有 ${data.counts.review} 条待审查对话。`
                  : '在有对话跑完前，先到「进行中」卡片上点「后续关注」，它跑完后就会出现在这里等待审查。'
              }
            >
              {effectiveWorkspace && data.counts.review > 0 ? (
                <Button size="xs" variant="outline" onPress={() => set(workspaceFilter, ALL_WORKSPACES)}>
                  {`查看全部工作区（${data.counts.review}）`}
                </Button>
              ) : null}
            </EmptyState>
          ) : (
            <Stack gap="xs">
              {reviewCards.map((card) => (
                <ReviewCardView key={card.id} card={card} showLastReply={data.settings.showLastReply} />
              ))}
            </Stack>
          )}
        </Stack>

        {recentLimit > 0 ? (
          <>
            <Separator />
            <Stack gap="sm">
              <SectionHeading title="最近完成" count={recentCompletedCards.length} tone="success" />

              {recentCompletedCards.length === 0 ? (
                <Text size="xs" muted>
                  暂无已完成的对话；确认完成或移回的对话会出现在这里。
                </Text>
              ) : (
                <Box direction="column" minWidth={0} maxHeight={320} scroll="y">
                  <Stack gap="xs">
                    {recentCompletedCards.map((card) => (
                      <RecentCompletedRow key={card.id} card={card} />
                    ))}
                  </Stack>
                </Box>
              )}

              {showArchivedToggle ? (
                <Stack gap="xs">
                  <Button
                    size="xs"
                    variant="ghost"
                    onPress={() => set(archivedExpanded, !read(archivedExpanded))}
                  >
                    {`已关闭 ${archivedCards.length} 条`}
                  </Button>
                  {read(archivedExpanded) ? (
                    <Box direction="column" maxHeight={200} scroll="y">
                      <Stack gap="xs">
                        {archivedCards.map((card) => (
                          <ArchivedRow key={card.id} card={card} />
                        ))}
                      </Stack>
                    </Box>
                  ) : null}
                </Stack>
              ) : null}
            </Stack>
          </>
        ) : null}
      </Stack>
    </Box>
  )
}
