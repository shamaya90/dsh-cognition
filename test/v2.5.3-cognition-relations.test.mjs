/**
 * v2.5.3：关系层（8 种）与冲突检测（三条规则，只读）。
 * 全部在 %TEMP% 里跑；不碰真实记忆根。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig } from '../lib/config.js'
import { storeDirOf } from '../lib/store.js'
import { appendEvidence, buildUserEvidence } from '../lib/evidence.js'
import { appendClaim, buildClaim } from '../lib/claims.js'
import { appendRelation, buildRelation, readRelations, relationIdOf } from '../lib/relations.js'
import { detectConflicts } from '../lib/conflicts.js'
import { RELATION_TYPES } from '../lib/types.js'
import { createTools } from '../lib/index.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'cog-v253-'))
  const l0Root = join(base, 'l0')
  const storeDir = join(base, 'store')
  mkdirSync(l0Root, { recursive: true })
  created.push(base)
  return { l0Root, storeDir }
}

const cfgOf = (env, enabled = true) => resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled })

let seqCounter = 1
function seedQuote(cfg) {
  const got = buildUserEvidence({
    type: 'user/message',
    seq: seqCounter++,
    time: 1796767212024,
    data: { role: 'user', content: [{ type: 'text', text: '记住：这条先记下来' }], source: { kind: 'user' } },
  }, 's-rel')
  assert.equal(got.ok, true, got.reason)
  assert.equal(appendEvidence(cfg, got.evidence).added, true)
  return got.evidence
}

function addClaim(cfg, over = {}) {
  const ev = over.evidence || seedQuote(cfg)
  const built = buildClaim({
    text: over.text,
    assertionType: 'extracted',
    evidenceIds: [ev.evidence_id],
    kind: over.kind || 'fact',
    subject: over.subject || '',
    predicate: over.predicate || '',
    object: over.object || '',
    scope: over.scope || '',
    evidence: [ev],
  })
  assert.equal(built.ok, true, built.reason)
  const claim = { ...built.claim }
  if (over.validFrom !== undefined) claim.validFrom = over.validFrom
  if (over.validTo !== undefined) claim.validTo = over.validTo
  assert.equal(appendClaim(cfg, claim).added, true)
  return claim
}

function hashOf(path) {
  if (!existsSync(path)) return 'missing'
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function groupsOf(res) {
  const out = {}
  for (const g of res.groups) out[g.rule] = g.items
  return out
}

test('8 种关系逐个能建（RELATION_TYPES 一个不少）', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const ev = seedQuote(cfg)
  const a = addClaim(cfg, { text: '主张 A', evidence: ev })
  const b = addClaim(cfg, { text: '主张 B', evidence: ev })

  assert.equal(RELATION_TYPES.length, 8)
  for (const type of RELATION_TYPES) {
    const built = buildRelation({
      fromClaimId: a.claim_id,
      toClaimId: b.claim_id,
      type,
      evidenceIds: [ev.evidence_id],
      evidence: [ev],
    })
    assert.equal(built.ok, true, type + '：' + built.reason)
    assert.match(built.relation.relation_id, /^rel_[0-9a-f]{32}$/)
    assert.equal(appendRelation(cfg, built.relation).added, true, type)
  }
  assert.equal(readRelations(cfg, { limit: 100 }).total, 8)
  // 同一三元组幂等
  assert.equal(relationIdOf({ fromClaimId: a.claim_id, toClaimId: b.claim_id, type: 'supports' }),
    relationIdOf({ fromClaimId: a.claim_id, type: 'supports', toClaimId: b.claim_id }))
})

test('buildRelation：bad_type / self_loop / missing_claim / no_evidence 各一条', () => {
  const ev = { evidence_id: 'ev_1', kind: 'user_quote', authorship: 'user' }
  const base = { fromClaimId: 'cl_a', toClaimId: 'cl_b', evidenceIds: [ev.evidence_id], evidence: [ev] }

  assert.deepEqual(buildRelation({ ...base, type: 'likes' }), { ok: false, reason: 'bad_type' })
  assert.deepEqual(buildRelation({ ...base, type: 'supports', toClaimId: 'cl_a' }), { ok: false, reason: 'self_loop' })
  assert.deepEqual(buildRelation({ ...base, type: 'supports', fromClaimId: '' }), { ok: false, reason: 'missing_claim' })
  assert.deepEqual(buildRelation({ ...base, type: 'supports', evidenceIds: [] }), { ok: false, reason: 'no_evidence' })

  // contradicts / supersedes：只有 model_inference 不算证据
  const weak = { evidence_id: 'ev_2', kind: 'model_inference', authorship: 'unknown' }
  assert.deepEqual(
    buildRelation({ ...base, type: 'contradicts', evidenceIds: [weak.evidence_id], evidence: [weak] }),
    { ok: false, reason: 'no_evidence' },
  )
  assert.equal(buildRelation({ ...base, type: 'supports', evidenceIds: [weak.evidence_id], evidence: [weak] }).ok, true)
})

test('appendRelation：同三元组建两次 → duplicate，文件一行', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const ev = seedQuote(cfg)
  const a = addClaim(cfg, { text: '幂等 A', evidence: ev })
  const b = addClaim(cfg, { text: '幂等 B', evidence: ev })
  const rel = buildRelation({
    fromClaimId: a.claim_id, toClaimId: b.claim_id, type: 'supports', evidenceIds: [ev.evidence_id], evidence: [ev],
  }).relation
  assert.equal(appendRelation(cfg, rel).added, true)
  const again = appendRelation(cfg, rel)
  assert.equal(again.added, false)
  assert.equal(again.duplicate, true)
  const lines = readFileSync(join(storeDirOf(cfg), 'relations.jsonl'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
})

test('R1 explicit：已有 contradicts 关系 → 必报', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const ev = seedQuote(cfg)
  const a = addClaim(cfg, { text: '服务器上可以跑 Docker', evidence: ev })
  const b = addClaim(cfg, { text: '服务器上不可以跑 Docker', evidence: ev })
  const rel = buildRelation({
    fromClaimId: a.claim_id, toClaimId: b.claim_id, type: 'contradicts', evidenceIds: [ev.evidence_id], evidence: [ev],
  }).relation
  assert.equal(appendRelation(cfg, rel).added, true)

  const res = detectConflicts(cfg)
  const g = groupsOf(res)
  assert.ok(g.explicit, JSON.stringify(res))
  assert.equal(g.explicit.length, 1)
  assert.deepEqual([g.explicit[0].a.id, g.explicit[0].b.id].sort(), [a.claim_id, b.claim_id].sort())
  assert.match(g.explicit[0].why, /R1/)
  assert.equal(g.explicit[0].suggestedType, 'contradicts')
})

test('R2 same_slot：同 subject/predicate/scope、不同 object → 报', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const ev = seedQuote(cfg)
  const a = addClaim(cfg, { text: '默认模型是 gpt-6', subject: 'user', predicate: 'default_model', object: 'gpt-6', scope: 'current', evidence: ev })
  const b = addClaim(cfg, { text: '默认模型是 gpt-7', subject: 'user', predicate: 'default_model', object: 'gpt-7', scope: 'current', evidence: ev })

  const g = groupsOf(detectConflicts(cfg))
  assert.ok(g.same_slot, JSON.stringify(g))
  assert.equal(g.same_slot.length, 1)
  assert.match(g.same_slot[0].why, /R2/)
  assert.deepEqual([g.same_slot[0].a.id, g.same_slot[0].b.id].sort(), [a.claim_id, b.claim_id].sort())
})

test('R2：scope 不同不报', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const ev = seedQuote(cfg)
  addClaim(cfg, { text: '工作时用深色主题', subject: 'user', predicate: 'theme', object: 'dark', scope: 'work', evidence: ev })
  addClaim(cfg, { text: '在家用浅色主题', subject: 'user', predicate: 'theme', object: 'light', scope: 'home', evidence: ev })
  const res = detectConflicts(cfg)
  assert.equal(res.total, 0, JSON.stringify(res))
})

test('R3 overlap_preference：偏好相同 subject、不同取值、时间重叠 → 报', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const ev = seedQuote(cfg)
  const a = addClaim(cfg, {
    text: '喜欢深色主题', kind: 'preference', subject: 'theme', object: 'dark',
    validFrom: '2026-01-01', validTo: '2026-06-01', evidence: ev,
  })
  const b = addClaim(cfg, {
    text: '不喜欢深色主题', kind: 'preference', subject: 'theme', object: 'light',
    validFrom: '2026-03-01', validTo: '2026-09-01', evidence: ev,
  })
  const g = groupsOf(detectConflicts(cfg))
  assert.ok(g.overlap_preference, JSON.stringify(g))
  assert.equal(g.overlap_preference.length, 1)
  assert.match(g.overlap_preference[0].why, /R3/)
  assert.deepEqual([g.overlap_preference[0].a.id, g.overlap_preference[0].b.id].sort(), [a.claim_id, b.claim_id].sort())
})

test('R3：时间区间不重叠 → 不报（硬要求）', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const ev = seedQuote(cfg)
  addClaim(cfg, {
    text: '以前喜欢深色主题', kind: 'preference', subject: 'theme', object: 'dark',
    validFrom: '2026-01-01', validTo: '2026-02-01', evidence: ev,
  })
  addClaim(cfg, {
    text: '后来喜欢浅色主题', kind: 'preference', subject: 'theme', object: 'light',
    validFrom: '2026-05-01', validTo: '2026-06-01', evidence: ev,
  })
  assert.equal(detectConflicts(cfg).total, 0)
})

test('检测只读：跑前后 claims / relations 的哈希不变', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const ev = seedQuote(cfg)
  const a = addClaim(cfg, { text: '只读 A', subject: 'user', predicate: 'p', object: 'x', scope: 's', evidence: ev })
  const b = addClaim(cfg, { text: '只读 B', subject: 'user', predicate: 'p', object: 'y', scope: 's', evidence: ev })
  const rel = buildRelation({
    fromClaimId: a.claim_id, toClaimId: b.claim_id, type: 'contradicts', evidenceIds: [ev.evidence_id], evidence: [ev],
  }).relation
  appendRelation(cfg, rel)

  const claimsFile = join(storeDirOf(cfg), 'claims.jsonl')
  const relFile = join(storeDirOf(cfg), 'relations.jsonl')
  const before = [hashOf(claimsFile), hashOf(relFile)]
  const res = detectConflicts(cfg)
  assert.ok(res.total >= 1)
  assert.deepEqual([hashOf(claimsFile), hashOf(relFile)], before)
  assert.equal(existsSync(join(storeDirOf(cfg), 'evidence.jsonl')), true, '证据文件也还在')
})

test('工具：disabled 时 relations / relation_add / conflicts 都不建目录', async () => {
  const env = makeEnv()
  const all = createTools(resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir }))
  const list = all.find((t) => t.name === 'cog_relations')
  const add = all.find((t) => t.name === 'cog_relation_add')
  const cf = all.find((t) => t.name === 'cog_conflicts')
  assert.ok(list && add && cf, '三个关系工具都要注册')

  const l = await list.execute({})
  assert.equal(l.total, 0)
  assert.equal(l.note, '认知层未启用')
  const a = await add.execute({ fromClaimId: 'cl_a', toClaimId: 'cl_b', type: 'supports', evidenceIds: ['ev_x'] })
  assert.equal(a.ok, false)
  assert.equal(a.disabled, true)
  const c = await cf.execute({})
  assert.equal(c.total, 0)
  assert.equal(c.note, '认知层未启用')
  assert.equal(existsSync(env.storeDir), false)
})

test('工具全链路：relation_add → relations 列表 → conflicts', async () => {
  const env = makeEnv()
  const cfg = resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled: true })
  const cog = cfgOf(env, true)
  const ev = seedQuote(cog)
  const a = addClaim(cog, { text: '全链路 A', subject: 'user', predicate: 'p', object: 'x', scope: 's', evidence: ev })
  const b = addClaim(cog, { text: '全链路 B', subject: 'user', predicate: 'p', object: 'y', scope: 's', evidence: ev })

  const all = createTools(cfg)
  const add = all.find((t) => t.name === 'cog_relation_add')
  const list = all.find((t) => t.name === 'cog_relations')
  const cf = all.find((t) => t.name === 'cog_conflicts')

  const created = await add.execute({
    fromClaimId: a.claim_id, toClaimId: b.claim_id, type: 'contradicts', evidenceIds: [ev.evidence_id],
  })
  assert.equal(created.ok, true, created.note)
  assert.equal(created.duplicate, false)
  assert.match(created.id, /^rel_/)

  const dup = await add.execute({
    fromClaimId: a.claim_id, toClaimId: b.claim_id, type: 'contradicts', evidenceIds: [ev.evidence_id],
  })
  assert.equal(dup.duplicate, true)

  // 不存在的 claim → missing_claim
  const missing = await add.execute({
    fromClaimId: 'cl_nope', toClaimId: b.claim_id, type: 'supports', evidenceIds: [ev.evidence_id],
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'missing_claim')

  const l = await list.execute({ type: 'contradicts' })
  assert.equal(l.total, 1)
  assert.equal(l.items[0].from, a.claim_id)
  assert.equal(l.items[0].to, b.claim_id)
  assert.equal(l.items[0].evidenceCount, 1)

  const c = await cf.execute({})
  assert.ok(c.total >= 1)
  assert.ok(c.groups.some((g) => g.rule === 'explicit'))
})
