/**
 * 记忆目录的路径约定 + 越界防护。
 * 所有对外路径都必须经过 resolveInside()，不允许 .. 跑出根目录。
 */

import { resolve, join, sep, basename } from 'node:path'

export const DIARY_DIR = '日记'
export const MEMORY_DIR = '记忆库'
export const INDEX_FILE = '记忆索引.md'
export const RELATION_FILE = '关系.md'
export const INFO_FILE = '01-重要信息.md'
export const MAP_FILE = '02-文件与路径地图.md'
export const MEMORY_FILE = join(MEMORY_DIR, '记忆.jsonl')

/** 根目录本身（绝对路径，尾部分隔符去掉） */
export function normRoot(root) {
  const abs = resolve(String(root ?? ''))
  return abs.endsWith(sep) ? abs.slice(0, -1) : abs
}

/**
 * 把相对路径解析到根目录下，越界就抛错。
 * 返回绝对路径。同时接受绝对路径（必须落在根内）。
 */
export function resolveInside(root, rel) {
  const base = normRoot(root)
  const abs = resolve(base, String(rel ?? ''))
  if (abs !== base && !abs.startsWith(base + sep)) {
    throw new Error('路径越界，拒绝访问：' + rel)
  }
  return abs
}

export function indexPath(root) { return resolveInside(root, INDEX_FILE) }
export function relationPath(root) { return resolveInside(root, RELATION_FILE) }
export function infoPath(root) { return resolveInside(root, INFO_FILE) }
export function mapPath(root) { return resolveInside(root, MAP_FILE) }
export function memoryFilePath(root) { return resolveInside(root, MEMORY_FILE) }

/** 2026-12-06 -> 2026-12 */
export function monthOf(date) {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(String(date ?? ''))
  if (!m) throw new Error('日期格式应为 YYYY-MM-DD：' + date)
  return m[1] + '-' + m[2]
}

/** 2026-12-06 -> 日记\2026-12\2026-12-06.md */
export function diaryPath(root, date) {
  const d = String(date ?? '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error('日期格式应为 YYYY-MM-DD：' + date)
  return resolveInside(root, join(DIARY_DIR, monthOf(d), d + '.md'))
}

/** 从日记文件路径反推日期；不是日记命名就返回 null */
export function dateFromDiaryPath(p) {
  const n = basename(String(p ?? ''))
  const m = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(n)
  return m ? m[1] : null
}

/** 固定的四个文档（注入和搜索都要用） */
export function docPaths(root) {
  return [
    { key: 'index', label: '记忆索引.md', path: indexPath(root) },
    { key: 'relation', label: '关系.md', path: relationPath(root) },
    { key: 'info', label: '01-重要信息.md', path: infoPath(root) },
    { key: 'map', label: '02-文件与路径地图.md', path: mapPath(root) },
  ]
}
