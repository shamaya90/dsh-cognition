/**
 * v2.5.0 认知层：sidecar 目录约定（写，但只写自己的账本）。
 *
 * Phase 0 只做目录：不建文件、不追加行、不碰记忆根。
 * 现在没有写入需求，就不提前引锁——空转的锁比没有锁更容易写错。
 *
 * TODO(Phase 1)：追加账本那一步**必须**接上 lib/core/lock.js 的 acquireLock
 * （锁目录 = sidecar 目录，purpose = 'cognition'），并沿用「追加一行 → 刷新 → 回读核验」；
 * 不接锁就写账本 = 两个进程同时追加同一个 JSONL，这条别忘。
 */

import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { exists, readText } from './core/files.js'
import { DEFAULTS, expandPath } from './config.js'

/** 认知层的账本（设计第 3 节的 JSONL；events.jsonl 是审计流，不算账本） */
export const LEDGERS = ['evidence', 'claims', 'relations', 'beliefs', 'decisions', 'injections', 'feedback']

/**
 * sidecar 目录：配置里给了就用，没给就默认 ~/.dsh/cognition。
 * @param {{storeDir?:string}} cfg
 */
export function storeDirOf(cfg) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  return expandPath(src.storeDir, DEFAULTS.storeDir)
}

/**
 * 建 sidecar 目录（只建目录，不建任何文件）。
 * enabled=false 时什么都不建。
 * @returns {{created:boolean, dir:string, exists:boolean, reason:string}}
 */
export function ensureStore(cfg) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const dir = storeDirOf(src)
  if (src.enabled !== true) return { created: false, dir, exists: false, reason: '认知层未启用' }
  if (exists(dir)) return { created: false, dir, exists: true, reason: '' }
  mkdirSync(dir, { recursive: true })
  return { created: true, dir, exists: true, reason: '' }
}

/**
 * 每个账本的行数（文件不存在或读不到就是 0）。
 * @returns {Record<string, number>}
 */
export function listLedgers(cfg) {
  const dir = storeDirOf(cfg)
  const out = {}
  for (const name of LEDGERS) out[name] = countLines(join(dir, name + '.jsonl'))
  return out
}

function countLines(path) {
  const text = readText(path)
  if (text === null) return 0
  let n = 0
  for (const line of text.split(/\r?\n/)) if (line.trim()) n += 1
  return n
}
