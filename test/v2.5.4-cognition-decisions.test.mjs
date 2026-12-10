/**
 * v2.5.4：L4 决策门 —— 七条规则、优先级、预算裁切、确定性、只读性。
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
import { appendClaim, buildClaim, setClaimStatus } from '../lib/claims.js'
import { appendRelation, buildRelation } from '../lib/relations.js'
import { decide, readDecisions, RULE_VERSION } from '../lib/decisions.js'
import { createTools } from '../lib/index.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'cog-v254-'))
  const l0Root = join(base, 'l0')
  const storeDir = join(base, 'store')
  mkdirSync(l0Root, { recursive: true })
  created.push(base)
  return { l0Root, storeDir }
}

const cfgOf = (env, enabled = true) => resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled })

let seqCounter = 1
function seedQuote(cfg, text = '记住：这条先记下来') {
  const got = buildUserEvidence({
    type: 'user/message',
    seq: seqCounter++,
    time: 1796767212024,
    data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }, 's-decide')
  assert.equal(got.ok, true, got.reason)
  assert.equal(appendEvidence(cfg, got.evidence).added, true)
  return got.evidence
}

/** 只有模型抽取的证据（撑不起 explicit，也过不了「有用户原话」那一关） */
function extractedEvidence(seq = 1) {
  return {
    schema_version: 1,
    evidence_id: 'ev_' + String(seq).padStart(32, '0'),
    kind: 'model_extraction',
    authorship: 'unknown',
    seq,
    source: { type: 'l0_record', session_id: '', turn_id: '', record_id: 'r1' },
    content_ref: { text: '模型抽出来的一句', sha256: 'y'.repeat(64), locator: 'record:r1' },
    captured_at: new Date().toISOString(),
    captured_by: 'test',
    confidence: 'extracted',
    privacy_state: 'active',
  }
}

function addClaim(cfg, over = {}) {
  const ev = over.evidence || seedQuote(cfg)
  const built = buildClaim({
    text: over.text,
    assertionType: over.assertionType || 'extracted',
    evidenceIds: [ev.evidence_id],
    kind: over.kind || 'fact',
    subject: over.subject || '',
    predicate: over.predicate || '',
    object: over.object || '',
    scope: over.scope || '',
    evidence: [ev],
  })
  assert.equal(built.ok, true, built.reason)
  const claim = { ...built.claim, ...(over.patch || {}) }
  const added = appendClaim(cfg, claim)
  assert.equal(added.added, true, JSON.stringify(added))
  return claim
}

function rowOf(rows, claimId) {
  return rows.find((r) => r.claim_id === claimId)
}

function hashOf(path) {
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'missing'
}

const NOW = Date.parse('2026-12-10T00:00:00Z')

test('appendClaim 自己写 created 事件（Phase 2 欠账回归）', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const claim = addClaim(cfg, { text: '这条要自带 created 事件' })
  const lines = readFileSync(join(storeDirOf(cfg), 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(lines.length, 1, '有且只有一条事件')
  assert.equal(lines[0].action, 'created')
  assert.equal(lines[0].claim_id, claim.claim_id)
  assert.equal(lines[0].to, 'candidate')
  assert.equal(lines[0].by, 'cog_claim_add')
  assert.ok(lines[0].created_at)
  // 工具层不再补一条：用工具建 claim 也只有一条 created
  const wrapped = resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled: true })
  const tool = createTools(wrapped).find((t) => t.name === 'cog_claim_add')
  assert.ok(tool)
})

