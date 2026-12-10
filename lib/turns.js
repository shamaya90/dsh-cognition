/**
 * v0.5.0 认知层：每轮留痕 + 认知视图的三个只读视图。
 *
 * 影子模式（injectionMode='shadow'）也记一笔：只写 injections.jsonl 和 decisions.jsonl，
 * 一个字都不进上下文。视图侧全是读：buildTurnsView / buildClaimDetail / buildStatusView。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonl } from './core/files.js'
import { listLedgers, storeDirOf } from './store.js'
import { appendDecisions, decide, readDecisions } from './decisions.js'
import { appendInjection, buildInjection, injectionsPathOf } from './injection.js'
import { readClaims, getClaim } from './claims.js'
import { readRelations } from './relations.js'

function clip(s, max) {
  const chars = Array.from(String(s ?? ''))
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('')
}

function atOf(row) {
  return String((row && (row.at || row.created_at)) || '')
}

function reasonOf(row) {
  return Array.isArray(row && row.reasons) && row.reasons[0] ? row.reasons[0] : {}
}

/**
 * 记一轮：跑 decide + buildInjection，写一条 injection（mode='shadow'）和这一轮的全部决策。
 * 只写 sidecar，绝不进上下文；调用方负责 catch。
 */
export function recordTurn(cfg, input = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { ok: false, disabled: true }
  const task = clip(input.task, 120)
  const sessionId = String(input.sessionId ?? '')
  const turn = Number(input.turn) || 0
  const rawBudget = Number(input.budgetChars)
  const budgetChars = Number.isFinite(rawBudget) && rawBudget > 0
    ? Math.floor(rawBudget)
    : (Number(src.decisionBudgetChars) > 0 ? Math.floor(Number(src.decisionBudgetChars)) : 600)
  const now = new Date().toISOString()

  const decided = decide(src, { task, budgetChars, now })
  const built = buildInjection(src, { rows: decided.rows, task, budgetChars })
  const added = appendInjection(src, {
    injectionId: built.injectionId,
    mode: 'shadow',
    chars: built.chars,
    text: built.text,
    claimIds: built.claimIds,
    decisionIds: built.decisionIds,
    suppressed: built.suppressed,
    turnDecisionIds: decided.rows.map((r) => String(r.decision_id)),
    task,
    budgetChars,
    session_id: sessionId,
    turn,
    at: now,
  })
  let wrote = { added: false }
  if (added.added && decided.rows.length) wrote = appendDecisions(src, decided.rows)
  return {
    ok: added.added === true,
    injectionId: built.injectionId,
    chars: built.chars,
    claims: built.claimIds.length,
    decisions: decided.rows.length,
    duplicate: added.duplicate === true,
    error: added.error || wrote.error || '',
  }
}

/**
 * 最近 N 轮（按 at 倒序）。claims 从 decisions.jsonl 关联；关联不上的标 partial。
 * @returns {object[]}
 */
export function buildTurnsView(cfg, input = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const raw = Number(input.limit)
  const limit = Number.isFinite(raw) && raw > 0 ? Math.min(200, Math.floor(raw)) : 20

  const rows = readJsonl(injectionsPathOf(src)).rows
    .filter((r) => r && r.injection_id)
    .sort((a, b) => atOf(b).localeCompare(atOf(a)) || String(b.injection_id).localeCompare(String(a.injection_id)))
    .slice(0, limit)
  if (!rows.length) return []

  const decById = new Map()
  for (const r of readJsonl(join(storeDirOf(src), 'decisions.jsonl')).rows) {
    if (r && r.decision_id) decById.set(String(r.decision_id), r)
  }
  const texts = new Map()
  for (const row of readClaims(src, { limit: 500 }).rows) {
    texts.set(String(row.claim.claim_id), String(row.claim.text ?? ''))
  }

  return rows.map((row) => {
    const ids = (Array.isArray(row.turn_decision_ids) && row.turn_decision_ids.length
      ? row.turn_decision_ids
      : (Array.isArray(row.decision_ids) ? row.decision_ids : []))
      .map(String)
    const claims = []
    for (const id of ids) {
      const d = decById.get(id)
      if (!d) continue
      const cid = String(d.claim_id ?? '')
      const reason = reasonOf(d)
      // 旧决策行没有 apply 字段：按 apply = (decision === 'USE') 兼容
      const decision = String(d.decision ?? '')
      claims.push({
        claim_id: cid,
        decision,
        apply: d.apply === undefined ? decision === 'USE' : d.apply === true,
        apply_reason: String(d.apply_reason ?? (decision === 'USE' ? '' : 'not_use')),
        mention: d.mention === true,
        mention_reason: String(d.mention_reason ?? ''),
        reason_code: String(reason.code ?? ''),
        reason_why: String(reason.why ?? ''),
        text: String(texts.get(cid) ?? ''),
      })
    }
    const partial = ids.length === 0
      ? (Array.isArray(row.claim_ids) ? row.claim_ids.length > 0 : false)
      : claims.length !== ids.length
    return {
      injection_id: String(row.injection_id),
      at: atOf(row),
      session_id: String(row.session_id ?? ''),
      turn: Number(row.turn) || 0,
      mode: String(row.mode ?? ''),
      task: String(row.task ?? ''),
      chars: Number(row.chars) || 0,
      claims,
      partial,
    }
  })
}

