/**
 * v0.8.2：superseded 不能漏在规则外；间接请求（生成类任务 + 表达类偏好）要能激活偏好。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig } from '../lib/config.js'
import { appendEvidence, buildUserEvidence } from '../lib/evidence.js'
import { appendClaim, buildClaim, setClaimStatus } from '../lib/claims.js'
import { appendRelation, buildRelation } from '../lib/relations.js'
import { decide } from '../lib/decisions.js'
import { detectConflicts } from '../lib/conflicts.js'
import { buildInjection } from '../lib/injection.js'
import { createTools } from '../lib/index.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const NOW = Date.parse('2026-12-11T00:00:00Z')

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'cog-v282-'))
  const l0Root = join(base, 'l0')
  const storeDir = join(base, 'store')
  mkdirSync(l0Root, { recursive: true })
  created.push(base)
  return { l0Root, storeDir }
}
const cfgOf = (env) => resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled: true })

let seqCounter = 1
function addClaim(cfg, { text, assertionType = 'explicit', kind = 'fact', subject = '', object = '' }) {
  const got = buildUserEvidence({
    type: 'user/message',
    seq: seqCounter++,
    time: 1796767212024,
    data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }, 's-v282')
  assert.equal(got.ok, true, got.reason)
  appendEvidence(cfg, got.evidence)
  const built = buildClaim({
    text, assertionType, kind, subject, object,
    evidenceIds: [got.evidence.evidence_id], evidence: [got.evidence],
  })
  assert.equal(built.ok, true, built.reason)
  appendClaim(cfg, built.claim)
  return built.claim
}

function rowOf(rows, id) {
  return rows.find((r) => String(r.claim_id) === String(id))
}

/** 旧主张 candidate → supported → superseded */
function supersede(cfg, claim) {
  assert.equal(setClaimStatus(cfg, { claimId: claim.claim_id, to: 'supported', by: 'test' }).ok, true)
  assert.equal(setClaimStatus(cfg, { claimId: claim.claim_id, to: 'superseded', by: 'test' }).ok, true)
}

test('superseded 旧主张：IGNORE / status_closed，且不进 conflicts；报告偏好只注入新偏好', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const old = addClaim(cfg, { text: '报告要简洁', kind: 'preference' })
  const fresh = addClaim(cfg, { text: '表达要详细', kind: 'preference' })
  supersede(cfg, old)

  const ev = { evidence_id: old.evidence_ids[0], kind: 'user_quote', authorship: 'user' }
  const rel = buildRelation({
    fromClaimId: fresh.claim_id, toClaimId: old.claim_id, type: 'contradicts',
    evidenceIds: [old.evidence_ids[0]], evidence: [ev],
  })
  assert.equal(rel.ok, true, rel.reason)
  appendRelation(cfg, rel.relation)

  const rows = decide(cfg, { now: NOW, task: '报告偏好' }).rows
  assert.equal(rowOf(rows, old.claim_id).decision, 'IGNORE')
  assert.equal(rowOf(rows, old.claim_id).reasons[0].code, 'status_closed')
  assert.equal(rowOf(rows, fresh.claim_id).decision, 'USE')
  assert.equal(rowOf(rows, fresh.claim_id).apply, true)
  assert.equal(rowOf(rows, fresh.claim_id).mention_reason, 'task_intent_style')

  const conflicts = detectConflicts(cfg, { limit: 50 })
  assert.equal(conflicts.total, 0, JSON.stringify(conflicts.groups))
  assert.equal(JSON.stringify(conflicts).includes(old.claim_id), false, '旧主张不该出现在 conflicts 里')

  const built = buildInjection(cfg, { rows, task: '报告偏好', budgetChars: 600 })
  assert.deepEqual(built.claimIds, [fresh.claim_id])
  assert.equal(built.text.includes(old.claim_id), false)
})

test('无关问题：一条都不注入', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  addClaim(cfg, { text: '表达要详细', kind: 'preference' })
  const rows = decide(cfg, { now: NOW, task: '今天天气怎么样' }).rows
  const built = buildInjection(cfg, { rows, task: '今天天气怎么样', budgetChars: 600 })
  assert.equal(built.text, '')
  assert.equal(built.chars, 0)
  assert.deepEqual(built.claimIds, [])
  assert.equal(rows.every((r) => r.apply === false), true)
})

test('间接请求「帮我写一份项目总结」：偏好 apply/mention 都是 task_intent_style，正文能看到', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const pref = addClaim(cfg, { text: '表达要详细', kind: 'preference' })
  const task = '帮我写一份项目总结'
  const rows = decide(cfg, { now: NOW, task }).rows
  const row = rowOf(rows, pref.claim_id)
  assert.equal(row.decision, 'USE')
  assert.equal(row.apply, true)
  assert.equal(row.apply_reason, 'task_intent_style')
  assert.equal(row.mention, true)
  assert.equal(row.mention_reason, 'task_intent_style')

  const built = buildInjection(cfg, { rows, task, budgetChars: 600 })
  assert.ok(built.claimIds.includes(pref.claim_id))
  assert.ok(built.text.includes(pref.claim_id))
})

test('意图判定不放宽其它口子：普通事实/无表达词不触发', () => {
  const env = makeEnv()
  const cfg = cfgOf(env)
  const fact = addClaim(cfg, { text: '他喜欢短报告', kind: 'fact' })
  const prefNoStyle = addClaim(cfg, { text: '他不喜欢吃辣', kind: 'preference' })
  const rows = decide(cfg, { now: NOW, task: '帮我写一份项目总结' }).rows
  assert.equal(rowOf(rows, fact.claim_id).mention, false)
  assert.equal(rowOf(rows, prefNoStyle.claim_id).mention, false)
  assert.equal(rowOf(rows, prefNoStyle.claim_id).apply, false)
})

test('工具数仍是 23', () => {
  const env = makeEnv()
  assert.equal(createTools(cfgOf(env)).length, 23)
})
