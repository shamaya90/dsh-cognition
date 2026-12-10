/**
 * v2.5.6（Phase 6）：迁移与治理 —— L0 → claim/evidence 迁移、回滚、隐私阻断。
 * 全部在 %TEMP% 里跑：l0Root 与 storeDir 分开；L0 哈希前后必须一样。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig } from '../lib/config.js'
import { storeDirOf } from '../lib/store.js'
import { getClaim } from '../lib/claims.js'
import { decide } from '../lib/decisions.js'
import { planMigration, runMigration, rollbackMigration } from '../lib/migrate.js'
import { blockPrivacy, readPrivacy } from '../lib/governance.js'
import { createTools } from '../lib/index.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const NOW = Date.parse('2026-12-10T00:00:00Z')

function makeEnv(records) {
  const base = mkdtempSync(join(tmpdir(), 'cog-v256-'))
  const l0Root = join(base, 'l0')
  const storeDir = join(base, 'store')
  mkdirSync(join(l0Root, '记忆库'), { recursive: true })
  mkdirSync(join(l0Root, '日记', '2026-12'), { recursive: true })
  writeFileSync(join(l0Root, '关系.md'), '# 关系\n\n## 他是谁\n- 住在杭州\n', 'utf8')
  writeFileSync(join(l0Root, '日记', '2026-12', '2026-12-05.md'), '# 2026-12-05\n\n- 正文\n', 'utf8')
  const lines = records.map((r) => JSON.stringify({
    id: r.id,
    text: r.text,
    kind: r.kind || '知识',
    confidence: 'A',
    status: r.status || 'active',
    clarity: 0.9,
    created_at: NOW / 1000,
    touched_at: NOW / 1000,
    half_life_days: 365,
  }))
  writeFileSync(join(l0Root, '记忆库', '记忆.jsonl'), lines.join('\n') + '\n', 'utf8')
  created.push(base)
  return { l0Root, storeDir }
}

const cfgOf = (env, enabled = true) => resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled })

/** 整个 L0 目录的内容哈希（含文件名） */
function hashDir(dir) {
  const out = []
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, ent.name)
      if (ent.isDirectory()) walk(p)
      else if (ent.isFile()) out.push(p.replace(dir, '') + ':' + createHash('sha256').update(readFileSync(p)).digest('hex'))
    }
  }
  walk(dir)
  return createHash('sha256').update(out.join('\n')).digest('hex')
}

function linesOf(path) {
  if (!existsSync(path)) return 0
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length
}