/** 单条 claim 详情：正文 / 类型 / 状态 / 证据 / 关系 / 最近决策（只读） */
export function buildClaimDetail(cfg, claimId) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const id = String(claimId ?? '').trim()
  if (!id) return { ok: false, reason: 'missing_id' }
  const got = getClaim(src, id)
  if (!got) return { ok: false, reason: 'claim_not_found' }

  const claim = got.claim
  const evById = new Map()
  for (const e of readJsonl(join(storeDirOf(src), 'evidence.jsonl')).rows) {
    if (e && e.evidence_id) evById.set(String(e.evidence_id), e)
  }
  const evidence = (Array.isArray(claim.evidence_ids) ? claim.evidence_ids : []).map((eid) => {
    const e = evById.get(String(eid))
    if (!e) return { evidence_id: String(eid), missing: true }
    const ref = e.content_ref && typeof e.content_ref === 'object' ? e.content_ref : {}
    return {
      evidence_id: String(eid),
      kind: String(e.kind ?? ''),
      authorship: String(e.authorship ?? ''),
      sha256: String(ref.sha256 ?? ''),
      preview: clip(ref.text, 80),
      captured_at: String(e.captured_at ?? ''),
      missing: false,
    }
  })

  const relations = readRelations(src, { limit: 500 }).rows
    .filter((r) => String(r.from_claim_id) === id || String(r.to_claim_id) === id)
    .map((r) => ({
      relation_id: String(r.relation_id ?? ''),
      type: String(r.type ?? ''),
      from_claim_id: String(r.from_claim_id ?? ''),
      to_claim_id: String(r.to_claim_id ?? ''),
    }))

  const decisions = readDecisions(src, { claimId: id, limit: 5 }).rows
    .slice()
    .reverse()
    .map((r) => ({
      decision_id: String(r.decision_id ?? ''),
      decision: String(r.decision ?? ''),
      apply: r.apply === undefined ? String(r.decision ?? '') === 'USE' : r.apply === true,
      apply_reason: String(r.apply_reason ?? (String(r.decision ?? '') === 'USE' ? '' : 'not_use')),
      mention: r.mention === true,
      mention_reason: String(r.mention_reason ?? ''),
      reason_code: String(reasonOf(r).code ?? ''),
      reason_why: String(reasonOf(r).why ?? ''),
      decided_at: String(r.decided_at ?? ''),
      task: String(r.task ?? ''),
    }))

  return {
    ok: true,
    claim: {
      claim_id: id,
      text: String(claim.text ?? ''),
      kind: String(claim.kind ?? ''),
      assertion_type: String(claim.assertion_type ?? ''),
      status: String(got.status ?? ''),
      created_at: String(claim.created_at ?? ''),
    },
    evidence,
    relations,
    decisions,
  }
}

/** 顶部状态条：配置 + 账本行数 */
export function buildStatusView(cfg, meta = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const dir = storeDirOf(src)
  return {
    enabled: src.enabled === true,
    injectionMode: String(src.injectionMode ?? 'off'),
    storeDir: dir,
    storeExists: existsSync(dir),
    l0Root: String(src.l0Root ?? ''),
    captureKinds: Array.isArray(src.captureKinds) ? src.captureKinds.map(String) : [],
    budgetChars: Number(src.budgetChars) || 0,
    decisionBudgetChars: Number(src.decisionBudgetChars) || 0,
    source: String(meta.source ?? ''),
    configFile: String(meta.configFile ?? ''),
    ledgers: listLedgers(src),
  }
}
