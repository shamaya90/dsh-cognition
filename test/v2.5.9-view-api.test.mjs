/**
 * v0.5.0：每轮留痕（影子也记）+ 认知视图的三个只读接口 + client.js 静态检查。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveConfig } from '../lib/config.js'
import { storeDirOf } from '../lib/store.js'
import { appendEvidence, buildUserEvidence } from '../lib/evidence.js'
import { appendClaim, buildClaim } from '../lib/claims.js'
import { appendRelation, buildRelation } from '../lib/relations.js'
import { appendDecisions, decide } from '../lib/decisions.js'
import { buildClaimDetail, buildStatusView, buildTurnsView } from '../lib/turns.js'
import { createPreStepHandler } from '../lib/live.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const NOW = Date.parse('2026-12-10T00:00:00Z')

function makeEnv(over = {}) {
  const base = mkdtempSync(join(tmpdir(), 'cog-v259-'))
  const l0Root = join(base, 'l0')
  const storeDir = join(base, 'store')
  mkdirSync(l0Root, { recursive: true })
  created.push(base)
  return { l0Root, storeDir, base }
}

const cfgOf = (env, over = {}) => resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled: true, ...over })

function writeJsonl(path, rows) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
}

function rowsOf(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

let seqCounter = 1
function addClaim(cfg, text, assertionType = 'explicit') {
  const got = buildUserEvidence({
    type: 'user/message',
    seq: seqCounter++,
    time: 1796767212024,
    data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }, 's-view')
  appendEvidence(cfg, got.evidence)
  const built = buildClaim({ text, assertionType, evidenceIds: [got.evidence.evidence_id], evidence: [got.evidence] })
  assert.equal(built.ok, true, built.reason)
  appendClaim(cfg, built.claim)
  return built.claim
}

test('buildTurnsView：空账本 → 空数组', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  assert.deepEqual(buildTurnsView(cfg), [])
})

test('buildTurnsView：两条 injection + 三条 decisions 正确分组，缺的标 partial', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const dir = storeDirOf(cfg)
  writeJsonl(join(dir, 'claims.jsonl'), [
    { schema_version: 1, claim_id: 'cl_1', text: '他要求先备份配置', kind: 'fact', assertion_type: 'explicit', evidence_ids: [], status: 'active', created_at: '2026-12-01T00:00:00.000Z' },
    { schema_version: 1, claim_id: 'cl_2', text: '他喜欢短报告', kind: 'preference', assertion_type: 'inferred', evidence_ids: [], status: 'active', created_at: '2026-12-01T00:00:00.000Z' },
  ])
  writeJsonl(join(dir, 'decisions.jsonl'), [
    { decision_id: 'dec_1', claim_id: 'cl_1', decision: 'USE', reasons: [{ code: 'explicit_and_current', why: '明确表达，有原话' }], decided_at: '2026-12-10T01:00:00.000Z', task: '任务A' },
    { decision_id: 'dec_2', claim_id: 'cl_2', decision: 'VERIFY', reasons: [{ code: 'weak_evidence', why: '没有用户原话' }], decided_at: '2026-12-10T01:00:00.000Z', task: '任务A' },
    { decision_id: 'dec_3', claim_id: 'cl_2', decision: 'IGNORE', reasons: [{ code: 'over_budget', why: '超出预算' }], decided_at: '2026-12-10T02:00:00.000Z', task: '任务B' },
  ])
  writeJsonl(join(dir, 'injections.jsonl'), [
    { injection_id: 'inj_a', mode: 'shadow', at: '2026-12-10T01:00:00.000Z', session_id: 's1', turn: 2, task: '任务A', chars: 42, claim_ids: ['cl_1'], decision_ids: ['dec_1'], turn_decision_ids: ['dec_1', 'dec_2'] },
    { injection_id: 'inj_b', mode: 'shadow', at: '2026-12-10T02:00:00.000Z', session_id: 's1', turn: 3, task: '任务B', chars: 0, claim_ids: [], decision_ids: ['dec_3'], turn_decision_ids: ['dec_3', 'dec_missing'] },
  ])

  const view = buildTurnsView(cfg, { limit: 20 })
  assert.equal(view.length, 2)
  assert.equal(view[0].injection_id, 'inj_b', '按 at 倒序')
  assert.equal(view[0].turn, 3)
  assert.equal(view[0].partial, true, '有 decision 关联不上 → partial')
  assert.equal(view[0].claims.length, 1)
  assert.deepEqual(view[0].claims[0], {
    claim_id: 'cl_2',
    decision: 'IGNORE',
    apply: false,
    apply_reason: 'not_use',
    mention: false,
    mention_reason: '',
    reason_code: 'over_budget',
    reason_why: '超出预算',
    text: '他喜欢短报告',
  })

  assert.equal(view[1].injection_id, 'inj_a')
  assert.equal(view[1].partial, false)
  assert.equal(view[1].claims.length, 2)
  assert.equal(view[1].claims[0].decision, 'USE')
  assert.equal(view[1].claims[0].text, '他要求先备份配置')
  assert.equal(view[1].claims[1].reason_why, '没有用户原话')

  assert.equal(buildTurnsView(cfg, { limit: 1 }).length, 1, 'limit 生效')
})

test('buildClaimDetail：正文 / 类型 / 状态 / 证据 / 关系 / 最近决策都聚合对', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const a = addClaim(cfg, '他要求插件配置先备份')
  const b = addClaim(cfg, '他喜欢短报告')
  const ev = { evidence_id: a.evidence_ids[0], kind: 'user_quote', authorship: 'user' }
  const rel = buildRelation({
    fromClaimId: a.claim_id,
    toClaimId: b.claim_id,
    type: 'supports',
    evidenceIds: [a.evidence_ids[0]],
    evidence: [ev],
  })
  assert.equal(rel.ok, true, rel.reason)
  appendRelation(cfg, rel.relation)

  const decided = decide(cfg, { task: '整理配置', now: NOW })
  appendDecisions(cfg, decided.rows)

  const got = buildClaimDetail(cfg, a.claim_id)
  assert.equal(got.ok, true, JSON.stringify(got))
  assert.equal(got.claim.text, '他要求插件配置先备份')
  assert.equal(got.claim.assertion_type, 'explicit')
  assert.equal(got.claim.status, 'candidate')
  assert.equal(got.evidence.length, 1)
  assert.equal(got.evidence[0].kind, 'user_quote')
  assert.match(got.evidence[0].sha256, /^[0-9a-f]{64}$/)
  assert.equal(got.relations.length, 1)
  assert.equal(got.relations[0].type, 'supports')
  assert.ok(got.decisions.length >= 1)
  assert.equal(got.decisions[0].decision, 'USE')
  assert.equal(got.decisions[0].reason_code, 'explicit_and_current')

  assert.equal(buildClaimDetail(cfg, 'cl_nope').reason, 'claim_not_found')
  assert.equal(buildClaimDetail(cfg, '').reason, 'missing_id')
})

test('影子留痕：injectionMode=shadow 的 handler 写一条 injection；off 一条都不写', async () => {
  const env = makeEnv()
  const cfg = cfgOf(env, { injectionMode: 'shadow' })
  addClaim(cfg, '他要求先备份配置')

  const decision = {
    kind: 'enter',
    messages: [{ role: 'user', content: [{ type: 'text', text: '帮我把配置整理一下' }] }],
  }
  const handler = createPreStepHandler(cfg, {})
  const out = await handler({}, async () => decision)
  assert.equal(out, decision, '影子模式必须原样返回 decision，不改上下文')

  const injPath = join(storeDirOf(cfg), 'injections.jsonl')
  const inj = rowsOf(injPath)
  assert.equal(inj.length, 1)
  assert.equal(inj[0].mode, 'shadow')
  assert.equal(inj[0].task, '帮我把配置整理一下', 'task 取本轮用户消息前 120 字')
  assert.ok(inj[0].at, '有 at')
  assert.equal(inj[0].session_id, '')
  assert.equal(inj[0].turn, 0)
  assert.ok(Array.isArray(inj[0].turn_decision_ids) && inj[0].turn_decision_ids.length === 1)

  const dec = rowsOf(join(storeDirOf(cfg), 'decisions.jsonl'))
  assert.equal(dec.length, 1, '这一轮的决策也要落盘')

  const off = cfgOf(env, { injectionMode: 'off' })
  const offHandler = createPreStepHandler(off, {})
  const out2 = await offHandler({}, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(out2.kind, 'enter')
  assert.equal(rowsOf(injPath).length, 1, 'off 时一条都不写')
})

test('buildStatusView：配置 + 账本行数', () => {
  const env = makeEnv()
  const cfg = cfgOf(env, { injectionMode: 'shadow' })
  addClaim(cfg, '随便一条')
  const st = buildStatusView(cfg, { source: 'file', configFile: 'C:\\x\\cognition.json' })
  assert.equal(st.enabled, true)
  assert.equal(st.injectionMode, 'shadow')
  assert.equal(st.storeExists, true)
  assert.equal(st.source, 'file')
  assert.ok(st.ledgers.claims >= 1)
  assert.equal(typeof st.ledgers.injections, 'number')
})

test('client.js：自注册、页签注册、三个接口路径都在，node --check 通过', () => {
  const clientPath = fileURLToPath(new URL('../client.js', import.meta.url))
  const text = readFileSync(clientPath, 'utf8')
  assert.match(text, /__ModuleLoader__\.load/)
  assert.match(text, /id: 'dsh-cognition'/)
  assert.match(text, /'conversation\.view'/)
  assert.match(text, /id: 'cognition-view'/)
  assert.match(text, /label: '认知视图'/)
  assert.match(text, /order: 45/)
  assert.match(text, /\/api\/cognition/)
  assert.match(text, /'\/status'/)
  assert.match(text, /'\/turns\?limit=20'/)
  assert.match(text, /'\/claim\?id='/)
  assert.doesNotThrow(() => execFileSync(process.execPath, ['--check', clientPath], { stdio: 'pipe' }))
})