function rowsOf(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

function many(n) {
  return Array.from({ length: n }, (_, i) => ({ id: 'r' + i, text: '第 ' + i + ' 条原始记忆：' + '内容'.repeat(5) }))
}

test('planMigration：只读，L0 哈希不变、不建 storeDir', () => {
  const env = makeEnv([
    { id: 'r1', text: '可以迁的一条' },
    { id: 'r2', text: '被遗忘的一条', status: 'forgotten' },
    { id: 'r3', text: '   ' },
  ])
  const cfg = cfgOf(env)
  const before = hashDir(env.l0Root)
  const plan = planMigration(cfg)
  assert.equal(hashDir(env.l0Root), before, 'L0 一个字节都不许动')
  assert.equal(existsSync(env.storeDir), false, '预演不能建 sidecar')

  assert.equal(plan.total, 3)
  assert.equal(plan.migratable, 1)
  assert.equal(plan.alreadyMigrated, 0)
  const reasons = plan.skipped.map((s) => s.reason).sort()
  assert.deepEqual(reasons, ['empty_text', 'forgotten'])
  assert.equal(plan.sample.length, 1)
  assert.equal(plan.sample[0].assertionType, 'extracted')
  assert.match(plan.sample[0].text, /可以迁的一条/)
})

test('runMigration：confirm 不对只预演；confirm 对就迁，全部 extracted + l0_record 证据', () => {
  const env = makeEnv(many(60))
  const cfg = cfgOf(env)
  const before = hashDir(env.l0Root)

  const dry = runMigration(cfg, { confirm: '' })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.migratable, 60)
  assert.equal(existsSync(env.storeDir), false)

  const run = runMigration(cfg, { confirm: '迁移' })
  assert.equal(run.ok, true, JSON.stringify(run))
  assert.equal(run.dryRun, false)
  assert.equal(run.migrated, 60)
  assert.equal(run.batches, 2, '60 条按 50 一批 = 2 批')
  assert.ok(existsSync(run.journal), run.journal)

  const claims = rowsOf(join(storeDirOf(cfg), 'claims.jsonl'))
  assert.equal(claims.length, 60)
  for (const c of claims) {
    assert.equal(c.assertion_type, 'extracted', 'L0 记录不是用户原话，绝不能标 explicit')
    assert.equal(c.evidence_ids.length, 1)
  }
  const evidence = rowsOf(join(storeDirOf(cfg), 'evidence.jsonl'))
  assert.equal(evidence.length, 60)
  const evById = new Map(evidence.map((e) => [e.evidence_id, e]))
  for (const c of claims) {
    const ev = evById.get(c.evidence_ids[0])
    assert.ok(ev, 'claim 引用的 evidence 必须存在')
    assert.equal(ev.kind, 'l0_record')
    assert.equal(ev.authorship, 'system')
    assert.equal(ev.source.type, 'l0_record')
    assert.match(ev.content_ref.sha256, /^[0-9a-f]{64}$/)
  }
  assert.equal(linesOf(run.journal), 2, 'journal 每批一行')
  assert.equal(hashDir(env.l0Root), before, '迁移不许改 L0')

  const again = runMigration(cfg, { confirm: '迁移' })
  assert.equal(again.ok, true)
  assert.equal(again.migrated, 0)
  assert.equal(again.alreadyMigrated, 60)
  assert.equal(rowsOf(join(storeDirOf(cfg), 'claims.jsonl')).length, 60, '重跑不能多行')
  assert.equal(rowsOf(join(storeDirOf(cfg), 'evidence.jsonl')).length, 60)
})

test('rollbackMigration：confirm 不对不动；confirm 对把这次 claim 全标 forgotten，行不删', () => {
  const env = makeEnv(many(6))
  const cfg = cfgOf(env)
  const run = runMigration(cfg, { confirm: '迁移' })
  assert.equal(run.migrated, 6)

  const claimsFile = join(storeDirOf(cfg), 'claims.jsonl')
  const eventsFile = join(storeDirOf(cfg), 'events.jsonl')
  const claimsBefore = linesOf(claimsFile)
  const eventsBefore = linesOf(eventsFile)

  const dry = rollbackMigration(cfg, { confirm: '' })
  assert.equal(dry.ok, false)
  assert.equal(dry.reason, 'confirm_required')
  assert.equal(linesOf(eventsFile), eventsBefore)

  const res = rollbackMigration(cfg, { confirm: '回滚' })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.claims, 6)
  assert.equal(linesOf(claimsFile), claimsBefore, 'claim 行一条都不许删')
  assert.ok(linesOf(eventsFile) > eventsBefore, '状态变化只追加事件')

  for (const c of rowsOf(claimsFile)) {
    assert.equal(getClaim(cfg, c.claim_id).status, 'forgotten')
  }
  // evidence 不动
  assert.equal(rowsOf(join(storeDirOf(cfg), 'evidence.jsonl')).length, 6)
})

