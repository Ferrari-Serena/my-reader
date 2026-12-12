/* 运营后台前端：同源请求 /api/admin/*，不接触任何 token。 */
(function () {
  'use strict'

  const $ = (id) => document.getElementById(id)
  const err = $('error')
  const refresh = $('refresh')

  function el(tag, cls, text) {
    const n = document.createElement(tag)
    if (cls) n.className = cls
    if (text !== undefined) n.textContent = text
    return n
  }

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild) }

  function fmtDay(day) {
    const s = String(day || '')
    return s.length === 10 ? s.slice(5) : s
  }

  function fmtTime(ms) {
    if (ms === null || ms === undefined) return '—'
    const d = new Date(Number(ms))
    if (Number.isNaN(d.getTime())) return '—'
    return d.toLocaleString('zh-CN', { hour12: false })
  }

  function bar(value, max) {
    const wrap = el('span', 'bar-wrap')
    const i = el('i', 'bar')
    const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0
    i.style.width = pct + '%'
    wrap.appendChild(i)
    return wrap
  }

  async function getJSON(path) {
    const r = await fetch(path, { credentials: 'same-origin', cache: 'no-store' })
    if (!r.ok) throw new Error(String(r.status))
    return r.json()
  }

  function renderRegistrations(data) {
    $('reg-total').textContent = '近 ' + data.days.length + ' 天 · 共 ' + data.total + ' 人'
    const body = $('reg-body')
    clear(body)
    const max = data.days.reduce((m, d) => Math.max(m, d.n), 0)
    const list = el('div', 'rows')
    for (const d of data.days) {
      const row = el('div', 'row')
      row.appendChild(el('span', 'day', fmtDay(d.day)))
      row.appendChild(bar(d.n, max))
      row.appendChild(el('b', 'num', String(d.n)))
      list.appendChild(row)
    }
    body.appendChild(list)
  }

  function renderFeedback(data) {
    const c = data.counts
    $('fb-counts').textContent =
      'new ' + c.new + ' · read ' + c.read + ' · closed ' + c.closed +
      ' · 未读 ' + c.unread + ' · 未首响 ' + c.awaiting_first_response
    const body = $('fb-body')
    clear(body)
    if (!data.items.length) {
      body.appendChild(el('p', 'empty', '没有未首响的反馈。'))
      return
    }
    const list = el('div', 'fb-list')
    for (const it of data.items) {
      const row = el('div', 'fb')
      const head = el('div', 'fb-head')
      head.appendChild(el('span', 'badge', it.category))
      head.appendChild(el('span', 'muted', '#' + it.id + ' · ' + it.status))
      head.appendChild(el('span', 'muted', fmtTime(it.created_at)))
      row.appendChild(head)
      row.appendChild(el('div', 'muted', '未首响；只显示状态与时间，不显示正文。'))
      list.appendChild(row)
    }
    body.appendChild(list)
  }

  function renderUsage(data) {
    const body = $('usage-body')
    clear(body)
    const table = el('table', 'usage')
    const thead = el('thead')
    const hr = el('tr')
    hr.appendChild(el('th', '', '日期'))
    for (const k of ['model_calls', 'rate_429', 'abstain', 'cache_hits']) hr.appendChild(el('th', '', k))
    thead.appendChild(hr)
    table.appendChild(thead)
    const tbody = el('tbody')
    for (const d of data.days) {
      const tr = el('tr')
      tr.appendChild(el('td', 'day', fmtDay(d.day)))
      for (const k of ['model_calls', 'rate_429', 'abstain', 'cache_hits']) {
        tr.appendChild(el('td', 'num', String(d[k] || 0)))
      }
      tbody.appendChild(tr)
    }
    table.appendChild(tbody)
    body.appendChild(table)
  }

  async function load() {
    refresh.disabled = true
    err.hidden = true
    try {
      const [reg, fb, usage] = await Promise.all([
        getJSON('/api/admin/registrations?days=14'),
        getJSON('/api/admin/feedback?limit=20'),
        getJSON('/api/admin/usage?days=14'),
      ])
      $('asof').textContent = 'as of ' + (reg.as_of || '—')
      renderRegistrations(reg)
      renderFeedback(fb)
      renderUsage(usage)
    } catch (e) {
      err.hidden = false
      err.textContent = '读不到后台数据（' + (e && e.message ? e.message : 'error') +
        '）。可能是 Access 未登录、Pages 代理未配置，或 Worker 未设置只读令牌。'
    } finally {
      refresh.disabled = false
    }
  }

  refresh.addEventListener('click', load)
  load()
})()
