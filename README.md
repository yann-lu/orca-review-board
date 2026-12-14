# Orca 对话审查看板（Review Board for Orca）

在 Orca 里同时跑 5 到 10 个 Agent 对话和编排子任务时，原生的完成状态只有一个绿勾：点进去看一眼未读就没了，或者刚切去别的工作区就忘了哪几个回复还没验收。

**对话审查看板** 是一个纯本地运行的 Orca 原生插件，在右侧栏和底栏为你增加一个持久化的「待我审查」中间态，把真正需要你本人拍板或验收的对话干净地收拢到一起。

![审查看板：进行中、待我审查、最近完成](./docs/review-board.png)

## 为什么用起来顺手

1. **三态分离，点开看也不误消**
   - **进行中**：正在运行，或正在等待下游子任务收尾的对话。
   - **待我审查**：助手回复完成，或遇到权限/决策阻塞（标红置顶「需你拍板」）时自动进入。无论点进去看多少次、重启 Orca，只要你没回复也没手动点「确认完成」，卡片就会一直留在队列里。
   - **已完成**：手动点「确认完成」后进入「最近完成」区块（默认常驻显示最近 20 条，条数可在插件设置里调整，超出部分在区块内滚动查看）。每条都能「移回待审」、「彻底关闭」或「去查看」；「彻底关闭」只影响这一块的展示，误点后还能从区块底部的「已关闭 N 条」里「恢复」。
   - **关闭窗口也不丢**：关掉对话窗口、收起工作区之后，已完成的卡片仍会留在「最近完成」；「移回待审」「彻底关闭/恢复」照常可用。看板只保存卡片需要的展示摘要（标题、工作区、最后回复预览等），不保存完整对话内容；超过 7 天未再出现在 Orca 会话列表里的记录会自动清理。若已完成记录过多导致存储接近上限，会丢掉最旧的已完成项（待审与进行中保留），以免写入失败导致插件崩溃。
2. **听得懂 Orca 多层编排，谁派的活归谁审**
   - 自动解析 `orca_session_id:`、`bot:`、`run:`、`structworker_`、`dispatch:` 及 `agent launch` 委托关系。
   - 凡是 Bot 或主控派出去、完工后回传给上游的子会话，自动归由上游主控审查，不再把你的「待我审查」刷屏。
   - 凡是主控下面还有活跃子任务（支持跨多层多跳传播），主控会一直停在「进行中（等 N 个子任务）」，等全部子任务收口并吐出最终总结后，才一次性进入「待我审查」。
   - 如果你在某个常驻会话里亲自提了问，中途被其他 Agent 插队发消息，看板会严格保留你的直接提问，绝不误吞。
3. **一步直达，也能在侧栏直接看完、直接回**
   - 点击「去查看」直接跳进对应工作区的目标对话标签页或 Bot 主聊天窗。对话窗口已关闭时，会尽量重新打开 Bot 聊天或切到对应工作区，并明确提示原对话需要手动重新打开。
   - 点击「看全文」在右侧栏直接展开 Markdown 完整回复；点击「回复」原地发出追问，状态立刻切回「进行中」。
   - 底部状态栏实时显示待审查与进行中数量，点击或按 `Cmd+Option+R`（Windows/Linux 为 `Ctrl+Alt+R`）随时呼出或收起。

## 安装方式（无需 npx，无需手动编译）

要求 Orca 版本 `>= 1.4.248`。不需要跑 `npx` 或 `npm install`，Orca 原生内置插件安装与即时编译：

### 方式一：直接在 Orca 里跟任意 Agent 说一句话（最省事）

打开任意 Orca 对话框，直接发送：

> 帮我安装并启用 Orca 插件 `ahang008/orca-review-board`

Agent 会调用 Orca 官方插件命令列出本插件申请的 6 项本地权限并请你确认，确认后即可自动安装启用。

### 方式二：终端一行命令安装

```bash
orca plugin install ahang008/orca-review-board
```

首次安装因为插件包含后台状态同步进程，Orca 会先安全拦截并打印权限清单与一条带 `--approve <指纹>` 的确认命令；核对无误后复制执行那条命令即可启用。后续升级只需运行：

```bash
orca plugin update ahang008.review-board
```

