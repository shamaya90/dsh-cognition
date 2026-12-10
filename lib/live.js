/**
 * v0.4.0（Phase 7）认知层：受控启用（live）。
 *
 * 只有 enabled === true && injectionMode === 'live' 才会在 agent/pre-step 里
 * 把一段上下文追加到这一步；总字符 ≤ budgetChars（默认 600），只含 decision === 'USE'。
 *
 * 一键回退：把 injectionMode 改回 'off'，钩子直接 return next()，完全不注入。
 * 任何异常都不注入、只 warn —— 认知层坏了不能拖垮宿主。
 */

import { readClaims } from './claims.js'
import { decide } from './decisions.js'
import { appendInjection, injectionIdOf } from './injection.js'
import { recordTurn } from './turns.js'

/** live 注入的抬头；n = 这次实际放进去几条 */
export function liveHeader(n) {
  return '【认知层】以下 ' + n + ' 条来自长期认知（按当前任务筛选，非用户原话）：'
}

function clip(s, max) {
  const chars = Array.from(String(s ?? ''))
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('')
}

function msg(e) {
  return String(e && e.message ? e.message : e)
}

function textOfMessage(m) {
  if (!m || typeof m !== 'object') return ''
  if (typeof m.text === 'string') return m.text
  const c = m.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join(' ')
  }
  return ''
}

/** 本轮任务 = 最后一条用户消息前 120 字（payload.task 优先，测试用） */
function taskOf(payload, decision) {
  if (payload && typeof payload.task === 'string' && payload.task.trim()) return clip(payload.task, 120)
  const messages = decision && Array.isArray(decision.messages) ? decision.messages : []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || (m.role && m.role !== 'user')) continue
    const text = textOfMessage(m)
    if (text.trim()) return clip(text, 120)
  }
  return ''
}

function sessionIdOf(payload) {
  const header = payload && payload.agent && payload.agent.session && payload.agent.session.header
  if (header && header.id) return String(header.id)
  if (payload && payload.session_id) return String(payload.session_id)
  return ''
}

function turnOf(payload) {
  const header = payload && payload.agent && payload.agent.session && payload.agent.session.header
  if (header && Number.isFinite(Number(header.turn))) return Number(header.turn)
  if (payload && Number.isFinite(Number(payload.turn))) return Number(payload.turn)
  return 0
}

/**
 * 组装 live 注入文本（不写盘）。只收 USE；总字符（含抬头）不超预算。
 * @returns {{ok:boolean, text:string, chars:number, claimIds:string[], decisionIds:string[], budget:number, task:string, injectionId:string, reason?:string}}
 */
export function buildLiveInjection(cfg, input = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const rawBudget = Number(input.budgetChars)
  const budget = Number.isFinite(rawBudget) && rawBudget > 0
    ? Math.floor(rawBudget)
    : (Number(src.budgetChars) > 0 ? Math.floor(Number(src.budgetChars)) : 600)
  const task = clip(input.task, 120)

  const decided = decide(src, { task, budgetChars: budget })
  // v0.8.0：只有 apply && mention 都 true 才进正文；USE 但 apply:false 的只算「读了不用」
  const useRows = decided.rows.filter((row) => row.decision === 'USE' && row.apply === true && row.mention === true)
  const texts = new Map()
  for (const row of readClaims(src, { limit: 500 }).rows) texts.set(String(row.claim.claim_id), String(row.claim.text ?? ''))

  const lines = useRows.map((row) => ({
    claimId: String(row.claim_id),
    decisionId: String(row.decision_id ?? ''),
    line: '- [' + String(row.claim_id) + '] ' + String(texts.get(String(row.claim_id)) ?? ''),
  }))

  const decidedAt = String((decided.rows[0] && decided.rows[0].decided_at) || new Date().toISOString())
  let n = lines.length
  while (n > 0) {
    const picked = lines.slice(0, n)
    const text = liveHeader(n) + '\n' + picked.map((l) => l.line).join('\n')
    if (text.length <= budget) {
      const claimIds = picked.map((l) => l.claimId)
      return {
        ok: true,
        text,
        chars: text.length,
        claimIds,
        decisionIds: picked.map((l) => l.decisionId),
        suppressed: decided.rows
          .filter((row) => row.decision === 'USE' && row.apply !== true)
          .map((row) => String(row.claim_id)),
        budget,
        task,
        injectionId: injectionIdOf({ task, budgetChars: budget, claimIds, decidedAt }),
      }
    }
    n -= 1
  }
  return {
    ok: false,
    reason: 'empty',
    text: '',
    chars: 0,
    claimIds: [],
    decisionIds: [],
    budget,
    task,
    injectionId: '',
  }
}

/** 挂在 agent/pre-step 上的处理函数；opts.build 可注入，方便测试里 mock 抛错 */
export function createPreStepHandler(cfg, opts = {}) {
  const build = typeof opts.build === 'function' ? opts.build : buildLiveInjection
  const warn = typeof opts.warn === 'function' ? opts.warn : () => {}
  const src = cfg && typeof cfg === 'object' ? cfg : {}

  return async function cognitionPreStep(payload, next) {
    // 零成本回退：关着 / off 就直通，不跑决策也不写账本
    if (src.enabled !== true) return next()
    const mode = String(src.injectionMode ?? 'off')
    if (mode !== 'live' && mode !== 'shadow') return next()
    const decision = await next()
    try {
      if (!decision || decision.kind === 'reject') return decision
      if (payload && payload.signal && payload.signal.aborted) return decision

      const task = taskOf(payload, decision)
      const sessionId = sessionIdOf(payload)
      const turn = turnOf(payload)

      // 影子：只记账，一个字都不进上下文（改了也不影响宿主）
      if (mode === 'shadow') {
        recordTurn(src, { task, sessionId, turn })
        return decision
      }

      if (!Array.isArray(decision.messages)) return decision
      const live = build(src, { task, budgetChars: src.budgetChars })
      if (!live || !live.ok || !live.text) return decision

      const added = appendInjection(src, {
        injectionId: live.injectionId,
        mode: 'live',
        chars: live.chars,
        text: live.text,
        claimIds: live.claimIds,
        decisionIds: live.decisionIds,
        suppressed: live.suppressed,
        task: live.task,
        budgetChars: live.budget,
        session_id: sessionId,
        turn,
        at: new Date().toISOString(),
      })
      if (!added.added) {
        warn('[dsh-cognition] live 注入账本没写成：' + String(added.reason || added.error || ''))
        return decision
      }
      return {
        ...decision,
        messages: [
          ...decision.messages,
          {
            role: 'user',
            content: [{ type: 'text', text: live.text }],
            source: { kind: 'cognition', form: 'context', summary: '认知层注入（非用户原话）' },
          },
        ],
      }
    } catch (e) {
      warn('[dsh-cognition] live 注入失败，本轮不注入：' + msg(e))
      return decision
    }
  }
}
