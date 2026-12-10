/**
 * v2.5.3 认知层：冲突检测（只读）。
 *
 * 三条规则：
 *   R1 explicit           —— 已经有了 contradicts 关系，必报。
 *   R2 same_slot          —— subject + predicate + scope 一样、object 不一样。
 *   R3 overlap_preference —— 两条偏好的 subject 一样、取值不一样、有效时间区间有重叠。
 *
 * 这里只产出「建议」，一个字节都不写；落库必须走 cog_relation_add（type: contradicts）。
 */

import { readClaims } from './claims.js'
import { readRelations } from './relations.js'

/** 规则的先后顺序 = 输出的分组顺序 */
export const CONFLICT_RULES = ['explicit', 'same_slot', 'overlap_preference']

/** v0.8.2：只有这三种状态的 claim 才允许参与两两比对；其余（含 superseded）一律不进来 */
const ACTIVE_STATUS = ['candidate', 'supported', 'disputed']

const WHY = {
  explicit: 'R1 直接矛盾：已经有一条 contradicts 关系把这两条连起来了',
  same_slot: 'R2 同槽不同值：subject / predicate / scope 相同，object 不同',
  overlap_preference: 'R3 偏好互斥：两条偏好 subject 相同、取值不同，有效时间区间有重叠',
}

function text(s) {
  return String(s ?? '').trim()
}

function timeOf(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback
  const n = typeof v === 'number' ? v : Date.parse(String(v))
  return Number.isFinite(n) ? n : fallback
}

/** 有效区间：缺省两端都当无穷 */
function intervalOf(claim) {
  return {
    from: timeOf(claim && (claim.validFrom ?? claim.valid_from), -Infinity),
    to: timeOf(claim && (claim.validTo ?? claim.valid_to), Infinity),
  }
}

function overlaps(a, b) {
  const ia = intervalOf(a)
  const ib = intervalOf(b)
  return ia.from <= ib.to && ib.from <= ia.to
}

function brief(claim) {
  const chars = Array.from(String(claim.text ?? ''))
  return {
    id: String(claim.claim_id ?? ''),
    text: chars.length > 60 ? chars.slice(0, 60).join('') : chars.join(''),
    kind: String(claim.kind ?? ''),
  }
}

/**
 * 找可疑冲突对。只读：不动 claims / relations 的任何字节。
 * @param {{enabled?:boolean, root?:string}} cfg
 * @param {{limit?:number}} [opts]
 * @returns {{total:number, groups:{rule:string, items:object[]}[]}}
 */
export function detectConflicts(cfg, opts = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const raw = Number(opts.limit)
  const limit = Number.isFinite(raw) && raw > 0 ? Math.min(200, Math.floor(raw)) : 50

  const only = Array.isArray(opts.claimIds) ? new Set(opts.claimIds.map((v) => String(v ?? ''))) : null
  const claims = readClaims(src, { limit: 500 }).rows
    .filter((row) => ACTIVE_STATUS.includes(row.status))
    .filter((row) => !only || only.has(String(row.claim.claim_id)))
    .map((row) => row.claim)
  const relations = readRelations(src, { type: 'contradicts', limit: 500 }).rows

  const hasContradicts = (a, b) => relations.some((r) => (
    (String(r.from_claim_id) === a && String(r.to_claim_id) === b)
    || (String(r.from_claim_id) === b && String(r.to_claim_id) === a)
  ))

  const pairs = []
  outer:
  for (let i = 0; i < claims.length; i += 1) {
    for (let j = i + 1; j < claims.length; j += 1) {
      const a = claims[i]
      const b = claims[j]
      let rule = ''
      if (hasContradicts(a.claim_id, b.claim_id)) {
        rule = 'explicit'
      } else if (
        text(a.subject) && text(a.predicate)
        && text(a.subject) === text(b.subject)
        && text(a.predicate) === text(b.predicate)
        && text(a.scope) === text(b.scope)
        && text(a.object) && text(b.object) && text(a.object) !== text(b.object)
      ) {
        rule = 'same_slot'
      } else if (
        String(a.kind) === 'preference' && String(b.kind) === 'preference'
        && text(a.subject) && text(a.subject) === text(b.subject)
        && text(a.object) && text(b.object) && text(a.object) !== text(b.object)
        && overlaps(a, b)
      ) {
        rule = 'overlap_preference'
      }
      if (!rule) continue
      pairs.push({
        a: brief(a),
        b: brief(b),
        rule,
        why: WHY[rule],
        suggestedType: 'contradicts',
      })
      if (pairs.length >= limit) break outer
    }
  }

  const groups = []
  for (const rule of CONFLICT_RULES) {
    const items = pairs.filter((p) => p.rule === rule)
    if (items.length) groups.push({ rule, items })
  }
  return { total: pairs.length, groups }
}
