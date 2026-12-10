/**
 * v2.5.2 认知层：claim 层（L2）与历史。
 *
 * 红线（照设计第 4 / 6 节）：
 *   - claim 有了就只追加，不改旧行；状态变化写成 events.jsonl 里的事件，读的时候折叠。
 *   - explicit 必须至少有一条「用户原话」证据；没有就拒绝，不能让模型推断冒充明确表达。
 *   - 写入只碰自己的 sidecar（claims.jsonl / events.jsonl），拿锁，追加后回读核验。
 */

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { readJsonl } from './core/files.js'
import { acquireLock } from './core/lock.js'
import { CLAIM_STATUS, CLAIM_TYPES, SCHEMA_VERSION } from './types.js'
import { ensureStore, storeDirOf } from './store.js'

/** claim 的断言来源；explicit 必须带 user_quote 证据 */
export const ASSERTION_TYPES = ['explicit', 'extracted', 'inferred', 'human_confirmed']

/** 事件动作 */
export const CLAIM_ACTIONS = ['created', 'status_changed', 'evidence_added', 'retracted', 'forgotten', 'privacy_block']

/**
 * 状态机：只能按这张表走，别的都算非法转移。
 * forgotten 是终态；retracted 只能再去 forgotten。
 */
export const CLAIM_TRANSITIONS = {
  candidate: ['supported', 'disputed', 'retracted', 'forgotten'],
  supported: ['disputed', 'retracted', 'superseded', 'forgotten'],
  disputed: ['supported', 'retracted', 'superseded', 'forgotten'],
  retracted: ['forgotten'],
  superseded: ['forgotten'],
  forgotten: [],
}

const MAX_TEXT_CHARS = 500

function sha256(s) {
  return createHash('sha256').update(String(s ?? '')).digest('hex')
}

function msg(e) {
  return String(e && e.message ? e.message : e)
}

function claimsPathOf(cfg) {
  return join(storeDirOf(cfg), 'claims.jsonl')
}

export function eventsPathOf(cfg) {
  return join(storeDirOf(cfg), 'events.jsonl')
}

/** 稳定 claim id：同文本 + 同证据集合 → 同一个 id（证据排序后参与哈希，跟顺序无关） */
export function claimIdOf({ text, evidenceIds }) {
  const ids = [...new Set((Array.isArray(evidenceIds) ? evidenceIds : []).map((v) => String(v ?? '')).filter(Boolean))]
    .sort()
  return 'cl_' + sha256(String(text ?? '') + '\u0000' + ids.join(',')).slice(0, 32)
}

/**
 * 纯函数：校验 + 归一 claim。不读盘、不写盘。
 * @param {object} input
 * @param {object[]} [input.evidence] 已解析出来的 evidence 对象（按 evidence_id 对齐）
 * @returns {{ok:true, claim:object} | {ok:false, reason:string}}
 */
export function buildClaim(input) {
  const src = input && typeof input === 'object' ? input : {}
  const text = String(src.text ?? '').trim()
  if (!text) return { ok: false, reason: 'empty_text' }
  if (Array.from(text).length > MAX_TEXT_CHARS) return { ok: false, reason: 'text_too_long' }

  const assertionType = String(src.assertionType ?? '').trim()
  if (!ASSERTION_TYPES.includes(assertionType)) return { ok: false, reason: 'bad_assertion_type' }

  const kind = src.kind === undefined || src.kind === '' ? 'fact' : String(src.kind)
  if (!CLAIM_TYPES.includes(kind)) return { ok: false, reason: 'bad_kind' }

  const rawIds = Array.isArray(src.evidenceIds) ? src.evidenceIds : []
  const evidenceIds = [...new Set(rawIds.map((v) => String(v ?? '')).filter(Boolean))].sort()
  if (!evidenceIds.length) return { ok: false, reason: 'no_evidence' }

  // 证据必须能解析出来：调用方把 evidence 对象一起传进来
  const pool = new Map()
  for (const e of Array.isArray(src.evidence) ? src.evidence : []) {
    if (e && e.evidence_id) pool.set(String(e.evidence_id), e)
  }
  const linked = []
  for (const id of evidenceIds) {
    const e = pool.get(id)
    if (!e) return { ok: false, reason: 'evidence_not_found' }
    linked.push(e)
  }

  // explicit 必须有「用户原话」证据，模型推断不能冒充明确表达
  if (assertionType === 'explicit') {
    const hasQuote = linked.some((e) => e.kind === 'user_quote' && e.authorship === 'user')
    if (!hasQuote) return { ok: false, reason: 'explicit_without_user_quote' }
  }

  const claimId = claimIdOf({ text, evidenceIds })
  return {
    ok: true,
    claim: {
      schema_version: SCHEMA_VERSION,
      claim_id: claimId,
      text,
      subject: String(src.subject ?? ''),
      predicate: String(src.predicate ?? ''),
      object: String(src.object ?? ''),
      scope: String(src.scope ?? ''),
      polarity: String(src.polarity ?? 'positive'),
      status: 'candidate',
      assertion_type: assertionType,
      kind,
      evidence_ids: evidenceIds,
      created_at: new Date(Number.isFinite(Number(src.now)) ? Number(src.now) : Date.now()).toISOString(),
      created_by: String(src.createdBy ?? 'cog_claim_add'),
      history_head: '',
    },
  }
}

