/**
 * v2.5.2：claim 层（L2）与历史 —— 状态机、折叠、幂等、ignored 非法转移。
 * 全部在 %TEMP% 里跑；不碰真实记忆根。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig } from '../lib/config.js'
import { storeDirOf } from '../lib/store.js'
import { appendEvidence, buildUserEvidence } from '../lib/evidence.js'
import {
  appendClaim, buildClaim, claimIdOf, getClaim, readClaims, setClaimStatus,
} from '../lib/claims.js'
import { createTools } from '../lib/index.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'cog-v252-'))
  const l0Root = join(base, 'l0')
  const storeDir = join(base, 'store')
  mkdirSync(l0Root, { recursive: true })
  created.push(base)
  return { l0Root, storeDir }
}

const cfgOf = (env, enabled = true) => resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled })

let seqCounter = 1

/** 造一条「用户原话」证据，返回 evidence 对象（seq 自增，免得同一条重复写） */
function seedQuote(cfg, text = '记住：插件配置要备份', seq = seqCounter++) {
  const got = buildUserEvidence({
    type: 'user/message',
    seq,
    time: 1796767212024,
    data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }, 's-claims')
  assert.equal(got.ok, true, got.reason)
  assert.equal(appendEvidence(cfg, got.evidence).added, true)
  return got.evidence
}

/** 造一条「模型抽取」证据（不能支撑 explicit） */
function seedExtracted(cfg, text = '模型从记录里抽出来的一句话', seq = 2) {
  return {
    schema_version: 1,
    evidence_id: 'ev_' + 'x'.repeat(32),
    kind: 'model_extraction',
    authorship: 'unknown',
    seq,
    source: { type: 'l0_record', session_id: '', turn_id: '', record_id: 'r1' },
    content_ref: { text, sha256: 'y'.repeat(64), locator: 'record:r1' },
    captured_at: new Date().toISOString(),
    captured_by: 'test',
    confidence: 'extracted',
    privacy_state: 'active',
  }
}

function addClaim(cfg, over = {}) {
  const quote = over.quote || seedQuote(cfg)
  const built = buildClaim({
    text: over.text || '他要求插件配置先备份',
    assertionType: over.assertionType || 'extracted',
    evidenceIds: over.evidenceIds || [quote.evidence_id],
    kind: over.kind,
    evidence: over.evidence || [quote],
  })
  assert.equal(built.ok, true, built.reason)
  const added = appendClaim(cfg, built.claim)
  assert.equal(added.added, true, JSON.stringify(added))
  return built.claim
}

function linesOf(path) {
  if (!existsSync(path)) return 0
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length
}

test('claimIdOf：同文本同证据（顺序无关）→ 同一个 id', () => {
  const a = claimIdOf({ text: '他喜欢短报告', evidenceIds: ['ev_b', 'ev_a'] })
  const b = claimIdOf({ text: '他喜欢短报告', evidenceIds: ['ev_a', 'ev_b', 'ev_a'] })
  assert.match(a, /^cl_[0-9a-f]{32}$/)
  assert.equal(a, b)
  assert.notEqual(a, claimIdOf({ text: '他喜欢长报告', evidenceIds: ['ev_a', 'ev_b'] }))
})

test('buildClaim：explicit 没有 user_quote 被拒；extracted 有任意证据就过', () => {
  const quote = seedExtracted() // 只有 model_extraction
  const explicit = buildClaim({
    text: '他明确说要先备份',
    assertionType: 'explicit',
    evidenceIds: [quote.evidence_id],
    evidence: [quote],
  })
  assert.deepEqual(explicit, { ok: false, reason: 'explicit_without_user_quote' })

  const text = buildClaim({
    text: '模型抽出来的一句',
    assertionType: 'extracted',
    evidenceIds: [quote.evidence_id],
    evidence: [quote],
  })
  assert.equal(text.ok, true)
  assert.equal(text.claim.assertion_type, 'extracted')
  assert.equal(text.claim.kind, 'fact', 'kind 默认 fact')
  assert.equal(text.claim.status, 'candidate', '初始状态一律 candidate')
})

