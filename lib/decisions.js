/**
 * v2.5.4 认知层：L4 决策门。
 *
 * 七条规则按固定优先级，命中即停（一条 claim 一个决策）：
 *   1 IGNORE   privacy_blocked   隐私状态被阻断
 *   2 IGNORE   status_closed     forgotten / retracted
 *   3 CONFLICT active_conflict   出现在 detectConflicts 里（复用 Phase 3，别重写）
 *   4 VERIFY   weak_evidence     断言是推断，或证据里没有用户原话
 *   5 VERIFY   stale             validTo 早于 now
 *   6 USE      explicit_and_current  明确表达 + 有用户原话 + 未过期 + 无冲突
 *   7 VERIFY   unknown_quality   其余（宁可让人看一眼）
 *
 * 排序分（只用来排预算先后，不顶着硬规则走）：
 *   score = assertionType 权重（explicit / human_confirmed 3、extracted 2、inferred 1、其余 1）
 *         + 证据数 × 0.1
 *         + 最近 30 天内 +0.2
 * 排序：score 降序，同分按 claim_id 升序（保证同一输入顺序确定）。
 *
 * 预算：按上面的顺序累加 text.length；已判 IGNORE 的不占预算；
 * 一旦「已用 + 本条长度」超过 budgetChars，这一条和后面的都改成 IGNORE / over_budget。
 * 决策只写 decisions.jsonl，绝不注入上下文。
 */

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readJsonl } from './core/files.js'
import { acquireLock } from './core/lock.js'
import { SCHEMA_VERSION } from './types.js'
import { ensureStore, storeDirOf } from './store.js'
import { eventsPathOf, readClaims } from './claims.js'
import { detectConflicts } from './conflicts.js'

/** 规则版本：每一行决策都写它，回放时知道用的哪套规则 */
export const RULE_VERSION = 'decision-v1'

export const DECISION_KINDS = ['USE', 'VERIFY', 'IGNORE', 'CONFLICT']

const TYPE_WEIGHT = { explicit: 3, human_confirmed: 3, extracted: 2, inferred: 1 }

const WHY = {
  privacy_blocked: '隐私状态是 blocked，不能输出',
  status_closed: '状态是 forgotten / retracted，已经不在有效集合里',
  active_conflict: '出现在冲突检测结果里，不能靠分数选边',
  weak_evidence: '断言是推断，或引用的证据里没有用户原话',
  stale: 'validTo 早于现在，这条已经过期',
  explicit_and_current: '明确表达 + 有用户原话、未过期、没有冲突',
  unknown_quality: '证据质量不明，宁可让人看一眼',
  over_budget: '超出本次字符预算，这一轮先不占用',
}

function sha256(s) {
  return createHash('sha256').update(String(s ?? '')).digest('hex')
}

function msg(e) {
  return String(e && e.message ? e.message : e)
}

function timeOf(v) {
  if (v === undefined || v === null || v === '') return null
  const n = typeof v === 'number' ? v : Date.parse(String(v))
  return Number.isFinite(n) ? n : null
}

function clip(s, max) {
  const chars = Array.from(String(s ?? ''))
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('')
}

/** decisions.jsonl 的位置（sidecar 里） */
export function decisionsPathOf(cfg) {
  return join(storeDirOf(cfg), 'decisions.jsonl')
}

/** 决策 id：claimId + decision + ruleVersion + decidedAt 的 sha256 前 32 位 */
export function decisionIdOf({ claimId, decision, decidedAt }) {
  return 'dec_' + sha256(String(claimId ?? '') + String(decision ?? '') + RULE_VERSION + String(decidedAt ?? '')).slice(0, 32)
}

