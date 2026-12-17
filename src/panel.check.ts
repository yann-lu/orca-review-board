// Render check scenarios for `orca plugin check` and `orca plugin shot`.
import { defineCheck } from 'orca/testing'
import type { BoardSnapshot } from './protocol'

const now = Date.UTC(2026, 11, 5, 1, 10, 0)

/** Extra done cards so `orca plugin check` renders the 「最近完成」 scroll area with more than a few rows. */
const extraDoneCards = Array.from({ length: 8 }, (_, i) => ({
  id: `s-extra-${i + 1}`,
  kind: 'chat' as const,
  agent: 'claude',
  rawState: 'done' as const,
  bucket: 'done' as const,
  needsDecision: false,
  activeChildCount: 0,
  waitingForChildren: false,
  worktreeId: 'wt-3',
  workspace: '运维脚本',
  repo: 'infra-ops',
  paneKey: `p-extra-${i + 1}`,
  title: `历史完成项 ${i + 1}：日志与告警回归复测`,
  replyPreview: '复测通过，已归档到最近完成。',
  updatedAt: now - (i + 3) * 60 * 60 * 1000,
  stateStartedAt: null,
  reviewSinceAt: null,
  completedAt: now - (i + 2) * 60 * 60 * 1000,
  botHome: false,
  archived: false,
  archivedAt: null
}))

