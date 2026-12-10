/**
 * v2.5.1 认知层：证据层（L1）。
 *
 * 只记「他本人说的原话」——DSH 的 user/message 里只有 data.source.kind === 'user' 是本人打的；
 * time-context / ptc-mode / skill-catalog 这些系统注入和白名单无关，一律不算。
 * （origin 是会话 header 上区分 subagent 的字段，跟这里没关系。）
 *
 * 写入只碰自己的 sidecar：<storeDir>/evidence.jsonl，一行一个 JSON。
 */

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readJsonl } from './core/files.js'
import { acquireLock } from './core/lock.js'
import { SCHEMA_VERSION } from './types.js'
import { ensureStore, storeDirOf } from './store.js'

/** buildUserEvidence 的拒绝原因（固定枚举，别加同义词） */
export const EVIDENCE_REJECTS = ['not_user_message', 'not_user_origin', 'empty_text', 'no_source']

/** 证据条目的 kind / authorship / confidence 都先写死：这是「用户原话」这一种 */
const KIND = 'user_quote'
const AUTHORSHIP = 'user'
const CAPTURED_BY = 'session/event'

function sha256(s) {
  return createHash('sha256').update(String(s ?? '')).digest('hex')
}

/**
 * 稳定 id：同一条消息重放必须得同一个 id。
 * sha256(sessionId + \u0000 + seq + \u0000 + text) 前 32 位，加 ev_ 前缀。
 */
export function evidenceIdOf({ sessionId, seq, text }) {
  return 'ev_' + sha256(String(sessionId ?? '') + '\u0000' + String(seq ?? '') + '\u0000' + String(text ?? '')).slice(0, 32)
}

/** 从 content 数组里取出所有 text 段（其它类型忽略），用换行拼 */
function textOf(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const c of content) {
    if (c && c.type === 'text' && typeof c.text === 'string' && c.text.trim()) parts.push(c.text)
  }
  return parts.join('\n').trim()
}

/**
 * 从一个事件里提取「用户原话」证据。纯函数：不读盘、不写盘。
 * @param {object} event session/event 的 event 对象
 * @param {string} [sessionId] 会话 id（事件本身没带，钩子里从 session.header.id 传进来）
 * @param {string[]} [kinds] 允许当"用户原话"的来源 kind，默认 ['user']
 * @returns {{ok:true, evidence:object} | {ok:false, reason:string}}
 */
export function buildUserEvidence(event, sessionId, kinds = ['user']) {
  if (!event || event.type !== 'user/message') return { ok: false, reason: 'not_user_message' }
  const data = event.data && typeof event.data === 'object' ? event.data : {}
  // 角色不是 user 的一律不算（有些回执也会挂在 user/message 上）
  if (data.role !== undefined && data.role !== 'user') return { ok: false, reason: 'not_user_message' }
  const source = data.source && typeof data.source === 'object' ? data.source : null
  if (!source) return { ok: false, reason: 'no_source' }
  const allow = Array.isArray(kinds) && kinds.length ? kinds.map((k) => String(k)) : ['user']
  if (!allow.includes(String(source.kind ?? ''))) return { ok: false, reason: 'not_user_origin' }

  const text = textOf(data.content)
  if (!text) return { ok: false, reason: 'empty_text' }

  const sid = String(sessionId || event.sessionId || data.sessionId || '')
  const seq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : 0
  const at = Number.isFinite(Number(event.time)) ? Number(event.time) : Date.now()
  return {
    ok: true,
    evidence: {
      schema_version: SCHEMA_VERSION,
      evidence_id: evidenceIdOf({ sessionId: sid, seq, text }),
      kind: KIND,
      authorship: AUTHORSHIP,
      seq,
      source: {
        type: 'conversation_turn',
        session_id: sid,
        turn_id: String(seq),
        record_id: null,
      },
      content_ref: {
        text,
        sha256: sha256(text),
        locator: 'session:' + sid + ':seq:' + seq,
      },
      captured_at: new Date(at).toISOString(),
      captured_by: CAPTURED_BY,
      confidence: 'direct',
      privacy_state: 'active',
    },
  }
}

function msg(e) {
  return String(e && e.message ? e.message : e)
}

function ledgerPathOf(cfg) {
  return join(storeDirOf(cfg), 'evidence.jsonl')
}

/**
 * 追加一条证据。必须拿锁；同 id 不重复写；禁用时什么都不碰。
 * 所有失败都在内部吃掉，返回 {added:false, error}，绝不抛给宿主。
 * @returns {{added:boolean, duplicate?:boolean, disabled?:boolean, error?:string, count?:number}}
 */
export function appendEvidence(cfg, evidence) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { added: false, disabled: true }
  const id = evidence && evidence.evidence_id ? String(evidence.evidence_id) : ''
  if (!id) return { added: false, error: '缺少 evidence_id' }

  let guard = null
  try {
    const dir = storeDirOf(src)
    ensureStore(src)
    const file = ledgerPathOf(src)
    guard = acquireLock(dir, { purpose: 'cognition', ttlMs: 15000, heartbeatMs: 5000 })
    try {
      const before = readJsonl(file)
      if (before.rows.some((r) => r && String(r.evidence_id) === id)) {
        return { added: false, duplicate: true, count: before.rows.length }
      }
      appendFileSync(file, JSON.stringify(evidence) + '\n', 'utf8')
      const after = readJsonl(file)
      if (after.rows.length !== before.rows.length + 1) {
        return { added: false, error: '回读校验失败（行数 ' + after.rows.length + ' ≠ ' + (before.rows.length + 1) + '）' }
      }
      return { added: true, duplicate: false, count: after.rows.length }
    } finally {
      if (guard) guard.release()
    }
  } catch (e) {
    return { added: false, error: msg(e) }
  }
}

/**
 * 读证据（只读，不建目录）。limit 给的是「最近多少条」。
 * @returns {{total:number, badLines:number, rows:object[]}}
 */
export function readEvidence(cfg, opts = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const raw = Number(opts.limit)
  const limit = Number.isFinite(raw) && raw > 0 ? Math.min(200, Math.floor(raw)) : 20
  const { rows, badLines } = readJsonl(ledgerPathOf(src))
  return { total: rows.length, badLines, rows: rows.slice(-limit) }
}

/** 按 id 找一条；没有返回 null */
export function findEvidence(cfg, id) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const { rows } = readJsonl(ledgerPathOf(src))
  return rows.find((r) => r && String(r.evidence_id) === String(id ?? '')) || null
}
