/**
 * v0.2.0（Phase 5）认知层：注入账本（L5 的影子模式）。
 *
 * 硬规则（用户原话）：
 *   - 每次注入必须有唯一 injection_id；
 *   - 每条反馈都要能精确关联到 injection_id + claim_id；
 *   - 「经常被使用」绝不进任何置信度 / 排序公式——这个模块只写账本，decisions / conflicts / claims
 *     都不许 import 它（测试会 grep 源码钉住）。
 *
 * 本期只允许 mode='shadow'：只记账，绝不把内容塞进上下文、也不改任何注入正文。
 */

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readJsonl } from './core/files.js'
import { acquireLock } from './core/lock.js'
import { SCHEMA_VERSION } from './types.js'
import { ensureStore, storeDirOf } from './store.js'
import { readClaims } from './claims.js'

/** 允许的通道：shadow 只记账；live 会真进上下文（Phase 7 起） */
export const INJECTION_MODES = ['shadow', 'live']

const RULE_VERSION = 'inject-v1'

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

export function injectionsPathOf(cfg) {
  return join(storeDirOf(cfg), 'injections.jsonl')
}

/** 唯一注入 id：任务 + 预算 + claim 集合 + 决策时间 → sha256 前 32 位 */
export function injectionIdOf({ task, budgetChars, claimIds, decidedAt }) {
  const ids = [...new Set((Array.isArray(claimIds) ? claimIds : []).map((v) => String(v ?? '')).filter(Boolean))].sort()
  const raw = String(task ?? '') + '\u0000' + String(budgetChars ?? '') + '\u0000'
    + ids.join(',') + '\u0000' + String(decidedAt ?? '')
  return 'inj_' + sha256(raw).slice(0, 32)
}

/**
 * 纯函数（只读 claims 取正文，不写盘）：把 decide 结果里 USE 的 claim 拼成一段文本。
 * 每条一行 `- [cl_xxx] 正文`；总字符不超预算。非 USE 与放不下的进 skipped。
 * @param {object} cfg
 * @param {{rows:object[], task?:string, scope?:string, budgetChars?:number}} input
 * @returns {{injectionId:string, text:string, chars:number, claimIds:string[], decisionIds:string[], skipped:{claimId:string, reason:string}[], decidedAt:string, budgetChars:number}}
 */
export function buildInjection(cfg, input = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const rows = Array.isArray(input.rows) ? input.rows : []
  const rawBudget = Number(input.budgetChars)
  const budgetChars = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.floor(rawBudget) : 600
  const task = clip(input.task, 120)

  const texts = new Map()
  for (const row of readClaims(src, { limit: 500 }).rows) {
    texts.set(String(row.claim.claim_id), String(row.claim.text ?? ''))
  }

  const lines = []
  const claimIds = []
  const decisionIds = []
  const skipped = []
  let used = 0
  for (const row of rows) {
    const claimId = String(row && row.claim_id ? row.claim_id : '')
    if (!claimId) continue
    const decision = String(row.decision ?? '')
    if (decision !== 'USE') {
      skipped.push({ claimId, reason: decision ? decision.toLowerCase() : 'unknown' })
      continue
    }
    // v0.8.0：只有 apply && mention 都 true 才进正文（读了不用 / 用了不说 都不拼）
    if (row.apply !== true || row.mention !== true) {
      skipped.push({ claimId, reason: String(row.mention_reason || row.apply_reason || 'not_mentioned') })
      continue
    }
    const text = String(texts.get(claimId) ?? '')
    const line = '- [' + claimId + '] ' + text
    const next = used + (lines.length ? 1 : 0) + line.length
    if (next > budgetChars) {
      skipped.push({ claimId, reason: 'over_budget' })
      continue
    }
    used = next
    lines.push(line)
    claimIds.push(claimId)
    decisionIds.push(String(row.decision_id ?? ''))
  }

  const rendered = lines.join('\n')
  const decidedAt = String(rows[0] && rows[0].decided_at ? rows[0].decided_at : new Date().toISOString())
  return {
    injectionId: injectionIdOf({ task, budgetChars, claimIds, decidedAt }),
    text: rendered,
    chars: rendered.length,
    claimIds,
    decisionIds,
    skipped,
    suppressed: rows
      .filter((row) => row && row.claim_id && String(row.decision) === 'USE' && row.apply !== true)
      .map((row) => String(row.claim_id)),
    decidedAt,
    budgetChars,
  }
}