test('隐私：block claim / evidence 之后 decide 落到 IGNORE / privacy_blocked，L0 不变', () => {
  const env = makeEnv(many(2))
  const cfg = cfgOf(env)
  runMigration(cfg, { confirm: '迁移' })
  const claims = rowsOf(join(storeDirOf(cfg), 'claims.jsonl'))
  const evidence = rowsOf(join(storeDirOf(cfg), 'evidence.jsonl'))
  const claimA = claims[0]
  const claimB = claims[1]
  assert.notEqual(claimA.claim_id, claimB.claim_id)

  const before = hashDir(env.l0Root)

  // 按 claim 阻断
  const blocked = blockPrivacy(cfg, { claimId: claimA.claim_id, reason: '用户要求' })
  assert.equal(blocked.ok, true, JSON.stringify(blocked))
  // 按 evidence 阻断另一条
  const blockedEv = blockPrivacy(cfg, { evidenceId: claimB.evidence_ids[0], reason: '证据含隐私' })
  assert.equal(blockedEv.ok, true, JSON.stringify(blockedEv))

  assert.equal(hashDir(env.l0Root), before, '治理动作绝不碰 L0')

  const decided = decide(cfg, { now: NOW })
  const rowA = decided.rows.find((r) => r.claim_id === claimA.claim_id)
  const rowB = decided.rows.find((r) => r.claim_id === claimB.claim_id)
  assert.equal(rowA.decision, 'IGNORE')
  assert.equal(rowA.reasons[0].code, 'privacy_blocked')
  assert.equal(rowB.decision, 'IGNORE')
  assert.equal(rowB.reasons[0].code, 'privacy_blocked')

  const list = readPrivacy(cfg)
  assert.equal(list.total, 2)
  assert.deepEqual(list.claims.map((c) => c.claimId), [claimA.claim_id])
  assert.deepEqual(list.evidence.map((e) => e.evidenceId), [claimB.evidence_ids[0]])

  // 阻断是追加事件：claims.jsonl / evidence.jsonl 行数没变
  assert.equal(rowsOf(join(storeDirOf(cfg), 'claims.jsonl')).length, 2)
  assert.equal(rowsOf(join(storeDirOf(cfg), 'evidence.jsonl')).length, 2)

  // 目标不存在 / 空参数
  assert.equal(blockPrivacy(cfg, {}).reason, 'missing_target')
  assert.equal(blockPrivacy(cfg, { claimId: 'cl_nope' }).reason, 'claim_not_found')
  assert.equal(blockPrivacy(cfg, { evidenceId: 'ev_nope' }).reason, 'evidence_not_found')
})

test('工具：disabled 时五个新工具都不建目录；工具数 23', async () => {
  const env = makeEnv(many(1))
  const cfg = resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir })
  const all = createTools(cfg)
  assert.equal(all.length, 23, '工具数应为 23')
  for (const name of ['cog_migrate_plan', 'cog_migrate', 'cog_migrate_rollback', 'cog_privacy_block', 'cog_privacy_list']) {
    assert.ok(all.some((t) => t.name === name), name)
  }
  const plan = await all.find((t) => t.name === 'cog_migrate_plan').execute({})
  assert.equal(plan.ok, false)
  assert.equal(plan.note, '认知层未启用')
  const mig = await all.find((t) => t.name === 'cog_migrate').execute({})
  assert.equal(mig.dryRun, true)
  assert.equal(mig.disabled, true)
  const rb = await all.find((t) => t.name === 'cog_migrate_rollback').execute({ confirm: '回滚' })
  assert.equal(rb.disabled, true)
  const block = await all.find((t) => t.name === 'cog_privacy_block').execute({ claimId: 'cl_x' })
  assert.equal(block.disabled, true)
  const list = await all.find((t) => t.name === 'cog_privacy_list').execute({})
  assert.equal(list.note, '认知层未启用')
  assert.equal(existsSync(env.storeDir), false)
})

test('工具全链路：plan → migrate → privacy_block → privacy_list', async () => {
  const env = makeEnv(many(3))
  const cfg = resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled: true })
  const tools = createTools(cfg)

  const plan = await tools.find((t) => t.name === 'cog_migrate_plan').execute({})
  assert.equal(plan.ok, true)
  assert.equal(plan.migratable, 3)

  const mig = await tools.find((t) => t.name === 'cog_migrate').execute({ confirm: '迁移' })
  assert.equal(mig.ok, true, JSON.stringify(mig))
  assert.equal(mig.migrated, 3)
  assert.ok(existsSync(mig.journal))

  const claim = rowsOf(join(storeDirOf(cfg), 'claims.jsonl'))[0]
  const block = await tools.find((t) => t.name === 'cog_privacy_block').execute({
    claimId: claim.claim_id, reason: '本人要求别用这条',
  })
  assert.equal(block.ok, true, JSON.stringify(block))
  const list = await tools.find((t) => t.name === 'cog_privacy_list').execute({})
  assert.equal(list.claims.length, 1)
  assert.equal(list.claims[0].reason, '本人要求别用这条')

  // 回滚不影响已阻断的 claim 行
  const rb = await tools.find((t) => t.name === 'cog_migrate_rollback').execute({ confirm: '回滚' })
  assert.equal(rb.ok, true)
  assert.equal(rb.claims, 3)
})
