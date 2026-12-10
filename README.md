# dsh-cognition

档房（dsh-tabularium）旁边的**认知层**插件：只读 L0 记忆库，把「证据 → claim → 关系 → 冲突 → 决策 → 注入」这条链子记成自己的 sidecar 账本。默认关，一切写入都只落在自己的目录。

## Cognitive Layer · 核心设计理念

> 记忆是为了理解，判断是为了正确使用，表达是为了恰当地交流。

一个 AI 可以非常了解你，却依然不懂得什么时候不必表现得那么了解你。

因此：
- 记住，不意味着必须调用。
- 读取，不意味着必须使用。
- 使用，不意味着必须提及。
- 理解，不意味着必须解释。
- 保持连续性，不意味着被历史束缚。

这条是全层的判据：**了解不等于表现**。衡量一个认知层，看它什么时候闭嘴，记住多少可以往后放。

由此派生的四条：

1. **检索与提及是两个决策。** 能不能用（decision）和要不要说（mention）分开算，默认不说。
2. **没有任务就不开口。** `task` 为空时一律 `mention:false`，宁可少说。
3. **无关就不提。** 偏好、事实、观点要命中当前任务才说；只有「规矩 / 约定」类可以常驻。
4. **不提的方式不止一种。** 除了不搬旧话，还包括不为确认而重复他刚说的、不用总结收尾、不在每句话上留记忆的印子——这些伪装成「认真」的动作，同样是在表现了解。

## 装法

插件自带 `cordis.patch.yml`（一个 `insert`，id `cognition`）。把本仓库路径加到 DSH 的 bundle patch 链里（或在 `profiles/desktop/cordis.patch.yml` 里引用这份 patch），重启 DSH 生效。

- 入口：`lib/index.js`（`export function apply(ctx, config)`）
- 只依赖 Node 内置模块；`lib/core/` 是从档房复制来的通用件（读文件 / 锁 / 路径 / 归一化），两边各走各的版本。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 总开关。关着时抓证据、写账本、注入全部不动作；工具只回「认知层未启用」。 |
| `injectionMode` | `'off'` | 注入通道：`off` 完全不注入 / `shadow` 只记影子账本 / `live` 真往上下文追加一段。非法值退回 `off`。 |
| `storeDir` | `~/.dsh/cognition` | 认知层自己的 sidecar 目录（账本都在这）。 |
| `l0Root` | `~/.dsh/tabularium` | 档房记忆根，**只读**；认知层绝不写这里。 |

另外 `budgetChars`（live 注入预算，默认 600）、`decisionBudgetChars`（L4 决策预算，默认 600）、`captureKinds`（默认 `['user']`）。

## 改设置的两条路

1. **直接改配置文件** `~/.dsh/cognition.json`（JSON，键同下表）。生效顺序是 **内置默认 < patch 传入的 config < 这个文件**。
2. **让助手调工具** `cog_config`：不传 `patch` 只读当前生效值；传 `patch` 就合并写进 `~/.dsh/cognition.json`（只写认识的 7 个键，非法值整次拒绝、文件不动，别的键回报 `ignored`）。

两条路都**不用重启**：工具每次调用、钩子每轮都会重新合并（文件只按 mtime/size 缓存，改完下一次就读到）。例外：`storeDir` / `l0Root` 下一次工具调用生效，已经打开的钩子要重启才会换目录；`enabled` / `injectionMode` 每轮重读，立刻生效。

## 一键回退

把 `injectionMode` 改回 `'off'`（或删掉这个键）就**完全不注入**：pre-step 钩子直接 `return next()`，不跑决策、不写账本。`enabled` 可以留着继续抓证据。

## 账本路径

`<storeDir>/` 下：`evidence.jsonl`、`claims.jsonl`、`events.jsonl`、`relations.jsonl`、`decisions.jsonl`、`injections.jsonl`、`feedback.jsonl`；迁移进度在 `<storeDir>/.work/migrate-journal-<ts>.jsonl`。

## 认知视图（会话页）

会话页顶部有一个「认知视图」页签（client.js，自注册的浏览器半端，跟「视频」那类页签并列）。它只读：

- 顶部一行：开 / 关、`injectionMode`、账本总行数；关着时显示「认知层未启用（cog_config 可开）」。
- 主体：一轮一张卡（时间 + 任务前 40 字 + 用了几个 / 排除了几个），点开是这一轮每条 claim 的小框；左侧色标 USE 绿 / VERIFY 黄 / IGNORE 灰 / CONFLICT 红，框里是一句 `reason_why`。
- 再点小框：`GET /api/cognition/claim?id=cl_...`，看正文 / 类型 / 状态 / 证据 / 关系 / 最近决策。
- 每轮留痕：`enabled && injectionMode === 'shadow'` 时 pre-step 会跑 decide + buildInjection，把这一轮写进 `injections.jsonl`（mode=shadow，带 session_id / turn / at）和 `decisions.jsonl`；**只记账，一个字都不进上下文**。`live` 行为不变，`off` 直通不记。

