/**
 * v0.8.0：apply —— 读到了但不用，是可审计的动作。
 * apply 与 mention 正交：apply 决定能不能左右理解，mention 决定说不说。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveConfig } from '../lib/config.js'
import { storeDirOf } from '../lib/store.js'
import { appendEvidence, buildUserEvidence } from '../lib/evidence.js'
import { appendClaim, buildClaim } from '../lib/claims.js'
import { appendRelation, buildRelation } from '../lib/relations.js'
import { decide } from '../lib/decisions.js'
import { buildInjection } from '../lib/injection.js'
import { compareView } from '../lib/shadow.js'
import { recordTurn, buildTurnsView } from '../lib/turns.js'
import { createTools } from '../lib/index.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const NOW = Date.parse('2026-12-11T00:00:00Z')

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'cog-v280-'))
  const l0Root = join(base, 'l0')
  const storeDir = join(base, 'store')
  mkdirSync(l0Root, { recursive: true })
  created.push(base)
  return { l0Root, storeDir }
}
const cfgOf = (env) => resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled: true })

let seqCounter = 1
function addClaim(cfg, { text, assertionType = 'explicit', kind = 'fact', subject = '', object = '', predicate = '', scope = '' }) {
  const got = buildUserEvidence({
    type: 'user/message',
    seq: seqCounter++,
    time: 1796767212024,
    data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }, 's-apply')
  assert.equal(got.ok, true, got.reason)
  appendEvidence(cfg, got.evidence)
  const built = buildClaim({
    text, assertionType, kind, subject, object, predicate, scope,
    evidenceIds: [got.evidence.evidence_id], evidence: [got.evidence],
  })
  assert.equal(built.ok, true, built.reason)
  appendClaim(cfg, built.claim)
  return built.claim
}

const byIdOf = (rows) => new Map(rows.map((r) => [String(r.claim_id), r]))

function rowsOf(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
}
function writeJsonl(path, rows) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8')
}

test('无关 task：USE 但 apply:false / unrelated_to_task，不进注入、不占预算', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const unrelated = addClaim(cfg, { text: '他喜欢短报告：' + '长'.repeat(300) })
  const hit = addClaim(cfg, { text: '插件配置要先备份' })

  const rows = decide(cfg, { now: NOW, task: '插件配置备份', budgetChars: 200 }).rows
  const r1 = byIdOf(rows).get(unrelated.claim_id)
  const r2 = byIdOf(rows).get(hit.claim_id)
  assert.equal(r1.decision, 'USE', 'apply 不改变 decision')
  assert.equal(r1.apply, false)
  assert.equal(r1.apply_reason, 'unrelated_to_task')
  assert.equal(r2.apply, true)
  assert.equal(r2.apply_reason, 'task_match')

  const built = buildInjection(cfg, { rows, task: '插件配置备份', budgetChars: 200 })
  assert.deepEqual(built.claimIds, [hit.claim_id])
  assert.ok(built.chars <= 200)
  assert.ok(built.suppressed.includes(unrelated.claim_id), '被压下去的记进 suppressed')
})

test('命中 task：apply:true 且 mention:true，进正文', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const c = addClaim(cfg, { text: '插件配置要先备份' })
  const row = byIdOf(decide(cfg, { now: NOW, task: '配置备份' }).rows).get(c.claim_id)
  assert.equal(row.apply, true)
  assert.equal(row.apply_reason, 'task_match')
  assert.equal(row.mention, true)
  assert.equal(row.mention_reason, 'task_match')
  const built = buildInjection(cfg, { rows: [row], task: '配置备份', budgetChars: 600 })
  assert.equal(built.text.includes(c.claim_id), true)
})

test('规矩类无关 task：apply:true（常驻），mention 由规则决定', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const rule = addClaim(cfg, { text: '给结论前先亮判断', kind: 'rule' })
  const row = byIdOf(decide(cfg, { now: NOW, task: '插件配置备份' }).rows).get(rule.claim_id)
  assert.equal(row.apply, true)
  assert.equal(row.apply_reason, 'rule_always')
  assert.equal(row.mention, true)
  assert.equal(row.mention_reason, 'rule_always')
})

test('隐私阻断：apply:false / privacy_blocked', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const c = addClaim(cfg, { text: '这条被隐私阻断' })
  writeJsonl(join(storeDirOf(cfg), 'events.jsonl'), [
    { schema_version: 1, event_id: 'evt_x', claim_id: c.claim_id, evidence_id: '', action: 'privacy_block', from: '', to: '', by: 'test', reason: '本人要求', created_at: '2026-12-10T00:00:00.000Z' },
  ])
  const row = byIdOf(decide(cfg, { now: NOW, task: '隐私 阻断' }).rows).get(c.claim_id)
  assert.equal(row.decision, 'IGNORE')
  assert.equal(row.apply, false)
  assert.equal(row.apply_reason, 'privacy_blocked')
})

test('被抑制的 claim 不参与冲突判定', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const a = addClaim(cfg, { text: 'alpha 服务器可以跑 Docker', subject: 'alpha' })
  const b = addClaim(cfg, { text: 'beta 服务器不可以跑 Docker', subject: 'beta' })
  const ev = { evidence_id: a.evidence_ids[0], kind: 'user_quote', authorship: 'user' }
  const rel = buildRelation({
    fromClaimId: a.claim_id, toClaimId: b.claim_id, type: 'contradicts',
    evidenceIds: [a.evidence_ids[0]], evidence: [ev],
  })
  assert.equal(rel.ok, true, rel.reason)
  appendRelation(cfg, rel.relation)

  // 只有 alpha 命中 → beta 被抑制，不参与冲突
  const one = byIdOf(decide(cfg, { now: NOW, task: 'alpha' }).rows)
  assert.equal(one.get(a.claim_id).decision, 'USE', '单独 alpha 不该被判冲突')
  assert.equal(one.get(a.claim_id).apply, true)
  assert.equal(one.get(b.claim_id).apply, false)
  assert.equal(one.get(b.claim_id).apply_reason, 'unrelated_to_task')

  // 两个都命中 → 才冲突
  const both = byIdOf(decide(cfg, { now: NOW, task: 'alpha beta' }).rows)
  assert.equal(both.get(a.claim_id).decision, 'CONFLICT')
  assert.equal(both.get(b.claim_id).decision, 'CONFLICT')
  assert.equal(both.get(a.claim_id).apply, false)
})

test('旧决策行没有 apply：按 apply = (decision === "USE") 兼容', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const dir = storeDirOf(cfg)
  writeJsonl(join(dir, 'claims.jsonl'), [
    { schema_version: 1, claim_id: 'cl_old_use', text: '旧的一条 USE', kind: 'fact', assertion_type: 'explicit', evidence_ids: [], status: 'active', created_at: '2026-12-01T00:00:00.000Z' },
    { schema_version: 1, claim_id: 'cl_old_verify', text: '旧的一条 VERIFY', kind: 'fact', assertion_type: 'inferred', evidence_ids: [], status: 'active', created_at: '2026-12-01T00:00:00.000Z' },
  ])
  writeJsonl(join(dir, 'decisions.jsonl'), [
    { decision_id: 'dec_old_1', claim_id: 'cl_old_use', decision: 'USE', reasons: [{ code: 'explicit_and_current', why: '旧' }], decided_at: '2026-12-01T00:00:00.000Z', task: '旧' },
    { decision_id: 'dec_old_2', claim_id: 'cl_old_verify', decision: 'VERIFY', reasons: [{ code: 'weak_evidence', why: '旧' }], decided_at: '2026-12-01T00:00:00.000Z', task: '旧' },
  ])
  writeJsonl(join(dir, 'injections.jsonl'), [
    { injection_id: 'inj_old', mode: 'shadow', at: '2026-12-01T00:00:00.000Z', task: '旧', chars: 0, claim_ids: [], decision_ids: ['dec_old_1', 'dec_old_2'], turn_decision_ids: ['dec_old_1', 'dec_old_2'] },
  ])
  const turns = buildTurnsView(cfg, { limit: 5 })
  const claims = new Map(turns[0].claims.map((c) => [c.claim_id, c]))
  assert.equal(claims.get('cl_old_use').apply, true)
  assert.equal(claims.get('cl_old_verify').apply, false)
  assert.equal(claims.get('cl_old_verify').apply_reason, 'not_use')
})

test('shadow_compare：applied / suppressed / skipped 三组；注入账本记 suppressed', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const hit = addClaim(cfg, { text: '插件配置要先备份' })
  const suppressed = addClaim(cfg, { text: '他喜欢短报告', kind: 'preference' })
  const inferred = addClaim(cfg, { text: '模型推断的一条', assertionType: 'inferred' })

  const view = compareView(cfg, { task: '插件配置备份' })
  assert.deepEqual(view.applied.map((x) => x.claimId), [hit.claim_id])
  assert.equal(view.applied[0].apply_reason, 'task_match')
  assert.deepEqual(view.suppressed.map((x) => x.claimId), [suppressed.claim_id])
  assert.equal(view.suppressed[0].reason, 'unrelated_to_task')
  assert.deepEqual(view.skipped.map((x) => x.claimId), [inferred.claim_id])
  assert.ok(view.explain.some((s) => s.startsWith('读了不用 ' + suppressed.claim_id)))

  const rec = recordTurn(cfg, { task: '插件配置备份', sessionId: 's-a', turn: 2 })
  assert.equal(rec.ok, true, JSON.stringify(rec))
  const inj = rowsOf(join(storeDirOf(cfg), 'injections.jsonl'))
  assert.deepEqual(inj[0].claim_ids, [hit.claim_id])
  assert.deepEqual(inj[0].suppressed, [suppressed.claim_id])
})

test('工具：cog_decide 带 apply；工具数 23；client 有「已抑制」', async () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  addClaim(cfg, { text: '插件配置要先备份' })
  const all = createTools(cfg)
  assert.equal(all.length, 23, '工具数应为 23')
  const out = await all.find((t) => t.name === 'cog_decide').execute({ task: '配置备份' })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.rows[0].apply, true)
  assert.equal(out.rows[0].apply_reason, 'task_match')

  const client = readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')
  assert.match(client, /只读不说|已抑制/)
  assert.match(client, /apply/)
})