test('buildClaim：其余拒绝原因逐个对上', () => {
  const ev = seedExtracted()
  const base = { text: '一句主张', assertionType: 'extracted', evidenceIds: [ev.evidence_id], evidence: [ev] }
  assert.deepEqual(buildClaim({ ...base, text: '   ' }), { ok: false, reason: 'empty_text' })
  assert.deepEqual(buildClaim({ ...base, text: '长'.repeat(501) }), { ok: false, reason: 'text_too_long' })
  assert.equal(buildClaim({ ...base, text: '长'.repeat(500) }).ok, true, '500 字正好可以')
  assert.deepEqual(buildClaim({ ...base, assertionType: 'wishful' }), { ok: false, reason: 'bad_assertion_type' })
  assert.deepEqual(buildClaim({ ...base, kind: 'rumor' }), { ok: false, reason: 'bad_kind' })
  assert.deepEqual(buildClaim({ ...base, evidenceIds: [] }), { ok: false, reason: 'no_evidence' })
  assert.deepEqual(buildClaim({ ...base, evidenceIds: ['ev_nope'], evidence: [] }), { ok: false, reason: 'evidence_not_found' })
})

test('appendClaim：同一条写两次，第二次 duplicate；文件只多一行', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const claim = addClaim(cfg)
  const again = appendClaim(cfg, claim)
  assert.equal(again.added, false)
  assert.equal(again.duplicate, true)
  assert.equal(linesOf(join(storeDirOf(cfg), 'claims.jsonl')), 1)
})

test('状态机：14 条合法转移全跑通', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  // 到 from 的路径（按合法边一步步走）
  const pathTo = {
    candidate: [],
    supported: ['supported'],
    disputed: ['disputed'],
    retracted: ['retracted'],
    superseded: ['supported', 'superseded'],
    forgotten: ['forgotten'],
  }
  const legal = [
    ['candidate', 'supported'], ['candidate', 'disputed'], ['candidate', 'retracted'], ['candidate', 'forgotten'],
    ['supported', 'disputed'], ['supported', 'retracted'], ['supported', 'superseded'], ['supported', 'forgotten'],
    ['disputed', 'supported'], ['disputed', 'retracted'], ['disputed', 'superseded'], ['disputed', 'forgotten'],
    ['retracted', 'forgotten'], ['superseded', 'forgotten'],
  ]
  assert.equal(legal.length, 14)
  for (const [from, to] of legal) {
    const claim = addClaim(cfg)
    for (const step of pathTo[from]) {
      const r = setClaimStatus(cfg, { claimId: claim.claim_id, to: step, by: 'test' })
      assert.equal(r.ok, true, from + ' → ' + step + '：' + JSON.stringify(r))
    }
    const r = setClaimStatus(cfg, { claimId: claim.claim_id, to, by: 'test' })
    assert.equal(r.ok, true, from + ' → ' + to + '：' + JSON.stringify(r))
    assert.equal(r.from, from)
    assert.equal(r.to, to)
    assert.equal(getClaim(cfg, claim.claim_id).status, to)
  }
})

