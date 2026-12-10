/**
 * v2.5.1：证据层（L1）+ 抓「他本人说的原话」。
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
import {
  appendEvidence, buildUserEvidence, evidenceIdOf, findEvidence, readEvidence,
} from '../lib/evidence.js'
import { createTools } from '../lib/index.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'cog-v251-'))
  const l0Root = join(base, 'l0')
  const storeDir = join(base, 'store')
  mkdirSync(l0Root, { recursive: true })
  created.push(base)
  return { l0Root, storeDir }
}

function cfgOf(env, enabled) {
  return resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled })
}

/** 真实事件流里的 user/message 形状；over.data 是浅覆盖，over 其余字段覆盖顶层 */
function userEvent(over = {}) {
  const { data, ...rest } = over
  return {
    type: 'user/message',
    seq: 9,
    time: 1796767212024,
    ...rest,
    data: {
      role: 'user',
      id: 'f74291cf-0000-0000-0000-000000000000',
      content: [{ type: 'text', text: '记住：插件配置要备份' }],
      source: { kind: 'user' },
      ...(data || {}),
    },
  }
}

test('buildUserEvidence：真 user 事件通过，字段齐全', () => {
  const got = buildUserEvidence(userEvent(), 'session-a')
  assert.equal(got.ok, true, got.reason)
  const e = got.evidence
  assert.equal(e.schema_version, 1)
  assert.match(e.evidence_id, /^ev_[0-9a-f]{32}$/)
  assert.equal(e.kind, 'user_quote')
  assert.equal(e.authorship, 'user')
  assert.equal(e.seq, 9)
  assert.equal(e.source.type, 'conversation_turn')
  assert.equal(e.source.session_id, 'session-a')
  assert.equal(e.content_ref.text, '记住：插件配置要备份')
  assert.match(e.content_ref.sha256, /^[0-9a-f]{64}$/)
  assert.equal(new Date(e.captured_at).toISOString(), e.captured_at)
  assert.equal(e.confidence, 'direct')
  assert.equal(e.privacy_state, 'active')
})

test('buildUserEvidence：六种来源的判定表', () => {
  // 1) 本人：通过
  assert.equal(buildUserEvidence(userEvent()).ok, true)
  // 2) 时间上下文注入（同一种 user/message，source.kind 不同）
  const tc = buildUserEvidence(userEvent({ data: { source: { kind: 'time-context' } } }))
  assert.deepEqual(tc, { ok: false, reason: 'not_user_origin' })
  // 3) 没有 source
  const noSource = buildUserEvidence(userEvent({ data: { source: undefined } }))
  assert.deepEqual(noSource, { ok: false, reason: 'no_source' })
  // 4) content 里没有正文
  const empty = buildUserEvidence(userEvent({ data: { content: [{ type: 'text', text: '   ' }] } }))
  assert.deepEqual(empty, { ok: false, reason: 'empty_text' })
  assert.deepEqual(buildUserEvidence(userEvent({ data: { content: [] } })), { ok: false, reason: 'empty_text' })
  // 5) role 是 assistant（挂在 user/message 上的回执）
  const assistant = buildUserEvidence(userEvent({ data: { role: 'assistant' } }))
  assert.deepEqual(assistant, { ok: false, reason: 'not_user_message' })
  // 6) 根本不是 user/message
  const other = buildUserEvidence(userEvent({ type: 'assistant/message' }))
  assert.deepEqual(other, { ok: false, reason: 'not_user_message' })
  assert.deepEqual(buildUserEvidence(null), { ok: false, reason: 'not_user_message' })
})

test('evidenceIdOf：同一条消息重放得同一个 id，换 seq / 文本就变', () => {
  const a = { sessionId: 's1', seq: 9, text: '你好' }
  const expected = 'ev_' + createHash('sha256')
    .update('s1' + '\u0000' + '9' + '\u0000' + '你好')
    .digest('hex')
    .slice(0, 32)
  assert.equal(evidenceIdOf(a), expected)
  assert.equal(evidenceIdOf({ ...a }), expected)
  assert.notEqual(evidenceIdOf({ ...a, seq: 10 }), expected)
  assert.notEqual(evidenceIdOf({ ...a, text: '你好呀' }), expected)
  assert.notEqual(evidenceIdOf({ ...a, sessionId: 's2' }), expected)
})