/**
 * 追加一条注入记录（只存渲染哈希和长度，不存正文）。
 * 锁 + 追加 + 回读核验；mode 不是 shadow 直接拒绝。
 * @returns {{added:boolean, duplicate?:boolean, disabled?:boolean, reason?:string, error?:string, injectionId?:string, count?:number}}
 */
export function appendInjection(cfg, injection) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { added: false, disabled: true }
  const mode = String((injection && injection.mode) || 'shadow')
  if (!INJECTION_MODES.includes(mode)) return { added: false, reason: 'bad_mode' }
  const id = String((injection && injection.injectionId) || '')
  if (!id) return { added: false, error: '缺少 injection_id' }

  const row = {
    schema_version: SCHEMA_VERSION,
    injection_id: id,
    mode,
    decision_ids: Array.isArray(injection.decisionIds) ? injection.decisionIds.map(String) : [],
    claim_ids: Array.isArray(injection.claimIds) ? injection.claimIds.map(String) : [],
    suppressed: Array.isArray(injection.suppressed) ? injection.suppressed.map(String) : [],
    task: clip(injection.task, 120),
    scope: String(injection.scope ?? ''),
    budget_chars: Number(injection.budgetChars) > 0 ? Math.floor(Number(injection.budgetChars)) : 600,
    chars: Number(injection.chars) || 0,
    rendered_hash: sha256(injection.text ?? ''),
    rule_version: RULE_VERSION,
    created_at: new Date().toISOString(),
  }
  // v0.5.0：每轮留痕用（影子也记）——会话 / 第几轮 / 时刻 / 这一轮的全部决策
  if (injection && injection.session_id !== undefined) row.session_id = String(injection.session_id ?? '')
  if (injection && injection.turn !== undefined) row.turn = Number(injection.turn) || 0
  if (injection && injection.at) row.at = String(injection.at)
  if (injection && Array.isArray(injection.turnDecisionIds)) {
    row.turn_decision_ids = injection.turnDecisionIds.map(String)
  }

  let guard = null
  try {
    ensureStore(src)
    const dir = storeDirOf(src)
    guard = acquireLock(dir, { purpose: 'cognition', ttlMs: 15000, heartbeatMs: 5000 })
    try {
      const before = readJsonl(injectionsPathOf(src)).rows.filter((r) => r && r.injection_id)
      if (before.some((r) => String(r.injection_id) === id)) {
        return { added: false, duplicate: true, injectionId: id, count: before.length }
      }
      appendFileSync(injectionsPathOf(src), JSON.stringify(row) + '\n', 'utf8')
      const after = readJsonl(injectionsPathOf(src)).rows.filter((r) => r && r.injection_id)
      if (after.length !== before.length + 1) {
        return { added: false, error: '回读校验失败（行数 ' + after.length + ' ≠ ' + (before.length + 1) + '）' }
      }
      return { added: true, duplicate: false, injectionId: id, count: after.length }
    } finally {
      if (guard) guard.release()
    }
  } catch (e) {
    return { added: false, error: msg(e) }
  }
}

/**
 * 读注入记录（只读）。
 * @returns {{total:number, rows:object[]}}
 */
export function readInjections(cfg, opts = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const raw = Number(opts.limit)
  const limit = Number.isFinite(raw) && raw > 0 ? Math.min(500, Math.floor(raw)) : 50
  const rows = readJsonl(injectionsPathOf(src)).rows.filter((r) => r && r.injection_id)
  return { total: rows.length, rows: rows.slice(-limit) }
}
