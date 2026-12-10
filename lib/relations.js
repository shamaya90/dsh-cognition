/**
 * v2.5.3 认知层：关系层（L3）。
 *
 * 8 种关系写在 lib/cognition/types.js 的 RELATION_TYPES 里，这里只 import，不另抄一份。
 * 关系是独立条目：同三元组幂等；反向（A supports B / B supports A）是另一条，允许。
 * contradicts / supersedes 必须有「不是模型推断」的证据撑着，不然不许连边。
 */

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readJsonl } from './core/files.js'
import { acquireLock } from './core/lock.js'
import { RELATION_TYPES, SCHEMA_VERSION } from './types.js'
import { ensureStore, storeDirOf } from './store.js'

/** 要求「有实证据」的关系：只靠模型推断不能连 */
export const EVIDENCE_BACKED_TYPES = ['contradicts', 'supersedes']

function sha256(s) {
  return createHash('sha256').update(String(s ?? '')).digest('hex')
}

function msg(e) {
  return String(e && e.message ? e.message : e)
}

/** relations.jsonl 的位置（sidecar 里） */
export function relationsPathOf(cfg) {
  return join(storeDirOf(cfg), 'relations.jsonl')
}

/** 稳定关系 id：同三元组幂等，跟证据顺序无关 */
export function relationIdOf({ fromClaimId, type, toClaimId }) {
  return 'rel_' + sha256(String(fromClaimId ?? '') + '\u0000' + String(type ?? '') + '\u0000' + String(toClaimId ?? '')).slice(0, 32)
}

/**
 * 纯函数：校验 + 归一一条关系。不读盘、不写盘。
 * @param {object} input
 * @param {object[]} [input.evidence] 已解析的 evidence 对象（按 evidence_id 对齐）
 * @returns {{ok:true, relation:object} | {ok:false, reason:string}}
 */
export function buildRelation(input) {
  const src = input && typeof input === 'object' ? input : {}
  const from = String(src.fromClaimId ?? '').trim()
  const to = String(src.toClaimId ?? '').trim()
  const type = String(src.type ?? '').trim()

  if (!from || !to) return { ok: false, reason: 'missing_claim' }
  if (!RELATION_TYPES.includes(type)) return { ok: false, reason: 'bad_type' }
  if (from === to) return { ok: false, reason: 'self_loop' }

  const evidenceIds = [...new Set((Array.isArray(src.evidenceIds) ? src.evidenceIds : [])
    .map((v) => String(v ?? '')).filter(Boolean))].sort()
  if (!evidenceIds.length) return { ok: false, reason: 'no_evidence' }

  // 冲突 / 取代要能指到实证据：至少一条不是 model_inference
  if (EVIDENCE_BACKED_TYPES.includes(type)) {
    const pool = new Map()
    for (const e of Array.isArray(src.evidence) ? src.evidence : []) {
      if (e && e.evidence_id) pool.set(String(e.evidence_id), e)
    }
    const linked = evidenceIds.map((id) => pool.get(id)).filter(Boolean)
    const strong = linked.some((e) => String(e.kind ?? '') !== 'model_inference')
    if (!strong) return { ok: false, reason: 'no_evidence' }
  }

  return {
    ok: true,
    relation: {
      schema_version: SCHEMA_VERSION,
      relation_id: relationIdOf({ fromClaimId: from, type, toClaimId: to }),
      from_claim_id: from,
      type,
      to_claim_id: to,
      directional: true,
      status: 'active',
      evidence_ids: evidenceIds,
      note: String(src.note ?? ''),
      created_at: new Date(Number.isFinite(Number(src.now)) ? Number(src.now) : Date.now()).toISOString(),
      created_by: String(src.createdBy ?? 'cog_relation_add'),
    },
  }
}

/**
 * 追加一条关系：锁 → 追加 relations.jsonl → 回读核验；同 id 返回 duplicate。
 * @returns {{added:boolean, duplicate?:boolean, disabled?:boolean, error?:string, relationId?:string, count?:number}}
 */
export function appendRelation(cfg, relation) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { added: false, disabled: true }
  const id = relation && relation.relation_id ? String(relation.relation_id) : ''
  if (!id) return { added: false, error: '缺少 relation_id' }

  let guard = null
  try {
    ensureStore(src)
    const dir = storeDirOf(src)
    guard = acquireLock(dir, { purpose: 'cognition', ttlMs: 15000, heartbeatMs: 5000 })
    try {
      const before = readJsonl(relationsPathOf(src)).rows.filter((r) => r && r.relation_id)
      if (before.some((r) => String(r.relation_id) === id)) {
        return { added: false, duplicate: true, relationId: id, count: before.length }
      }
      appendFileSync(relationsPathOf(src), JSON.stringify(relation) + '\n', 'utf8')
      const after = readJsonl(relationsPathOf(src)).rows.filter((r) => r && r.relation_id)
      if (after.length !== before.length + 1) {
        return { added: false, error: '回读校验失败（行数 ' + after.length + ' ≠ ' + (before.length + 1) + '）' }
      }
      return { added: true, duplicate: false, relationId: id, count: after.length }
    } finally {
      if (guard) guard.release()
    }
  } catch (e) {
    return { added: false, error: msg(e) }
  }
}

/**
 * 读关系（只读）。给哪个过滤条件就按哪个筛。
 * @returns {{total:number, rows:object[]}}
 */
export function readRelations(cfg, opts = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const from = String(opts.fromClaimId ?? '').trim()
  const to = String(opts.toClaimId ?? '').trim()
  const type = String(opts.type ?? '').trim()
  const raw = Number(opts.limit)
  const limit = Number.isFinite(raw) && raw > 0 ? Math.min(500, Math.floor(raw)) : 50
  const rows = readJsonl(relationsPathOf(src)).rows.filter((r) => {
    if (!r || !r.relation_id) return false
    if (from && String(r.from_claim_id) !== from) return false
    if (to && String(r.to_claim_id) !== to) return false
    if (type && String(r.type) !== type) return false
    return true
  })
  return { total: rows.length, rows: rows.slice(-limit) }
}
