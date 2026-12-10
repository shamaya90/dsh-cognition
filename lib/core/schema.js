/**
 * 记忆条目的字段约定 + 有效清晰度。
 * 只读：不改记录，只做归一化和计算。
 */

import { stripBom } from './files.js'

export const KINDS = ['计划', '进度', '偏好', '目标', '事件', '知识']
export const KIND_HALF_LIFE = { 计划: 7, 进度: 30, 偏好: 120, 目标: 180, 事件: 365, 知识: 365 }
export const CONFIDENCE = ['A', 'B', 'C']
export const STATUSES = ['active', 'superseded', 'forgotten']

/** v1.2 分层：long = 偏好/知识，short = 事件/进度，project = 计划/目标 */
export const TIERS = ['long', 'short', 'project']
export const KIND_TIER = { 偏好: 'long', 知识: 'long', 事件: 'short', 进度: 'short', 计划: 'project', 目标: 'project' }

/** 有合法 tier 就用，没有就按 kind 推（旧记录读取时推，不写回） */
export function tierOf(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  if (TIERS.includes(r.tier)) return r.tier
  return KIND_TIER[r.kind] || 'long'
}

export const DEFAULT_HALF_LIFE = 30
export const FORGET_BELOW = 0.3

/** 缺字段的补齐，类型不对的兜底；不修改入参 */
export function normalizeRecord(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const kind = KINDS.includes(r.kind) ? r.kind : '知识'
  const confidence = CONFIDENCE.includes(r.confidence) ? r.confidence : 'C'
  const status = STATUSES.includes(r.status) ? r.status : 'active'
  const clarity = Number.isFinite(Number(r.clarity)) ? Number(r.clarity) : 1
  const half = Number(r.half_life_days) > 0 ? Number(r.half_life_days) : (KIND_HALF_LIFE[kind] ?? DEFAULT_HALF_LIFE)
  return {
    id: String(r.id ?? ''),
    text: stripBom(String(r.text ?? '')),
    kind,
    confidence,
    status,
    clarity,
    halfLifeDays: half,
    touchedAt: Number(r.touched_at) > 0 ? Number(r.touched_at) : 0,
    createdAt: Number(r.created_at) > 0 ? Number(r.created_at) : 0,
    pinned: r.pinned === true,
    tags: Array.isArray(r.tags) ? r.tags.map(String) : [],
    source: String(r.source ?? ''),
    verifiedAt: Number(r.verified_at) > 0 ? Number(r.verified_at) : 0,
    supersededBy: r.superseded_by ? String(r.superseded_by) : '',
    tier: tierOf(r),
    updatedAt: Number(r.updated_at) > 0 ? Number(r.updated_at) : 0,
    // v1.2：没有 history 的旧记录当空数组，不报错
    history: Array.isArray(r.history)
      ? r.history.filter((h) => h && typeof h === 'object').map((h) => ({
        at: Number(h.at) > 0 ? Number(h.at) : 0,
        action: String(h.action ?? ''),
        by: String(h.by ?? ''),
        from: String(h.from ?? ''),
        to: String(h.to ?? ''),
      }))
      : [],
  }
}

/** 有效清晰度 = clarity × 0.5^(距上次触碰天数 / 半衰期)；置顶不衰减 */
export function effectiveClarity(rec, nowMs = Date.now()) {
  if (rec.pinned) return 1
  const hl = rec.halfLifeDays > 0 ? rec.halfLifeDays : DEFAULT_HALF_LIFE
  const nowSec = nowMs / 1000
  const base = rec.touchedAt > 0 ? rec.touchedAt : nowSec
  const days = Math.max(0, (nowSec - base) / 86400)
  const v = rec.clarity * Math.pow(0.5, days / hl)
  return Math.max(0, Math.min(1, v))
}

/** 这个清晰度算不算快忘了 */
export function isFading(rec, nowMs = Date.now()) {
  if (rec.pinned || rec.kind === '事件' || rec.kind === '知识') return false
  return effectiveClarity(rec, nowMs) < 0.6
}

export function formatClarity(v) {
  return Number(v ?? 0).toFixed(2)
}