/** 折叠：最后一个状态事件说了算；没有状态事件就是 claim 行里的初始 status */
function foldStatus(claim, events) {
  let status = String((claim && claim.status) || 'candidate')
  for (const ev of events) {
    if (!ev) continue
    const action = String(ev.action ?? '')
    if (action === 'status_changed') {
      if (CLAIM_STATUS.includes(String(ev.to ?? ''))) status = String(ev.to)
    } else if (action === 'created') {
      status = 'candidate'
    } else if (action === 'retracted') {
      status = 'retracted'
    } else if (action === 'forgotten') {
      status = 'forgotten'
    }
  }
  return status
}

/** 读 claims.jsonl（原始行，不做折叠） */
function rawClaims(cfg) {
  return readJsonl(claimsPathOf(cfg)).rows.filter((r) => r && r.claim_id)
}

/** 读 events.jsonl 里某个 claim 的事件（按文件顺序 = 时间顺序） */
function eventsOf(cfg, claimId) {
  return readJsonl(eventsPathOf(cfg)).rows.filter((r) => r && String(r.claim_id) === String(claimId))
}

/**
 * 造一行事件（不落盘）。前提是调用方要么已持锁，要么正走在 appendClaimEvent 里。
 */
function eventRowOf(claimId, { action, from, to, by, reason } = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    event_id: 'evt_' + randomUUID().replace(/-/g, '').slice(0, 16),
    claim_id: String(claimId ?? ''),
    action: String(action ?? ''),
    from: String(from ?? ''),
    to: String(to ?? ''),
    by: String(by ?? ''),
    reason: String(reason ?? ''),
    created_at: new Date().toISOString(),
  }
}

/** 写一行事件并回读核验。**前提：调用方已持 sidecar 锁**（或者正持有外层锁）。 */
function writeEventLocked(cfg, row) {
  const before = readJsonl(eventsPathOf(cfg)).rows.length
  appendFileSync(eventsPathOf(cfg), JSON.stringify(row) + '\n', 'utf8')
  const after = readJsonl(eventsPathOf(cfg)).rows.length
  if (after !== before + 1) return { ok: false, error: '事件回读校验失败（行数 ' + after + ' ≠ ' + (before + 1) + '）' }
  return { ok: true, eventId: row.event_id }
}

/**
 * 追加一条 claim，并**在同一次锁里**写它的 created 事件（v2.5.4：原来工具层补，现在库自己写）。
 * @returns {{added:boolean, duplicate?:boolean, disabled?:boolean, error?:string, eventError?:string, claimId?:string, count?:number, eventId?:string}}
 */
export function appendClaim(cfg, claim) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { added: false, disabled: true }
  const id = claim && claim.claim_id ? String(claim.claim_id) : ''
  if (!id) return { added: false, error: '缺少 claim_id' }

  let guard = null
  try {
    ensureStore(src)
    const dir = storeDirOf(src)
    guard = acquireLock(dir, { purpose: 'cognition', ttlMs: 15000, heartbeatMs: 5000 })
    try {
      const rows = rawClaims(src)
      if (rows.some((r) => String(r.claim_id) === id)) {
        return { added: false, duplicate: true, claimId: id, count: rows.length }
      }
      appendFileSync(claimsPathOf(src), JSON.stringify(claim) + '\n', 'utf8')
      const after = rawClaims(src)
      if (after.length !== rows.length + 1) {
        return { added: false, error: '回读校验失败（行数 ' + after.length + ' ≠ ' + (rows.length + 1) + '）' }
      }
      const created = eventRowOf(id, {
        action: 'created', from: '', to: 'candidate', by: claim.created_by || 'appendClaim',
      })
      const event = writeEventLocked(src, created)
      if (!event.ok) {
        return { added: true, duplicate: false, claimId: id, count: after.length, eventError: event.error }
      }
      return { added: true, duplicate: false, claimId: id, count: after.length, eventId: event.eventId }
    } finally {
      if (guard) guard.release()
    }
  } catch (e) {
    return { added: false, error: msg(e) }
  }
}

