/**
 * v0.4.1：配置文件（~/.dsh/cognition.json）优先于 patch，加 cog_config 工具。
 * 测试用 DSH_COGNITION_CONFIG 把配置文件指到临时目录，绝不碰真实的 ~/.dsh/cognition.json。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  configFilePath, DEFAULTS, effectiveConfig, loadConfigFile, liveConfig, saveConfigPatch,
} from '../lib/config.js'
import { createTools } from '../lib/index.js'

const created = []
const base = mkdtempSync(join(tmpdir(), 'cog-v258-'))
const cfgFile = join(base, '.dsh', 'cognition.json')
const oldEnv = process.env.DSH_COGNITION_CONFIG
process.env.DSH_COGNITION_CONFIG = cfgFile
created.push(base)

test.after(() => {
  if (oldEnv === undefined) delete process.env.DSH_COGNITION_CONFIG
  else process.env.DSH_COGNITION_CONFIG = oldEnv
  created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } })
})

function writeJson(obj) {
  mkdirSync(join(base, '.dsh'), { recursive: true })
  writeFileSync(cfgFile, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) + '\n', 'utf8')
}
function clearFile() {
  try { rmSync(cfgFile) } catch { /* 没有就算了 */ }
}

test('没有配置文件：默认值，source=default', () => {
  clearFile()
  const { cfg, source } = effectiveConfig({})
  assert.equal(source, 'default')
  assert.equal(cfg.enabled, DEFAULTS.enabled)
  assert.equal(cfg.injectionMode, 'off')
  assert.equal(cfg.budgetChars, 600)
  assert.equal(cfg.decisionBudgetChars, 600)
  assert.deepEqual(cfg.captureKinds, ['user'])
  assert.match(cfg.l0Root, /tabularium/)
  assert.match(cfg.storeDir, /cognition/)
})

test('默认配置文件路径在 ~/.dsh/cognition.json（不设环境变量时）', () => {
  const saved = process.env.DSH_COGNITION_CONFIG
  delete process.env.DSH_COGNITION_CONFIG
  try {
    assert.equal(configFilePath(), join(homedir(), '.dsh', 'cognition.json'))
  } finally {
    process.env.DSH_COGNITION_CONFIG = saved
  }
})

test('有配置文件：盖过默认值，source=file', () => {
  writeJson({ enabled: true, injectionMode: 'live', budgetChars: 800, captureKinds: ['user', 'human'] })
  const { cfg, source } = effectiveConfig({})
  assert.equal(source, 'file')
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.injectionMode, 'live')
  assert.equal(cfg.budgetChars, 800)
  assert.deepEqual(cfg.captureKinds, ['user', 'human'])
})

test('坏 JSON：退回默认值、不抛，source 退回之前的层', () => {
  writeJson('{ 这不是 JSON')
  let out = null
  assert.doesNotThrow(() => { out = effectiveConfig({}) })
  assert.equal(out.source, 'default')
  assert.equal(out.cfg.enabled, DEFAULTS.enabled)
  const loaded = loadConfigFile()
  assert.equal(loaded.ok, false)
  assert.ok(loaded.error.length > 0)
})

test('patch + 文件同时存在：文件赢', () => {
  writeJson({ enabled: true, budgetChars: 900 })
  const { cfg, source } = effectiveConfig({ enabled: false, budgetChars: 120, injectionMode: 'shadow' })
  assert.equal(source, 'file')
  assert.equal(cfg.enabled, true, '文件里的 enabled 盖过 patch')
  assert.equal(cfg.budgetChars, 900, '文件里的预算盖过 patch')
  assert.equal(cfg.injectionMode, 'shadow', '文件没写的键才轮到 patch')
})

test('只有 patch（没有文件）：source=patch', () => {
  clearFile()
  const { cfg, source } = effectiveConfig({ injectionMode: 'shadow' })
  assert.equal(source, 'patch')
  assert.equal(cfg.injectionMode, 'shadow')
})

