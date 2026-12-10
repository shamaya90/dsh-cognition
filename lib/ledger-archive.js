/**
 * v0.6.0 认知层：账本按会话归档 + 一次性清理脏账。
 *
 * 原则：
 *   - 预演（confirm 不对）只读，一行都不写；
 *   - 真写之前先备份（<账本>.bak-archive-<ts>），再 tmp 写入、rename、回读核行数；
 *   - 归档是追加，同一会话多次归档接在同一个 archive 文件后面；
 *   - decisions 的归属：先看 turn_decision_ids 指向哪条 injection，再看自己的 session_id，都没有算 orphan。
 */

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonl } from './core/files.js'
import { acquireLock } from './core/lock.js'
import { ensureStore, storeDirOf } from './store.js'

export const ARCHIVE_LEDGERS = ['injections', 'decisions', 'events', 'feedback']

/** 自动归档的触发行数上限（apply 启动时检查一次） */
export const AUTO_LIMITS = { decisions: 5000, injections: 2000, events: 2000, feedback: 2000 }

function stamp(ms = Date.now()) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}

function dayStamp(ms = Date.now()) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate())
}

function ledgerPathOf(cfg, name) {
  return join(storeDirOf(cfg), name + '.jsonl')
}

export function archiveDirOf(cfg) {
  return join(storeDirOf(cfg), 'archive')
}

function numberOr(v, dflt, lo, hi) {
  const n = Number(v)
  if (!Number.isFinite(n) || n < lo) return dflt
  return Math.min(hi, Math.floor(n))
}

function msg(e) {
  return String(e && e.message ? e.message : e)
}

/** 逐本读账本（只读） */
function readLedger(cfg, name) {
  return readJsonl(ledgerPathOf(cfg, name))
}

/** 原样留下解析不了的行（rewrite 时接在文件尾，别让坏行悄悄消失） */
function badRawLinesOf(path) {
  if (!existsSync(path)) return []
  const out = []
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    try { JSON.parse(s) } catch { out.push(line) }
  }
  return out
}

/** decisions 的归属：turn_decision_ids > 自己的 session_id > orphan */
function decisionOwners(injections) {
  const owner = new Map()
  for (const row of injections) {
    if (!row || !Array.isArray(row.turn_decision_ids)) continue
    const key = String(row.session_id || '') || 'orphan'
    for (const id of row.turn_decision_ids) owner.set(String(id), key)
  }
  return owner
}

function rowKeyOf(name, row, decisionOwner) {
  if (name === 'decisions') {
    const id = String(row.decision_id ?? '')
    if (decisionOwner.has(id)) return decisionOwner.get(id)
    return String(row.session_id || '') || 'orphan'
  }
  return String(row.session_id || '') || 'orphan'
}

/**
 * 归档提案（只读）：每本账本多少行进 archive / 多少留原地，按会话分组。
 */
export function archiveProposal(cfg, opts = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const keepRecent = numberOr(opts.keepRecent, 200, 1, 100000)
  const injections = readLedger(src, 'injections').rows
  const owner = decisionOwners(injections)

  const moved = {}
  const kept = {}
  const sessions = {}
  for (const name of ARCHIVE_LEDGERS) {
    const { rows } = readLedger(src, name)
    const keepN = name === 'decisions' ? keepRecent * 10 : keepRecent
    const cut = Math.max(0, rows.length - keepN)
    const old = rows.slice(0, cut)
    moved[name] = old.length
    kept[name] = rows.length - old.length
    const by = {}
    for (const row of old) {
      const key = rowKeyOf(name, row, owner)
      by[key] = (by[key] || 0) + 1
    }
    sessions[name] = by
  }
  return { keepRecent, moved, kept, sessions }
}

/** 写一行到 tmp 文件再 rename（调用方已持锁） */
function rewriteLedgerFile(cfg, name, rows, badLines, tag) {
  const path = ledgerPathOf(cfg, name)
  const ts = stamp()
  const backup = path + '.bak-' + tag + '-' + ts
  const tmp = path + '.tmp-' + tag + '-' + ts
  const files = []
  if (existsSync(path)) {
    copyFileSync(path, backup)
    files.push(backup)
  }
  const body = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '')
  writeFileSync(tmp, body + (badLines.length ? badLines.join('\n') + '\n' : ''), 'utf8')
  renameSync(tmp, path)
  return { files, path }
}