/**
 * 追加一条 claim 事件（events.jsonl）。这是唯一改「状态」的途径，claims.jsonl 永远不改。
 * @returns {{ok:boolean, duplicate?:boolean, disabled?:boolean, error?:string, reason?:string, eventId?:string}}
 */
export function appendClaimEvent(cfg, input = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { ok: false, disabled: true }
  const action = String(input.action ?? '')
  if (!CLAIM_ACTIONS.includes(action)) return { ok: false, reason: 'bad_action' }
  const claimId = String(input.claimId ?? '')
  if (!claimId) return { ok: false, reason: 'no_claim_id' }
  const row = eventRowOf(claimId, { action, from: input.from, to: input.to, by: input.by, reason: input.reason })

  let guard = null
  try {
    ensureStore(src)
    const dir = storeDirOf(src)
    guard = acquireLock(dir, { purpose: 'cognition', ttlMs: 15000, heartbeatMs: 5000 })
    try {
      return writeEventLocked(src, row)
    } finally {
      if (guard) guard.release()
    }
  } catch (e) {
    return { ok: false, error: msg(e) }
  }
}

/**
 * 按状态机改状态：只追加事件，不改旧行。
 * @returns {{ok:true, from:string, to:string} | {ok:false, reason:string, from?:string}}
 */
export function setClaimStatus(cfg, { claimId, to, by, reason } = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { ok: false, disabled: true, reason: 'disabled' }
  try {
    const id = String(claimId ?? '')
    const target = String(to ?? '')
    const claim = rawClaims(src).find((r) => String(r.claim_id) === id)
    if (!claim) return { ok: false, reason: 'not_found' }
    const from = foldStatus(claim, eventsOf(src, id))
    if (target === from) return { ok: false, reason: 'same_status', from }
    if (!CLAIM_STATUS.includes(target)) return { ok: false, reason: 'illegal_transition', from }
    const allowed = CLAIM_TRANSITIONS[from] || []
    if (!allowed.includes(target)) return { ok: false, reason: 'illegal_transition', from }
    const res = appendClaimEvent(src, { claimId: id, action: 'status_changed', from, to: target, by, reason })
    if (!res.ok) return { ok: false, reason: res.error || res.reason || 'append_failed', from }
    return { ok: true, from, to: target }
  } catch (e) {
    return { ok: false, reason: msg(e) }
  }
}

/**
 * 列 claim（读的时候折叠状态）。
 * @returns {{total:number, rows:{claim:object, status:string, events:object[]}[]}}
 */
export function readClaims(cfg, opts = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const status = String(opts.status ?? '').trim()
  const kind = String(opts.kind ?? '').trim()
  const raw = Number(opts.limit)
  const limit = Number.isFinite(raw) && raw > 0 ? Math.min(500, Math.floor(raw)) : 50
  const all = rawClaims(src)
  const out = []
  for (const claim of all) {
    const statusNow = foldStatus(claim, eventsOf(src, claim.claim_id))
    if (status && statusNow !== status) continue
    if (kind && String(claim.kind ?? '') !== kind) continue
    out.push({ claim, status: statusNow, events: eventsOf(src, claim.claim_id) })
  }
  return { total: out.length, rows: out.slice(-limit) }
}

/**
 * 单个 claim + 折叠状态 + 全部事件。
 * @returns {{claim:object, status:string, events:object[]} | null}
 */
export function getClaim(cfg, id) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const claim = rawClaims(src).find((r) => String(r.claim_id) === String(id ?? ''))
  if (!claim) return null
  const events = eventsOf(src, claim.claim_id)
  return { claim, status: foldStatus(claim, events), events }
}