function makeSnapshot(overrides: Partial<BoardSnapshot> = {}): BoardSnapshot {
  return {
    cards: [],
    workspaces: [
      { name: '后端接口服务', repo: 'acme-platform', reviewCount: 2, workingCount: 1 },
      { name: '前端改版', repo: 'web-client', reviewCount: 1, workingCount: 0 }
    ],
    focusedWorkspace: '后端接口服务',
    settings: {
      workspaceScope: 'all',
      recentCompletedLimit: 20,
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: { review: 0, working: 0, done: 0, archived: 0 },
    refreshedAt: now,
    error: null,
    ...overrides
  }
}

export default defineCheck({
  empty: {
    requests: {
      'board.get': () => makeSnapshot()
    }
  },
  review_queue: {
    requests: {
      'board.get': () =>
        makeSnapshot({
          cards: [
            {
              id: 's-1',
              kind: 'chat',
              agent: 'antigravity',
              rawState: 'waiting',
              bucket: 'review',
              needsDecision: true,
              activeChildCount: 0,
              waitingForChildren: false,
              worktreeId: 'wt-1',
              workspace: '前端改版',
              repo: 'web-client',
              paneKey: 'p-1',
              title: '首页导航与交互方案确认',
              replyPreview: '已整理好两版首屏导航文案和按钮层级，请确认采用方案一还是方案二后再推送上线。',
              updatedAt: now - 3 * 60 * 1000,
              stateStartedAt: null,
              reviewSinceAt: now - 3 * 60 * 1000,
              completedAt: null,
              botHome: false,
              archived: false,
              archivedAt: null
            },
            {
              id: 's-2',
              kind: 'chat',
              agent: 'antigravity',
              rawState: 'done',
              bucket: 'review',
              needsDecision: false,
              activeChildCount: 0,
              waitingForChildren: false,
              worktreeId: 'wt-2',
              workspace: '后端接口服务',
              repo: 'acme-platform',
              paneKey: 'p-2',
              title: '登录鉴权中间件重构',
              replyPreview: '已完成会话刷新与权限中间件拆分，42 项集成测试全部通过，可以开始代码审查。',
              updatedAt: now - 12 * 60 * 1000,
              stateStartedAt: null,
              reviewSinceAt: now - 12 * 60 * 1000,
              completedAt: null,
              botName: '旅智开发助手',
              botHome: false,
              archived: false,
              archivedAt: null
            },
            {
              id: 's-3',
              kind: 'chat',
              agent: 'codex',
              rawState: 'done',
              bucket: 'working',
              needsDecision: false,
              activeChildCount: 2,
              waitingForChildren: true,
              worktreeId: 'wt-2',
              workspace: '后端接口服务',
              repo: 'acme-platform',
              paneKey: 'p-3',
              title: '多路并发压测与日志排查',
              replyPreview: '',
              updatedAt: now - 45 * 1000,
              stateStartedAt: now - 12 * 60 * 1000,
              reviewSinceAt: null,
              completedAt: null,
              botName: '旅智开发助手',
              botHome: false,
              archived: false,
              archivedAt: null
            },
            {
              id: 's-4',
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
              paneKey: 'p-4',
              title: '容器镜像构建提速排查',
              replyPreview: '构建耗时已从 8 分钟降到 90 秒。',
              updatedAt: now - 2 * 60 * 60 * 1000,
              stateStartedAt: null,
              reviewSinceAt: null,
              completedAt: now - 60 * 60 * 1000,
              botHome: false,
              archived: false,
              archivedAt: null
            }
          ],
          counts: { review: 2, working: 1, done: 1, archived: 0 }
        })
    }
  },
  recent_completed_closed_chat: {
    // Cards whose conversation windows were already closed: the worker now draws them from its
    // persisted snapshot, so 待我审查/最近完成/已关闭 all keep rendering after the session disappears.
    requests: {
      'board.get': () =>
        makeSnapshot({
          cards: [
            {
              id: 's-offline-review',
              kind: 'chat',
              agent: 'codex',
              rawState: 'done',
              bucket: 'review',
              needsDecision: false,
              activeChildCount: 0,
              waitingForChildren: false,
              worktreeId: 'wt-2',
              workspace: '后端接口服务',
              repo: 'acme-platform',
              paneKey: 'p-offline-review',
              title: '已关闭窗口后移回待审的对话',
              replyPreview: '离线记录仍可确认完成或继续查看。',
              updatedAt: now - 40 * 60 * 1000,
              stateStartedAt: null,
              reviewSinceAt: now - 30 * 60 * 1000,
              completedAt: null,
              botHome: false,
              archived: false,
              archivedAt: null
            },
            {
              id: 's-offline-done',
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
              paneKey: 'p-offline-done',
              title: '关闭窗口后仍保留的已完成对话',
              replyPreview: '对话窗口已关，卡片仍显示在最近完成。',
              updatedAt: now - 3 * 60 * 60 * 1000,
              stateStartedAt: null,
              reviewSinceAt: null,
              completedAt: now - 2 * 60 * 60 * 1000,
              botHome: false,
              archived: false,
              archivedAt: null
            },
            {
              id: 's-offline-archived',
              kind: 'chat',
              agent: 'cursor',
              rawState: 'done',
              bucket: 'done',
              needsDecision: false,
              activeChildCount: 0,
              waitingForChildren: false,
              worktreeId: 'wt-3',
              workspace: '运维脚本',
              repo: 'infra-ops',
              paneKey: 'p-offline-archived',
              title: '已彻底关闭的离线完成项',
              replyPreview: '彻底关闭后仍能从已关闭列表恢复。',
              updatedAt: now - 5 * 60 * 60 * 1000,
              stateStartedAt: null,
              reviewSinceAt: null,
              completedAt: now - 4 * 60 * 60 * 1000,
              botHome: false,
              archived: true,
              archivedAt: now - 3 * 60 * 60 * 1000
            }
          ],
          counts: { review: 1, working: 0, done: 2, archived: 1 }
        })
    }
  },
  recent_completed: {
    requests: {
      'board.get': () =>
        makeSnapshot({
          settings: {
            workspaceScope: 'all',
            recentCompletedLimit: 20,
            showLastReply: true,
            notifyOnReviewReady: false,
            hiddenWorkspaces: []
          },
          cards: [
            {
              // Ordinary Bot conversation: highlighted「来自 <Bot名>」without repeating its workspace.
              id: 's-bot-chat',
              kind: 'chat',
              agent: 'cursor',
              rawState: 'done',
              bucket: 'done',
              needsDecision: false,
              activeChildCount: 0,
              waitingForChildren: false,
              worktreeId: 'wt-bot',
              workspace: '个人杂项助手',
              repo: 'Bots',
              paneKey: 'p-bot-chat',
              title: '报表联动收尾',
              replyPreview: '报表联动已改完，等你验收。',
              updatedAt: now - 30 * 1000,
              stateStartedAt: null,
              reviewSinceAt: null,
              completedAt: now - 20 * 1000,
              botName: '个人杂项助手',
              botHome: false,
              archived: false,
              archivedAt: null
            },
            {
              id: 's-4',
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
              paneKey: 'p-4',
              title: '继续在同一个工作区（/Users/luyan/workspace/workspace_2026/orca-review-board）做布局修复验证',
              replyPreview: '构建耗时已从 8 分钟降到 90 秒。',
              updatedAt: now - 2 * 60 * 60 * 1000,
              stateStartedAt: null,
              reviewSinceAt: null,
              completedAt: now - 60 * 60 * 1000,
              botHome: false,
              archived: false,
              archivedAt: null
            },
            ...extraDoneCards,
            {
              id: 's-5',
              kind: 'chat',
              agent: 'codex',
              rawState: 'done',
              bucket: 'done',
              needsDecision: false,
              activeChildCount: 0,
              waitingForChildren: false,
              worktreeId: 'wt-2',
              workspace: '后端接口服务',
              repo: 'acme-platform',
              paneKey: 'p-5',
              title: '登录日志脱敏脚本',
              replyPreview: '脱敏规则已覆盖手机号与邮箱字段。',
              updatedAt: now - 5 * 60 * 60 * 1000,
              stateStartedAt: null,
              reviewSinceAt: null,
              completedAt: now - 4 * 60 * 60 * 1000,
              botName: '旅智开发助手',
              archived: true,
              archivedAt: now - 3 * 60 * 60 * 1000
            }
          ],
          counts: { review: 0, working: 0, done: 3 + extraDoneCards.length, archived: 1 }
        })
    }
  }
})
