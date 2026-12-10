/**
 * v0.2.0（Phase 5）：注入账本 + 消费反馈（影子模式）。
 * 全部在 %TEMP% 里跑：l0Root 与 storeDir 分开。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig } from '../lib/config.js'
import { storeDirOf } from '../lib/store.js'
import { appendEvidence, buildUserEvidence } from '../lib/evidence.js'
import { appendClaim, buildClaim } from '../lib/claims.js'
import { decide } from '../lib/decisions.js'
import {
  appendInjection, buildInjection, injectionIdOf, readInjections,
} from '../lib/injection.js'
import { appendFeedback, feedbackIdOf, readFeedback } from '../lib/feedback.js'
import { createTools } from '../lib/index.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'cog-v255-'))
  const l0Root = join(base, 'l0')
  const storeDir = join(base, 'store')
  mkdirSync(l0Root, { recursive: true })
  created.push(base)
  return { l0Root, storeDir }
}

const cfgOf = (env, enabled = true) => resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled })
const NOW = Date.parse('2026-12-10T00:00:00Z')

let seqCounter = 1
function seedQuote(cfg, text = '记住：这条先记下来') {
  const got = buildUserEvidence({
    type: 'user/message',
    seq: seqCounter++,
    time: 1796767212024,
    data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }, 's-inject')
  assert.equal(got.ok, true, got.reason)
  assert.equal(appendEvidence(cfg, got.evidence).added, true)
  return got.evidence
}

function addClaim(cfg, over = {}) {
  const ev = over.evidence || seedQuote(cfg)
  const built = buildClaim({
    text: over.text,
    assertionType: over.assertionType || 'explicit',
    evidenceIds: [ev.evidence_id],
    kind: over.kind || 'fact',
    evidence: [ev],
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

test('buildInjection：只收 USE，其余进 skipped', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const use = addClaim(cfg, { text: '他明确要求先备份' })
  const verify = addClaim(cfg, { text: '模型抽出来的一条', assertionType: 'extracted' })

  const decided = decide(cfg, { now: NOW, task: '先备份', budgetChars: 2000 })
  const built = buildInjection(cfg, { rows: decided.rows, task: '先备份', budgetChars: 2000 })
  assert.equal(built.text.includes(use.claim_id), true)
  assert.equal(built.text.includes(verify.claim_id), false, 'VERIFY 不该进正文')
  assert.deepEqual(built.claimIds, [use.claim_id])
  assert.equal(built.chars, built.text.length)
  assert.ok(built.chars <= 2000)
  assert.match(built.injectionId, /^inj_[0-9a-f]{32}$/)
  const skip = built.skipped.find((s) => s.claimId === verify.claim_id)
  assert.deepEqual(skip, { claimId: verify.claim_id, reason: 'verify' })
  assert.equal(built.decisionIds.length, 1)
})

test('buildInjection：超预算的进 skipped，正文不超预算', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  for (let i = 0; i < 4; i += 1) addClaim(cfg, { text: '很长的一条主张 ' + i + '：' + '长'.repeat(60) })
  // v0.7.0：注入只取 mention:true；给个任务让 explicit 的几条都算「说」
  const decided = decide(cfg, { now: NOW, task: '很长的一条', budgetChars: 5000 })
  const budget = 250
  const built = buildInjection(cfg, { rows: decided.rows, task: '很长的一条', budgetChars: budget })
  assert.ok(built.chars <= budget, '实际 ' + built.chars)
  assert.ok(built.claimIds.length >= 1)
  assert.ok(built.skipped.some((s) => s.reason === 'over_budget'), JSON.stringify(built.skipped))
  assert.equal(built.claimIds.length + built.skipped.filter((s) => s.reason === 'over_budget').length, 4)
})

test('appendInjection：不认识的 mode 拒绝；shadow 幂等（v0.4.0 起 live 是合法通道）', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const claim = addClaim(cfg, { text: '影子注入的那条' })
  const decided = decide(cfg, { now: NOW, task: '影子的任务' })
  const built = buildInjection(cfg, { rows: decided.rows, task: '影子的任务', budgetChars: 600 })

  const bad = appendInjection(cfg, { ...built, mode: 'auto' })
  assert.equal(bad.added, false)
  assert.equal(bad.reason, 'bad_mode')
  assert.equal(linesOf(join(storeDirOf(cfg), 'injections.jsonl')), 0)

  const one = appendInjection(cfg, { ...built, mode: 'shadow' })
  assert.equal(one.added, true, JSON.stringify(one))
  const two = appendInjection(cfg, { ...built, mode: 'shadow' })
  assert.equal(two.added, false)
  assert.equal(two.duplicate, true)

  const rows = readInjections(cfg, { limit: 10 })
  assert.equal(rows.total, 1)
  assert.equal(rows.rows[0].mode, 'shadow')
  assert.equal(rows.rows[0].injection_id, built.injectionId)
  assert.deepEqual(rows.rows[0].claim_ids, [claim.claim_id])
  assert.match(rows.rows[0].rendered_hash, /^[0-9a-f]{64}$/)
  assert.equal(JSON.stringify(rows.rows[0]).includes('影子注入的那条'), false, '账本里不存正文')
})

test('appendFeedback：claim 不在注入里 / 非法 kind / 幂等', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const inInjection = addClaim(cfg, { text: '注入里的那条' })
  const outsider = addClaim(cfg, { text: '没进注入的那条', assertionType: 'extracted' })
  const decided = decide(cfg, { now: NOW, task: '注入的任务', budgetChars: 2000 })
  const built = buildInjection(cfg, { rows: decided.rows, task: '注入的任务', budgetChars: 2000 })
  assert.equal(appendInjection(cfg, { ...built, mode: 'shadow' }).added, true)

  const wrongClaim = appendFeedback(cfg, { injectionId: built.injectionId, claimId: outsider.claim_id, kind: 'helpful' })
  assert.equal(wrongClaim.added, false)
  assert.equal(wrongClaim.reason, 'claim_not_in_injection')

  const badKind = appendFeedback(cfg, { injectionId: built.injectionId, claimId: inInjection.claim_id, kind: 'liked' })
  assert.equal(badKind.added, false)
  assert.equal(badKind.reason, 'bad_kind')

  const missing = appendFeedback(cfg, { injectionId: 'inj_nope', claimId: inInjection.claim_id, kind: 'helpful' })
  assert.equal(missing.reason, 'injection_not_found')

  const one = appendFeedback(cfg, { injectionId: built.injectionId, claimId: inInjection.claim_id, kind: 'helpful', note: '有用' })
  assert.equal(one.added, true, JSON.stringify(one))
  assert.match(one.feedbackId, /^fb_[0-9a-f]{32}$/)
  const two = appendFeedback(cfg, { injectionId: built.injectionId, claimId: inInjection.claim_id, kind: 'helpful' })
  assert.equal(two.added, false)
  assert.equal(two.duplicate, true)
  assert.equal(linesOf(join(storeDirOf(cfg), 'feedback.jsonl')), 1)

  const got = readFeedback(cfg, { injectionId: built.injectionId, kind: 'helpful' })
  assert.equal(got.total, 1)
  assert.equal(got.rows[0].claim_id, inInjection.claim_id)
  assert.equal(got.rows[0].injection_id, built.injectionId)
})

test('隔离：decisions / conflicts / claims 不 import 反馈或注入；10 条 helpful 不改决策', () => {
  for (const name of ['decisions.js', 'conflicts.js', 'claims.js']) {
    const src = readFileSync(new URL('../lib/' + name, import.meta.url), 'utf8')
    assert.equal(/from '\.\/(injection|feedback)\.js'/.test(src), false, name + ' 不许 import 注入/反馈')
    assert.equal(/\.\/(injection|feedback)\.js/.test(src), false, name + ' 连路径都不许出现')
  }

  const env = makeEnv()
  const cfg = cfgOf(env)
  const claims = []
  for (let i = 0; i < 10; i += 1) claims.push(addClaim(cfg, { text: '隔离用 claim ' + i }))
  const baseline = decide(cfg, { now: NOW, task: '隔离', budgetChars: 5000 })
  const built = buildInjection(cfg, { rows: baseline.rows, task: '隔离', budgetChars: 5000 })
  assert.equal(appendInjection(cfg, { ...built, mode: 'shadow' }).added, true)
  for (let i = 0; i < 10; i += 1) {
    const r = appendFeedback(cfg, {
      injectionId: built.injectionId, claimId: claims[i].claim_id, kind: 'helpful',
    })
    assert.equal(r.added, true, JSON.stringify(r))
  }
  assert.equal(readFeedback(cfg, { limit: 100 }).total, 10)

  const after = decide(cfg, { now: NOW, task: '隔离', budgetChars: 5000 })
  assert.deepEqual(after.rows, baseline.rows, '写反馈前后决策必须完全一样')
  assert.deepEqual(after.counts, baseline.counts)
})

test('工具：disabled 时四个新工具都不建目录', async () => {
  const env = makeEnv()
  const cfg = resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir })
  const all = createTools(cfg)
  assert.equal(all.length, 23, '工具数应为 23')
  for (const name of ['cog_inject', 'cog_injections', 'cog_feedback_add', 'cog_feedbacks']) {
    assert.ok(all.some((t) => t.name === name), name)
  }

  const inject = await all.find((t) => t.name === 'cog_inject').execute({})
  assert.equal(inject.ok, false)
  assert.equal(inject.disabled, true)
  assert.match(inject.note, /认知层未启用/)

  const injections = await all.find((t) => t.name === 'cog_injections').execute({})
  assert.equal(injections.total, 0)
  assert.equal(injections.note, '认知层未启用')

  const addFb = await all.find((t) => t.name === 'cog_feedback_add').execute({ injectionId: 'inj_x', claimId: 'cl_x', kind: 'helpful' })
  assert.equal(addFb.disabled, true)

  const fbs = await all.find((t) => t.name === 'cog_feedbacks').execute({})
  assert.equal(fbs.note, '认知层未启用')
  assert.equal(existsSync(env.storeDir), false)
})

test('工具全链路：cog_inject → cog_injections → cog_feedback_add → cog_feedbacks', async () => {
  const env = makeEnv()
  const cfg = resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled: true })
  const claim = addClaim(cfg, { text: '全链路的那条主张' })
  const tools = createTools(cfg)

  const out = await tools.find((t) => t.name === 'cog_inject').execute({ task: '全链路', budgetChars: 600 })
  assert.equal(out.ok, true, out.note)
  assert.equal(out.mode, 'shadow')
  assert.match(out.injection_id, /^inj_/)
  assert.equal(out.claims.length, 1)
  assert.equal(out.claims[0].id, claim.claim_id)
  assert.ok(out.chars > 0)

  const list = await tools.find((t) => t.name === 'cog_injections').execute({})
  assert.equal(list.total, 1)
  assert.equal(list.items[0].mode, 'shadow')
  assert.equal(list.items[0].claims, 1)

  const fb = await tools.find((t) => t.name === 'cog_feedback_add').execute({
    injectionId: out.injection_id, claimId: claim.claim_id, kind: 'stale', note: '过时了',
  })
  assert.equal(fb.ok, true, fb.note)
  assert.equal(fb.duplicate, false)

  const fbs = await tools.find((t) => t.name === 'cog_feedbacks').execute({ kind: 'stale' })
  assert.equal(fbs.total, 1)
  assert.equal(fbs.items[0].claimId, claim.claim_id)
  assert.equal(fbs.items[0].injectionId, out.injection_id)

  // 别 kind 的反馈查不到
  assert.equal((await tools.find((t) => t.name === 'cog_feedbacks').execute({ kind: 'helpful' })).total, 0)

  // 反馈不提升任何决策：再算一次，决策不变
  const again = decide(cfg, { now: NOW, budgetChars: 600 })
  assert.equal(again.counts.USE, 1)
  assert.equal(again.rows[0].decision, 'USE')
})
