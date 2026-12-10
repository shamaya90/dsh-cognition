/**
 * 只读的文件操作。
 * 这一层**没有任何写文件的函数**，是故意的：只读；写入在 govern/write.js 和 archive/ 里。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 去掉 BOM（PowerShell 写过的文件可能有） */
export function stripBom(text) {
  const s = String(text ?? '')
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
}

/** 读文本；不存在返回 null，不抛 */
export function readText(abs) {
  try {
    return stripBom(readFileSync(abs, 'utf8'))
  } catch {
    return null
  }
}

export function readLines(abs) {
  const t = readText(abs)
  return t === null ? null : t.split(/\r?\n/)
}

/** JSONL：坏行跳过并记下来，不因为一行坏了整份就废 */
export function readJsonl(abs) {
  const lines = readLines(abs)
  if (lines === null) return { rows: [], badLines: 0, missing: true }
  const rows = []
  let badLines = 0
  for (const line of lines) {
    const s = line.trim()
    if (!s) continue
    try {
      const v = JSON.parse(s)
      if (v && typeof v === 'object') rows.push(v)
      else badLines += 1
    } catch {
      badLines += 1
    }
  }
  return { rows, badLines, missing: false }
}

/** 列目录里的文件（不递归），失败返回空数组 */
export function listFiles(dir) {
  try {
    return readdirSync(dir)
      .map((name) => ({ name, path: join(dir, name) }))
      .filter((it) => {
        try { return statSync(it.path).isFile() } catch { return false }
      })
  } catch {
    return []
  }
}

/** 列子目录名 */
export function listDirs(dir) {
  try {
    return readdirSync(dir)
      .map((name) => ({ name, path: join(dir, name) }))
      .filter((it) => {
        try { return statSync(it.path).isDirectory() } catch { return false }
      })
  } catch {
    return []
  }
}

export function exists(abs) {
  try { statSync(abs); return true } catch { return false }
}
