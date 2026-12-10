/**
 * v0.6.0：账本按会话归档 + 一次性清理脏账。
 * 所有测试都在 %TEMP% 里跑：l0Root 与 storeDir 分开，不碰真机 sidecar。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig } from '../lib/config.js'
import { storeDirOf } from '../lib/store.js'
import { archiveBySession, autoArchiveIfNeeded, purgeOrphans } from '../lib/ledger-archive.js'
import { createTools } from '../lib/index.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'cog-v260-'))
  const l0Root = join(base, 'l0')
  const storeDir = join(base, 'store')
  mkdirSync(l0Root, { recursive: true })
  mkdirSync(storeDir, { recursive: true })
  created.push(base)
  return { l0Root, storeDir }
}

const cfgOf = (env) => resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled: true })

function rowsOf(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

function writeJsonl(path, rows) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8')
}

function lines(path) {
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length : 0
}

function archiveFiles(env) {
  const dir = join(env.storeDir, 'archive')
  return existsSync(dir) ? readdirSync(dir) : []
}

function backups(env) {
  return readdirSync(env.storeDir).filter((n) => n.includes('.bak-archive-') || n.includes('.bak-purge-'))
}

/** 两个 session 各 300 条 decisions（靠 injection 的 turn_decision_ids 归属）+ 1 条 orphan（放最前，会被归档） */
function seedDecisions(env) {
  const injections = []
  const decisions = [{ decision_id: 'dec_orphan', claim_id: 'cl_x', decision: 'VERIFY', reasons: [], decided_at: '2026-12-01T00:00:00.000Z', task: '' }]
  for (const [si, session] of ['s1', 's2'].entries()) {
    const ids = []
    for (let i = 0; i < 300; i += 1) {
      const id = 'dec_' + session + '_' + i
      ids.push(id)
      decisions.push({
        decision_id: id, claim_id: 'cl_' + si, decision: i % 2 ? 'VERIFY' : 'USE',
        reasons: [{ code: i % 2 ? 'weak_evidence' : 'explicit_and_current', why: '理由' }],
        decided_at: '2026-12-0' + (si + 1) + 'T00:00:00.000Z', task: '任务' + si,
      })
    }
    injections.push({
      injection_id: 'inj_' + session, mode: 'shadow', session_id: session, turn: si + 1,
      at: '2026-12-0' + (si + 1) + 'T00:00:00.000Z', task: '任务' + si, chars: 10,
      claim_ids: ['cl_' + si], decision_ids: [ids[0]], turn_decision_ids: ids,
    })
  }
  writeJsonl(join(env.storeDir, 'injections.jsonl'), injections)
  writeJsonl(join(env.storeDir, 'decisions.jsonl'), decisions)
  writeJsonl(join(env.storeDir, 'events.jsonl'), [])
  writeJsonl(join(env.storeDir, 'feedback.jsonl'), [])
}

test('archiveBySession：confirm 不对只出提案，一行不写', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  seedDecisions(env)
  const before = readFileSync(join(env.storeDir, 'decisions.jsonl'), 'utf8')

  const res = archiveBySession(cfg, { confirm: '', keepRecent: 20 })
  assert.equal(res.ok, false)
  assert.equal(res.dryRun, true)
  assert.equal(res.moved.decisions, 401, '601 - 200')
  assert.equal(res.kept.decisions, 200)
  assert.equal(res.sessions.decisions.s1, 300)
  assert.equal(res.sessions.decisions.s2, 100)
  assert.equal(res.sessions.decisions.orphan, 1)
  assert.equal(existsSync(join(env.storeDir, 'archive')), false, '预演不建 archive')
  assert.equal(readFileSync(join(env.storeDir, 'decisions.jsonl'), 'utf8'), before)
  assert.equal(backups(env).length, 0)
})

