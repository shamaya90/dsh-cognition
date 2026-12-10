/**
 * dsh-cognition 配置：默认关，全部有默认值，不抛错。
 *
 *   enabled             默认 false —— 关着时不建目录、不写任何文件
 *   l0Root              L0（档房）记忆根，**只读**；默认 ~/.dsh/tabularium
 *   storeDir            认知层自己的 sidecar 目录；默认 ~/.dsh/cognition
 *   captureKinds        允许当「用户原话」的来源 kind（默认只收 user）
 *   injectionMode       注入通道：'off'（默认）| 'shadow' | 'live'；非法值退回 'off'
 *                       回退方式：把它改回 'off'，就完全不注入（不用动 enabled）
 *   budgetChars         认知层自己的注入预算
 *   decisionBudgetChars L4 决策的默认字符预算
 *
 * 两个根必须分开：l0Root 是别人的记忆库，storeDir 才是我们写的。
 *
 * 生效顺序（后盖前）：**内置默认 < patch 传入的 config < 配置文件**。
 * 配置文件默认 <homedir>/.dsh/cognition.json（测试/调试可用 DSH_COGNITION_CONFIG 指到别处），
 * 每次读取都会 stat 一下 mtime/size，改完立刻生效；不存在 / 坏 JSON 都当空对象（坏 JSON 只 warn 不抛）。
 * patch 里没有的键，靠 effectiveConfig / liveConfig 每轮重新合并。
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const HOME = homedir()

/** 默认把 ~ 展开成绝对路径；相对路径按当前工作目录解析 */
export function expandPath(v, dflt) {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s) return dflt
  if (s === '~') return HOME
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(HOME, s.slice(2))
  return resolve(s)
}

export const DEFAULTS = {
  /** 总开关：默认关 */
  enabled: false,
  /** L0 记忆根：只读，默认就是正式记忆库，不许指到别处去 */
  l0Root: join(HOME, '.dsh', 'tabularium'),
  /** sidecar 目录：只写这里 */
  storeDir: join(HOME, '.dsh', 'cognition'),
  /** 只有这些来源的轮次能当"用户原话" */
  captureKinds: ['user'],
  /**
   * 注入通道：off = 完全不注入（默认，也是一键回退）；shadow = 只记影子账本；
   * live = 真往上下文里追加一段（受 enabled 控制，且只含 USE）。
   */
  injectionMode: 'off',
  /** 认知层注入预算（字符） */
  budgetChars: 600,
  /** 决策预算（字符） */
  decisionBudgetChars: 600,
}

/**
 * 归一化配置。
 * @param {object} [raw]
 * @returns {typeof DEFAULTS}
 */
export function resolveConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const cfg = {
    enabled: src.enabled === true,
    l0Root: expandPath(src.l0Root, DEFAULTS.l0Root),
    storeDir: expandPath(src.storeDir, DEFAULTS.storeDir),
    captureKinds: normalizeKinds(src.captureKinds),
    injectionMode: normalizeMode(src.injectionMode),
    budgetChars: clampInt(src.budgetChars, 50, 4000, DEFAULTS.budgetChars),
    decisionBudgetChars: clampInt(src.decisionBudgetChars, 50, 4000, DEFAULTS.decisionBudgetChars),
  }
  return cfg
}

/** 只认 off / shadow / live；其它一律退回 off（一键回退的位置） */
export function normalizeMode(v) {
  const s = String(v ?? '').trim().toLowerCase()
  return ['off', 'shadow', 'live'].includes(s) ? s : 'off'
}