/** 一条 claim 先按规则定 decision（不含预算裁切） */
function judge(claim, row, conflictIds, evById, nowMs, privacy) {
  const privacyState = String(claim.privacy_state ?? claim.privacyState ?? '')
  if (privacyState === 'blocked' || privacy.blockedClaims.has(String(claim.claim_id))) {
    return { decision: 'IGNORE', reason: 'privacy_blocked' }
  }
  // 引用了被阻断的证据 → 整条 claim 也不许用
  const refs = Array.isArray(claim.evidence_ids) ? claim.evidence_ids.map(String) : []
  if (refs.some((id) => privacy.blockedEvidence.has(id))) {
    return { decision: 'IGNORE', reason: 'privacy_blocked' }
  }
  if (row.status === 'forgotten' || row.status === 'retracted' || row.status === 'superseded') {
    return { decision: 'IGNORE', reason: 'status_closed' }
  }
  if (conflictIds.has(String(claim.claim_id))) return { decision: 'CONFLICT', reason: 'active_conflict' }

  const evidence = (Array.isArray(claim.evidence_ids) ? claim.evidence_ids : [])
    .map((id) => evById.get(String(id)))
    .filter(Boolean)
  const hasQuote = evidence.some((e) => e.kind === 'user_quote' && e.authorship === 'user')
  if (claim.assertion_type === 'inferred' || !hasQuote) return { decision: 'VERIFY', reason: 'weak_evidence' }

  const validTo = timeOf(claim.validTo ?? claim.valid_to)
  if (validTo !== null && validTo < nowMs) return { decision: 'VERIFY', reason: 'stale' }

  if (claim.assertion_type === 'explicit' || claim.assertion_type === 'human_confirmed') {
    return { decision: 'USE', reason: 'explicit_and_current' }
  }
  return { decision: 'VERIFY', reason: 'unknown_quality' }
}

/** v0.8.2：生成类任务动词；和表达类偏好一起，才构成「任务意图」 */
export const GEN_TASK_VERBS = ['写', '起草', '总结', '报告', '文章', '说明', '邮件', '方案', '改稿']
/** 表达类偏好里能被间接请求激活的字眼 */
export const STYLE_WORDS = ['风格', '表达', '详细', '简洁', '长度', '格式', '语气', '汉字']

/** 中文 bigram（只在 CJK 连续段里切），用来量任务和 claim 的重合度 */
function cjkBigrams(text) {
  const out = new Set()
  const runs = String(text ?? '').match(/[\u4e00-\u9fff]+/g) || []
  for (const run of runs) {
    for (let i = 0; i + 1 < run.length; i += 1) out.add(run.slice(i, i + 2))
  }
  return out
}

/**
 * 「说不说」：只对 USE 的行算，和 decision 完全分开。
 * 有任务才开口；任务命中（bigram 覆盖 ≥ 0.25 或 subject 出现在任务里）先说；
 * 明确的 / 人工确认的、且没过期的，也可以说；其余不说。
 */
export function mentionPotential(claim, task) {
  const t = String(task ?? '').trim()
  if (!t) return { mention: false, reason: 'no_task' }

  const subject = String(claim && claim.subject ? claim.subject : '').trim()
  if (subject && t.includes(subject)) return { mention: true, reason: 'task_match' }

  const taskBi = cjkBigrams(t)
  if (taskBi.size) {
    const claimBi = cjkBigrams(String((claim && claim.text) ?? ''))
    let hit = 0
    for (const b of taskBi) if (claimBi.has(b)) hit += 1
    if (hit / taskBi.size >= 0.25) return { mention: true, reason: 'task_match' }
  }

  // v0.8.2：间接请求——生成类任务 + 表达类偏好，字面没撞上也要把偏好带下去
  const claimKind = String((claim && claim.kind) ?? '')
  if (claimKind === 'preference' || claimKind === 'rule') {
    const genVerb = GEN_TASK_VERBS.some((w) => t.includes(w))
    const hay = [claim && claim.subject, claim && claim.object, claim && claim.text].map((v) => String(v ?? '')).join(' ')
    const styleWord = STYLE_WORDS.some((w) => hay.includes(w))
    if (genVerb && styleWord) return { mention: true, reason: 'task_intent_style' }
  }

  // 只有「规矩 / 约定」这类普遍适用的，才允许在无关任务里默认带出来；
  // 偏好 / 事实 / 观点这些，内容再对，没对上当前话题也不说。
  const type = String((claim && claim.assertion_type) ?? '')
  const kind = String((claim && claim.kind) ?? '')
  if ((type === 'explicit' || type === 'human_confirmed') && kind === 'rule') {
    return { mention: true, reason: 'rule_always' }
  }
  return { mention: false, reason: 'unrelated' }
}