function appendArchiveLines(cfg, name, key, rows) {
  const dir = archiveDirOf(cfg)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name + '-' + key + '.jsonl')
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
  appendFileSync(file, text, 'utf8')
  return { file, bytes: Buffer.byteLength(text, 'utf8') }
}

/**
 * 按会话归档。confirm 必须正好是「归档」。
 */
export function archiveBySession(cfg, input = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { ok: false, disabled: true, note: '认知层未启用' }
  const keepRecent = numberOr(input.keepRecent, 200, 1, 100000)
  const proposal = archiveProposal(src, { keepRecent })
  const wouldMove = Object.values(proposal.moved).reduce((a, b) => a + b, 0)
  if (String(input.confirm ?? '') !== '归档') {
    return {
      ok: false,
      dryRun: true,
      moved: proposal.moved,
      kept: proposal.kept,
      sessions: proposal.sessions,
      note: wouldMove
        ? '预演：会归档 ' + wouldMove + ' 行；要真写传 confirm:「归档」'
        : '预演：没有可归档的行（每本都还没超过 keepRecent）',
    }
  }

  let guard = null
  const files = []
  const backups = []
  let bytes = 0
  const moved = { injections: 0, decisions: 0, events: 0, feedback: 0 }
  const kept = { injections: 0, decisions: 0, events: 0, feedback: 0 }
  let step = 'init'
  try {
    ensureStore(src)
    mkdirSync(archiveDirOf(src), { recursive: true })
    guard = acquireLock(storeDirOf(src), { purpose: 'cognition', ttlMs: 15000, heartbeatMs: 5000 })

    const injections = readLedger(src, 'injections').rows
    const owner = decisionOwners(injections)

    for (const name of ARCHIVE_LEDGERS) {
      const read = readLedger(src, name)
      const rows = read.rows
      const keepN = name === 'decisions' ? keepRecent * 10 : keepRecent
      const cut = Math.max(0, rows.length - keepN)
      if (cut <= 0) {
        kept[name] = rows.length
        continue
      }
      step = 'archive:' + name
      const old = rows.slice(0, cut)
      const rest = rows.slice(cut)
      const by = new Map()
      for (const row of old) {
        const key = rowKeyOf(name, row, owner)
        if (!by.has(key)) by.set(key, [])
        by.get(key).push(row)
      }
      for (const [key, list] of by) {
        step = 'append:' + name + ':' + key
        const wrote = appendArchiveLines(src, name, key, list)
        files.push(wrote.file)
        bytes += wrote.bytes
      }
      step = 'rewrite:' + name
      const done = rewriteLedgerFile(src, name, rest, badRawLinesOf(ledgerPathOf(src, name)), 'archive')
      backups.push(...done.files)
      step = 'verify:' + name
      const after = readJsonl(done.path).rows.length
      if (after !== rest.length) {
        return {
          ok: false,
          step,
          error: '回读核行数失败：' + after + ' ≠ ' + rest.length,
          moved, kept, files, backups, bytes,
        }
      }
      moved[name] = old.length
      kept[name] = rest.length
    }
    return {
      ok: true,
      moved,
      kept,
      files,
      backups,
      bytes,
      note: '归档完成：' + Object.values(moved).reduce((a, b) => a + b, 0) + ' 行进了 archive/',
    }
  } catch (e) {
    return { ok: false, step, error: msg(e), moved, kept, files, backups, bytes }
  } finally {
    if (guard) guard.release()
  }
}

/**
 * 一次性清理手调工具留下的脏行（confirm 必须正好是「清理」）。
 * 删之前先把这些行追加进 archive/<账本>-manual-<日期>.jsonl。
 */
