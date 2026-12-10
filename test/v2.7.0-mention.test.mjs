/**
 * v0.7.0：mention —— 理解归理解，说不说另判。
 * 检索到的记忆（decision）和要说出口的记忆（mention）是两个决策。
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
import { buildInjection } from '../lib/injection.js'
import { compareView } from '../lib/shadow.js'
import { recordTurn, buildTurnsView } from '../lib/turns.js'
import { createTools } from '../lib/index.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const NOW = Date.parse('2026-12-10T00:00:00Z')

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'cog-v270-'))
  const l0Root = join(base, 'l0')
  const storeDir = join(base, 'store')
  mkdirSync(l0Root, { recursive: true })
  created.push(base)
  return { l0Root, storeDir }
}
const cfgOf = (env) => resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled: true })

let seqCounter = 1
function addClaim(cfg, { text, assertionType = 'explicit', subject = '', kind = 'fact' }) {
  const got = buildUserEvidence({
    type: 'user/message',
    seq: seqCounter++,
    time: 1796767212024,
    data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }, 's-mention')
  assert.equal(got.ok, true, got.reason)
  appendEvidence(cfg, got.evidence)
  const built = buildClaim({
    text, assertionType, subject, kind, evidenceIds: [got.evidence.evidence_id], evidence: [got.evidence],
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

test('task 为空：全部 mention:false / no_task（explicit 也不说）', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  addClaim(cfg, { text: '他要求插件配置先备份' })
  addClaim(cfg, { text: '模型抽出来的一条', assertionType: 'extracted' })
  const decided = decide(cfg, { now: NOW })
  assert.ok(decided.rows.length >= 2)
  for (const row of decided.rows) {
    assert.equal(row.mention, false, row.claim_id)
    assert.equal(row.mention_reason, 'no_task', row.claim_id)
  }
})

test('task 命中 vs 不命中：task_match / explicit_and_current / unrelated 分得开', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const hit = addClaim(cfg, { text: '他要求插件配置先备份' })
  const explicitOther = addClaim(cfg, { text: '他喜欢短报告' })
  const extracted = addClaim(cfg, { text: '模型抽出来的一条', assertionType: 'extracted' })
  const inferred = addClaim(cfg, { text: '模型推断的一条', assertionType: 'inferred' })

  const withTask = byIdOf(decide(cfg, { now: NOW, task: '说说配置备份的事' }).rows)
  assert.equal(withTask.get(hit.claim_id).mention, true)
  assert.equal(withTask.get(hit.claim_id).mention_reason, 'task_match')
  assert.equal(withTask.get(explicitOther.claim_id).mention, false, '偏好没对上任务 → 不说')
  assert.equal(withTask.get(explicitOther.claim_id).mention_reason, 'unrelated')
  assert.equal(withTask.get(extracted.claim_id).decision, 'VERIFY')
  assert.equal(withTask.get(extracted.claim_id).mention, false)
  assert.equal(withTask.get(extracted.claim_id).mention_reason, 'unrelated')
  assert.equal(withTask.get(inferred.claim_id).mention, false)

  const noTask = byIdOf(decide(cfg, { now: NOW }).rows)
  assert.equal(noTask.get(hit.claim_id).mention, false)
  assert.equal(noTask.get(hit.claim_id).mention_reason, 'no_task')
})

test('偏好类显式 claim：无关任务下不说（unrelated）', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const pref = addClaim(cfg, { text: '他喜欢短报告', kind: 'preference' })
  const row = byIdOf(decide(cfg, { now: NOW, task: '插件配置备份' }).rows).get(pref.claim_id)
  assert.equal(row.decision, 'USE')
  assert.equal(row.mention, false)
  assert.equal(row.mention_reason, 'unrelated')
})

test('规矩类显式 claim：无关任务下仍说（rule_always）', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const rule = addClaim(cfg, { text: '给结论前先亮判断', kind: 'rule' })
  const row = byIdOf(decide(cfg, { now: NOW, task: '插件配置备份' }).rows).get(rule.claim_id)
  assert.equal(row.decision, 'USE')
  assert.equal(row.mention, true)
  assert.equal(row.mention_reason, 'rule_always')
})

test('subject 出现在 task 里就算 task_match', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const c = addClaim(cfg, { text: '每周五要整理一次', subject: '整理', assertionType: 'extracted' })
  const row = byIdOf(decide(cfg, { now: NOW, task: '今天把整理做完' }).rows).get(c.claim_id)
  assert.equal(row.decision, 'VERIFY', 'extracted 没有用户原话，先待复核')
  // mention 只看 USE，这里顺手验证 subject 不改变 decision
  const use = addClaim(cfg, { text: '他要求每周五整理', subject: '整理' })
  const useRow = byIdOf(decide(cfg, { now: NOW, task: '今天把整理做完' }).rows).get(use.claim_id)
  assert.equal(useRow.decision, 'USE')
  assert.equal(useRow.mention, true)
  assert.equal(useRow.mention_reason, 'task_match')
})

test('decision 与 mention 前完全一致：同 fixture 换 task，只多两个字段', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  addClaim(cfg, { text: '他要求插件配置先备份' })
  addClaim(cfg, { text: '模型抽出来的一条', assertionType: 'extracted' })
  addClaim(cfg, { text: '模型推断的一条', assertionType: 'inferred' })

  const a = decide(cfg, { now: NOW })
  const b = decide(cfg, { now: NOW, task: '配置备份' })
  const strip = (rows) => rows.map((r) => {
    const copy = { ...r }
    delete copy.mention
    delete copy.mention_reason
    delete copy.apply
    delete copy.apply_reason
    delete copy.task // task 是这一轮的输入，本来就该不同
    return copy
  })
  assert.deepEqual(strip(b.rows), strip(a.rows), 'decision / 排序 / 分数 / decision_id 一个字节都不许变')

  // 固定 fixture 的判定：explicit → USE，extracted / inferred → VERIFY(weak_evidence)
  const seen = a.rows.map((r) => ({ decision: r.decision, code: r.reasons[0].code })).sort((x, y) => x.code.localeCompare(y.code))
  assert.deepEqual(seen, [
    { decision: 'USE', code: 'explicit_and_current' },
    { decision: 'VERIFY', code: 'unknown_quality' },
    { decision: 'VERIFY', code: 'weak_evidence' },
  ])
  assert.deepEqual(b.counts, a.counts)
})

test('buildInjection：只拼 mention:true；USE 但 mention:false 进 skipped(no_task)', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const use = addClaim(cfg, { text: '他要求插件配置先备份' })
  const extracted = addClaim(cfg, { text: '模型抽出来的一条', assertionType: 'extracted' })

  const noTaskRows = decide(cfg, { now: NOW }).rows
  const empty = buildInjection(cfg, { rows: noTaskRows, budgetChars: 600 })
  assert.equal(empty.text, '')
  assert.equal(empty.chars, 0)
  const skippedUse = empty.skipped.find((s) => s.claimId === use.claim_id)
  assert.deepEqual(skippedUse, { claimId: use.claim_id, reason: 'no_task' })
  assert.ok(empty.skipped.some((s) => s.claimId === extracted.claim_id && s.reason === 'verify'))

  const withTask = decide(cfg, { now: NOW, task: '配置备份' }).rows
  const built = buildInjection(cfg, { rows: withTask, task: '配置备份', budgetChars: 600 })
  assert.deepEqual(built.claimIds, [use.claim_id], '只有 mention:true 的一条进正文')
  assert.equal(built.text.includes(extracted.claim_id), false)
})

test('全 false 时 recordTurn 仍写一条 chars:0 的 injection + 决策', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  addClaim(cfg, { text: '他要求插件配置先备份' })
  const rec = recordTurn(cfg, { task: '' })
  assert.equal(rec.ok, true, JSON.stringify(rec))
  const inj = rowsOf(join(storeDirOf(cfg), 'injections.jsonl'))
  assert.equal(inj.length, 1)
  assert.equal(inj[0].chars, 0)
  assert.deepEqual(inj[0].claim_ids, [])
  assert.equal(rowsOf(join(storeDirOf(cfg), 'decisions.jsonl')).length, 1)
})

test('shadow_compare：mentioned / understood / skipped 三组分明', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const explicit = addClaim(cfg, { text: '他要求插件配置先备份' })
  const extracted = addClaim(cfg, { text: '模型抽出来的一条', assertionType: 'extracted' })

  const quiet = compareView(cfg, { task: '' })
  assert.equal(quiet.mentioned.length, 0)
  assert.equal(quiet.understood.length, 1, 'USE 但没任务 → 理解了不说')
  assert.equal(quiet.understood[0].claimId, explicit.claim_id)
  assert.equal(quiet.understood[0].reason, 'unrelated_to_task')
  assert.equal(quiet.skipped.length, 1, 'VERIFY 不算「不说」，算排除')
  assert.equal(quiet.skipped[0].claimId, extracted.claim_id)

  const loud = compareView(cfg, { task: '配置备份' })
  assert.deepEqual(loud.mentioned.map((x) => x.claimId), [explicit.claim_id])
  assert.equal(loud.mentioned[0].mention_reason, 'task_match')
  assert.equal(loud.understood.length, 0)
  assert.equal(loud.skipped.length, 1)
  assert.ok(loud.explain.some((s) => s.startsWith('选了 ' + explicit.claim_id)))
  assert.ok(quiet.explain.some((s) => s.startsWith('读了不用 ' + explicit.claim_id)))
})

test('turns：claims 带 mention / mention_reason', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const explicit = addClaim(cfg, { text: '他要求插件配置先备份' })
  recordTurn(cfg, { task: '配置备份', sessionId: 's-1', turn: 1 })
  const turns = buildTurnsView(cfg, { limit: 5 })
  assert.equal(turns.length, 1)
  const claim = turns[0].claims.find((c) => c.claim_id === explicit.claim_id)
  assert.equal(claim.mention, true)
  assert.equal(claim.mention_reason, 'task_match')
})

test('工具：cog_decide 行带 mention；工具数 23', async () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  addClaim(cfg, { text: '他要求插件配置先备份' })
  const all = createTools(cfg)
  assert.equal(all.length, 23, '工具数应为 23')
  const out = await all.find((t) => t.name === 'cog_decide').execute({ task: '配置备份' })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.rows.length, 1)
  assert.equal(typeof out.rows[0].mention, 'boolean')
  assert.equal(out.rows[0].mention, true)
  assert.equal(out.rows[0].mention_reason, 'task_match')
  const ledger = await all.find((t) => t.name === 'cog_decisions').execute({})
  assert.equal(typeof ledger.items[0].mention, 'boolean')
})