/** 「说不说」：只对 USE 的行算，和 decision / apply 都分开 */
export function mentionOf(claim, row, task) {
  if (!claim || !row) return { mention: false, reason: 'unrelated' }
  const t = String(task ?? '').trim()
  if (!t) return { mention: false, reason: 'no_task' }
  if (row.decision !== 'USE') return { mention: false, reason: 'unrelated' }
  return mentionPotential(claim, task)
}

function scoreOf(claim, nowMs) {
  const base = TYPE_WEIGHT[String(claim.assertion_type ?? '')] ?? 1
  const evCount = Array.isArray(claim.evidence_ids) ? claim.evidence_ids.length : 0
  const createdAt = timeOf(claim.created_at)
  const recent = createdAt !== null && nowMs - createdAt <= 30 * 86400 * 1000 ? 0.2 : 0
  return Number((base + evCount * 0.1 + recent).toFixed(4))
}

/**
 * 算一次决策（纯计算 + 只读库；不写盘）。
 * @param {object} cfg
 * @param {{claimIds?:string[], task?:string, scope?:string, budgetChars?:number, now?:number|string}} [input]
 * @returns {{rows:object[], counts:{USE:number,VERIFY:number,IGNORE:number,CONFLICT:number}}}
 */
export function decide(cfg, input = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const opts = input && typeof input === 'object' ? input : {}
  const nowMs = timeOf(opts.now) ?? Date.now()
  const decidedAt = new Date(nowMs).toISOString()
  const rawBudget = Number(opts.budgetChars)
  const budgetChars = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.floor(rawBudget) : 600
  const scope = String(opts.scope ?? '')
  const task = clip(opts.task, 120)

  const all = readClaims(src, { limit: 500 }).rows
  const want = Array.isArray(opts.claimIds) ? new Set(opts.claimIds.map((v) => String(v ?? '')).filter(Boolean)) : null
  const picked = want && want.size ? all.filter((r) => want.has(String(r.claim.claim_id))) : all

  const evById = new Map()
  for (const e of readJsonl(join(storeDirOf(src), 'evidence.jsonl')).rows) {
    if (e && e.evidence_id) evById.set(String(e.evidence_id), e)
  }
  const claimById = new Map(picked.map(({ claim }) => [String(claim.claim_id), claim]))
  // v0.8.0：冲突只在「本轮可能 applied」的 claim 之间跑；被抑制的不参与
  const relevant = picked
    .filter(({ claim }) => mentionPotential(claim, task).mention)
    .map(({ claim }) => String(claim.claim_id))
  const conflicts = detectConflicts(src, { limit: 200, claimIds: relevant })
  const blockedClaims = new Set()
  const blockedEvidence = new Set()
  for (const ev of readJsonl(eventsPathOf(src)).rows) {
    if (!ev || String(ev.action) !== 'privacy_block') continue
    if (ev.claim_id) blockedClaims.add(String(ev.claim_id))
    if (ev.evidence_id) blockedEvidence.add(String(ev.evidence_id))
  }
  const privacy = { blockedClaims, blockedEvidence }
  const conflictIds = new Set()
  for (const g of conflicts.groups) {
    for (const item of g.items) {
      conflictIds.add(String(item.a.id))
      conflictIds.add(String(item.b.id))
    }
  }

  const rows = picked.map(({ claim, status }) => {
    const hit = judge(claim, { status }, conflictIds, evById, nowMs, privacy)
    const len = String(claim.text ?? '').length
    return {
      schema_version: SCHEMA_VERSION,
      decision_id: decisionIdOf({ claimId: claim.claim_id, decision: hit.decision, decidedAt }),
      claim_id: String(claim.claim_id ?? ''),
      decision: hit.decision,
      reasons: [{ code: hit.reason, why: WHY[hit.reason] || hit.reason }],
      scope,
      rule_version: RULE_VERSION,
      decided_at: decidedAt,
      budget_chars: budgetChars,
      task,
      score: scoreOf(claim, nowMs),
      text_chars: len,
      _textLen: len,
    }
  })

  rows.sort((a, b) => (b.score - a.score) || String(a.claim_id).localeCompare(String(b.claim_id)))

  // v0.8.0：预算只按「本轮会被 applied」的行算；被抑制的不占预算
  let used = 0
  for (const row of rows) {
    if (row.decision !== 'USE') continue
    const potential = mentionPotential(claimById.get(String(row.claim_id)), task)
    if (!potential.mention) continue
    if (used + row._textLen > budgetChars) {
      row.decision = 'IGNORE'
      row.reasons = [{ code: 'over_budget', why: WHY.over_budget }]
      continue
    }
    used += row._textLen
  }

  // v0.7.0：mention 单独算，只影响「说不说」，不影响上面的 decision / 排序 / 预算
  // v0.8.0：apply 再上一层——这条 claim 能不能左右这一轮的理解；它只由 decision + mention 决定
  for (const row of rows) {
    const hit = mentionOf(claimById.get(String(row.claim_id)), row, task)
    row.mention = hit.mention
    row.mention_reason = hit.reason
    if (row.decision !== 'USE') {
      const code = Array.isArray(row.reasons) && row.reasons[0] ? String(row.reasons[0].code) : ''
      row.apply = false
      row.apply_reason = code === 'privacy_blocked' ? 'privacy_blocked' : 'not_use'
    } else if (hit.reason === 'task_match' || hit.reason === 'rule_always' || hit.reason === 'task_intent_style') {
      row.apply = true
      row.apply_reason = hit.reason
    } else {
      row.apply = false
      row.apply_reason = 'unrelated_to_task'
    }
  }

  const counts = { USE: 0, VERIFY: 0, IGNORE: 0, CONFLICT: 0 }
  for (const row of rows) {
    counts[row.decision] += 1
    delete row._textLen
  }
  return { rows, counts }
}

