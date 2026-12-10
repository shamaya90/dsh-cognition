/**
 * v0.3.0（Phase 6）认知层：L0 → L1/L2 一次性迁移（只读 L0，只写 sidecar）。
 *
 * 规则（照设计第 10 节）：
 *   - 迁移生成的 claim 一律 assertion_type='extracted' + 一条 kind='l0_record' 的 evidence；
 *     L0 里的记录不是「用户原话」，绝不标 explicit。
 *   - 幂等：evidence / claim 的 id 都由 l0 record id + 正文哈希推出来，重跑自动跳过已迁的。
 *   - 进度：每批 50 条往 <storeDir>/.work/migrate-journal-<ts>.jsonl 追加一行，记本批新增的 id；
 *     回滚只读这份 journal，把这次的 claim 标 forgotten（追加事件，不删行）。
 *   - 全程不写 <l0Root> 一个字节。
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readJsonl } from './core/files.js'
import { acquireLock } from './core/lock.js'
import { SCHEMA_VERSION } from './types.js'
import { ensureStore, storeDirOf } from './store.js'
import { listRecords } from './l0-reader.js'
import { appendEvidence } from './evidence.js'
import { appendClaim, buildClaim, claimIdOf, getClaim, setClaimStatus } from './claims.js'

const BATCH = 50

function sha256(s) {
  return createHash('sha256').update(String(s ?? '')).digest('hex')
}

function clip(s, max) {
  const chars = Array.from(String(s ?? ''))
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('')
}

function stamp(ms = Date.now()) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}

export function journalDirOf(cfg) {
  return join(storeDirOf(cfg), '.work')
}

/** 迁移出来的 evidence id：l0 record id + 正文哈希，稳定可重算 */
export function l0EvidenceIdOf(recordId, text) {
  return 'ev_' + sha256('l0\u0000' + String(recordId ?? '') + '\u0000' + sha256(text)).slice(0, 32)
}

/** 一条 L0 记录对应的 evidence（kind=l0_record，authorship=system） */
function evidenceOf(rec) {
  const recordId = String(rec.id ?? '')
  const text = String(rec.text ?? '').trim()
  return {
    schema_version: SCHEMA_VERSION,
    evidence_id: l0EvidenceIdOf(recordId, text),
    kind: 'l0_record',
    authorship: 'system',
    source: {
      type: 'l0_record',
      session_id: '',
      turn_id: '',
      record_id: recordId,
    },
    content_ref: {
      text,
      sha256: sha256(text),
      locator: 'l0:' + recordId,
    },
    captured_at: new Date(Number(rec.createdAt) > 0 ? Number(rec.createdAt) : Date.now()).toISOString(),
    captured_by: 'cog_migrate',
    confidence: 'recorded',
    privacy_state: 'active',
  }
}

function sidecarIds(cfg) {
  const dir = storeDirOf(cfg)
  const claimIds = new Set()
  const evidenceIds = new Set()
  for (const r of readJsonl(join(dir, 'claims.jsonl')).rows) {
    if (r && r.claim_id) claimIds.add(String(r.claim_id))
  }
  for (const r of readJsonl(join(dir, 'evidence.jsonl')).rows) {
    if (r && r.evidence_id) evidenceIds.add(String(r.evidence_id))
  }
  return { claimIds, evidenceIds }
}

/** 逐条判断能不能迁、迁过没（只读，不写任何文件） */
function classify(cfg) {
  const recs = listRecords(cfg.l0Root)
  const { claimIds } = sidecarIds(cfg)
  const skipped = []
  const worklist = []
  let alreadyMigrated = 0
  for (const rec of recs.rows) {
    const recordId = String(rec.id ?? '')
    const text = String(rec.text ?? '').trim()
    if (!recordId) {
      skipped.push({ recordId: '', reason: 'no_record_id' })
      continue
    }
    if (String(rec.status) === 'forgotten') {
      skipped.push({ recordId, reason: 'forgotten' })
      continue
    }
    if (!text) {
      skipped.push({ recordId, reason: 'empty_text' })
      continue
    }
    const evId = l0EvidenceIdOf(recordId, text)
    const claimId = claimIdOf({ text, evidenceIds: [evId] })
    if (claimIds.has(claimId)) {
      alreadyMigrated += 1
      continue
    }
    worklist.push({ rec, recordId, text, evId, claimId })
  }
  return { total: recs.rows.length, skipped, worklist, alreadyMigrated }
}

/**
 * 迁移预演：只读。
 * @returns {{total:number, migratable:number, alreadyMigrated:number, skipped:object[], sample:object[]}}
 */
export function planMigration(cfg) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const { total, skipped, worklist, alreadyMigrated } = classify(src)
  return {
    total,
    migratable: worklist.length,
    alreadyMigrated,
    skipped,
    sample: worklist.slice(0, 5).map((w) => ({
      recordId: w.recordId,
      text: clip(w.text, 60),
      assertionType: 'extracted',
    })),
  }
}