三个只读接口（前缀 `/api/cognition`）：`GET /status`、`GET /turns?limit=20`、`GET /claim?id=cl_...`。

## 账本归档 / 清理

账本会越跑越长。两件事分开：

- **按会话归档** `cog_ledger_archive`（或 `archiveBySession`）：不动最近 `keepRecent` 行（默认 200，decisions 是 ×10），更老的行按 `session_id` 写进 `<storeDir>/archive/<账本>-<sessionId|orphan>.jsonl`（追加，可重复归档）。decisions 的归属先看 `turn_decision_ids` 指向哪条 injection，再看自己的 `session_id`，都没有算 orphan。不传 `confirm` 只出提案；传「归档」才写，写之前先备份成 `<账本>.bak-archive-<ts>`，再 tmp + rename + 回读核行数。
- **一次性清理** `cog_ledger_purge`（或 `purgeOrphans`）：只动 injections / decisions，删掉手调工具留下的行（injections 既没 `turn` 也没 `turn_decision_ids`；decisions 没被任何 `turn_decision_ids` 引用且没有 `session_id`）。同样先备份，删掉的行先追加进 `archive/<账本>-manual-<日期>.jsonl` 再重写；返回 `deleted + kept = 原行数`。
- **自动归档**：插件 apply 时检查一次，decisions > 5000 或 injectons / events / feedback > 2000 就自动跑一次「归档」，失败只 warn。

## 三态：不读 / 读了不用 / 用了不说

记忆不是「读到就得用」，也不是「懂了就得说」。这里把它拆成三层，互不越权：

| 状态 | 标志 | 含义 |
|---|---|---|
| **不读** | `decision !== 'USE'` | 证据不够、过期、冲突、被隐私阻断——这轮根本不看它。 |
| **读了不用** | `apply: false` | 看懂了，但它不左右这一轮的理解：不进上下文、不占预算、不参与本轮冲突判定；只在 `decisions.jsonl` 留一笔抑制记录。 |
| **用了不说** | `apply: true, mention: false` | 可以左右理解，但没对上当前话题，不主动提。 |

`apply` 由 decision 和 mention 共同决定：非 USE 一律 `false`（`not_use`，隐私阻断是 `privacy_blocked`）；USE 且任务命中 / 规矩常驻才是 `true`（`task_match` / `rule_always`）；USE 但没命中是 `false`（`unrelated_to_task`）。注入只拼 `apply && mention` 的行；这一轮被压下去的 claim 记进 `injections.jsonl` 的 `suppressed`。

### mention 的判定细则

两个决策，不是一件事：

- **decision**（USE / VERIFY / IGNORE / CONFLICT）：这条记忆现在能不能用、可不可信。规则、排序、预算一个字节都不因为 mention 改。
- **mention**（true / false + 理由）：这条记忆**要不要说出口**。只有 USE 的行才谈得上「说」：
  - 没有任务（task 空）→ 一律不说（`no_task`）：没任务就闭嘴。
  - 任务里真的提到它（中文 bigram 覆盖 ≥ 0.25，或 claim 的 subject 出现在任务里）→ 说（`task_match`）。
  - 只有**规矩 / 约定**（`kind === 'rule'` 的明确表示）才允许在无关任务里默认带出来（`rule_always`）。
  - 其它显式 claim（偏好 / 事实 / 观点…）一律先过 `task_match`，没对上就不说（`unrelated`）——内容再对，跟当前话题无关也不提。
- 间接请求也算：生成类任务（写 / 起草 / 总结 / 报告 / 文章 / 说明 / 邮件 / 方案 / 改稿）里，若 claim 是 `preference` / `rule` 且带 风格 / 表达 / 详细 / 简洁 / 长度 / 格式 / 语气 / 汉字 之一，按 `task_intent_style` 激活；被标 `superseded` 的旧主张不再参与判定与冲突。

注入只拼 `mention: true` 的行；全都不说时注入 0 字符，但这一轮仍记一条 `chars:0` 的 injection。`cog_shadow_compare` 分三组：`mentioned`（会进正文）、`understood`（USE 但不说）、`skipped`（其余）；会话页里 `mention:false` 的 claim 带一个灰角标「只读不说」。

## 硬规则

- **「经常被使用」绝不进任何置信度 / 排序公式。** 反馈只写 `feedback.jsonl` 供人看，`decisions.js` / `conflicts.js` / `claims.js` 都不 import 它（测试里有源码守卫 + 行为对照）。
- L0 只读：迁移、治理、注入都不改 `<l0Root>` 一个字节（测试用目录哈希钉住）。
- L0 里的记录不是「用户原话」：迁移出来的 claim 一律 `assertionType:'extracted'`，绝不标 explicit。
- live 只放 `decision === 'USE'` 的条目，总字符 ≤ `budgetChars`；任何异常只 warn、不注入。