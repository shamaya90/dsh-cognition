/**
 * v1.1 文件锁：token + 心跳 + 接管审计。
 *
 * 为什么不能只靠超时删锁：长任务（apply / 大批量写入）可能跑几分钟，
 * 只按"锁文件旧了"就删会让第二个进程和第一个同时写。这里的规则：
 *   - 锁文件写 { token, pid, host, purpose, startedAt, heartbeatAt }；
 *   - 持锁期间每次 heartbeat() 刷新 heartbeatAt（acquireLock 默认起一个定时器）；
 *   - 抢锁前先读：心跳在 ttlMs 内 → 失败并带上持有者信息；心跳停了且超过 ttlMs 才允许接管；
 *   - 接管写 <dir>/lock-audit.jsonl（谁、何时、原 token/pid/host、新 token）；
 *   - release()/heartbeat() 都校验 token，被接管后旧持有者会抛错。
 */

import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { join } from 'node:path'

export class LockError extends Error {
  constructor(message, holder) {
    super(message)
    this.name = 'LockError'
    this.holder = holder || null
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** 原子写：临时文件 + rename（Windows 上 rename 也能覆盖） */
function writeAtomic(path, data) {
  const tmp = path + '.tmp-' + process.pid + '-' + randomUUID().slice(0, 8)
  const fd = openSync(tmp, 'w')
  try {
    writeSync(fd, JSON.stringify(data, null, 2) + '\n', null, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, path)
}

function appendAudit(path, entry) {
  try {
    appendFileSync(path, JSON.stringify(entry) + '\n', 'utf8')
  } catch {
    /* 审计写不进去不能挡住接管本身 */
  }
}

export function lockPathOf(dir) {
  return join(dir, 'lock.json')
}

/** 读当前锁（没有/坏了返回 null） */
export function readLock(dir) {
  return readJson(lockPathOf(dir))
}

/**
 * 抢锁。成功返回 { token, release(), heartbeat(), lockPath }；失败抛 LockError（带 holder）。
 * @param {string} dir 锁目录（apply 用 <root>/.work，writeGate 用 记忆库 目录）
 * @param {{ttlMs?:number, heartbeatMs?:number, purpose?:string}} [opts]
 */
export function acquireLock(dir, opts = {}) {
  const ttlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : 30000
  const heartbeatMs = opts.heartbeatMs === 0 ? 0 : (Number(opts.heartbeatMs) > 0 ? Number(opts.heartbeatMs) : 10000)
  const purpose = String(opts.purpose || 'general')
  const path = lockPathOf(dir)
  const auditPath = join(dir, 'lock-audit.jsonl')
  mkdirSync(dir, { recursive: true })

  const token = randomUUID()
  const host = hostname()
  const now = Date.now()
  const holder = { token, pid: process.pid, host, purpose, startedAt: now, heartbeatAt: now }

  const cur = readLock(dir)
  if (cur && cur.token) {
    const beat = Number(cur.heartbeatAt || cur.startedAt || 0)
    const age = now - beat
    if (!Number.isFinite(age) || age < ttlMs) {
      throw new LockError('锁被占用（' + (Number.isFinite(age) ? age + 'ms 前还有心跳' : '心跳时间读不到')
        + '，ttl ' + ttlMs + 'ms）：purpose=' + (cur.purpose || '?')
        + ' pid=' + (cur.pid || '?') + ' host=' + (cur.host || '?'), cur)
    }
    // 心跳确实停了且超过 ttl，才允许接管；先写审计再换锁
    appendAudit(auditPath, {
      at: new Date(now).toISOString(),
      action: 'takeover',
      reason: 'heartbeat stale ' + age + 'ms > ttl ' + ttlMs + 'ms',
      old: cur,
      new: holder,
    })
  }

  writeAtomic(path, holder)

  // 竞态校验：写回后读一次，token 不是自己的说明被别人抢先
  const check = readLock(dir)
  if (!check || check.token !== token) {
    throw new LockError('抢锁失败（写入后被别的进程抢先）', check || null)
  }

  let released = false
  let timer = null

  function heartbeat() {
    if (released) throw new LockError('锁已经释放', null)
    const live = readLock(dir)
    if (!live || live.token !== token) {
      throw new LockError('锁已被接管：当前持有者 token=' + (live && live.token ? live.token.slice(0, 8) : '无')
        + ' pid=' + (live && live.pid ? live.pid : '?'), live || null)
    }
    holder.heartbeatAt = Date.now()
    writeAtomic(path, holder)
    return holder.heartbeatAt
  }

  function release() {
    if (released) return false
    released = true
    if (timer) { clearInterval(timer); timer = null }
    const live = readLock(dir)
    if (!live || live.token !== token) return false // 被接管了：不能删别人的锁
    try { rmSync(path, { force: true }) } catch { /* 删不掉就留着，靠心跳超时 */ }
    return true
  }

  if (heartbeatMs > 0) {
    timer = setInterval(() => {
      try { heartbeat() } catch { if (timer) { clearInterval(timer); timer = null } }
    }, heartbeatMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  return { token, release, heartbeat, lockPath: path }
}

/**
 * 同步执行一段临界区（拿不到锁直接抛 LockError，不等待）。
 * @template T
 * @param {string} dir
 * @param {{ttlMs?:number, heartbeatMs?:number, purpose?:string}} opts
 * @param {() => T} fn
 * @returns {T}
 */
export function withLock(dir, opts, fn) {
  const lock = acquireLock(dir, opts)
  try {
    return fn()
  } finally {
    lock.release()
  }
}