test('archiveBySession：按会话落 archive，原地只剩 keepRecent×10，备份存在', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  seedDecisions(env)

  const res = archiveBySession(cfg, { confirm: '归档', keepRecent: 20 })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.moved.decisions, 401)
  assert.equal(res.kept.decisions, 200)
  assert.equal(rowsOf(join(env.storeDir, 'decisions.jsonl')).length, 200, '原地只剩 200 行')
  assert.equal(rowsOf(join(env.storeDir, 'injections.jsonl')).length, 2, 'injections 没超 keepRecent 不动')

  const files = archiveFiles(env)
  assert.ok(files.includes('decisions-s1.jsonl'), files.join(','))
  assert.ok(files.includes('decisions-s2.jsonl'), files.join(','))
  assert.ok(files.includes('decisions-orphan.jsonl'), files.join(','))
  assert.equal(rowsOf(join(env.storeDir, 'archive', 'decisions-s1.jsonl')).length, 300)
  assert.equal(rowsOf(join(env.storeDir, 'archive', 'decisions-s2.jsonl')).length, 100)
  assert.equal(rowsOf(join(env.storeDir, 'archive', 'decisions-orphan.jsonl')).length, 1)
  assert.ok(backups(env).some((n) => n.startsWith('decisions.jsonl.bak-archive-')), backups(env).join(','))
  assert.ok(res.files.length >= 3)
  assert.ok(res.bytes > 0)
})

test('archiveBySession：连续归档两次，archive 追加、原地不重复', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  seedDecisions(env)
  const first = archiveBySession(cfg, { confirm: '归档', keepRecent: 20 })
  assert.equal(first.ok, true, JSON.stringify(first))
  const archivedBefore = archiveFiles(env)
    .filter((n) => n.startsWith('decisions-'))
    .reduce((n, f) => n + lines(join(env.storeDir, 'archive', f)), 0)
  assert.equal(archivedBefore, 401)

  // 又跑了 150 轮（每轮 1 条），靠新 injection 归属到 s1
  const add = []
  for (let i = 0; i < 150; i += 1) add.push({ decision_id: 'dec_s1_new_' + i, claim_id: 'cl_1', decision: 'USE', reasons: [], decided_at: '2026-12-05T00:00:00.000Z', task: '新' })
  const all = rowsOf(join(env.storeDir, 'decisions.jsonl')).concat(add)
  writeJsonl(join(env.storeDir, 'decisions.jsonl'), all)
  const inj = rowsOf(join(env.storeDir, 'injections.jsonl'))
  inj.push({ injection_id: 'inj_new', mode: 'shadow', session_id: 's1', turn: 9, at: '2026-12-05T00:00:00.000Z', task: '新', turn_decision_ids: add.map((r) => r.decision_id) })
  writeJsonl(join(env.storeDir, 'injections.jsonl'), inj)

  const second = archiveBySession(cfg, { confirm: '归档', keepRecent: 20 })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.moved.decisions, 150, '新的 150 条把旧的 150 条挤出去')
  assert.equal(rowsOf(join(env.storeDir, 'decisions.jsonl')).length, 200)
  const archivedAfter = archiveFiles(env)
    .filter((n) => n.startsWith('decisions-'))
    .reduce((n, f) => n + lines(join(env.storeDir, 'archive', f)), 0)
  assert.equal(archivedAfter, archivedBefore + 150, 'archive 追加，不覆盖')
  const ids = rowsOf(join(env.storeDir, 'decisions.jsonl')).map((r) => r.decision_id)
  assert.equal(new Set(ids).size, ids.length, '原地不能有重复')
})