function normalizeKinds(v) {
  const list = Array.isArray(v) ? v : (typeof v === 'string' ? [v] : [])
  const out = []
  for (const item of list) {
    const s = String(item ?? '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out.length ? out : [...DEFAULTS.captureKinds]
}

function clampInt(v, lo, hi, dflt) {
  const n = Number.parseInt(String(v ?? ''), 10)
  if (!Number.isFinite(n)) return dflt
  return Math.min(hi, Math.max(lo, n))
}

/** 配置文件里认的键（别的键原样忽略） */
export const CONFIG_KEYS = [
  'enabled', 'injectionMode', 'storeDir', 'l0Root', 'captureKinds', 'budgetChars', 'decisionBudgetChars',
]

/** 配置文件路径：默认 ~/.dsh/cognition.json；DSH_COGNITION_CONFIG 可覆盖（测试用） */
export function configFilePath() {
  const fromEnv = String(process.env.DSH_COGNITION_CONFIG || '').trim()
  if (fromEnv) return resolve(fromEnv)
  return join(HOME, '.dsh', 'cognition.json')
}

// mtime/size 缓存：文件没变就不重复 parse；一变立刻重读——不会缓存到进程生命周期
const FILE_CACHE = { path: '', mtimeMs: -1, size: -1, raw: {}, ok: false, error: '' }

/**
 * 读配置文件。不存在 → 空对象；坏 JSON → 空对象 + warn（不抛）。
 * @returns {{path:string, raw:object, ok:boolean, error:string}}
 */
export function loadConfigFile() {
  const path = configFilePath()
  let st = null
  try {
    st = statSync(path)
  } catch {
    FILE_CACHE.path = path
    FILE_CACHE.mtimeMs = -1
    FILE_CACHE.size = -1
    FILE_CACHE.raw = {}
    FILE_CACHE.ok = false
    FILE_CACHE.error = ''
    return { path, raw: {}, ok: false, error: '' }
  }
  if (FILE_CACHE.path === path && FILE_CACHE.mtimeMs === st.mtimeMs && FILE_CACHE.size === st.size) {
    return { path, raw: FILE_CACHE.raw, ok: FILE_CACHE.ok, error: FILE_CACHE.error }
  }

  let raw = {}
  let ok = true
  let error = ''
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed
    else {
      ok = false
      error = '根不是对象'
    }
  } catch (e) {
    ok = false
    error = String(e && e.message ? e.message : e)
  }
  if (!ok) {
    try {
      console.warn('[dsh-cognition] 配置文件读不了，先按默认值走：' + path + '（' + error + '）')
    } catch { /* warn 失败也不能抛 */ }
  }
  FILE_CACHE.path = path
  FILE_CACHE.mtimeMs = st.mtimeMs
  FILE_CACHE.size = st.size
  FILE_CACHE.raw = raw
  FILE_CACHE.ok = ok
  FILE_CACHE.error = error
  return { path, raw, ok, error }
}

/**
 * 当前生效配置：默认 < patch < 文件。
 * @param {object} [patchRaw] cordis patch 里传进来的 config
 * @returns {{cfg:object, source:'default'|'patch'|'file', configFile:string}}
 */
export function effectiveConfig(patchRaw) {
  const patch = patchRaw && typeof patchRaw === 'object' && !Array.isArray(patchRaw) ? patchRaw : {}
  const file = loadConfigFile()
  const cfg = resolveConfig({ ...patch, ...(file.ok ? file.raw : {}) })
  const hasPatch = Object.keys(patch).length > 0
  const source = file.ok ? 'file' : (hasPatch ? 'patch' : 'default')
  return { cfg, source, configFile: file.path }
}

/**
 * 每次读属性都重新合并的「活配置」。工具和钩子拿这个，改完 json 立刻生效。
 */
export function liveConfig(patchRaw) {
  const patch = patchRaw && typeof patchRaw === 'object' && Array.isArray(patchRaw) ? {} : (patchRaw || {})
  return new Proxy({}, {
    get(_target, key) {
      return effectiveConfig(patch).cfg[key]
    },
    has(_target, key) {
      return key in effectiveConfig(patch).cfg
    },
    ownKeys() {
      return Reflect.ownKeys(effectiveConfig(patch).cfg)
    },
    getOwnPropertyDescriptor(_target, key) {
      return { configurable: true, enumerable: true, value: effectiveConfig(patch).cfg[key] }
    },
  })
}

/**
 * 把 patch 合并写进配置文件：只写认识的键，非法值整次拒绝（一个字都不写）。
 * @returns {{ok:boolean, path?:string, ignored?:string[], updates?:object, error?:string}}
 */
export function saveConfigPatch(patchRaw) {
  if (!patchRaw || typeof patchRaw !== 'object' || Array.isArray(patchRaw)) {
    return { ok: false, error: 'patch 必须是对象' }
  }
  const updates = {}
  const ignored = []
  for (const [key, value] of Object.entries(patchRaw)) {
    if (!CONFIG_KEYS.includes(key)) {
      ignored.push(key)
      continue
    }
    if (key === 'enabled') {
      if (typeof value !== 'boolean') return { ok: false, error: 'enabled 只能是 true / false' }
      updates.enabled = value
      continue
    }
    if (key === 'injectionMode') {
      const mode = String(value ?? '').trim().toLowerCase()
      if (!['off', 'shadow', 'live'].includes(mode)) {
        return { ok: false, error: 'injectionMode 只能是 off / shadow / live（收到 ' + JSON.stringify(value) + '）' }
      }
      updates.injectionMode = mode
      continue
    }
    if (key === 'storeDir' || key === 'l0Root') {
      const s = typeof value === 'string' ? value.trim() : ''
      if (!s) return { ok: false, error: key + ' 必须是非空字符串' }
      updates[key] = s
      continue
    }
    if (key === 'captureKinds') {
      const list = Array.isArray(value) ? value.map((v) => String(v ?? '').trim()).filter(Boolean) : []
      if (!list.length) return { ok: false, error: 'captureKinds 必须是非空字符串数组' }
      updates.captureKinds = list
      continue
    }
    const n = Number.parseInt(String(value), 10)
    if (!Number.isFinite(n) || n < 50 || n > 4000) {
      return { ok: false, error: key + ' 必须是 50–4000 的整数' }
    }
    updates[key] = n
  }

  const file = loadConfigFile()
  const next = { ...(file.ok ? file.raw : {}), ...updates }
  const path = configFilePath()
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(next, null, 2) + '\n', 'utf8')
    // 立刻失效缓存，下一次读一定能看到新内容
    FILE_CACHE.path = ''
    FILE_CACHE.mtimeMs = -1
    return { ok: true, path, ignored, updates }
  } catch (e) {
    return { ok: false, error: '写配置文件失败：' + String(e && e.message ? e.message : e) }
  }
}