test('cog_config：只读返回 7 个键 + source；写 {enabled:true} → 文件出现、立刻生效', async () => {
  clearFile()
  const patchRaw = {}
  const tools = createTools(liveConfig(patchRaw), patchRaw)
  const tool = tools.find((t) => t.name === 'cog_config')
  assert.ok(tool, '要有 cog_config')
  assert.equal(tools.length, 23, '工具数应为 23')

  const before = await tool.execute({})
  assert.equal(before.source, 'default')
  assert.equal(before.enabled, false)
  for (const key of ['enabled', 'injectionMode', 'storeDir', 'l0Root', 'captureKinds', 'budgetChars', 'decisionBudgetChars']) {
    assert.ok(key in before, key)
  }

  const out = await tool.execute({ patch: { enabled: true } })
  assert.equal(out.ok, true, out.error)
  assert.equal(out.appliesNow, true)
  assert.equal(out.source, 'file')
  assert.equal(out.enabled, true)
  assert.ok(existsSync(cfgFile), '配置文件要写出来')
  assert.equal(JSON.parse(readFileSync(cfgFile, 'utf8')).enabled, true)

  const again = await tool.execute({})
  assert.equal(again.source, 'file')
  assert.equal(again.enabled, true)
})

test('liveConfig：工具每次调用都重读文件（改完立刻生效）', async () => {
  clearFile()
  writeJson({ enabled: false, storeDir: join(base, 'store'), l0Root: join(base, 'l0') })
  const patchRaw = {}
  const tools = createTools(liveConfig(patchRaw), patchRaw)
  const status = tools.find((t) => t.name === 'cog_status')
  assert.equal((await status.execute({})).enabled, false)

  writeJson({ enabled: true, storeDir: join(base, 'store'), l0Root: join(base, 'l0') })
  assert.equal((await status.execute({})).enabled, true, '文件改完，下一次工具调用立刻生效')
})

test('cog_config：非法 injectionMode 拒绝，文件不写', async () => {
  clearFile()
  writeJson({ enabled: true })
  const before = readFileSync(cfgFile, 'utf8')
  const patchRaw = {}
  const tool = createTools(liveConfig(patchRaw), patchRaw).find((t) => t.name === 'cog_config')

  const out = await tool.execute({ patch: { injectionMode: 'xx' } })
  assert.equal(out.ok, false)
  assert.match(out.error, /injectionMode/)
  assert.equal(readFileSync(cfgFile, 'utf8'), before, '非法值一个字都不许写')

  // 不认识的键忽略并回报
  const ok = await tool.execute({ patch: { enabled: true, nope: 1 } })
  assert.equal(ok.ok, true, ok.error)
  assert.deepEqual(ok.ignored, ['nope'])
  assert.equal(ok.note.includes('nope'), false)
})

test('cog_config：改 storeDir / l0Root 的说明要求重启钩子；改 enabled 说立刻生效', async () => {
  clearFile()
  const patchRaw = {}
  const tool = createTools(liveConfig(patchRaw), patchRaw).find((t) => t.name === 'cog_config')
  const move = await tool.execute({ patch: { storeDir: join(base, 'new-store') } })
  assert.equal(move.ok, true, move.error)
  assert.match(move.note, /钩子要重启/)
  const on = await tool.execute({ patch: { enabled: true } })
  assert.equal(on.ok, true)
  assert.match(on.note, /立刻生效/)
  const bad = await tool.execute({ patch: { budgetChars: 5 } })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /budgetChars/)
})

test('saveConfigPatch：只写认识的键，保留文件里原有的其它键', () => {
  clearFile()
  writeJson({ enabled: false, custom: 'keep-me' })
  const saved = saveConfigPatch({ injectionMode: 'shadow', foo: 'bar' })
  assert.equal(saved.ok, true, saved.error)
  assert.deepEqual(saved.ignored, ['foo'])
  const raw = JSON.parse(readFileSync(cfgFile, 'utf8'))
  assert.equal(raw.enabled, false)
  assert.equal(raw.injectionMode, 'shadow')
  assert.equal(raw.custom, 'keep-me')
})
