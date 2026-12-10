/**
 * v0.4.0（Phase 7）：影子对照 + 受控启用（live）+ 一键回退。
 * 全部在 %TEMP% 里跑：l0Root 与 storeDir 分开。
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
import { decide } from '../lib/decisions.js'
import { compareView } from '../lib/shadow.js'
import { buildLiveInjection, createPreStepHandler, liveHeader } from '../lib/live.js'
import { createTools } from '../lib/index.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const NOW = Date.parse('2026-12-10T00:00:00Z')

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'cog-v257-'))
  const l0Root = join(base, 'l0')
  const storeDir = join(base, 'store')
  mkdirSync(l0Root, { recursive: true })
  created.push(base)
  return { l0Root, storeDir }
}

const cfgOf = (env, over = {}) => resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled: true, ...over })

let seqCounter = 1
function seedQuote(cfg, text = '记住：这条先记下来') {
  const got = buildUserEvidence({
    type: 'user/message',
    seq: seqCounter++,
    time: 1796767212024,
    data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }, 's-shadow')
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
    evidence: [ev],
  })
  assert.equal(built.ok, true, built.reason)
  assert.equal(appendClaim(cfg, built.claim).added, true)
  return built.claim
}

function linesOf(path) {
  if (!existsSync(path)) return 0
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length
}

function rowsOf(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

test('compareView：used 全是 USE，skipped 每条都有中文说明，不超预算', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const a = addClaim(cfg, { text: '他要求插件配置先备份' })
  const b = addClaim(cfg, { text: '他喜欢短报告，先给结论' })
  const c = addClaim(cfg, { text: '模型推断的一条', assertionType: 'inferred' })

  const view = compareView(cfg, { task: '整理配置', budgetChars: 600 })
  assert.ok(view.chars <= view.budget, view.chars + ' > ' + view.budget)
  assert.equal(view.used.length, 1, '只有任务命中的那条才说')
  for (const item of view.used) {
    assert.equal(item.decision, 'USE')
    assert.ok(Array.from(item.text).length <= 40)
  }
  const usedIds = view.used.map((u) => u.claimId)
  assert.ok(usedIds.includes(a.claim_id))
  assert.equal(usedIds.includes(b.claim_id), false, '偏好没对上任务 → 不说')
  assert.equal(usedIds.includes(c.claim_id), false)

  assert.equal(view.understood.length, 1)
  assert.equal(view.understood[0].claimId, b.claim_id)
  assert.equal(view.understood[0].reason, 'unrelated_to_task')

  assert.equal(view.skipped.length, 1)
  assert.equal(view.skipped[0].claimId, c.claim_id)
  assert.ok(view.skipped[0].reason)

  assert.equal(view.explain.length, view.used.length + view.understood.length + view.skipped.length)
  assert.ok(view.explain.some((s) => s.startsWith('选了 ' + a.claim_id) && /任务|用户原话/.test(s)), view.explain.join('\n'))
  assert.ok(view.explain.some((s) => s.startsWith('读了不用 ' + b.claim_id)), view.explain.join('\n'))
  const excluded = view.explain.find((s) => s.startsWith('排除 ' + c.claim_id))
  assert.ok(excluded, view.explain.join('\n'))
  assert.match(excluded, /推断|用户原话|待复核/)
  assert.equal(/规则命中/.test(view.explain.join('')), false, '不许写空话')
  assert.equal(view.counts.USE, 2)
  assert.equal(view.counts.VERIFY, 1)
})

test('compareView：超预算时被裁的条目也算 skipped，并给「预算」理由', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  for (let i = 0; i < 4; i += 1) addClaim(cfg, { text: '很长的一条 ' + i + '：' + '长'.repeat(80) })
  const view = compareView(cfg, { task: '很长的一条', budgetChars: 250 })
  assert.ok(view.chars <= 250)
  assert.ok(view.skipped.some((s) => s.reason === 'over_budget'))
  assert.ok(view.explain.some((s) => /预算/.test(s)))
})

test('配置：injectionMode 只认 off / shadow / live，非法值退回 off', () => {
  assert.equal(resolveConfig({}).injectionMode, 'off')
  for (const mode of ['off', 'shadow', 'live']) {
    assert.equal(resolveConfig({ injectionMode: mode }).injectionMode, mode)
  }
  assert.equal(resolveConfig({ injectionMode: 'LIVE' }).injectionMode, 'live')
  assert.equal(resolveConfig({ injectionMode: 'auto' }).injectionMode, 'off')
  assert.equal(resolveConfig({ injectionMode: 42 }).injectionMode, 'off')
  assert.equal(resolveConfig({ injectionMode: null }).injectionMode, 'off')
})

test('injectionMode=off：钩子直通，不写账本、不加消息', async () => {
  const env = makeEnv()
  const cfg = cfgOf(env, { injectionMode: 'off' })
  addClaim(cfg, { text: '不该被注入的一条' })
  const decision = { kind: 'enter', messages: [] }
  const handler = createPreStepHandler(cfg, {})
  const out = await handler({}, async () => decision)
  assert.equal(out, decision, 'off 时必须原样返回同一个 decision')
  assert.equal(out.messages.length, 0)
  assert.equal(existsSync(join(storeDirOf(cfg), 'injections.jsonl')), false, 'off 时一个账本都不写')
})

test('injectionMode=live：注入 ≤ 预算、只含 USE、账本 rendered_hash 与文本一致', async () => {
  const env = makeEnv()
  const cfg = cfgOf(env, { injectionMode: 'live', budgetChars: 600 })
  const use = addClaim(cfg, { text: '他明确要求先备份配置' })
  const other = addClaim(cfg, { text: '模型推断的一条', assertionType: 'inferred' })

  const decision = { kind: 'enter', messages: [] }
  const handler = createPreStepHandler(cfg, {})
  const out = await handler({ task: '整理配置' }, async () => decision)

  assert.equal(out.messages.length, 1)
  const text = out.messages[0].content[0].text
  assert.ok(text.startsWith('【认知层】'), text)
  assert.ok(text.length <= 600, String(text.length))
  assert.ok(text.includes(use.claim_id))
  assert.equal(text.includes(other.claim_id), false, 'VERIFY 不许进 live')
  for (const line of text.split('\n').slice(1)) {
    assert.ok(line.startsWith('- [cl_'), line)
  }

  const ledger = rowsOf(join(storeDirOf(cfg), 'injections.jsonl'))
  assert.equal(ledger.length, 1)
  assert.equal(ledger[0].mode, 'live')
  assert.equal(ledger[0].chars, text.length)
  assert.deepEqual(ledger[0].claim_ids, [use.claim_id])
  assert.equal(ledger[0].rendered_hash, createHash('sha256').update(text).digest('hex'), '账本哈希必须等于注入文本')
  assert.match(ledger[0].injection_id, /^inj_/)
  assert.equal(ledger[0].task, '整理配置')

  // buildLiveInjection 的抬头条数与实际条数一致
  assert.ok(text.startsWith(liveHeader(1)), text)
})

test('injectionMode=live：build 抛错 → 不注入、不崩、不写账本', async () => {
  const env = makeEnv()
  const cfg = cfgOf(env, { injectionMode: 'live' })
  addClaim(cfg, { text: '随便一条' })
  const decision = { kind: 'enter', messages: [] }
  const warns = []
  const handler = createPreStepHandler(cfg, {
    warn: (m) => warns.push(String(m)),
    build: () => { throw new Error('boom') },
  })
  const out = await handler({}, async () => decision)
  assert.equal(out, decision)
  assert.equal(out.messages.length, 0)
  assert.equal(existsSync(join(storeDirOf(cfg), 'injections.jsonl')), false)
  assert.ok(warns.length >= 1 && /boom/.test(warns[0]), warns.join('|'))
})

test('工具：工具数 23，cog_shadow_compare 只读；disabled 时给 note', async () => {
  const env = makeEnv()
  const allDisabled = createTools(resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir }))
  assert.equal(allDisabled.length, 23, '工具数应为 23')
  assert.ok(allDisabled.some((t) => t.name === 'cog_shadow_compare'))
  const out0 = await allDisabled.find((t) => t.name === 'cog_shadow_compare').execute({})
  assert.equal(out0.note, '认知层未启用')
  assert.equal(existsSync(env.storeDir), false)

  const cfg = cfgOf(env)
  addClaim(cfg, { text: '影子对照用的一条' })
  const tool = createTools(cfg).find((t) => t.name === 'cog_shadow_compare')
  const before = linesOf(join(storeDirOf(cfg), 'injections.jsonl'))
  const out = await tool.execute({ task: '影子对照用的一条', budgetChars: 400 })
  assert.equal(out.used.length, 1)
  assert.ok(out.chars <= 400)
  assert.equal(out.note, '影子对照（只读，没进上下文）')
  assert.equal(linesOf(join(storeDirOf(cfg), 'injections.jsonl')), before, '对照不许写注入账本')
})

test('buildLiveInjection：0 条可用时 ok=false（不硬塞抬头）', () => {
  const env = makeEnv()
  const cfg = cfgOf(env, { injectionMode: 'live' })
  addClaim(cfg, { text: '只剩推断', assertionType: 'inferred' })
  const live = buildLiveInjection(cfg, {})
  assert.equal(live.ok, false)
  assert.equal(live.text, '')
  assert.equal(live.chars, 0)
})
