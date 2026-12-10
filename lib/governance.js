/**
 * v0.3.0（Phase 6）认知层：隐私治理。
 *
 * 硬规则：
 *   - 阻断是**追加事件**（events.jsonl 里 action='privacy_block'），不改 claims / evidence 的任何旧行；
 *   - 治理动作绝不碰 L0（<l0Root> 下的文件一个字节都不动）；
 *   - block 之后，decide 对相关 claim 必须落到 IGNORE / privacy_blocked。
 */

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { readJsonl } from './core/files.js'
import { acquireLock } from './core/lock.js'
import { SCHEMA_VERSION } from './types.js'
import { ensureStore, storeDirOf } from './store.js'
import { eventsPathOf, getClaim } from './claims.js'

function clip(s, max) {
  const chars = Array.from(String(s ?? ''))
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('')
}

function msg(e) {
  return String(e && e.message ? e.message : e)
}

/**
 * 阻断一个 claim 或一条 evidence（或两者）。
 * @returns {{ok:boolean, eventId?:string, claimId?:string, evidenceId?:string, reason?:string, disabled?:boolean, error?:string}}
 */
export function blockPrivacy(cfg, input = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { ok: false, disabled: true }
  const claimId = String(input.claimId ?? '').trim()
  const evidenceId = String(input.evidenceId ?? '').trim()
  if (!claimId && !evidenceId) return { ok: false, reason: 'missing_target', note: 'claimId 和 evidenceId 至少给一个' }
  if (claimId && !getClaim(src, claimId)) return { ok: false, reason: 'claim_not_found' }
  if (evidenceId) {
    const exists = readJsonl(join(storeDirOf(src), 'evidence.jsonl')).rows
      .some((r) => r && String(r.evidence_id) === evidenceId)
    if (!exists) return { ok: false, reason: 'evidence_not_found' }
  }

  const row = {
    schema_version: SCHEMA_VERSION,
    event_id: 'evt_' + randomUUID().replace(/-/g, '').slice(0, 16),
    claim_id: claimId,
    evidence_id: evidenceId,
    action: 'privacy_block',
    from: '',
    to: '',
    by: String(input.by ?? 'cog_privacy_block'),
    reason: clip(input.reason, 200),
    created_at: new Date().toISOString(),
  }

  let guard = null
  try {
    ensureStore(src)
    const dir = storeDirOf(src)
    const file = eventsPathOf(src)
    guard = acquireLock(dir, { purpose: 'cognition', ttlMs: 15000, heartbeatMs: 5000 })
    try {
      const before = readJsonl(file).rows.length
      appendFileSync(file, JSON.stringify(row) + '\n', 'utf8')
      const after = readJsonl(file).rows.length
      if (after !== before + 1) return { ok: false, error: '回读校验失败（行数 ' + after + ' ≠ ' + (before + 1) + '）' }
      return { ok: true, eventId: row.event_id, claimId, evidenceId }
    } finally {
      if (guard) guard.release()
    }
  } catch (e) {
    return { ok: false, error: msg(e) }
  }
}

/**
 * 读隐私阻断清单（只读）。
 * @returns {{total:number, claims:{claimId:string, reason:string, at:string}[], evidence:{evidenceId:string, reason:string, at:string}[]}}
 */
export function readPrivacy(cfg) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const claims = new Map()
  const evidence = new Map()
  for (const ev of readJsonl(eventsPathOf(src)).rows) {
    if (!ev || String(ev.action) !== 'privacy_block') continue
    const at = String(ev.created_at ?? '')
    const reason = String(ev.reason ?? '')
    if (ev.claim_id) claims.set(String(ev.claim_id), { claimId: String(ev.claim_id), reason, at })
    if (ev.evidence_id) evidence.set(String(ev.evidence_id), { evidenceId: String(ev.evidence_id), reason, at })
  }
  return { total: claims.size + evidence.size, claims: [...claims.values()], evidence: [...evidence.values()] }
}