test('appendEvidence：禁用时 disabled，不建目录不建文件', () => {
  const env = makeEnv()
  const cfg = cfgOf(env, false)
  const got = buildUserEvidence(userEvent(), 's1')
  const r = appendEvidence(cfg, got.evidence)
  assert.equal(r.added, false)
  assert.equal(r.disabled, true)
  assert.equal(existsSync(storeDirOf(cfg)), false, '关着的时候不能建目录')
})

test('appendEvidence：同一条写两次，第二次 duplicate，文件只多一行', () => {
  const env = makeEnv()
  const cfg = cfgOf(env, true)
  const ev = buildUserEvidence(userEvent(), 's1').evidence
  const one = appendEvidence(cfg, ev)
  assert.equal(one.added, true)
  assert.equal(one.count, 1)
  const two = appendEvidence(cfg, ev)
  assert.equal(two.added, false)
  assert.equal(two.duplicate, true)

  const lines = readFileSync(join(storeDirOf(cfg), 'evidence.jsonl'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  assert.equal(JSON.parse(lines[0]).evidence_id, ev.evidence_id)
  assert.ok(findEvidence(cfg, ev.evidence_id))
})

test('appendEvidence：并发 20 条不同事件 → 20 行不丢不重', async () => {
  const env = makeEnv()
  const cfg = cfgOf(env, true)
  const events = Array.from({ length: 20 }, (_, i) => userEvent({
    seq: i,
    data: { content: [{ type: 'text', text: '并发消息 ' + i }] },
  }))
  const results = await Promise.all(events.map((e) => Promise.resolve()
    .then(() => appendEvidence(cfg, buildUserEvidence(e, 's-conc').evidence))))
  assert.ok(results.every((r) => r.added === true), JSON.stringify(results.filter((r) => !r.added)))
  const lines = readFileSync(join(storeDirOf(cfg), 'evidence.jsonl'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 20)
  const ids = lines.map((l) => JSON.parse(l).evidence_id)
  assert.equal(new Set(ids).size, 20, '不能有重复 id')
  assert.equal(readEvidence(cfg, { limit: 200 }).total, 20)
})

test('cog_evidence：默认关 → 空结果 + note，不建目录', async () => {
  const env = makeEnv()
  const cfg = resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir })
  const tool = createTools(cfg).find((t) => t.name === 'cog_evidence')
  assert.ok(tool, '要注册 cog_evidence')
  assert.equal(tool.output.schema.additionalProperties, false)
  const out = await tool.execute({})
  assert.deepEqual(out, { total: 0, shown: 0, items: [], note: '认知层未启用' })
  assert.equal(existsSync(env.storeDir), false)
})

test('cog_evidence：开了以后给最近 N 条，preview 截 60 字', async () => {
  const env = makeEnv()
  const wrapped = resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled: true })
  const cog = cfgOf(env, true)
  const longText = '这是一条很长的用户原话'.repeat(10)
  const texts = ['第一条', '第二条', longText]
  for (let i = 0; i < texts.length; i += 1) {
    const ev = buildUserEvidence(userEvent({ seq: i, data: { content: [{ type: 'text', text: texts[i] }] } }), 's-list').evidence
    assert.equal(appendEvidence(cog, ev).added, true)
  }
  const tool = createTools(wrapped).find((t) => t.name === 'cog_evidence')
  const out = await tool.execute({ limit: 2 })
  assert.equal(out.total, 3)
  assert.equal(out.shown, 2)
  assert.equal(out.items.length, 2)
  // 新的在前
  assert.ok(out.items[0].preview.startsWith('这是一条很长的用户原话'))
  assert.ok(Array.from(out.items[0].preview).length <= 60)
  assert.equal(out.items[1].preview, '第二条')
  assert.equal(out.items[0].sessionId, 's-list')
  assert.equal(typeof out.items[0].seq, 'number')
  assert.equal(out.items[0].kind, 'user_quote')
  assert.equal(out.items[0].authorship, 'user')
})