export function purgeOrphans(cfg, input = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { ok: false, disabled: true, note: '认知层未启用' }

  const injections = readLedger(src, 'injections').rows
  const decisions = readLedger(src, 'decisions').rows
  const referenced = new Set()
  for (const row of injections) {
    if (row && Array.isArray(row.turn_decision_ids)) {
      for (const id of row.turn_decision_ids) referenced.add(String(id))
    }
  }
  const isManualInjection = (r) => {
    const hasTurnDecisions = Array.isArray(r.turn_decision_ids) && r.turn_decision_ids.length > 0
    const hasTurn = Number(r.turn) > 0
    return !hasTurnDecisions && !hasTurn
  }
  const isOrphanDecision = (r) => {
    const id = String(r.decision_id ?? '')
    if (referenced.has(id)) return false
    return !String(r.session_id || '')
  }

  const injDelete = injections.filter(isManualInjection)
  const decDelete = decisions.filter(isOrphanDecision)
  const proposal = {
    ok: false,
    dryRun: true,
    delete: { injections: injDelete.length, decisions: decDelete.length },
    keep: { injections: injections.length - injDelete.length, decisions: decisions.length - decDelete.length },
    note: '预演：删 injections ' + injDelete.length + ' 行 / decisions ' + decDelete.length
      + ' 行；要真写传 confirm:「清理」',
  }
  if (String(input.confirm ?? '') !== '清理') return proposal

  let guard = null
  let step = 'init'
  const files = []
  const backups = []
  let bytes = 0
  try {
    ensureStore(src)
    const dir = archiveDirOf(src)
    mkdirSync(dir, { recursive: true })
    guard = acquireLock(storeDirOf(src), { purpose: 'cognition', ttlMs: 15000, heartbeatMs: 5000 })

    const plan = [
      ['injections', injDelete.filter(isManualInjection)],
      ['decisions', decDelete.filter(isOrphanDecision)],
    ]
    const deleted = { injections: 0, decisions: 0 }
    const keptCounts = { injections: 0, decisions: 0 }
    for (const [name, removed] of plan) {
      const read = readLedger(src, name)
      const rows = read.rows
      const removeSet = new Set(removed.map((r) => JSON.stringify(r)))
      const rest = rows.filter((r) => !removeSet.has(JSON.stringify(r)))
      if (removed.length) {
        step = 'archive-manual:' + name
        const file = join(dir, name + '-manual-' + dayStamp() + '.jsonl')
        const text = removed.map((r) => JSON.stringify(r)).join('\n') + '\n'
        appendFileSync(file, text, 'utf8')
        files.push(file)
        bytes += Buffer.byteLength(text, 'utf8')
      }
      step = 'rewrite:' + name
      const done = rewriteLedgerFile(src, name, rest, badRawLinesOf(ledgerPathOf(src, name)), 'purge')
      backups.push(...done.files)
      step = 'verify:' + name
      const after = readJsonl(done.path).rows.length
      if (after !== rest.length) {
        return { ok: false, step, error: '回读核行数失败：' + after + ' ≠ ' + rest.length, deleted, kept: keptCounts, files, backups, bytes }
      }
      deleted[name] = removed.length
      keptCounts[name] = rest.length
    }
    return {
      ok: true,
      deleted,
      kept: keptCounts,
      files,
      backups,
      bytes,
      note: '清理完成：删 injections ' + deleted.injections + ' 行 / decisions ' + deleted.decisions
        + ' 行（都先写进 archive/*-manual-*.jsonl）',
    }
  } catch (e) {
    return { ok: false, step, error: msg(e), files, backups, bytes }
  } finally {
    if (guard) guard.release()
  }
}

/** apply 启动时的轻量检查：任一本超上限就自动归档一次；失败由调用方 warn */
export function autoArchiveIfNeeded(cfg) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  if (src.enabled !== true) return { ok: false, skipped: true, reason: 'disabled' }
  const counts = {}
  for (const name of ARCHIVE_LEDGERS) counts[name] = readLedger(src, name).rows.length
  const over = Object.keys(AUTO_LIMITS).filter((name) => counts[name] > AUTO_LIMITS[name])
  if (!over.length) return { ok: true, skipped: true, reason: 'below_limit', counts }
  const res = archiveBySession(src, { confirm: '归档' })
  return { ...res, triggeredBy: over, counts }
}
