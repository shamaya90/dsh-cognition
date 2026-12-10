/**
 * dsh-cognition —— 独立的认知层插件（证据 / claim / 关系 / 冲突 / 决策）。
 *
 * 只读 L0（档房的记忆库），只写自己的 sidecar（默认 ~/.dsh/cognition）：
 *   - 23 个工具：cog_status / cog_evidence / cog_claims / cog_claim_add / cog_claim_status /
 *     cog_relations / cog_relation_add / cog_conflicts / cog_decide / cog_decisions /
 *     cog_inject / cog_injections / cog_feedback_add / cog_feedbacks /
 *     cog_migrate_plan / cog_migrate / cog_migrate_rollback / cog_privacy_block / cog_privacy_list /
 *     cog_shadow_compare / cog_config / cog_ledger_archive / cog_ledger_purge
 *   - session/event 钩子：只抓 data.source.kind ∈ captureKinds（默认 user）的原始用户轮次
 * 默认关（enabled=false）：关着时不建目录、不写任何文件，工具只回「认知层未启用」。
 *
 * 依赖只有 Node 内置模块；lib/core/ 是从档房复制过来的通用件（读文件 / 锁 / 路径 / 归一化），
 * 两个插件各走各的版本，不互相 import。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { exists, readJsonl } from './core/files.js'
import { effectiveConfig, liveConfig, saveConfigPatch } from './config.js'
import { digestL0, listRecords } from './l0-reader.js'
import { ensureStore, listLedgers, storeDirOf } from './store.js'
import { appendEvidence, buildUserEvidence, readEvidence } from './evidence.js'
import { appendClaim, buildClaim, getClaim, readClaims, setClaimStatus } from './claims.js'
import { appendRelation, buildRelation, readRelations } from './relations.js'
import { detectConflicts } from './conflicts.js'
import { appendDecisions, decide, readDecisions } from './decisions.js'
import { appendInjection, buildInjection, readInjections } from './injection.js'
import { appendFeedback, readFeedback } from './feedback.js'
import { planMigration, rollbackMigration, runMigration } from './migrate.js'
import { blockPrivacy, readPrivacy } from './governance.js'
import { compareView } from './shadow.js'
import { buildLiveInjection, createPreStepHandler } from './live.js'
import { buildClaimDetail, buildStatusView, buildTurnsView } from './turns.js'
import { archiveBySession, autoArchiveIfNeeded, purgeOrphans } from './ledger-archive.js'

export const name = 'dsh-cognition'

const num = { type: 'number' }
const str = { type: 'string' }

/** 取一个 logger；宿主没挂日志服务就返回 null（认知层不因为缺日志而不工作） */
function loggerOf(ctx) {
  try {
    if (ctx && typeof ctx.logger === 'function') return ctx.logger('dsh-cognition')
    if (ctx && ctx.logger && typeof ctx.logger.warn === 'function') return ctx.logger
  } catch {
    /* 拿不到就算了 */
  }
  return null
}

// ───────── v2.5.0 认知层（Phase 0：只读骨架，默认关闭） ─────────

const cogStatusOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['enabled', 'storeDir', 'storeExists', 'l0', 'ledgers', 'note'],
    properties: {
      enabled: { type: 'boolean' },
      storeDir: str,
      storeExists: { type: 'boolean' },
      l0: {
        type: 'object',
        additionalProperties: false,
        properties: {
          records: num,
          badLines: num,
          hash: str,
          files: num,
        },
      },
      ledgers: { type: 'object', additionalProperties: true },
      note: str,
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: String(v?.note ?? '')
      + '\nL0 ' + String(v?.l0?.records ?? 0) + ' 条 ／ 坏行 ' + String(v?.l0?.badLines ?? 0)
      + ' ／ 指纹 ' + String(v?.l0?.hash ?? '').slice(0, 12),
  }],
}


function cogStatusTool(cfg) {
  return {
    name: 'cog_status',
    description: '认知层状态（只读，Phase 0 只有骨架）：开关 / sidecar 目录 / L0 记录数与指纹 / 各账本行数。'
      + '默认关闭；关着时不建目录、不写任何文件。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: cogStatusOut,
    execute: async () => {
      const cog = cfg
      const storeDir = storeDirOf(cog)
      const storeExists = exists(storeDir)
      let l0 = { records: 0, badLines: 0, hash: '', files: 0 }
      try {
        const recs = listRecords(cog.l0Root)
        const digest = digestL0(cog.l0Root)
        l0 = { records: recs.total, badLines: recs.badLines, hash: digest.hash, files: digest.count }
      } catch {
        /* 记忆根读不动就当空，不能让状态工具自己崩掉 */
      }
      return {
        enabled: cog.enabled,
        storeDir,
        storeExists,
        l0,
        ledgers: listLedgers(cog),
        note: cog.enabled
          ? '认知层已启用（injectionMode = ' + cog.injectionMode + '）'
          : '认知层未启用（cognition.enabled = false）',
      }
    },
  }
}

const cogEvidenceOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['total', 'shown', 'items'],
    properties: {
      total: num,
      shown: num,
      note: str,
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: str,
            kind: str,
            authorship: str,
            sessionId: str,
            seq: num,
            capturedAt: str,
            preview: str,
          },
        },
      },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: String(v?.note ? v.note + '\n' : '') + '证据 ' + String(v?.total ?? 0) + ' 条（列 ' + String(v?.shown ?? 0) + ' 条）',
  }],
}

function cogEvidenceTool(cfg) {
  return {
    name: 'cog_evidence',
    description: '认知层证据（只读）：最近的「用户原话」证据摘要（id / 来源 / 会话 / seq / 时间 / 前 60 字）。'
      + '默认关；关着时返回空并写「认知层未启用」，不建目录。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'number', description: '最多几条，默认 20（1–200）' },
      },
    },
    output: cogEvidenceOut,
    execute: async (args) => {
      const cog = cfg
      const raw = Number(args?.limit)
      const limit = Number.isFinite(raw) && raw > 0 ? Math.min(200, Math.floor(raw)) : 20
      if (!cog.enabled) return { total: 0, shown: 0, items: [], note: '认知层未启用' }
      const got = readEvidence(cog, { limit })
      const items = got.rows.slice().reverse().map((e) => {
        const chars = Array.from(String(e?.content_ref?.text ?? ''))
        return {
          id: String(e?.evidence_id ?? ''),
          kind: String(e?.kind ?? ''),
          authorship: String(e?.authorship ?? ''),
          sessionId: String(e?.source?.session_id ?? ''),
          seq: Number(e?.seq) || 0,
          capturedAt: String(e?.captured_at ?? ''),
          preview: chars.length > 60 ? chars.slice(0, 60).join('') : chars.join(''),
        }
      })
      return { total: got.total, shown: items.length, items }
    },
  }
}

const cogClaimsOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['total', 'shown', 'items'],
    properties: {
      total: num,
      shown: num,
      note: str,
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: str,
            text: str,
            kind: str,
            assertionType: str,
            status: str,
            evidenceCount: num,
          },
        },
      },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: String(v?.note ? v.note + '\n' : '') + 'claim ' + String(v?.total ?? 0) + ' 条（列 ' + String(v?.shown ?? 0) + ' 条）',
  }],
}

const cogClaimAddOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      id: str,
      status: str,
      duplicate: { type: 'boolean' },
      disabled: { type: 'boolean' },
      reason: str,
      error: str,
      note: str,
      evidenceCount: num,
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: v?.ok
      ? '已建 claim ' + String(v?.id ?? '') + (v?.duplicate ? '（已存在，没重复写）' : '') + '，状态 candidate'
      : '没建成：' + String(v?.note || v?.reason || v?.error || '未知原因'),
  }],
}

const cogClaimStatusOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      from: str,
      to: str,
      reason: str,
      disabled: { type: 'boolean' },
      note: str,
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: v?.ok ? '状态 ' + String(v?.from ?? '') + ' → ' + String(v?.to ?? '') : '没改成：' + String(v?.note || v?.reason || '未知原因'),
  }],
}

const CLAIM_REASON_TEXT = {
  empty_text: '正文不能为空',
  text_too_long: '正文太长（最多 500 字）',
  bad_assertion_type: 'assertionType 只能是 explicit / extracted / inferred / human_confirmed',
  bad_kind: 'kind 只能是 fact / opinion / inference / preference / rule / hypothesis / decision',
  no_evidence: '至少要有 1 条 evidenceIds',
  evidence_not_found: '这些 evidenceIds 在证据账本里找不到',
  explicit_without_user_quote: 'explicit 必须引用至少一条「用户原话」（user_quote + authorship=user）证据',
}

function cogClaimsTool(cfg) {
  return {
    name: 'cog_claims',
    description: '认知层 claim 列表（只读）：id / 正文前 60 字 / kind / assertionType / 当前状态 / 证据数。'
      + '状态是按事件折叠出来的。默认关；关着时返回空并写「认知层未启用」。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', description: '只看某个状态：candidate / supported / disputed / retracted / superseded / forgotten' },
        kind: { type: 'string', description: '只看某个 kind' },
        limit: { type: 'number', description: '最多几条，默认 50（1–500）' },
      },
    },
    output: cogClaimsOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { total: 0, shown: 0, items: [], note: '认知层未启用' }
      const got = readClaims(cog, {
        status: String(args?.status ?? '').trim(),
        kind: String(args?.kind ?? '').trim(),
        limit: Number(args?.limit),
      })
      const items = got.rows.slice().reverse().map(({ claim, status }) => {
        const chars = Array.from(String(claim.text ?? ''))
        return {
          id: String(claim.claim_id ?? ''),
          text: chars.length > 60 ? chars.slice(0, 60).join('') : chars.join(''),
          kind: String(claim.kind ?? ''),
          assertionType: String(claim.assertion_type ?? ''),
          status,
          evidenceCount: Array.isArray(claim.evidence_ids) ? claim.evidence_ids.length : 0,
        }
      })
      return { total: got.total, shown: items.length, items }
    },
  }
}

function cogClaimAddTool(cfg) {
  return {
    name: 'cog_claim_add',
    description: '认知层：新建一条 claim（写入 claims.jsonl；created 事件由库在同一次锁里自己写）。'
      + 'explicit 必须引用「用户原话」证据；同文本 + 同证据重复建不会重复写。默认关；关着时什么都不建。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '主张正文（非空，≤500 字）' },
        assertionType: { type: 'string', description: 'explicit / extracted / inferred / human_confirmed' },
        evidenceIds: { type: 'array', items: { type: 'string' }, description: '证据 id 数组（非空）' },
        kind: { type: 'string', description: 'fact / opinion / inference / preference / rule / hypothesis / decision；默认 fact' },
        subject: { type: 'string', description: '主体' },
        predicate: { type: 'string', description: '谓词' },
        object: { type: 'string', description: '客体' },
        scope: { type: 'string', description: '适用范围' },
        polarity: { type: 'string', description: 'positive / negative / unknown' },
      },
      required: ['text', 'assertionType', 'evidenceIds'],
    },
    output: cogClaimAddOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { ok: false, disabled: true, note: '认知层未启用' }
      try {
        const ids = Array.isArray(args?.evidenceIds) ? args.evidenceIds.map((v) => String(v ?? '')).filter(Boolean) : []
        const evidence = ids.length
          ? readJsonl(join(storeDirOf(cog), 'evidence.jsonl')).rows.filter((e) => e && ids.includes(String(e.evidence_id)))
          : []
        const built = buildClaim({
          text: args?.text,
          assertionType: args?.assertionType,
          evidenceIds: ids,
          kind: args?.kind,
          subject: args?.subject,
          predicate: args?.predicate,
          object: args?.object,
          scope: args?.scope,
          polarity: args?.polarity,
          evidence,
        })
        if (!built.ok) {
          return { ok: false, reason: built.reason, note: CLAIM_REASON_TEXT[built.reason] || built.reason }
        }
        const added = appendClaim(cog, built.claim)
        if (added.disabled) return { ok: false, disabled: true, note: '认知层未启用' }
        if (added.error) return { ok: false, error: added.error, note: '写 claim 失败：' + added.error }
        if (added.duplicate) {
          const got = getClaim(cog, built.claim.claim_id)
          return {
            ok: true,
            duplicate: true,
            id: built.claim.claim_id,
            status: got ? got.status : 'candidate',
            evidenceCount: built.claim.evidence_ids.length,
            note: '同文本 + 同证据的 claim 已经存在，没重复写',
          }
        }
        // v2.5.4：created 事件由 appendClaim 自己在同一次锁里写，这里不再补
        return {
          ok: true,
          duplicate: false,
          id: built.claim.claim_id,
          status: 'candidate',
          evidenceCount: built.claim.evidence_ids.length,
          note: '已建 claim ' + built.claim.claim_id + '（candidate）',
        }
      } catch (e) {
        return { ok: false, error: String(e && e.message ? e.message : e), note: '建 claim 失败' }
      }
    },
  }
}

function cogClaimStatusTool(cfg) {
  return {
    name: 'cog_claim_status',
    description: '认知层：按状态机改 claim 状态。只追加事件行，绝不改 claims.jsonl 旧行；'
      + '非法转移直接拒绝、一行都不写。默认关；关着时什么都不做。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        claimId: { type: 'string', description: 'claim id（cl_…）' },
        to: { type: 'string', description: '目标状态：supported / disputed / retracted / superseded / forgotten' },
        reason: { type: 'string', description: '为什么改' },
        by: { type: 'string', description: '谁改的（默认 tool）' },
      },
      required: ['claimId', 'to'],
    },
    output: cogClaimStatusOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { ok: false, disabled: true, note: '认知层未启用' }
      const res = setClaimStatus(cog, {
        claimId: String(args?.claimId ?? ''),
        to: String(args?.to ?? ''),
        by: String(args?.by ?? 'tool'),
        reason: String(args?.reason ?? ''),
      })
      if (!res.ok) {
        const text = {
          not_found: '找不到这条 claim',
          same_status: '已经是这个状态了',
          illegal_transition: '状态机不允许：' + String(res.from ?? '') + ' → ' + String(args?.to ?? ''),
        }[res.reason] || String(res.reason ?? '未知原因')
        return { ok: false, reason: res.reason, from: res.from, note: text }
      }
      return { ok: true, from: res.from, to: res.to }
    },
  }
}

const cogRelationsOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['total', 'shown', 'items'],
    properties: {
      total: num,
      shown: num,
      note: str,
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: str,
            from: str,
            to: str,
            type: str,
            evidenceCount: num,
            createdAt: str,
            note: str,
          },
        },
      },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: String(v?.note ? v.note + '\n' : '') + '关系 ' + String(v?.total ?? 0) + ' 条（列 ' + String(v?.shown ?? 0) + ' 条）',
  }],
}

const cogRelationAddOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      id: str,
      from: str,
      to: str,
      type: str,
      duplicate: { type: 'boolean' },
      disabled: { type: 'boolean' },
      reason: str,
      error: str,
      note: str,
      evidenceCount: num,
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: v?.ok
      ? '已建关系 ' + String(v?.from ?? '') + ' —' + String(v?.type ?? '') + '→ ' + String(v?.to ?? '')
        + (v?.duplicate ? '（已存在，没重复写）' : '')
      : '没建成：' + String(v?.note || v?.reason || v?.error || '未知原因'),
  }],
}

const cogConflictsOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['total', 'groups'],
    properties: {
      total: num,
      note: str,
      groups: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            rule: str,
            items: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  a: {
                    type: 'object',
                    additionalProperties: false,
                    properties: { id: str, text: str, kind: str },
                  },
                  b: {
                    type: 'object',
                    additionalProperties: false,
                    properties: { id: str, text: str, kind: str },
                  },
                  rule: str,
                  why: str,
                  suggestedType: str,
                },
              },
            },
          },
        },
      },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: String(v?.note ? v.note + '\n' : '') + '可疑冲突 ' + String(v?.total ?? 0) + ' 对'
      + ((v?.groups || []).length ? '（' + (v.groups || []).map((g) => g.rule + ' ' + (g.items || []).length).join(' · ') + '）' : ''),
  }],
}

const RELATION_REASON_TEXT = {
  bad_type: 'type 只能是那 8 种关系之一',
  self_loop: 'from 和 to 不能是同一条 claim',
  missing_claim: 'fromClaimId / toClaimId 要么是空的，要么在 claims 里找不到',
  no_evidence: '至少要有 1 条证据；contradicts / supersedes 还不能只靠 model_inference',
}

function cogRelationsTool(cfg) {
  return {
    name: 'cog_relations',
    description: '认知层关系列表（只读）：id / from / type / to / 证据数。默认关；关着时返回空并写「认知层未启用」。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        fromClaimId: { type: 'string', description: '只看从这个 claim 出去的' },
        toClaimId: { type: 'string', description: '只看指向这个 claim 的' },
        type: { type: 'string', description: 'supports / contradicts / refines / supersedes / depends_on / derived_from / condition_of / alternative_to' },
        limit: { type: 'number', description: '最多几条，默认 50（1–500）' },
      },
    },
    output: cogRelationsOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { total: 0, shown: 0, items: [], note: '认知层未启用' }
      const got = readRelations(cog, {
        fromClaimId: String(args?.fromClaimId ?? ''),
        toClaimId: String(args?.toClaimId ?? ''),
        type: String(args?.type ?? ''),
        limit: Number(args?.limit),
      })
      const items = got.rows.slice().reverse().map((r) => ({
        id: String(r.relation_id ?? ''),
        from: String(r.from_claim_id ?? ''),
        to: String(r.to_claim_id ?? ''),
        type: String(r.type ?? ''),
        evidenceCount: Array.isArray(r.evidence_ids) ? r.evidence_ids.length : 0,
        createdAt: String(r.created_at ?? ''),
        note: String(r.note ?? ''),
      }))
      return { total: got.total, shown: items.length, items }
    },
  }
}

function cogRelationAddTool(cfg) {
  return {
    name: 'cog_relation_add',
    description: '认知层：新建一条关系（写入 relations.jsonl）。同 from/type/to 幂等；'
      + 'contradicts / supersedes 至少要有 1 条不是模型推断的证据。默认关；关着时什么都不建。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        fromClaimId: { type: 'string', description: '起点 claim id' },
        type: { type: 'string', description: '8 种关系之一' },
        toClaimId: { type: 'string', description: '终点 claim id' },
        evidenceIds: { type: 'array', items: { type: 'string' }, description: '证据 id 数组（非空）' },
        note: { type: 'string', description: '备注（可选）' },
      },
      required: ['fromClaimId', 'type', 'toClaimId'],
    },
    output: cogRelationAddOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { ok: false, disabled: true, note: '认知层未启用' }
      try {
        const from = String(args?.fromClaimId ?? '').trim()
        const to = String(args?.toClaimId ?? '').trim()
        if (from && to && (!getClaim(cog, from) || !getClaim(cog, to))) {
          return { ok: false, reason: 'missing_claim', note: RELATION_REASON_TEXT.missing_claim }
        }
        const ids = Array.isArray(args?.evidenceIds) ? args.evidenceIds.map((v) => String(v ?? '')).filter(Boolean) : []
        const evidence = ids.length
          ? readJsonl(join(storeDirOf(cog), 'evidence.jsonl')).rows.filter((e) => e && ids.includes(String(e.evidence_id)))
          : []
        const built = buildRelation({
          fromClaimId: from,
          toClaimId: to,
          type: args?.type,
          evidenceIds: ids,
          note: args?.note,
          evidence,
        })
        if (!built.ok) {
          return { ok: false, reason: built.reason, note: RELATION_REASON_TEXT[built.reason] || built.reason }
        }
        const added = appendRelation(cog, built.relation)
        if (added.disabled) return { ok: false, disabled: true, note: '认知层未启用' }
        if (added.error) return { ok: false, error: added.error, note: '写关系失败：' + added.error }
        return {
          ok: true,
          duplicate: Boolean(added.duplicate),
          id: built.relation.relation_id,
          from,
          to,
          type: built.relation.type,
          evidenceCount: built.relation.evidence_ids.length,
          note: added.duplicate
            ? '同 from / type / to 的关系已经存在，没重复写'
            : '已建关系 ' + built.relation.relation_id,
        }
      } catch (e) {
        return { ok: false, error: String(e && e.message ? e.message : e), note: '建关系失败' }
      }
    },
  }
}

function cogConflictsTool(cfg) {
  return {
    name: 'cog_conflicts',
    description: '认知层冲突检测（只读，不写库）：R1 已有 contradicts 关系 / R2 同槽不同值 / '
      + 'R3 时间重叠的互斥偏好。只给建议，落库要自己调 cog_relation_add。默认关；关着时返回空。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'number', description: '最多几对，默认 50（1–200）' },
      },
    },
    output: cogConflictsOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { total: 0, groups: [], note: '认知层未启用' }
      const got = detectConflicts(cog, { limit: Number(args?.limit) })
      return { total: got.total, groups: got.groups }
    },
  }
}

const cogReasonSchema = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: { code: str, why: str },
  },
}

const cogDecisionRowSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    decision_id: str,
    claim_id: str,
    decision: str,
    reasons: cogReasonSchema,
    mention: { type: 'boolean' },
    mention_reason: str,
    apply: { type: 'boolean' },
    apply_reason: str,
    scope: str,
    rule_version: str,
    decided_at: str,
    budget_chars: num,
    task: str,
    score: num,
    text_chars: num,
  },
}

const cogDecideOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'decided', 'counts', 'rows'],
    properties: {
      ok: { type: 'boolean' },
      decided: num,
      disabled: { type: 'boolean' },
      reason: str,
      error: str,
      note: str,
      counts: {
        type: 'object',
        additionalProperties: false,
        properties: { USE: num, VERIFY: num, IGNORE: num, CONFLICT: num },
      },
      rows: { type: 'array', items: cogDecisionRowSchema },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: v?.ok
      ? '决策 ' + String(v?.decided ?? 0) + ' 条：USE ' + String(v?.counts?.USE ?? 0)
        + ' ／ VERIFY ' + String(v?.counts?.VERIFY ?? 0)
        + ' ／ IGNORE ' + String(v?.counts?.IGNORE ?? 0)
        + ' ／ CONFLICT ' + String(v?.counts?.CONFLICT ?? 0)
      : '没算成：' + String(v?.note || v?.reason || v?.error || '未知原因'),
  }],
}

const cogDecisionsOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['total', 'shown', 'items'],
    properties: {
      total: num,
      shown: num,
      note: str,
      items: { type: 'array', items: cogDecisionRowSchema },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: String(v?.note ? v.note + '\n' : '') + '决策 ' + String(v?.total ?? 0) + ' 条（列 ' + String(v?.shown ?? 0) + ' 条）',
  }],
}

function cogDecideTool(cfg) {
  return {
    name: 'cog_decide',
    description: '认知层 L4 决策（写 decisions.jsonl）：七条规则按固定优先级给每条 claim 一个 USE / VERIFY / '
      + 'IGNORE / CONFLICT，并按 budgetChars 裁预算。只写决策，不注入任何上下文。默认关；关着时不建目录。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        claimIds: { type: 'array', items: { type: 'string' }, description: '只算这些 claim；不传就取全部 active claim' },
        task: { type: 'string', description: '当前任务描述（截 120 字后写进决策）' },
        scope: { type: 'string', description: '任务范围' },
        budgetChars: { type: 'number', description: '字符预算，默认 600' },
        now: { type: 'number', description: '当前时间（毫秒时间戳），测试用；不传就 Date.now()' },
      },
    },
    output: cogDecideOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { ok: false, disabled: true, decided: 0, counts: { USE: 0, VERIFY: 0, IGNORE: 0, CONFLICT: 0 }, rows: [], note: '认知层未启用' }
      try {
        const got = decide(cog, {
          claimIds: args?.claimIds,
          task: args?.task,
          scope: args?.scope,
          budgetChars: args?.budgetChars ?? cog.decisionBudgetChars,
          now: args?.now,
        })
        if (!got.rows.length) {
          return { ok: true, decided: 0, counts: got.counts, rows: [], note: '没有可决策的 claim' }
        }
        const written = appendDecisions(cog, got.rows)
        if (written.disabled) return { ok: false, disabled: true, decided: 0, counts: got.counts, rows: [], note: '认知层未启用' }
        if (written.error) return { ok: false, error: written.error, decided: 0, counts: got.counts, rows: [], note: '写决策失败：' + written.error }
        // 返回给工具调用方的行不带 schema_version：它是存储层字段，工具输出 schema 里没声明，带上会被校验整条拒掉（2026-12-10 踩过）
    return { ok: true, decided: got.rows.length, counts: got.counts, rows: got.rows.map(({ schema_version: _sv, ...rest }) => rest) }
      } catch (e) {
        return {
          ok: false,
          error: String(e && e.message ? e.message : e),
          decided: 0,
          counts: { USE: 0, VERIFY: 0, IGNORE: 0, CONFLICT: 0 },
          rows: [],
          note: '算决策失败',
        }
      }
    },
  }
}

function cogDecisionsTool(cfg) {
  return {
    name: 'cog_decisions',
    description: '认知层决策账本（只读）：按 claimId / decision 过滤，最近的在前。默认关；关着时返回空并写「认知层未启用」。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        claimId: { type: 'string', description: '只看这条 claim 的决策' },
        decision: { type: 'string', description: 'USE / VERIFY / IGNORE / CONFLICT' },
        limit: { type: 'number', description: '最多几条，默认 50（1–500）' },
      },
    },
    output: cogDecisionsOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { total: 0, shown: 0, items: [], note: '认知层未启用' }
      const got = readDecisions(cog, {
        claimId: String(args?.claimId ?? ''),
        decision: String(args?.decision ?? ''),
        limit: Number(args?.limit),
      })
      // 旧决策行没有 apply 字段：按 apply = (decision === 'USE') 兼容
      const items = got.rows.slice().reverse().map((r) => ({
        ...r,
        apply: r.apply === undefined ? String(r.decision) === 'USE' : r.apply === true,
        apply_reason: r.apply_reason === undefined ? (String(r.decision) === 'USE' ? '' : 'not_use') : r.apply_reason,
      }))
      return { total: got.total, shown: items.length, items }
    },
  }
}

/** 递归去掉存储层的 schema_version：工具输出 schema 里没有这个字段，带上会被整条拒掉（2026-12-10 踩过两次） */
function stripStorageFields(value) {
  if (Array.isArray(value)) return value.map(stripStorageFields)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (k === 'schema_version') continue
      out[k] = stripStorageFields(v)
    }
    return out
  }
  return value
}

/**
 * 输出 schema 的根保持 strict；行内 object 一律放宽 additionalProperties。
 * 输出 schema 是给我们自己看的契约，不是防用户的——行里多一个字段不该让整条结果被拒。
 */
export function relaxRowSchemas(schema, isRoot = true) {
  if (!schema || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) return schema.map((item) => relaxRowSchemas(item, false))
  const out = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'additionalProperties' && !isRoot) {
      out[key] = true
      continue
    }
    out[key] = relaxRowSchemas(value, false)
  }
  if (!isRoot && schema.type === 'object' && out.additionalProperties === undefined) {
    out.additionalProperties = true
  }
  return out
}

/** 二十三个工具（给宿主注册，也方便测试直接调）。patchRaw 只有 cog_config 用得到。 */
export function createTools(cfg, patchRaw = {}) {
  const tools = [
    cogStatusTool(cfg),
    cogEvidenceTool(cfg),
    cogClaimsTool(cfg),
    cogClaimAddTool(cfg),
    cogClaimStatusTool(cfg),
    cogRelationsTool(cfg),
    cogRelationAddTool(cfg),
    cogConflictsTool(cfg),
    cogDecideTool(cfg),
    cogDecisionsTool(cfg),
    cogInjectTool(cfg),
    cogInjectionsTool(cfg),
    cogFeedbackAddTool(cfg),
    cogFeedbacksTool(cfg),
    cogMigratePlanTool(cfg),
    cogMigrateTool(cfg),
    cogMigrateRollbackTool(cfg),
    cogPrivacyBlockTool(cfg),
    cogPrivacyListTool(cfg),
    cogShadowCompareTool(cfg),
    cogConfigTool(cfg, patchRaw),
    cogLedgerArchiveTool(cfg),
    cogLedgerPurgeTool(cfg),
  ]
  // 统一在出口剥掉存储层字段：逐个人工 map 会漏，漏一个那条工具就整个不可用
  return tools.map((tool) => ({
    ...tool,
    output: tool.output && tool.output.schema
      ? { ...tool.output, schema: relaxRowSchemas(tool.output.schema, true) }
      : tool.output,
    execute: async (args) => stripStorageFields(await tool.execute(args)),
  }))
}

/**
 * 插件入口（cordis）：注册工具 + 挂 session/event 抓证据钩子。
 * enabled=false 时钩子直接返回；工具照常注册（它们自己会回「认知层未启用」）。
 */
const cogInjectOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      mode: str,
      injection_id: str,
      chars: num,
      disabled: { type: 'boolean' },
      reason: str,
      error: str,
      note: str,
      claims: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { id: str, decision_id: str },
        },
      },
      skipped: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { claimId: str, reason: str },
        },
      },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: v?.ok
      ? '影子注入 ' + String(v?.injection_id ?? '') + '：' + String(v?.chars ?? 0) + ' 字 / '
        + String((v?.claims || []).length) + ' 条（mode=shadow，没有进上下文）'
      : '没生成：' + String(v?.note || v?.reason || v?.error || '未知原因'),
  }],
}

const cogInjectionsOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['total', 'shown', 'items'],
    properties: {
      total: num,
      shown: num,
      note: str,
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: str,
            mode: str,
            chars: num,
            claims: num,
            decisions: num,
            task: str,
            createdAt: str,
          },
        },
      },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: String(v?.note ? v.note + '\n' : '') + '注入账本 ' + String(v?.total ?? 0) + ' 条（列 ' + String(v?.shown ?? 0) + ' 条）',
  }],
}

const cogFeedbackAddOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      feedback_id: str,
      duplicate: { type: 'boolean' },
      reason: str,
      disabled: { type: 'boolean' },
      note: str,
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: v?.ok
      ? '反馈已记 ' + String(v?.feedback_id ?? '') + (v?.duplicate ? '（重复，没再写）' : '')
      : '没记成：' + String(v?.note || v?.reason || '未知原因'),
  }],
}

const cogFeedbacksOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['total', 'shown', 'items'],
    properties: {
      total: num,
      shown: num,
      note: str,
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: str,
            injectionId: str,
            claimId: str,
            kind: str,
            note: str,
            observedAt: str,
          },
        },
      },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: String(v?.note ? v.note + '\n' : '') + '反馈 ' + String(v?.total ?? 0) + ' 条（列 ' + String(v?.shown ?? 0) + ' 条）',
  }],
}

const FEEDBACK_REASON_TEXT = {
  bad_kind: 'kind 只能是 helpful / harmful / stale / incorrect / conflict / unused / unknown',
  missing_ref: 'injectionId 和 claimId 都得给',
  injection_not_found: '找不到这条 injection',
  claim_not_in_injection: '这条 claim 不在那次注入的 claimIds 里，关联不上',
}

function cogInjectTool(cfg) {
  return {
    name: 'cog_inject',
    description: '认知层影子注入（写 injections.jsonl）：先 decide，再把 USE 的 claim 拼成一段文本。'
      + '本期只允许 mode=shadow：只记账，绝不把内容塞进上下文、也不改任何注入正文。默认关；关着时不建目录。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        claimIds: { type: 'array', items: { type: 'string' }, description: '只算这些 claim；不传就取全部 active claim' },
        task: { type: 'string', description: '当前任务描述（截 120 字）' },
        scope: { type: 'string', description: '任务范围' },
        budgetChars: { type: 'number', description: '字符预算，不传用 decisionBudgetChars（默认 600）' },
      },
    },
    output: cogInjectOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { ok: false, disabled: true, mode: 'shadow', note: '认知层未启用' }
      try {
        const raw = Number(args?.budgetChars)
        const budget = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : cog.decisionBudgetChars
        const decided = decide(cog, {
          claimIds: args?.claimIds,
          task: args?.task,
          scope: args?.scope,
          budgetChars: budget,
        })
        const built = buildInjection(cog, {
          rows: decided.rows, task: args?.task, scope: args?.scope, budgetChars: budget,
        })
        const added = appendInjection(cog, {
          injectionId: built.injectionId,
          mode: 'shadow',
          chars: built.chars,
          text: built.text,
          claimIds: built.claimIds,
          decisionIds: built.decisionIds,
          suppressed: built.suppressed,
          task: args?.task,
          scope: args?.scope,
          budgetChars: budget,
        })
        if (added.disabled) return { ok: false, disabled: true, mode: 'shadow', note: '认知层未启用' }
        if (added.reason) return { ok: false, mode: 'shadow', reason: added.reason, note: '本期只允许 shadow 通道' }
        if (added.error) return { ok: false, mode: 'shadow', error: added.error, note: '写注入账本失败：' + added.error }
        return {
          ok: true,
          mode: 'shadow',
          injection_id: built.injectionId,
          chars: built.chars,
          claims: built.claimIds.map((id, i) => ({ id, decision_id: built.decisionIds[i] || '' })),
          skipped: built.skipped,
          note: '影子注入已记账（没进上下文）',
        }
      } catch (e) {
        return { ok: false, mode: 'shadow', error: String(e && e.message ? e.message : e), note: '生成影子注入失败' }
      }
    },
  }
}

function cogInjectionsTool(cfg) {
  return {
    name: 'cog_injections',
    description: '认知层注入账本（只读）：id / mode / 字数 / claim 数 / 决策数 / 任务 / 时间。默认关；关着时返回空。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'number', description: '最多几条，默认 50（1–500）' },
      },
    },
    output: cogInjectionsOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { total: 0, shown: 0, items: [], note: '认知层未启用' }
      const got = readInjections(cog, { limit: Number(args?.limit) })
      const items = got.rows.slice().reverse().map((r) => ({
        id: String(r.injection_id ?? ''),
        mode: String(r.mode ?? ''),
        chars: Number(r.chars) || 0,
        claims: Array.isArray(r.claim_ids) ? r.claim_ids.length : 0,
        decisions: Array.isArray(r.decision_ids) ? r.decision_ids.length : 0,
        task: String(r.task ?? ''),
        createdAt: String(r.created_at ?? ''),
      }))
      return { total: got.total, shown: items.length, items }
    },
  }
}

function cogFeedbackAddTool(cfg) {
  return {
    name: 'cog_feedback_add',
    description: '认知层消费反馈（写 feedback.jsonl）：必须同时给 injectionId 和 claimId，'
      + '且这条 claim 要真的在那次注入里。反馈只进账本，任何置信度 / 排序都不读它。默认关；关着时不建目录。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        injectionId: { type: 'string', description: '注入 id（inj_…）' },
        claimId: { type: 'string', description: 'claim id（cl_…），必须在这条注入的 claimIds 里' },
        kind: { type: 'string', description: 'helpful / harmful / stale / incorrect / conflict / unused / unknown' },
        note: { type: 'string', description: '备注（可选，≤200 字）' },
        source: { type: 'string', description: '谁记的（默认 cog_feedback_add）' },
      },
      required: ['injectionId', 'claimId', 'kind'],
    },
    output: cogFeedbackAddOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { ok: false, disabled: true, note: '认知层未启用' }
      const res = appendFeedback(cog, {
        injectionId: String(args?.injectionId ?? ''),
        claimId: String(args?.claimId ?? ''),
        kind: String(args?.kind ?? ''),
        note: args?.note,
        source: args?.source,
      })
      if (res.disabled) return { ok: false, disabled: true, note: '认知层未启用' }
      if (res.reason) {
        return { ok: false, reason: res.reason, note: FEEDBACK_REASON_TEXT[res.reason] || res.reason }
      }
      if (res.error) return { ok: false, reason: 'error', note: '写反馈失败：' + res.error }
      return {
        ok: true,
        feedback_id: res.feedbackId,
        duplicate: Boolean(res.duplicate),
        note: res.duplicate ? '同一注入 + claim + kind 已经记过，没重复写' : '反馈已记入账本',
      }
    },
  }
}

function cogFeedbacksTool(cfg) {
  return {
    name: 'cog_feedbacks',
    description: '认知层反馈账本（只读）：按 injectionId / claimId / kind 过滤。默认关；关着时返回空。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        injectionId: { type: 'string', description: '只看这条注入的反馈' },
        claimId: { type: 'string', description: '只看这条 claim 的反馈' },
        kind: { type: 'string', description: 'helpful / harmful / stale / incorrect / conflict / unused / unknown' },
        limit: { type: 'number', description: '最多几条，默认 50（1–500）' },
      },
    },
    output: cogFeedbacksOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { total: 0, shown: 0, items: [], note: '认知层未启用' }
      const got = readFeedback(cog, {
        injectionId: String(args?.injectionId ?? ''),
        claimId: String(args?.claimId ?? ''),
        kind: String(args?.kind ?? ''),
        limit: Number(args?.limit),
      })
      const items = got.rows.slice().reverse().map((r) => ({
        id: String(r.feedback_id ?? ''),
        injectionId: String(r.injection_id ?? ''),
        claimId: String(r.claim_id ?? ''),
        kind: String(r.kind ?? ''),
        note: String(r.note ?? ''),
        observedAt: String(r.observed_at ?? ''),
      }))
      return { total: got.total, shown: items.length, items }
    },
  }
}

const cogMigratePlanOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      total: num,
      migratable: num,
      alreadyMigrated: num,
      disabled: { type: 'boolean' },
      note: str,
      skipped: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { recordId: str, reason: str },
        },
      },
      sample: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { recordId: str, text: str, assertionType: str },
        },
      },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: v?.ok
      ? '可迁 ' + String(v?.migratable ?? 0) + ' 条 / 已迁 ' + String(v?.alreadyMigrated ?? 0)
        + ' 条 / 共 ' + String(v?.total ?? 0) + ' 条（预演，什么都没写）'
      : String(v?.note || '认知层未启用'),
  }],
}

const cogMigrateOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'dryRun'],
    properties: {
      ok: { type: 'boolean' },
      dryRun: { type: 'boolean' },
      total: num,
      migratable: num,
      migrated: num,
      alreadyMigrated: num,
      batches: num,
      journal: str,
      reason: str,
      error: str,
      disabled: { type: 'boolean' },
      note: str,
      skipped: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { recordId: str, reason: str },
        },
      },
      sample: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { recordId: str, text: str, assertionType: str },
        },
      },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: v?.ok
      ? '迁移完成：新增 ' + String(v?.migrated ?? 0) + ' 条 / 跳过已迁 ' + String(v?.alreadyMigrated ?? 0)
        + ' 条 / ' + String(v?.batches ?? 0) + ' 批；journal ' + String(v?.journal ?? '')
      : (v?.dryRun ? '预演（没写）：可迁 ' + String(v?.migratable ?? 0) + ' 条' : '迁移失败：' + String(v?.note || v?.reason || v?.error || '未知')),
  }],
}

const cogMigrateRollbackOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      claims: num,
      journal: str,
      reason: str,
      error: str,
      disabled: { type: 'boolean' },
      note: str,
      skipped: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { claimId: str, reason: str },
        },
      },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: v?.ok
      ? '回滚完成：' + String(v?.claims ?? 0) + ' 条 claim 标成 forgotten（行没删）'
      : '没回滚：' + String(v?.note || v?.reason || v?.error || '未知原因'),
  }],
}

const cogPrivacyBlockOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      eventId: str,
      claimId: str,
      evidenceId: str,
      reason: str,
      disabled: { type: 'boolean' },
      note: str,
      error: str,
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: v?.ok
      ? '已阻断（追加隐私事件）：' + [v?.claimId, v?.evidenceId].filter(Boolean).join(' / ')
      : '没阻断：' + String(v?.note || v?.reason || v?.error || '未知原因'),
  }],
}

const cogPrivacyListOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['total', 'claims', 'evidence'],
    properties: {
      total: num,
      note: str,
      claims: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { claimId: str, reason: str, at: str },
        },
      },
      evidence: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { evidenceId: str, reason: str, at: str },
        },
      },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: String(v?.note ? v.note + '\n' : '') + '隐私阻断：claim ' + String((v?.claims || []).length)
      + ' 条 / evidence ' + String((v?.evidence || []).length) + ' 条',
  }],
}

function cogMigratePlanTool(cfg) {
  return {
    name: 'cog_migrate_plan',
    description: '认知层迁移预演（只读）：扫 L0 的 记忆.jsonl，给出可迁 / 已迁 / 跳过条数和 5 条样例。'
      + '一条文件都不写；默认关；关着时返回「认知层未启用」。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: cogMigratePlanOut,
    execute: async () => {
      const cog = cfg
      if (!cog.enabled) {
        return { ok: false, disabled: true, total: 0, migratable: 0, alreadyMigrated: 0, skipped: [], sample: [], note: '认知层未启用' }
      }
      const plan = planMigration(cog)
      return { ok: true, ...plan }
    },
  }
}

function cogMigrateTool(cfg) {
  return {
    name: 'cog_migrate',
    description: '认知层迁移（写 sidecar）：confirm 必须是「迁移」才跑，否则只回预演。'
      + '每条 L0 记录生成一条 assertionType=extracted 的 claim + 一条 l0_record evidence；幂等，重跑只跳过。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        confirm: { type: 'string', description: '必须正好是「迁移」两个字；留空 = 只预演' },
      },
    },
    output: cogMigrateOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) {
        return { ok: false, dryRun: true, disabled: true, total: 0, migratable: 0, migrated: 0, alreadyMigrated: 0, skipped: [], sample: [], note: '认知层未启用' }
      }
      const res = runMigration(cog, { confirm: String(args?.confirm ?? '') })
      if (!res.ok && res.reason === 'confirm_required') return { ...res, note: '要传 confirm:「迁移」才会真跑' }
      if (!res.ok && res.reason === 'write_failed') return { ...res, note: '写 sidecar 失败：' + String(res.error || '') }
      return res
    },
  }
}

function cogMigrateRollbackTool(cfg) {
  return {
    name: 'cog_migrate_rollback',
    description: '认知层迁移回滚：confirm 必须是「回滚」。只把最近一次 journal 里新增的 claim 标 forgotten'
      + '（追加事件，不删行），evidence 不动，也不碰 L0。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        confirm: { type: 'string', description: '必须正好是「回滚」两个字' },
      },
      required: ['confirm'],
    },
    output: cogMigrateRollbackOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { ok: false, disabled: true, note: '认知层未启用' }
      return rollbackMigration(cog, { confirm: String(args?.confirm ?? '') })
    },
  }
}

function cogPrivacyBlockTool(cfg) {
  return {
    name: 'cog_privacy_block',
    description: '认知层隐私阻断（写 events.jsonl）：给 claimId 或 evidenceId 追加一条 privacy_block 事件，'
      + '不改原行；之后 decide 对相关 claim 一律 IGNORE / privacy_blocked。绝不碰 L0。默认关；关着时不建目录。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        claimId: { type: 'string', description: '要阻断的 claim id' },
        evidenceId: { type: 'string', description: '要阻断的 evidence id' },
        reason: { type: 'string', description: '原因（≤200 字）' },
      },
    },
    output: cogPrivacyBlockOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) return { ok: false, disabled: true, note: '认知层未启用' }
      return blockPrivacy(cog, {
        claimId: String(args?.claimId ?? ''),
        evidenceId: String(args?.evidenceId ?? ''),
        reason: String(args?.reason ?? ''),
      })
    },
  }
}

function cogPrivacyListTool(cfg) {
  return {
    name: 'cog_privacy_list',
    description: '认知层隐私阻断清单（只读）：被 block 的 claim / evidence 及原因、时间。默认关；关着时返回空。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: cogPrivacyListOut,
    execute: async () => {
      const cog = cfg
      if (!cog.enabled) return { total: 0, claims: [], evidence: [], note: '认知层未启用' }
      return readPrivacy(cog)
    },
  }
}

const cogShadowCompareOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['chars', 'budget', 'used', 'skipped', 'counts', 'explain'],
    properties: {
      chars: num,
      budget: num,
      note: str,
      counts: {
        type: 'object',
        additionalProperties: false,
        properties: { USE: num, VERIFY: num, IGNORE: num, CONFLICT: num },
      },
      used: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            claimId: str,
            text: str,
            decision: str,
            apply: { type: 'boolean' },
            apply_reason: str,
            mention: { type: 'boolean' },
            mention_reason: str,
            reasons: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      applied: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            claimId: str,
            text: str,
            decision: str,
            apply: { type: 'boolean' },
            apply_reason: str,
            mention: { type: 'boolean' },
            mention_reason: str,
            reasons: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      suppressed: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            claimId: str,
            text: str,
            reason: str,
            apply: { type: 'boolean' },
            apply_reason: str,
            mention: { type: 'boolean' },
            mention_reason: str,
          },
        },
      },
      mentioned: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            claimId: str,
            text: str,
            decision: str,
            apply: { type: 'boolean' },
            apply_reason: str,
            mention: { type: 'boolean' },
            mention_reason: str,
            reasons: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      understood: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            claimId: str,
            text: str,
            reason: str,
            apply: { type: 'boolean' },
            apply_reason: str,
            mention: { type: 'boolean' },
            mention_reason: str,
          },
        },
      },
      skipped: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { claimId: str, reason: str },
        },
      },
      explain: { type: 'array', items: { type: 'string' } },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: String(v?.note ? v.note + '\n' : '')
      + '影子对照：进 ' + String((v?.applied || v?.mentioned || v?.used || []).length)
      + ' 条 / 读了不用 ' + String((v?.suppressed || v?.understood || []).length)
      + ' 条 / 排除 ' + String((v?.skipped || []).length)
      + ' 条 / ' + String(v?.chars ?? 0) + ' 字（预算 ' + String(v?.budget ?? 0) + '）',
  }],
}

function cogShadowCompareTool(cfg) {
  return {
    name: 'cog_shadow_compare',
    description: '认知层影子对照（只读）：跑 decide + buildInjection，列出进正文的（为什么选）和被排除的'
      + '（为什么排除），一笔账都不写、不进上下文。默认关；关着时返回空并写「认知层未启用」。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: { type: 'string', description: '当前任务描述（截 120 字）' },
        budgetChars: { type: 'number', description: '字符预算，默认 decisionBudgetChars（600）' },
      },
    },
    output: cogShadowCompareOut,
    execute: async (args) => {
      const cog = cfg
      if (!cog.enabled) {
        return {
          chars: 0,
          budget: 0,
          used: [],
          skipped: [],
          counts: { USE: 0, VERIFY: 0, IGNORE: 0, CONFLICT: 0 },
          explain: [],
          note: '认知层未启用',
        }
      }
      const view = compareView(cog, { task: args?.task, budgetChars: args?.budgetChars })
      return { ...view, note: '影子对照（只读，没进上下文）' }
    },
  }
}

const cogConfigOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['enabled', 'injectionMode', 'storeDir', 'l0Root', 'captureKinds', 'budgetChars', 'decisionBudgetChars', 'source'],
    properties: {
      ok: { type: 'boolean' },
      enabled: { type: 'boolean' },
      injectionMode: str,
      storeDir: str,
      l0Root: str,
      captureKinds: { type: 'array', items: { type: 'string' } },
      budgetChars: num,
      decisionBudgetChars: num,
      source: str,
      configFile: str,
      appliesNow: { type: 'boolean' },
      saved: { type: 'array', items: { type: 'string' } },
      ignored: { type: 'array', items: { type: 'string' } },
      note: str,
      error: str,
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: '认知层配置（来源 ' + String(v?.source ?? '') + '）：enabled=' + String(v?.enabled)
      + ' ／ injectionMode=' + String(v?.injectionMode)
      + ' ／ storeDir=' + String(v?.storeDir)
      + (v?.note ? '\n' + String(v.note) : '')
      + (v?.error ? '\n错误：' + String(v.error) : ''),
  }],
}

function cogConfigTool(cfg, patchRaw) {
  const view = () => {
    const { cfg: eff, source, configFile } = effectiveConfig(patchRaw)
    return {
      enabled: eff.enabled,
      injectionMode: eff.injectionMode,
      storeDir: eff.storeDir,
      l0Root: eff.l0Root,
      captureKinds: eff.captureKinds,
      budgetChars: eff.budgetChars,
      decisionBudgetChars: eff.decisionBudgetChars,
      source,
      configFile,
    }
  }
  return {
    name: 'cog_config',
    description: '读 / 改认知层设置（写 ~/.dsh/cognition.json，优先于 patch 里的 config）。'
      + '不传 patch = 只读当前生效值；传了只写认识的键（enabled / injectionMode / storeDir / l0Root / '
      + 'captureKinds / budgetChars / decisionBudgetChars），非法值整次拒绝、文件不写。'
      + 'enabled 和 injectionMode 每轮重读，改完立刻生效；storeDir / l0Root 下一次工具调用生效、'
      + '已经打开的钩子要重启。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        patch: {
          type: 'object',
          additionalProperties: true,
          description: '要改的键值；不传 = 只读',
        },
      },
    },
    output: cogConfigOut,
    execute: async (args) => {
      const patch = args && args.patch !== undefined ? args.patch : undefined
      if (patch === undefined) return view()
      const saved = saveConfigPatch(patch)
      if (!saved.ok) {
        return { ...view(), ok: false, error: saved.error, note: '没写：' + saved.error }
      }
      const after = view()
      const keys = Object.keys(saved.updates || {})
      const notes = []
      if (keys.includes('enabled') || keys.includes('injectionMode')) notes.push('enabled / injectionMode 每轮重读，立刻生效')
      if (keys.includes('storeDir') || keys.includes('l0Root')) notes.push('storeDir / l0Root 下一次工具调用生效；已经打开的钩子要重启才能换目录')
      return {
        ...after,
        ok: true,
        source: 'file',
        appliesNow: true,
        saved: keys,
        ignored: saved.ignored || [],
        note: notes.join('；') || '已写入 ' + saved.path,
      }
    },
  }
}

const cogLedgerArchiveOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      dryRun: { type: 'boolean' },
      disabled: { type: 'boolean' },
      note: str,
      step: str,
      error: str,
      bytes: num,
      files: { type: 'array', items: { type: 'string' } },
      backups: { type: 'array', items: { type: 'string' } },
      moved: { type: 'object', additionalProperties: true },
      kept: { type: 'object', additionalProperties: true },
      sessions: { type: 'object', additionalProperties: true },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: v?.ok
      ? '已归档：' + JSON.stringify(v?.moved || {}) + '，原地留 ' + JSON.stringify(v?.kept || {})
      : String(v?.note || v?.error || '认知层未启用'),
  }],
}

const cogLedgerPurgeOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      dryRun: { type: 'boolean' },
      disabled: { type: 'boolean' },
      note: str,
      step: str,
      error: str,
      bytes: num,
      files: { type: 'array', items: { type: 'string' } },
      backups: { type: 'array', items: { type: 'string' } },
      delete: { type: 'object', additionalProperties: true },
      deleted: { type: 'object', additionalProperties: true },
      keep: { type: 'object', additionalProperties: true },
      kept: { type: 'object', additionalProperties: true },
    },
  },
  render: (_a, v) => [{
    type: 'text',
    text: v?.ok
      ? '已清理：' + JSON.stringify(v?.deleted || {}) + '，原地留 ' + JSON.stringify(v?.kept || {})
      : String(v?.note || v?.error || '认知层未启用'),
  }],
}

