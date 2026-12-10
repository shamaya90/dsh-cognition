/**
 * v0.4.0（Phase 7）认知层：影子对照（只读）。
 *
 * 把 decide + buildInjection 的结果摊平给人看：进了的为什么进，没进的为什么没进。
 * 只读：不写账本、不进上下文。
 */

import { readClaims } from './claims.js'
import { decide } from './decisions.js'
import { buildInjection } from './injection.js'

const DECISION_WORD = {
  USE: '用',
  VERIFY: '待复核',
  IGNORE: '排除',
  CONFLICT: '有冲突',
}

const REASON_TEXT = {
  explicit_and_current: '是明确表达或人工确认，有用户原话作证，没过期也没有冲突',
  weak_evidence: '断言是模型推断，或引用的证据里没有用户原话，先放待复核',
  stale: '有效期已经过了，不能当现行结论',
  active_conflict: '和另一条主张冲突，不能靠分数挑一边',
  privacy_blocked: '被隐私阻断，不能出现',
  status_closed: '状态已经撤回或遗忘',
  unknown_quality: '证据质量不明，宁可让人先看一眼',
  over_budget: '排到本次字符预算之外，先不占位置',
}

function clip(s, max) {
  const chars = Array.from(String(s ?? ''))
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('')
}

function why(reason, decision) {
  const code = String(reason ?? '')
  if (REASON_TEXT[code]) return REASON_TEXT[code]
  if (decision === 'CONFLICT') return '和别的 claim 有未解决冲突，这轮不能选'
  if (decision === 'VERIFY') return '还不到能直接用的程度，先交给人确认'
  if (decision === 'IGNORE') return '这轮不该用（状态 / 范围 / 预算不合适）'
  return '按当前规则先不用'
}

/**
 * 影子对照：只读。
 * @param {object} cfg
 * @param {{task?:string, budgetChars?:number}} [input]
 */
export function compareView(cfg, input = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const rawBudget = Number(input.budgetChars)
  const budget = Number.isFinite(rawBudget) && rawBudget > 0
    ? Math.floor(rawBudget)
    : (Number(src.decisionBudgetChars) > 0 ? Math.floor(Number(src.decisionBudgetChars)) : 600)
  const task = clip(input.task, 120)

  const decided = decide(src, { task, budgetChars: budget })
  const built = buildInjection(src, { rows: decided.rows, task, budgetChars: budget })

  const texts = new Map()
  for (const row of readClaims(src, { limit: 500 }).rows) texts.set(String(row.claim.claim_id), String(row.claim.text ?? ''))
  const byId = new Map(decided.rows.map((row) => [String(row.claim_id), row]))

  // 会进上下文的（apply && mention）
  const applied = built.claimIds.map((claimId) => {
    const row = byId.get(claimId) || {}
    return {
      claimId,
      text: clip(texts.get(claimId), 40),
      decision: String(row.decision || 'USE'),
      apply_reason: String(row.apply_reason || ''),
      mention_reason: String(row.mention_reason || ''),
      reasons: (Array.isArray(row.reasons) ? row.reasons : []).map((r) => String(r.code ?? '')),
    }
  })
  // 读了不用（USE 但 apply:false）
  const suppressed = decided.rows
    .filter((row) => row.decision === 'USE' && row.apply !== true)
    .map((row) => ({
      claimId: String(row.claim_id),
      text: clip(texts.get(String(row.claim_id)), 40),
      reason: String(row.apply_reason || row.mention_reason || 'unrelated_to_task'),
    }))
  const suppressedIds = new Set(suppressed.map((item) => item.claimId))
  const skipped = built.skipped
    .filter((s) => !suppressedIds.has(String(s.claimId)))
    .map((s) => ({ claimId: String(s.claimId), reason: String(s.reason) }))

  const explain = []
  for (const item of applied) {
    const row = byId.get(item.claimId)
    const reason = item.apply_reason || item.mention_reason || (row && row.reasons && row.reasons[0] ? row.reasons[0].code : '')
    explain.push('选了 ' + item.claimId + '：'
      + (reason === 'task_match'
        ? '任务里就提到了它，且证据够、没过期、没冲突'
        : why(reason, 'USE')))
  }
  for (const item of suppressed) {
    explain.push('读了不用 ' + item.claimId + '（' + item.reason + '）：'
      + (item.reason === 'unrelated_to_task'
        ? '这条和当前任务没对上，不占这一轮的上下文'
        : '这条被压下去了，这轮不左右理解'))
  }
  for (const item of skipped) {
    const row = byId.get(item.claimId)
    const decision = row ? String(row.decision ?? '') : ''
    const code = decision === 'USE' || !decision
      ? item.reason
      : (row && row.reasons && row.reasons[0] ? row.reasons[0].code : item.reason)
    explain.push('排除 ' + item.claimId + '（' + (DECISION_WORD[decision] || decision || item.reason) + '）：'
      + why(code, decision))
  }

  return {
    chars: built.chars,
    budget,
    applied,
    suppressed,
    skipped,
    counts: decided.counts,
    explain,
    // 兼容旧字段（0.7.x 的语义）
    mentioned: applied,
    understood: suppressed,
    used: applied,
  }
}