/**
 * 追加决策行（锁 + 追加 decisions.jsonl + 回读核验）。
 * @returns {{added:boolean, disabled?:boolean, error?:string, count?:number}}
 */
export function appendDecisions(cfg, rows) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { added: false, disabled: true }
  const list = Array.isArray(rows) ? rows.filter((r) => r && r.decision_id) : []
  if (!list.length) return { added: false, error: '没有可写的决策行' }

  let guard = null
  try {
    ensureStore(src)
    const dir = storeDirOf(src)
    const file = decisionsPathOf(src)
    guard = acquireLock(dir, { purpose: 'cognition', ttlMs: 15000, heartbeatMs: 5000 })
    try {
      const before = readJsonl(file).rows.length
      appendFileSync(file, list.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
      const after = readJsonl(file).rows.length
      if (after !== before + list.length) {
        return { added: false, error: '回读校验失败（行数 ' + after + ' ≠ ' + (before + list.length) + '）' }
      }
      return { added: true, count: after }
    } finally {
      if (guard) guard.release()
    }
  } catch (e) {
    return { added: false, error: msg(e) }
  }
}

/**
 * 读决策行（只读）。
 * @returns {{total:number, rows:object[]}}
 */
export function readDecisions(cfg, opts = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const claimId = String(opts.claimId ?? '').trim()
  const decision = String(opts.decision ?? '').trim()
  const raw = Number(opts.limit)
  const limit = Number.isFinite(raw) && raw > 0 ? Math.min(500, Math.floor(raw)) : 50
  const rows = readJsonl(decisionsPathOf(src)).rows.filter((r) => {
    if (!r || !r.decision_id) return false
    if (claimId && String(r.claim_id) !== claimId) return false
    if (decision && String(r.decision) !== decision) return false
    return true
  })
  return { total: rows.length, rows: rows.slice(-limit) }
}
