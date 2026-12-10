/**
 * v2.5.0 认知层：L0 只读适配器。
 *
 * 这个文件对记忆根只做三件事：列目录、读文件、算 sha256。
 * 它不引用任何会改动磁盘的函数（连 import 里都没有），源码守卫测试会 grep 这一份。
 */

import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative, sep } from 'node:path'
import { exists, listDirs, listFiles, readJsonl } from './core/files.js'
import {
  DIARY_DIR, INFO_FILE, INDEX_FILE, MAP_FILE, MEMORY_FILE, RELATION_FILE,
  memoryFilePath, normRoot, resolveInside,
} from './core/paths.js'
import { normalizeRecord } from './core/schema.js'

/** L0 的关键文件（相对路径）；日记按目录另算 */
const KEY_FILES = [MEMORY_FILE, RELATION_FILE, INFO_FILE, MAP_FILE, INDEX_FILE]

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** 递归列出目录下的所有文件（只读） */
function walkFiles(dir) {
  const out = []
  for (const f of listFiles(dir)) out.push(f.path)
  for (const d of listDirs(dir)) out.push(...walkFiles(d.path))
  return out
}

function entryOf(base, abs) {
  const buf = readFileSync(abs)
  return { path: relative(base, abs).split(sep).join('/'), bytes: buf.length, sha256: sha256(buf) }
}

/**
 * 读记忆库记录：逐行 JSON.parse，坏行跳过并计数，字段用 normalizeRecord 归一。
 * @returns {{rows:object[], total:number, badLines:number}}
 */
export function listRecords(root) {
  const { rows, badLines } = readJsonl(memoryFilePath(root))
  const normalized = rows.map(normalizeRecord)
  return { rows: normalized, total: normalized.length, badLines }
}

/**
 * L0 指纹：关键文件 + 日记，逐个 sha256，拼成「路径:hash」再整体 sha256。
 * 排序只按相对路径，跟目录扫描顺序无关，所以同样的内容永远同一个 hash。
 * @returns {{hash:string, files:{path:string,bytes:number,sha256:string}[], count:number}}
 */
export function digestL0(root) {
  const base = normRoot(root)
  const files = []
  for (const rel of KEY_FILES) {
    const abs = resolveInside(base, rel)
    if (!exists(abs)) continue
    files.push(entryOf(base, abs))
  }
  for (const p of walkFiles(join(base, DIARY_DIR))) {
    if (!/\.md$/i.test(p)) continue
    files.push(entryOf(base, p))
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  const hash = sha256(files.map((f) => f.path + ':' + f.sha256).join('\n'))
  return { hash, files, count: files.length }
}

/**
 * 前 N 条记录的精简视图（默认 100 条，text 截 80 字）。
 * @param {string} root
 * @param {{limit?:number}} [opts]
 * @returns {{id:string, kind:string, confidence:string, status:string, text:string, createdAt:number}[]}
 */
export function peek(root, opts = {}) {
  const raw = Number(opts.limit)
  const limit = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 100
  const { rows } = listRecords(root)
  return rows.slice(0, limit).map((r) => ({
    id: r.id,
    kind: r.kind,
    confidence: r.confidence,
    status: r.status,
    text: clipText(r.text, 80),
    createdAt: r.createdAt,
  }))
}

function clipText(s, max) {
  const chars = Array.from(String(s ?? '').replace(/\s+/g, ' ').trim())
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('')
}