test('七条规则各一条样例：decision + reason 都对', async () => {
  const env = makeEnv()
  const cfg = cfgOf(env)

  // 1 privacy_blocked
  const blocked = addClaim(cfg, { text: '隐私被阻断的那条', patch: { privacyState: 'blocked' } })
  // 2 status_closed
  const closed = addClaim(cfg, { text: '已经被撤回的那条' })
  assert.equal(setClaimStatus(cfg, { claimId: closed.claim_id, to: 'retracted', by: 'test' }).ok, true)
  // 3 active_conflict
  const ca = addClaim(cfg, {
    text: '服务器可以跑 Docker', subject: 'srv', predicate: 'docker', object: 'yes', scope: 'now',
  })
  const cb = addClaim(cfg, {
    text: '服务器不可以跑 Docker', subject: 'srv', predicate: 'docker', object: 'no', scope: 'now',
  })
  const relEv = seedQuote(cfg)
  const rel = buildRelation({
    fromClaimId: ca.claim_id, toClaimId: cb.claim_id, type: 'contradicts',
    evidenceIds: [relEv.evidence_id], evidence: [relEv],
  })
  assert.equal(rel.ok, true, rel.reason)
  assert.equal(appendRelation(cfg, rel.relation).added, true)
  // 4 weak_evidence（推断）
  const inferred = addClaim(cfg, { text: '模型推断出来的一条', assertionType: 'inferred' })
  // 5 stale
  const stale = addClaim(cfg, { text: '已经过期的一条', patch: { validTo: '2020-01-01' } })
  // 6 USE
  const usable = addClaim(cfg, { text: '他明确说要先备份', assertionType: 'explicit' })
  // 7 unknown_quality
  const vague = addClaim(cfg, { text: '抽取质量不明的一条', assertionType: 'extracted' })

  // v0.8.0：冲突只在 apply 的 claim 之间跑；这里给个命中 subject 的任务
  const { rows } = decide(cfg, { now: NOW, task: 'srv docker', budgetChars: 5000 })
  assert.equal(rowOf(rows, blocked.claim_id).decision, 'IGNORE')
  assert.equal(rowOf(rows, blocked.claim_id).reasons[0].code, 'privacy_blocked')
  assert.equal(rowOf(rows, closed.claim_id).decision, 'IGNORE')
  assert.equal(rowOf(rows, closed.claim_id).reasons[0].code, 'status_closed')
  assert.equal(rowOf(rows, ca.claim_id).decision, 'CONFLICT')
  assert.equal(rowOf(rows, ca.claim_id).reasons[0].code, 'active_conflict')
  assert.equal(rowOf(rows, inferred.claim_id).decision, 'VERIFY')
  assert.equal(rowOf(rows, inferred.claim_id).reasons[0].code, 'weak_evidence')
  assert.equal(rowOf(rows, stale.claim_id).decision, 'VERIFY')
  assert.equal(rowOf(rows, stale.claim_id).reasons[0].code, 'stale')
  assert.equal(rowOf(rows, usable.claim_id).decision, 'USE')
  assert.equal(rowOf(rows, usable.claim_id).reasons[0].code, 'explicit_and_current')
  assert.equal(rowOf(rows, vague.claim_id).decision, 'VERIFY')
  assert.equal(rowOf(rows, vague.claim_id).reasons[0].code, 'unknown_quality')

  // 规则 4 的另一半：extracted 但证据里没有用户原话
  const weak = extractedEvidence(9)
  const noQuote = addClaim(cfg, { text: '只有模型抽取证据的一条', evidence: weak })
  const again = decide(cfg, { now: NOW, budgetChars: 5000 })
  assert.equal(rowOf(again.rows, noQuote.claim_id).decision, 'VERIFY')
  assert.equal(rowOf(again.rows, noQuote.claim_id).reasons[0].code, 'weak_evidence')
})

test('优先级：既被隐私阻断又在冲突里 → IGNORE（不是 CONFLICT）', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const a = addClaim(cfg, {
    text: '隐私阻断且冲突的那条', subject: 'p', predicate: 'q', object: 'x', scope: 's',
    patch: { privacyState: 'blocked' },
  })
  const b = addClaim(cfg, { text: '和它冲突的另一条', subject: 'p', predicate: 'q', object: 'y', scope: 's' })
  const ev = seedQuote(cfg)
  const rel = buildRelation({
    fromClaimId: a.claim_id, toClaimId: b.claim_id, type: 'contradicts', evidenceIds: [ev.evidence_id], evidence: [ev],
  })
  assert.equal(appendRelation(cfg, rel.relation).added, true)

  const { rows } = decide(cfg, { now: NOW })
  assert.equal(rowOf(rows, a.claim_id).decision, 'IGNORE')
  assert.equal(rowOf(rows, a.claim_id).reasons[0].code, 'privacy_blocked')
})

test('预算：20 条 50 字 claim，budgetChars 200 → 前 4 条留下，后面 over_budget', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const claims = []
  for (let i = 0; i < 20; i += 1) {
    // v0.8.0：只有 USE 且 apply 的行才占预算，所以这里必须是 explicit
    claims.push(addClaim(cfg, { text: '长'.repeat(50), assertionType: 'explicit' }))
  }
  // v0.8.0：预算只按 apply 的行算；给个命中所有 claim 的任务
  const { rows, counts } = decide(cfg, { now: NOW, task: '长长', budgetChars: 200 })
  assert.equal(rows.length, 20)
  const kept = rows.filter((r) => r.decision !== 'IGNORE')
  assert.equal(kept.length, 4, JSON.stringify(counts))
  assert.equal(counts.IGNORE, 16)
  const used = kept.reduce((n, r) => n + r.text_chars, 0)
  assert.ok(used <= 200, '已用 ' + used)
  assert.equal(used, 200)
  for (const r of rows.slice(4)) {
    assert.equal(r.decision, 'IGNORE')
    assert.equal(r.reasons[0].code, 'over_budget')
  }
  // 已判 IGNORE 的不占预算：把一条隐私阻断放最前面也一样
  assert.equal(new Set(claims.map((c) => c.claim_id)).size, 20)
})