test('状态机：三条非法转移被拒，events.jsonl 一行都没多', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const eventsFile = join(storeDirOf(cfg), 'events.jsonl')

  // forgotten → candidate
  const c1 = addClaim(cfg)
  setClaimStatus(cfg, { claimId: c1.claim_id, to: 'forgotten', by: 'test' })
  let before = linesOf(eventsFile)
  let r = setClaimStatus(cfg, { claimId: c1.claim_id, to: 'candidate', by: 'test' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'illegal_transition')
  assert.equal(linesOf(eventsFile), before)

  // retracted → supported
  const c2 = addClaim(cfg)
  setClaimStatus(cfg, { claimId: c2.claim_id, to: 'retracted', by: 'test' })
  before = linesOf(eventsFile)
  r = setClaimStatus(cfg, { claimId: c2.claim_id, to: 'supported', by: 'test' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'illegal_transition')
  assert.equal(linesOf(eventsFile), before)

  // candidate → superseded
  const c3 = addClaim(cfg)
  before = linesOf(eventsFile)
  r = setClaimStatus(cfg, { claimId: c3.claim_id, to: 'superseded', by: 'test' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'illegal_transition')
  assert.equal(linesOf(eventsFile), before)

  // 不存在的 claim / 同状态
  assert.equal(setClaimStatus(cfg, { claimId: 'cl_none', to: 'supported' }).reason, 'not_found')
  const c4 = addClaim(cfg)
  assert.equal(setClaimStatus(cfg, { claimId: c4.claim_id, to: 'candidate' }).reason, 'same_status')
})

test('折叠：连做三次状态变更，getClaim 给最后一个状态、events 四条', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const claim = addClaim(cfg) // v2.5.4 起 appendClaim 自己写 created 事件
  for (const to of ['supported', 'disputed', 'supported']) {
    assert.equal(setClaimStatus(cfg, { claimId: claim.claim_id, to, by: 'test' }).ok, true)
  }
  const got = getClaim(cfg, claim.claim_id)
  assert.equal(got.status, 'supported')
  assert.equal(got.events.length, 4, 'created + 三次状态变更')
  assert.equal(got.events[0].action, 'created')
  assert.deepEqual(got.events.slice(1).map((e) => e.to), ['supported', 'disputed', 'supported'])

  // claims.jsonl 旧行一个字节都没改
  const rows = readFileSync(join(storeDirOf(cfg), 'claims.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(rows.find((r) => r.claim_id === claim.claim_id).status, 'candidate')

  // readClaims 的 status 过滤按折叠后的状态走
  assert.equal(readClaims(cfg, { status: 'supported' }).total, 1)
  assert.equal(readClaims(cfg, { status: 'disputed' }).total, 0)
})

test('并发：20 条不同 claim 并发 append → 20 行不丢不重', async () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const ev = seedExtracted()
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => {
    const built = buildClaim({
      text: '并发 claim ' + i,
      assertionType: 'extracted',
      evidenceIds: [ev.evidence_id],
      evidence: [ev],
    })
    assert.equal(built.ok, true, built.reason)
    return appendClaim(cfg, built.claim)
  })))
  assert.ok(results.every((r) => r.added === true), JSON.stringify(results.filter((r) => !r.added)))
  const rows = readFileSync(join(storeDirOf(cfg), 'claims.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(rows.length, 20)
  assert.equal(new Set(rows.map((r) => r.claim_id)).size, 20)
})

test('工具：disabled 时 claim_add / claim_status 都不建目录', async () => {
  const env = makeEnv()
  const cfg = resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir })
  const all = createTools(cfg)
  const add = all.find((t) => t.name === 'cog_claim_add')
  const set = all.find((t) => t.name === 'cog_claim_status')
  const list = all.find((t) => t.name === 'cog_claims')
  assert.ok(add && set && list, '三个 claim 工具都要注册')

  const a = await add.execute({ text: '一句话', assertionType: 'extracted', evidenceIds: ['ev_x'] })
  assert.equal(a.ok, false)
  assert.equal(a.disabled, true)
  const s = await set.execute({ claimId: 'cl_x', to: 'supported' })
  assert.equal(s.ok, false)
  assert.equal(s.disabled, true)
  const l = await list.execute({})
  assert.equal(l.total, 0)
  assert.equal(l.note, '认知层未启用')
  assert.equal(existsSync(env.storeDir), false, '关着的时候不能建目录')
})

test('工具：claim_add → claims 列表 → claim_status 全链路', async () => {
  const env = makeEnv()
  const cfg = resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled: true })
  const cog = cfgOf(env, true)
  const quote = seedQuote(cog, '记住：claim 要先有证据', 7)

  const all = createTools(cfg)
  const add = all.find((t) => t.name === 'cog_claim_add')
  const set = all.find((t) => t.name === 'cog_claim_status')
  const list = all.find((t) => t.name === 'cog_claims')

  const a = await add.execute({
    text: '他要求 claim 必须先有证据',
    assertionType: 'explicit',
    evidenceIds: [quote.evidence_id],
    kind: 'rule',
  })
  assert.equal(a.ok, true, a.note)
  assert.equal(a.duplicate, false)
  assert.match(a.id, /^cl_/)
  assert.equal(a.status, 'candidate')

  const dup = await add.execute({
    text: '他要求 claim 必须先有证据',
    assertionType: 'explicit',
    evidenceIds: [quote.evidence_id],
  })
  assert.equal(dup.ok, true)
  assert.equal(dup.duplicate, true)

  const l = await list.execute({})
  assert.equal(l.total, 1)
  assert.equal(l.items[0].status, 'candidate')
  assert.equal(l.items[0].kind, 'rule')
  assert.equal(l.items[0].assertionType, 'explicit')
  assert.equal(l.items[0].evidenceCount, 1)

  const s = await set.execute({ claimId: a.id, to: 'supported', reason: '人工确认' })
  assert.equal(s.ok, true)
  assert.equal(s.from, 'candidate')
  assert.equal(s.to, 'supported')
  assert.equal((await list.execute({ status: 'supported' })).total, 1)

  // explicit 但证据不是用户原话 → 拒绝
  const loose = await add.execute({
    text: '他可能喜欢长报告',
    assertionType: 'explicit',
    evidenceIds: ['ev_missing'],
  })
  assert.equal(loose.ok, false)
  assert.equal(loose.reason, 'evidence_not_found')
})