function appendJournalLine(cfg, journalPath, row) {
  let guard = null
  try {
    guard = acquireLock(storeDirOf(cfg), { purpose: 'cognition', ttlMs: 15000, heartbeatMs: 5000 })
    appendFileSync(journalPath, JSON.stringify(row) + '\n', 'utf8')
  } finally {
    if (guard) guard.release()
  }
}

/**
 * 跑迁移。confirm 必须是「迁移」，否则只回预演。
 * @returns {{ok:boolean, dryRun:boolean, ...}}
 */
export function runMigration(cfg, input = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) {
    return { ok: false, dryRun: true, disabled: true, note: '认知层未启用', total: 0, migratable: 0, alreadyMigrated: 0, skipped: [], sample: [] }
  }
  const plan = planMigration(src)
  if (String(input.confirm ?? '') !== '迁移') {
    return { ok: false, dryRun: true, reason: 'confirm_required', ...plan }
  }

  let journal = ''
  try {
    ensureStore(src)
    const { worklist, alreadyMigrated } = classify(src)
    const dir = journalDirOf(src)
    mkdirSync(dir, { recursive: true })
    journal = join(dir, 'migrate-journal-' + stamp() + '.jsonl')

    let migrated = 0
    let batches = 0
    const skipped = []
    let batchRecords = []
    const state = { claims: [], evidence: [] }

    const flush = () => {
      if (!batchRecords.length) return
      batches += 1
      appendJournalLine(src, journal, {
        at: new Date().toISOString(),
        batch: batches,
        claims: state.claims.slice(),
        evidence: state.evidence.slice(),
      })
      batchRecords = []
      state.claims = []
      state.evidence = []
    }

    for (const item of worklist) {
      const ev = evidenceOf(item.rec)
      const evRes = appendEvidence(src, ev)
      if (evRes.error) return { ok: false, dryRun: false, reason: 'write_failed', error: evRes.error, journal, migrated, alreadyMigrated, skipped, batches }
      const built = buildClaim({
        text: item.text,
        assertionType: 'extracted',
        evidenceIds: [ev.evidence_id],
        kind: 'fact',
        evidence: [ev],
        createdBy: 'cog_migrate',
      })
      if (!built.ok) {
        skipped.push({ recordId: item.recordId, reason: built.reason })
        continue
      }
      const added = appendClaim(src, built.claim)
      if (added.error) return { ok: false, dryRun: false, reason: 'write_failed', error: added.error, journal, migrated, alreadyMigrated, skipped, batches }
      if (added.added) {
        migrated += 1
        state.claims.push(item.claimId)
        state.evidence.push(ev.evidence_id)
      }
      batchRecords.push(item.recordId)
      if (batchRecords.length >= BATCH) flush()
    }
    flush()

    return {
      ok: true,
      dryRun: false,
      total: plan.total,
      migrated,
      alreadyMigrated,
      skipped: skipped.concat(plan.skipped),
      journal,
      batches,
    }
  } catch (e) {
    return {
      ok: false,
      dryRun: false,
      reason: 'write_failed',
      error: String(e && e.message ? e.message : e),
      journal,
      migrated: 0,
    }
  }
}

/**
 * 回滚最近一次迁移：把 journal 里新增的 claim 标 forgotten（追加事件，不删行），evidence 不动。
 * confirm 必须是「回滚」。
 */
export function rollbackMigration(cfg, input = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { ok: false, disabled: true, note: '认知层未启用' }
  if (String(input.confirm ?? '') !== '回滚') {
    return { ok: false, dryRun: true, reason: 'confirm_required', note: '要传 confirm:「回滚」才会动' }
  }
  try {
    const dir = journalDirOf(src)
    const names = existsSync(dir)
      ? readdirSync(dir).filter((n) => /^migrate-journal-.*\.jsonl$/.test(n)).sort().reverse()
      : []
    if (!names.length) return { ok: false, reason: 'no_journal', note: '没有迁移 journal，不知道回滚哪一次' }
    const journal = join(dir, names[0])
    const ids = new Set()
    for (const line of readFileSync(journal, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      let row = null
      try { row = JSON.parse(line) } catch { continue }
      for (const id of Array.isArray(row && row.claims) ? row.claims : []) ids.add(String(id))
    }
    let claims = 0
    const skipped = []
    for (const claimId of ids) {
      const got = getClaim(src, claimId)
      if (!got) { skipped.push({ claimId, reason: 'not_found' }); continue }
      if (got.status === 'forgotten') continue
      const r = setClaimStatus(src, { claimId, to: 'forgotten', by: 'cog_migrate_rollback', reason: '迁移回滚' })
      if (r.ok) claims += 1
      else skipped.push({ claimId, reason: r.reason })
    }
    return { ok: true, claims, journal, skipped }
  } catch (e) {
    return { ok: false, reason: 'rollback_failed', error: String(e && e.message ? e.message : e) }
  }
}
