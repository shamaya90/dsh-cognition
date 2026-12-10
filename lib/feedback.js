/**
 * v0.2.0（Phase 5）认知层：消费反馈账本。
 *
 * 硬规则：每条反馈必须精确关联到 injection_id + claim_id；反馈只写账本，
 * 任何 belief / decision 计算都不许读它（decisions / conflicts / claims 都不 import 这个文件）。
 *
 * 反馈 signal 用 types.js 里的 FEEDBACK_KINDS（这条记忆用得怎样），不是用户动作。
 */

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readJsonl } from './core/files.js'
import { acquireLock } from './core/lock.js'
import { FEEDBACK_KINDS, SCHEMA_VERSION } from './types.js'
import { ensureStore, storeDirOf } from './store.js'
import { readInjections } from './injection.js'

function sha256(s) {
  return createHash('sha256').update(String(s ?? '')).digest('hex')
}

function msg(e) {
  return String(e && e.message ? e.message : e)
}

function clip(s, max) {
  const chars = Array.from(String(s ?? ''))
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('')
}

export function feedbacksPathOf(cfg) {
  return join(storeDirOf(cfg), 'feedback.jsonl')
}

/** 反馈 id：injection + claim + kind + 时间 → sha256 前 32 位 */
export function feedbackIdOf({ injectionId, claimId, kind, at }) {
  const raw = String(injectionId ?? '') + '\u0000' + String(claimId ?? '') + '\u0000'
    + String(kind ?? '') + '\u0000' + String(at ?? '')
  return 'fb_' + sha256(raw).slice(0, 32)
}

/**
 * 追加一条反馈。校验：kind 合法、injection 存在、claimId 确实在这条 injection 里。
 * 同一 injection + claim + kind 重复写 → duplicate，不重复落盘。
 * @returns {{added:boolean, duplicate?:boolean, disabled?:boolean, reason?:string, error?:string, feedbackId?:string, count?:number}}
 */
export function appendFeedback(cfg, input = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { added: false, disabled: true }
  const kind = String(input.kind ?? '')
  if (!FEEDBACK_KINDS.includes(kind)) return { added: false, reason: 'bad_kind' }
  const injectionId = String(input.injectionId ?? '')
  const claimId = String(input.claimId ?? '')
  if (!injectionId || !claimId) return { added: false, reason: 'missing_ref' }

  const at = new Date().toISOString()
  const row = {
    schema_version: SCHEMA_VERSION,
    feedback_id: feedbackIdOf({ injectionId, claimId, kind, at }),
    injection_id: injectionId,
    claim_id: claimId,
    kind,
    note: clip(input.note, 200),
    source: String(input.source ?? 'cog_feedback_add'),
    observed_at: at,
  }

  let guard = null
  try {
    const injections = readInjections(src, { limit: 500 }).rows
    const injection = injections.find((r) => String(r.injection_id) === injectionId)
    if (!injection) return { added: false, reason: 'injection_not_found' }
    const claims = Array.isArray(injection.claim_ids) ? injection.claim_ids.map(String) : []
    if (!claims.includes(claimId)) return { added: false, reason: 'claim_not_in_injection' }

    ensureStore(src)
    const dir = storeDirOf(src)
    guard = acquireLock(dir, { purpose: 'cognition', ttlMs: 15000, heartbeatMs: 5000 })
    try {
      const before = readJsonl(feedbacksPathOf(src)).rows.filter((r) => r && r.feedback_id)
      const dup = before.find((r) => String(r.injection_id) === injectionId
        && String(r.claim_id) === claimId && String(r.kind) === kind)
      if (dup) return { added: false, duplicate: true, feedbackId: String(dup.feedback_id), count: before.length }
      appendFileSync(feedbacksPathOf(src), JSON.stringify(row) + '\n', 'utf8')
      const after = readJsonl(feedbacksPathOf(src)).rows.filter((r) => r && r.feedback_id)
      if (after.length !== before.length + 1) {
        return { added: false, error: '回读校验失败（行数 ' + after.length + ' ≠ ' + (before.length + 1) + '）' }
      }
      return { added: true, duplicate: false, feedbackId: row.feedback_id, count: after.length }
    } finally {
      if (guard) guard.release()
    }
  } catch (e) {
    return { added: false, error: msg(e) }
  }
}

/**
 * 读反馈（只读）。
 * @returns {{total:number, rows:object[]}}
 */
export function readFeedback(cfg, opts = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const injectionId = String(opts.injectionId ?? '').trim()
  const claimId = String(opts.claimId ?? '').trim()
  const kind = String(opts.kind ?? '').trim()
  const raw = Number(opts.limit)
  const limit = Number.isFinite(raw) && raw > 0 ? Math.min(500, Math.floor(raw)) : 50
  const rows = readJsonl(feedbacksPathOf(src)).rows.filter((r) => {
    if (!r || !r.feedback_id) return false
    if (injectionId && String(r.injection_id) !== injectionId) return false
    if (claimId && String(r.claim_id) !== claimId) return false
    if (kind && String(r.kind) !== kind) return false
    return true
  })
  return { total: rows.length, rows: rows.slice(-limit) }
}