test('purgeOrphans：只删手调 injections + 没被引用的 orphan decisions；删前先留档', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const autoInj = {
    injection_id: 'inj_auto', mode: 'shadow', session_id: 's1', turn: 4, at: '2026-12-04T00:00:00.000Z',
    task: '自动', claim_ids: ['cl_1'], decision_ids: ['dec_keep_0'], turn_decision_ids: [],
  }
  const keepIds = []
  const decisions = []
  for (let i = 0; i < 20; i += 1) {
    const id = 'dec_keep_' + i
    keepIds.push(id)
    decisions.push({ decision_id: id, claim_id: 'cl_1', decision: 'USE', reasons: [], decided_at: '2026-12-04T00:00:00.000Z', task: '自动' })
  }
  autoInj.turn_decision_ids = keepIds
  const manualInj = Array.from({ length: 3 }, (_, i) => ({
    injection_id: 'inj_manual_' + i, mode: 'shadow', decision_ids: [], claim_ids: [], task: '手调', chars: 0,
  }))
  for (let i = 0; i < 50; i += 1) {
    decisions.push({ decision_id: 'dec_orphan_' + i, claim_id: 'cl_x', decision: 'VERIFY', reasons: [], decided_at: '2026-12-01T00:00:00.000Z', task: '' })
  }
  writeJsonl(join(env.storeDir, 'injections.jsonl'), [autoInj, ...manualInj])
  writeJsonl(join(env.storeDir, 'decisions.jsonl'), decisions)
  const injBefore = rowsOf(join(env.storeDir, 'injections.jsonl')).length
  const decBefore = rowsOf(join(env.storeDir, 'decisions.jsonl')).length

  const preview = purgeOrphans(cfg, {})
  assert.equal(preview.dryRun, true)
  assert.equal(preview.delete.injections, 3)
  assert.equal(preview.delete.decisions, 50)
  assert.equal(rowsOf(join(env.storeDir, 'decisions.jsonl')).length, decBefore)

  const res = purgeOrphans(cfg, { confirm: '清理' })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.deleted.injections, 3)
  assert.equal(res.deleted.decisions, 50)
  assert.equal(res.deleted.injections + res.kept.injections, injBefore)
  assert.equal(res.deleted.decisions + res.kept.decisions, decBefore)
  assert.equal(rowsOf(join(env.storeDir, 'injections.jsonl')).length, 1)
  assert.equal(rowsOf(join(env.storeDir, 'decisions.jsonl')).length, 20)

  const files = archiveFiles(env)
  const manualInjFile = files.find((n) => /^injections-manual-\d{8}\.jsonl$/.test(n))
  const manualDecFile = files.find((n) => /^decisions-manual-\d{8}\.jsonl$/.test(n))
  assert.ok(manualInjFile, files.join(','))
  assert.ok(manualDecFile, files.join(','))
  assert.equal(lines(join(env.storeDir, 'archive', manualInjFile)), 3)
  assert.equal(lines(join(env.storeDir, 'archive', manualDecFile)), 50)
  assert.ok(backups(env).some((n) => n.includes('.bak-purge-')))
})

test('autoArchiveIfNeeded：超上限才归档，没超什么都不做', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  writeJsonl(join(env.storeDir, 'decisions.jsonl'), [])
  const below = autoArchiveIfNeeded(cfg)
  assert.equal(below.skipped, true)
  assert.equal(below.reason, 'below_limit')

  const rows = Array.from({ length: 5001 }, (_, i) => ({ decision_id: 'd' + i, claim_id: 'c', decision: 'USE', reasons: [] }))
  writeJsonl(join(env.storeDir, 'decisions.jsonl'), rows)
  const over = autoArchiveIfNeeded(cfg)
  assert.equal(over.ok, true, JSON.stringify(over))
  assert.deepEqual(over.triggeredBy, ['decisions'])
  assert.ok(rowsOf(join(env.storeDir, 'decisions.jsonl')).length <= 2000)
})

test('工具：cog_ledger_archive / cog_ledger_purge 预演不写；工具数 23', async () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  seedDecisions(env)
  const all = createTools(cfg)
  assert.equal(all.length, 23, '工具数应为 23')
  const archive = all.find((t) => t.name === 'cog_ledger_archive')
  const purge = all.find((t) => t.name === 'cog_ledger_purge')
  assert.ok(archive && purge)

  const a = await archive.execute({ keepRecent: 20 })
  assert.equal(a.ok, false)
  assert.equal(a.dryRun, true)
  assert.equal(a.moved.decisions, 401)
  assert.equal(existsSync(join(env.storeDir, 'archive')), false)

  const p = await purge.execute({})
  assert.equal(p.dryRun, true)

  const disabled = createTools(resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir }))
  const offArchive = await disabled.find((t) => t.name === 'cog_ledger_archive').execute({ confirm: '归档' })
  assert.equal(offArchive.disabled, true)
  assert.equal(offArchive.note, '认知层未启用')
  const offPurge = await disabled.find((t) => t.name === 'cog_ledger_purge').execute({ confirm: '清理' })
  assert.equal(offPurge.disabled, true)
})
