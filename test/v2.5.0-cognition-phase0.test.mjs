/**
 * dsh-cognition Phase 0：配置 + L0 只读骨架 + sidecar 目录约定。
 * 全部在 %TEMP% 里跑：l0Root（假的记忆根）与 storeDir（sidecar）分开。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULTS, resolveConfig } from '../lib/config.js'
import {
  SCHEMA_VERSION, CLAIM_TYPES, CLAIM_STATUS, RELATION_TYPES, DECISIONS, FEEDBACK_KINDS, REVIEW_ACTIONS,
} from '../lib/types.js'
import { listRecords, digestL0, peek } from '../lib/l0-reader.js'
import { LEDGERS, storeDirOf, ensureStore, listLedgers } from '../lib/store.js'
import { createTools } from '../lib/index.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const NOW = Date.now()

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'cog-v250-'))
  const l0Root = join(base, 'l0')
  const storeDir = join(base, 'store')
  mkdirSync(join(l0Root, '记忆库'), { recursive: true })
  mkdirSync(join(l0Root, '日记', '2026-12'), { recursive: true })
  created.push(base)

  const lines = []
  for (let i = 0; i < 100; i += 1) {
    lines.push(JSON.stringify({
      id: 'r' + i,
      text: '第 ' + i + ' 条记录：' + '很长的正文'.repeat(12),
      kind: '知识',
      confidence: 'A',
      status: 'active',
      clarity: 0.9,
      created_at: NOW / 1000,
      touched_at: NOW / 1000,
      half_life_days: 365,
    }))
  }
  lines.push('{坏行，不是 JSON')
  writeFileSync(join(l0Root, '记忆库', '记忆.jsonl'), lines.join('\n') + '\n', 'utf8')

  writeFileSync(join(l0Root, '关系.md'), '# 关系\n\n## 他是谁\n- 住在杭州\n', 'utf8')
  writeFileSync(join(l0Root, '01-重要信息.md'), '# 重要信息\n', 'utf8')
  writeFileSync(join(l0Root, '02-文件与路径地图.md'), '# 路径地图\n', 'utf8')
  writeFileSync(join(l0Root, '记忆索引.md'), '# 记忆索引\n', 'utf8')
  writeFileSync(join(l0Root, '日记', '2026-12', '2026-12-05.md'), '# 2026-12-05\n\n- 正文\n', 'utf8')
  writeFileSync(join(l0Root, '日记', '2026-12', '2026-12-06.md'), '# 2026-12-06\n\n- 正文\n', 'utf8')
  return { l0Root, storeDir }
}

const cfgOf = (env, enabled = true) => resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir, enabled })

test('常量：版本号 / 各枚举的取值都照协议', () => {
  assert.equal(SCHEMA_VERSION, 1)
  assert.deepEqual(CLAIM_TYPES, ['fact', 'opinion', 'inference', 'preference', 'rule', 'hypothesis', 'decision'])
  assert.deepEqual(CLAIM_STATUS, ['candidate', 'supported', 'disputed', 'retracted', 'superseded', 'forgotten'])
  assert.deepEqual(DECISIONS, ['USE', 'VERIFY', 'IGNORE', 'CONFLICT'])

  assert.equal(RELATION_TYPES.length, 8)
  assert.deepEqual(RELATION_TYPES, [
    'supports', 'contradicts', 'refines', 'supersedes',
    'depends_on', 'derived_from', 'condition_of', 'alternative_to',
  ])

  assert.equal(FEEDBACK_KINDS.length, 7)
  assert.deepEqual(FEEDBACK_KINDS, ['helpful', 'harmful', 'stale', 'incorrect', 'conflict', 'unused', 'unknown'])
  assert.deepEqual(REVIEW_ACTIONS, ['user_retracted', 'human_review'])
})

test('配置：默认 l0Root 带 tabularium、storeDir 带 cognition，两者不相等', () => {
  const cfg = resolveConfig({})
  assert.equal(cfg.enabled, false)
  assert.match(cfg.l0Root, /tabularium/)
  assert.match(cfg.storeDir, /cognition/)
  assert.notEqual(cfg.l0Root, cfg.storeDir)
  assert.ok(cfg.l0Root.startsWith(homedir()), cfg.l0Root)
  assert.ok(cfg.storeDir.startsWith(homedir()), cfg.storeDir)
  assert.deepEqual(DEFAULTS.captureKinds, ['user'])
  assert.equal(DEFAULTS.budgetChars, 600)
  assert.equal(DEFAULTS.decisionBudgetChars, 600)
})

test('配置：~/ 展开、相对路径解析、clamp、非法值不抛', () => {
  const cfg = resolveConfig({ l0Root: '~/记忆根', storeDir: '~/认知层', budgetChars: 5, decisionBudgetChars: 99999 })
  assert.equal(cfg.l0Root, join(homedir(), '记忆根'))
  assert.equal(cfg.storeDir, join(homedir(), '认知层'))
  assert.equal(cfg.budgetChars, 50)
  assert.equal(cfg.decisionBudgetChars, 4000)
  assert.equal(resolveConfig({ budgetChars: 'abc' }).budgetChars, 600)
  assert.equal(resolveConfig(null).enabled, false)
  assert.deepEqual(resolveConfig({ captureKinds: [] }).captureKinds, ['user'])
  assert.equal(resolveConfig({ enabled: 'yes' }).enabled, false, '只认真正的 true')
})

test('listRecords：读满 100 条，坏行计数但不炸', () => {
  const env = makeEnv()
  const r = listRecords(env.l0Root)
  assert.equal(r.total, 100)
  assert.equal(r.rows.length, 100)
  assert.equal(r.badLines, 1)
  assert.equal(r.rows[0].id, 'r0')
  assert.equal(r.rows[0].kind, '知识')
  assert.equal(r.rows[0].confidence, 'A')
})

test('digestL0：两次一致；读记录前后也一致（只读）', () => {
  const env = makeEnv()
  const before = digestL0(env.l0Root)
  const again = digestL0(env.l0Root)
  assert.equal(before.hash, again.hash)
  assert.equal(before.count, again.count)
  assert.equal(before.count, 7, '记忆.jsonl + 4 个 md + 2 篇日记')

  listRecords(env.l0Root)
  peek(env.l0Root, { limit: 5 })
  const after = digestL0(env.l0Root)
  assert.equal(after.hash, before.hash, '读操作不能改变 L0 指纹')
  assert.deepEqual(after.files.map((f) => f.path), before.files.map((f) => f.path))
  assert.ok(before.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256) && f.bytes > 0))
  assert.match(before.hash, /^[0-9a-f]{64}$/)
  assert.equal(existsSync(env.storeDir), false, 'L0 只读，不碰 sidecar')
})

test('digestL0：内容变了指纹才变', () => {
  const env = makeEnv()
  const h1 = digestL0(env.l0Root).hash
  writeFileSync(join(env.l0Root, '日记', '2026-12', '2026-12-06.md'), '# 2026-12-06\n\n- 改了一行\n', 'utf8')
  assert.notEqual(h1, digestL0(env.l0Root).hash)
})

test('peek：默认最多 100 条，text 截 80 字', () => {
  const env = makeEnv()
  const rows = peek(env.l0Root)
  assert.equal(rows.length, 100)
  assert.deepEqual(Object.keys(rows[0]).sort(), ['confidence', 'createdAt', 'id', 'kind', 'status', 'text'])
  for (const r of rows) assert.ok(Array.from(r.text).length <= 80, 'text 超了：' + r.text.length)
  assert.equal(peek(env.l0Root, { limit: 3 }).length, 3)
  assert.equal(peek(env.l0Root, { limit: 0 }).length, 100, 'limit 非法时退回默认 100')
})

test('ensureStore：enabled=false 什么都不建；enabled=true 只建目录不建文件', () => {
  const env = makeEnv()
  const off = cfgOf(env, false)
  assert.equal(ensureStore(off).created, false)
  assert.equal(existsSync(env.storeDir), false, '关着的时候不能建目录')

  const on = cfgOf(env, true)
  const r2 = ensureStore(on)
  assert.equal(r2.created, true)
  assert.equal(existsSync(env.storeDir), true)
  assert.deepEqual(readdirSync(env.storeDir), [], '只建目录，不建文件')
  assert.equal(ensureStore(on).created, false)
})

test('listLedgers：文件不存在算 0，有行就数行', () => {
  const env = makeEnv()
  const cfg = cfgOf(env, true)
  const zero = listLedgers(cfg)
  assert.deepEqual(Object.keys(zero).sort(), [...LEDGERS].sort())
  assert.ok(Object.values(zero).every((n) => n === 0))

  ensureStore(cfg)
  writeFileSync(join(storeDirOf(cfg), 'evidence.jsonl'), '{"a":1}\n\n{"a":2}\n', 'utf8')
  const led = listLedgers(cfg)
  assert.equal(led.evidence, 2)
  assert.equal(led.claims, 0)
})

test('cog_status：默认关、给 note、不建目录；L0 数字跟 digestL0 / listRecords 一致', async () => {
  const env = makeEnv()
  const cfg = resolveConfig({ l0Root: env.l0Root, storeDir: env.storeDir })
  const tool = createTools(cfg).find((t) => t.name === 'cog_status')
  assert.ok(tool, '要注册 cog_status')
  assert.equal(tool.output.schema.additionalProperties, false)

  const out = await tool.execute({})
  assert.equal(out.enabled, false)
  assert.match(out.note, /认知层未启用/)
  assert.equal(out.storeExists, false)
  assert.equal(existsSync(env.storeDir), false, '状态工具不能建目录')

  const recs = listRecords(env.l0Root)
  const digest = digestL0(env.l0Root)
  assert.equal(out.l0.records, recs.total)
  assert.equal(out.l0.badLines, recs.badLines)
  assert.equal(out.l0.hash, digest.hash)
  assert.equal(out.l0.files, digest.count)
  assert.equal(out.ledgers.evidence, 0)

  // 打开开关：enabled=true，但 status 仍然不建目录（建目录是显式 ensureStore 的事）
  const outOn = await createTools(cfgOf(env, true)).find((t) => t.name === 'cog_status').execute({})
  assert.equal(outOn.enabled, true)
  assert.equal(outOn.storeExists, false)
})

test('源码守卫：l0-reader.js 里没有任何写盘调用', () => {
  const text = readFileSync(new URL('../lib/l0-reader.js', import.meta.url), 'utf8')
  for (const bad of ['writeFile', 'appendFile', 'rename', 'unlink', 'mkdir']) {
    assert.equal(text.includes(bad), false, 'l0-reader.js 不能出现 ' + bad)
  }
  assert.ok(text.includes('readFileSync'))
  assert.ok(text.includes('readJsonl'))
})
