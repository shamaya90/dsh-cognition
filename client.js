/**
 * dsh-cognition —— 浏览器半端：会话页顶部「认知视图」页签。
 * ============================================================================
 * ⭐ client bundle 不是 ESM，是自注册脚本：
 *     window.__ModuleLoader__.load({ id: '<包名>', factory: (require) => ({ inject, apply }) })
 *    id 必须等于 package.json 的 name。React 由宿主 require 提供，不打包。
 *
 * 这一页只读：顶部状态（开关 / injectionMode / 账本行数），主体一轮一张卡，
 * 展开后每条 claim 一个小框（色标 = 决策），再点小框看证据 / 关系 / 最近决策。
 * 任何写操作都没有按钮 —— 改设置走 cog_config。
 * ============================================================================
 */
window.__ModuleLoader__.load({
  id: 'dsh-cognition',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const API = '/api/cognition'

    const CSS = [
      '.cog-panel{height:100%;overflow:auto;padding:12px 14px;font-size:13px;color:var(--dsh-fg,inherit)}',
      '.cog-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px}',
      '.cog-title{font-weight:700;font-size:15px;display:flex;align-items:center;gap:6px}',
      '.cog-logo{width:18px;height:18px;display:block;flex:0 0 18px}',
      '.cog-pill{border:1px solid rgba(127,127,127,0.25);border-radius:999px;padding:1px 8px;font-size:12px;opacity:.85}',
      '.cog-note{font-size:12px;opacity:.6}',
      '.cog-empty{opacity:.65;font-size:13px;padding:18px 2px}',
      '.cog-card{border:1px solid rgba(127,127,127,0.25);border-radius:10px;padding:8px 10px;margin-bottom:8px}',
      '.cog-card-head{display:flex;gap:8px;align-items:baseline;cursor:pointer;flex-wrap:wrap}',
      '.cog-time{font-variant-numeric:tabular-nums;opacity:.6;font-size:12px}',
      '.cog-task{font-weight:600;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.cog-count{font-size:12px;opacity:.7;white-space:nowrap}',
      '.cog-claims{margin-top:8px;display:flex;flex-direction:column;gap:6px}',
      '.cog-claim{border:1px solid rgba(127,127,127,0.25);border-radius:10px;padding:8px 10px;cursor:pointer;display:flex;gap:8px}',
      '.cog-dot{width:6px;border-radius:3px;flex:0 0 6px;min-height:18px;background:var(--dsh-fg,#8a8a8a);opacity:.7}',
      '.cog-dot-use{background:var(--dsh-success,#3aa76d);opacity:1}',
      '.cog-dot-verify{background:var(--dsh-warning,#d9a441);opacity:1}',
      '.cog-dot-ignore{background:var(--dsh-fg,#8a8a8a);opacity:.35}',
      '.cog-dot-conflict{background:var(--dsh-danger,#d9534f);opacity:1}',
      '.cog-claim-text{line-height:1.4}',
      '.cog-why{font-size:12px;opacity:.7;margin-top:3px}',
      '.cog-detail{margin-top:6px;border-top:1px dashed rgba(127,127,127,0.25);padding-top:6px;font-size:12px;line-height:1.55}',
      '.cog-kv{opacity:.78;margin-top:2px}',
      '.cog-btn{border:1px solid rgba(127,127,127,0.25);border-radius:8px;background:transparent;color:inherit;font:inherit;padding:2px 9px;cursor:pointer}',
      '.cog-partial{color:var(--dsh-warning,#d9a441);font-size:11px;margin-left:2px}',
      '.cog-badge{font-size:11px;opacity:.5;border:1px solid rgba(127,127,127,0.25);border-radius:6px;padding:0 5px;margin-left:6px;white-space:nowrap}',
    ].join('\n')

    const jget = async (p) => {
      const res = await fetch(API + p, { credentials: 'same-origin' })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return res.json()
    }

    const clip = (s, n) => {
      const chars = Array.from(String(s == null ? '' : s))
      return chars.length > n ? chars.slice(0, n).join('') + '…' : chars.join('')
    }

    const timeText = (at) => {
      if (!at) return ''
      const d = new Date(at)
      if (Number.isNaN(d.getTime())) return String(at)
      return d.toLocaleString()
    }

    const sumLedgers = (ledgers) => {
      if (!ledgers || typeof ledgers !== 'object') return 0
      return Object.keys(ledgers).reduce((n, k) => n + (Number(ledgers[k]) || 0), 0)
    }

    const dotClass = (decision) => 'cog-dot cog-dot-' + String(decision || '').toLowerCase()

    function Detail(props) {
      const { detail } = props
      if (!detail) return h('div', { className: 'cog-detail' }, '读取中…')
      if (!detail.ok) return h('div', { className: 'cog-detail' }, '拿不到详情：' + String(detail.error || detail.reason || ''))
      const c = detail.claim || {}
      const ev = Array.isArray(detail.evidence) ? detail.evidence : []
      const rel = Array.isArray(detail.relations) ? detail.relations : []
      const dec = Array.isArray(detail.decisions) ? detail.decisions : []
      return h('div', { className: 'cog-detail' },
        h('div', { className: 'cog-kv' }, '状态 ' + String(c.status || '') + ' ／ 类型 ' + String(c.assertion_type || '') + ' ／ kind ' + String(c.kind || '')),
        h('div', { className: 'cog-kv' }, '证据 ' + ev.length + ' 条：' + (ev.length
          ? ev.map((e) => (e.missing ? e.evidence_id + '（缺失）' : (e.kind || '') + ' · ' + clip(e.preview, 40))).join('；')
          : '（没有）')),
        h('div', { className: 'cog-kv' }, '关系 ' + rel.length + ' 条：' + (rel.length
          ? rel.map((r) => r.type + ' ' + clip(r.from_claim_id, 8) + '→' + clip(r.to_claim_id, 8)).join('；')
          : '（没有）')),
        h('div', { className: 'cog-kv' }, '最近决策：' + (dec.length
          ? dec.map((x) => String(x.decided_at || '').slice(0, 19) + ' ' + x.decision + '（' + (x.reason_why || x.reason_code) + '）').join('；')
          : '（没有）')))
    }

    function Panel() {
      const [status, setStatus] = React.useState(null)
      const [turns, setTurns] = React.useState([])
      const [err, setErr] = React.useState('')
      const [openId, setOpenId] = React.useState('')
      const [claimId, setClaimId] = React.useState('')
      const [detail, setDetail] = React.useState(null)

      const load = React.useCallback(async () => {
        try {
          setErr('')
          const st = await jget('/status')
          setStatus(st)
          if (st && st.enabled) {
            const got = await jget('/turns?limit=20')
            setTurns(Array.isArray(got.turns) ? got.turns : [])
          } else {
            setTurns([])
          }
        } catch (e) {
          setErr(String(e && e.message ? e.message : e))
        }
      }, [])

      React.useEffect(() => { load() }, [load])

      const toggleClaim = async (id) => {
        if (claimId === id) {
          setClaimId('')
          setDetail(null)
          return
        }
        setClaimId(id)
        setDetail(null)
        try {
          setDetail(await jget('/claim?id=' + encodeURIComponent(id)))
        } catch (e) {
          setDetail({ ok: false, error: String(e && e.message ? e.message : e) })
        }
      }

      const claimBox = (c) => h('div', {
        className: 'cog-claim',
        key: 'c-' + c.claim_id,
        onClick: () => toggleClaim(c.claim_id),
      },
      h('div', { className: dotClass(c.decision) }),
      h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
        h('div', { className: 'cog-claim-text' }, c.text || '（正文拿不到）',
          c.apply === false
            ? h('span', { className: 'cog-badge', title: String(c.apply_reason || '') }, '已抑制')
            : (c.mention === false ? h('span', { className: 'cog-badge' }, '只读不说') : null)),
        h('div', { className: 'cog-why' }, c.reason_why || c.reason_code || '没有理由'),
        claimId === c.claim_id ? h(Detail, { detail }) : null))

      const turnCard = (t) => {
        const claims = Array.isArray(t.claims) ? t.claims : []
        const use = claims.filter((c) => c.decision === 'USE').length
        const excluded = claims.length - use
        const open = openId === t.injection_id
        return h('div', { className: 'cog-card', key: t.injection_id },
          h('div', {
            className: 'cog-card-head',
            onClick: () => setOpenId(open ? '' : t.injection_id),
          },
          h('span', { className: 'cog-time' }, timeText(t.at)),
          h('span', { className: 'cog-task' }, clip(t.task || '（无任务描述）', 40)),
          h('span', { className: 'cog-count' }, '用了 ' + use + ' / 排除 ' + excluded),
          t.partial ? h('span', { className: 'cog-partial' }, '部分缺失') : null),
          open ? h('div', { className: 'cog-claims' }, claims.length
            ? claims.map(claimBox)
            : h('div', { className: 'cog-why' }, '这一轮没有可展示的决策（关联不上）')) : null)
      }

      let body
      if (err) {
        body = h('div', { className: 'cog-empty' }, '接口读不到：' + err)
      } else if (!status) {
        body = h('div', { className: 'cog-empty' }, '读取中…')
      } else if (!status.enabled) {
        body = h('div', { className: 'cog-empty' }, '认知层未启用（cog_config 可开）')
      } else if (!turns.length) {
        body = h('div', { className: 'cog-empty' }, '还没有轮次记录 —— 影子模式也会记账，跑一轮就会出现在这里')
      } else {
        body = h('div', {}, turns.map(turnCard))
      }

      return h('div', { className: 'cog-panel' },
        h('div', { className: 'cog-head' },
          h('div', { className: 'cog-title' },
            h('img', { className: 'cog-logo', src: API + '/icon', alt: '', width: 18, height: 18 }),
            '认知视图'),
          status ? h('span', { className: 'cog-pill' }, status.enabled ? '已启用' : '未启用') : null,
          status ? h('span', { className: 'cog-pill' }, 'injectionMode: ' + status.injectionMode) : null,
          status ? h('span', { className: 'cog-pill' }, '账本 ' + sumLedgers(status.ledgers) + ' 行') : null,
          h('button', { className: 'cog-btn', onClick: load }, '刷新')),
        body)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'dsh-cognition')
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'dsh-cognition: 认知视图样式')

        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('conversation.view', () => slots.register(
          { name: 'conversation.view', id: 'cognition-view', order: 45, label: '认知视图' },
          () => h(Panel),
        ))
      },
    }
  },
})