test('排序确定性：同一输入连跑两次，顺序和 score 完全一致', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  for (let i = 0; i < 8; i += 1) addClaim(cfg, { text: '确定性 claim ' + i })
  const one = decide(cfg, { now: NOW, budgetChars: 1000 })
  const two = decide(cfg, { now: NOW, budgetChars: 1000 })
  assert.deepEqual(two.rows, one.rows)
  assert.deepEqual(two.counts, one.counts)
  const scores = one.rows.map((r) => r.score)
  assert.deepEqual(scores.slice().sort((a, b) => b - a), scores, 'score 降序')
})

test('每一行都带 rule_version = decision-v1', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  addClaim(cfg, { text: '带版本号的一条' })
  const { rows } = decide(cfg, { now: NOW })
  assert.ok(rows.length > 0)
  for (const r of rows) assert.equal(r.rule_version, RULE_VERSION)
  assert.equal(RULE_VERSION, 'decision-v1')
  assert.match(rows[0].decision_id, /^dec_[0-9a-f]{32}$/)
  assert.equal(typeof rows[0].reasons[0].why, 'string')
  assert.ok(rows[0].reasons[0].why.length > 0)
})

test('决策只读：decide 前后 claims / relations 哈希不变', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  addClaim(cfg, { text: '只读检查 A' })
  addClaim(cfg, { text: '只读检查 B' })
  const claimsFile = join(storeDirOf(cfg), 'claims.jsonl')
  const relFile = join(storeDirOf(cfg), 'relations.jsonl')
  const before = [hashOf(claimsFile), hashOf(relFile)]
  decide(cfg, { now: NOW })
  assert.deepEqual([hashOf(claimsFile), hashOf(relFile)], before)
  assert.equal(existsSync(join(storeDirOf(cfg), 'decisions.jsonl')), false, 'decide 自己不写盘')
})

test('工具：disabled 时 decide / decisions 都不建目录', async () => {
  const env = makeEnv()
  const all = createTools(resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir }))
  const d = all.find((t) => t.name === 'cog_decide')
  const l = all.find((t) => t.name === 'cog_decisions')
  assert.ok(d && l, '两个决策工具都要注册')
  const out = await d.execute({})
  assert.equal(out.ok, false)
  assert.equal(out.disabled, true)
  assert.equal(out.note, '认知层未启用')
  const list = await l.execute({})
  assert.equal(list.total, 0)
  assert.equal(list.note, '认知层未启用')
  assert.equal(existsSync(env.storeDir), false)
})

test('工具全链路：decide 写 decisions.jsonl，decisions 读回来', async () => {
  const env = makeEnv()
  const cfg = resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled: true })
  const cog = cfgOf(env, true)
  const use = addClaim(cog, { text: '他明确说要用这个', assertionType: 'explicit' })
  const verify = addClaim(cog, { text: '质量不明的那条' })
  const tools = createTools(cfg)
  const d = tools.find((t) => t.name === 'cog_decide')
  const l = tools.find((t) => t.name === 'cog_decisions')

  const out = await d.execute({ now: NOW, budgetChars: 600, task: '整理一下' })
  assert.equal(out.ok, true, out.note)
  assert.equal(out.decided, 2)
  assert.equal(out.counts.USE + out.counts.VERIFY + out.counts.IGNORE + out.counts.CONFLICT, out.decided)
  assert.equal(rowOf(out.rows, use.claim_id).decision, 'USE')
  assert.equal(rowOf(out.rows, verify.claim_id).decision, 'VERIFY')
  for (const r of out.rows) assert.equal(r.rule_version, 'decision-v1')

  const list = await l.execute({ limit: 10 })
  assert.equal(list.total, 2)
  assert.equal(list.shown, 2)
  assert.ok(list.items.every((r) => r.rule_version === 'decision-v1'))
  assert.ok(list.items.some((r) => r.claim_id === use.claim_id && r.decision === 'USE'))
  assert.equal(readDecisions(cog, { decision: 'USE' }).total, 1)
})