### 方式三：图形界面安装

在 Orca 中打开 **Settings -> Plugins -> Install from GitHub**，输入 `ahang008/orca-review-board` 按提示授权即可。

## 权限与隐私说明

本插件 **100% 本地运行，不发起任何外部网络请求，不调用第三方接口，不上传任何对话内容**。清单仅申请 6 项必要本地能力：

- `storage:own`：在插件私有存储目录持久化每条对话的审查状态。
- `settings:own`：读写插件自带设置项（默认工作区范围、「最近完成」显示条数、是否显示摘要、桌面通知、忽略工作区列表）。
- `agent:read`：监听助手状态变化事件。
- `workspace:read` / `workspace:write`：读取工作区列表并在点击「去查看」时切到对应工作区。
- `notifications:show`：可选弹出系统桌面通知（默认关闭）。

## 插件设置项

在 Orca 的插件设置中可按需调整：

- **默认工作区范围**：查看全部工作区，或默认跟随当前工作区。
- **「最近完成」显示条数**：「待我审查」下方常驻的「最近完成」列表最多加载几条（按完成时间倒序，默认 20，范围 0–200）。超出部分在该区块内滚动查看；填 0 则整块隐藏；填更大的数字可以随时从已完成里找回旧对话。
- **显示助手最后回复摘要**：在「待我审查」卡片内直接预览回复要点。
- **进入待审查时桌面提醒**：默认关闭，开启后有新待审对话时弹出系统通知。
- **忽略的工作区名称**：用逗号隔开不想跟踪的工作区名称。

「最近完成」里的「彻底关闭」只影响该区块的展示：被关闭的条目会收进区块底部的「已关闭 N 条」，点开可「恢复」。如果该对话之后又产生了新回复，它会自动回到「待我审查」。

### 升级说明（v0.2.10）

v0.2.10 在写入持久化审查记录前把体积压到存储上限以下：完成记录过多时会丢掉最旧的已完成项（先未归档、再已归档），「待我审查」与「进行中」始终保留；启动时若已有超限数据也会先裁剪再写回，避免再次触发存储上限崩溃。

### 升级说明（v0.2.9）

v0.2.9 将「进行中」区块标题从 accent 改为 danger（红），与「待我审查」warning、「最近完成」success 区分开；右侧「N 条」计数仍保持弱化。卡片徽章与底栏徽章颜色不变。

### 升级说明（v0.2.8）

v0.2.8 将「最近完成」区块标题从 muted 灰改为 success 色，与「进行中」accent、「待我审查」warning 区分开；右侧「N 条」计数仍保持弱化。

### 升级说明（v0.2.7）

v0.2.7 强化「进行中 / 待我审查 / 最近完成」三个区块标题层级：标题加粗，并分别沿用与卡片徽章一致的 accent（进行中）、warning（待我审查）、muted（最近完成）轻色，右侧「N 条」计数保持弱化，不抢标题视线。

### 升级说明（v0.2.5）

v0.2.5 起，看板会为每条卡片保存标题、工作区、最后回复预览等展示摘要，所以关闭对话窗口后「最近完成」仍能显示并继续「移回待审 / 彻底关闭 / 恢复」。升级前就已经关闭的旧对话没有保存这些展示信息：其中属于某个 Bot 的聊天，看板升级后会按会话 ID 从 Bot 历史（`orca bot chats --all`）补回标题与摘要；普通工作区对话没有可用的历史查询接口，无法恢复，会在原有的 7 天清理窗口结束后自动移除。之后只要该会话再在线出现一次，摘要也会自动补全。

---

## Quick Install (English)

**Review Board for Orca** adds a persistent **Needs Review** queue in Orca's right sidebar and status bar so finished agent turns never slip through the cracks across multiple workspaces and orchestrated worker trees.

No `npx` or build step required (Orca `>= 1.4.248`). Either ask any agent inside Orca:

> Install and enable Orca plugin `ahang008/orca-review-board`

Or install directly via the Orca CLI:

```bash
orca plugin install ahang008/orca-review-board
```

Approve the listed local permissions with the `--approve` command printed by Orca, then press `Cmd+Option+R` (or click the status bar badge) to toggle the board.

## 开发与本地测试

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

## License

[MIT](./LICENSE)