function cogLedgerArchiveTool(cfg) {
  return {
    name: 'cog_ledger_archive',
    description: '认知层账本按会话归档（injections / decisions / events / feedback）：不传 confirm 只出提案，'
      + '传「归档」才写。先备份、再 tmp+rename、回读核行数；archive/ 里按会话追加，可重复归档。'
      + '原地保留最近 keepRecent 行（decisions 是 keepRecent×10）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        confirm: { type: 'string', description: '必须正好是「归档」；留空 = 只预演' },
        keepRecent: { type: 'number', description: '每本账本原地保留多少行，默认 200（decisions ×10）' },
      },
    },
    output: cogLedgerArchiveOut,
    execute: async (args) => {
      if (!cfg.enabled) return { ok: false, disabled: true, note: '认知层未启用' }
      return archiveBySession(cfg, { confirm: String(args?.confirm ?? ''), keepRecent: args?.keepRecent })
    },
  }
}

function cogLedgerPurgeTool(cfg) {
  return {
    name: 'cog_ledger_purge',
    description: '认知层一次性清理脏账（只动 injections / decisions）：injections 里没有 turn 也没有 '
      + 'turn_decision_ids 的手调行、decisions 里没被任何 turn_decision_ids 引用且没有 session_id 的行。'
      + '不传 confirm 只出提案；传「清理」才写；删之前先追加进 archive/<账本>-manual-<日期>.jsonl。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        confirm: { type: 'string', description: '必须正好是「清理」；留空 = 只预演' },
      },
    },
    output: cogLedgerPurgeOut,
    execute: async (args) => {
      if (!cfg.enabled) return { ok: false, disabled: true, note: '认知层未启用' }
      return purgeOrphans(cfg, { confirm: String(args?.confirm ?? '') })
    },
  }
}

export function apply(ctx, config = {}) {
  // 活配置：每次读属性都重新合并「默认 < patch < 配置文件」，改完 json 不用重启
  const patchRaw = config && typeof config === 'object' && !Array.isArray(config) ? config : {}
  const cfg = liveConfig(patchRaw)

  ctx.inject(['tools'], (c) => {
    for (const tool of createTools(cfg, patchRaw)) c.tools.register(tool)
  })

  try {
    const log = loggerOf(ctx)
    const warn = (m) => {
      try { if (log && typeof log.warn === 'function') log.warn(m) } catch { /* 日志失败不影响宿主 */ }
    }
    ctx.on('session/event', (session, event) => {
      try {
        if (!cfg.enabled) return
        if (!event || event.type !== 'user/message') return
        const sid = String((session && session.header && session.header.id) || (session && session.id) || '')
        const got = buildUserEvidence(event, sid, cfg.captureKinds)
        if (!got.ok) return
        const res = appendEvidence(cfg, got.evidence)
        if (!res.added && res.error) warn('[dsh-cognition] 证据没写进去：' + res.error)
      } catch (e) {
        warn('[dsh-cognition] 抓用户原话失败：' + String(e && e.message ? e.message : e))
      }
    })
  } catch {
    /* 老宿主没有事件总线：钩子不挂，其他功能照常 */
  }

  // 每轮留痕 + 受控启用：
  //   shadow → 只写 injections / decisions（不进上下文）；live → 追加一段上下文；off → 直通。
  // 回退方式：injectionMode 改回 'off'（钩子直接 return next()，零成本）。
  try {
    const liveLog = loggerOf(ctx)
    const liveWarn = (m) => {
      try { if (liveLog && typeof liveLog.warn === 'function') liveLog.warn(m) } catch { /* 日志失败不影响宿主 */ }
    }
    // 钩子常驻注册：injectionMode 由处理函数每步重读，cog_config 改成 live 立刻生效
    ctx.on('agent/pre-step', createPreStepHandler(cfg, { warn: liveWarn }), { prepend: true })
  } catch (e) {
    try {
      const liveLog = loggerOf(ctx)
      if (liveLog && typeof liveLog.warn === 'function') {
        liveLog.warn('[dsh-cognition] agent/pre-step 挂不上，每轮留痕 / live 注入跳过：' + String(e && e.message ? e.message : e))
      }
    } catch { /* 连 warn 都失败就算了 */ }
  }

  // 只读 HTTP 接口（会话页「认知视图」用）：/api/cognition/{status,turns,claim}
  try {
    ctx.inject(['webServer'], (http) => {
      http.effect(() => http.webServer.register({
        kind: 'prefix',
        path: '/api/cognition',
        handler: (req, res) => handleCognitionApi(req, res, cfg, patchRaw),
      }), 'dsh-cognition: /api/cognition 路由')
    })
  } catch (e) {
    try {
      const apiLog = loggerOf(ctx)
      if (apiLog && typeof apiLog.warn === 'function') {
        apiLog.warn('[dsh-cognition] /api/cognition 路由没挂上：' + String(e && e.message ? e.message : e))
      }
    } catch { /* 连 warn 都失败就算了 */ }
  }

  // 启动时轻量检查：任一本账本超过上限就自动归档一次；失败只 warn，绝不影响宿主
  try {
    const autoLog = loggerOf(ctx)
    if (cfg.enabled === true) {
      const res = autoArchiveIfNeeded(cfg)
      if (res && res.ok === false && !res.skipped && autoLog && typeof autoLog.warn === 'function') {
        autoLog.warn('[dsh-cognition] 自动归档失败（' + String(res.step || '') + '）：' + String(res.error || ''))
      }
    }
  } catch (e) {
    try {
      const autoLog = loggerOf(ctx)
      if (autoLog && typeof autoLog.warn === 'function') {
        autoLog.warn('[dsh-cognition] 自动归档检查失败：' + String(e && e.message ? e.message : e))
      }
    } catch { /* 连 warn 都失败就算了 */ }
  }
}

function sendJson(res, code, body) {
  try {
    res.statusCode = code
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(body))
  } catch {
    /* 头发不出去了就算了，接口不能把宿主拖垮 */
  }
}

/** 三个只读接口：status / turns / claim?id= */
async function handleCognitionApi(req, res, cfg, patchRaw) {
  try {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '只读接口，只允许 GET' })
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
    const key = url.pathname.replace(/^\/api\/cognition\/?/, '').replace(/\/+$/, '')
    if (key === 'status') {
      const { cfg: eff, source, configFile } = effectiveConfig(patchRaw)
      return sendJson(res, 200, buildStatusView(eff, { source, configFile }))
    }
    if (key === 'turns') {
      const limit = Number(url.searchParams.get('limit'))
      return sendJson(res, 200, { turns: buildTurnsView(cfg, { limit }) })
    }
    if (key === 'claim') {
      const got = buildClaimDetail(cfg, url.searchParams.get('id') || '')
      return sendJson(res, got.ok ? 200 : 404, got)
    }
    if (key === 'icon') {
      // 页签图标：读插件自带的 assets/tab-icon.png（缺了就 404，界面退化成纯文字）
      const p = fileURLToPath(new URL('../assets/tab-icon.png', import.meta.url))
      if (!existsSync(p)) return sendJson(res, 404, { ok: false, error: 'no icon' })
      const buf = readFileSync(p)
      res.statusCode = 200
      res.setHeader('content-type', 'image/png')
      res.setHeader('cache-control', 'public, max-age=3600')
      res.end(buf)
      return undefined
    }
    return sendJson(res, 404, { ok: false, error: 'unknown ' + key })
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: String(e && e.message ? e.message : e) })
  }
}
