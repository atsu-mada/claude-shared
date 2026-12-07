import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { FamilyUse, MemoryUse, PaceWeights, ProjectSession, ProjectSpend, RunningAgent, RunningWorkflow, ServiceSpend, Snapshot, Spend, UsageTotal, WeeklyEstimate, WeeklyLimit, WorkflowChip } from '../types'

const EMPTY_SPEND: Spend = { main: {}, sub: {}, subCount: 0 }

const EMPTY: Snapshot = {
  branch: '',
  dirtyCount: 0,
  mainModel: '',
  mainEffort: '',
  settings: [],
  workflows: [],
  running: [],
  agents: [],
  spend: EMPTY_SPEND,
  weekly: null,
  paceWeights: null,
  usdJpy: 0,
  rateDate: '',
  now: 0,
  memory: null,
}

const snapshot = atom({ plugin: 'work-status-band', key: 'snapshot' } as const, EMPTY)
const isOpen = atom({ plugin: 'work-status-band', key: 'isOpen' } as const, false)

// The band's first rows, a little lighter than the card in either theme.
const STRIP_COLOR = 'rgba(127, 127, 127, 0.14)'

// Mascot pictures in assets/mascots/<file>.jpg, drawn beside a running workflow in the details.
const MASCOT_FILES: Record<string, string> = {
  えいか: 'eika',
  えりん: 'erin',
  おとは: 'otoha',
  くるみ: 'kurumi',
  ふみな: 'fumina',
  つむぎ: 'tsumugi',
  ことり: 'kotori',
  こよみ: 'koyomi',
}
const mascotSvgs = new Map<string, string | null>()

async function mascotSvg($: EngineInterface, mascot: string): Promise<string | null> {
  const file = MASCOT_FILES[mascot]
  if (!file) return null
  if (mascotSvgs.has(mascot)) return mascotSvgs.get(mascot) ?? null
  let svg: string | null = null
  try {
    const { base64 } = await $.fs.read(`${$.plugin.root}/assets/mascots/${file}.jpg`, { as: 'bytes' })
    svg = mascotSvgSource(base64)
  } catch {
    svg = null
  }
  mascotSvgs.set(mascot, svg)
  return svg
}

export function mascotSvgSource(base64: string): string {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="56" height="56" viewBox="0 0 56 56">' +
    '<defs><clipPath id="r"><rect width="56" height="56" rx="9"/></clipPath></defs>' +
    `<image width="56" height="56" clip-path="url(#r)" preserveAspectRatio="xMidYMid slice" href="data:image/jpeg;base64,${base64}" xlink:href="data:image/jpeg;base64,${base64}"/>` +
    '</svg>'
  )
}

// Mascot colors from docs/workflow-evals.md, shown only while that workflow runs.
const MASCOT_COLORS: Record<string, string> = {
  えいか: '#BA7517',
  えりん: '#D4537E',
  おとは: '#1D9E75',
  くるみ: '#185FA5',
  ふみな: '#534AB7',
  つむぎ: '#A32D2D',
  こよみ: '#D85A30',
  ことり: '#2F8FCB',
}
const FALLBACK_COLOR = '#5F5E5A'

const SETTING_NAMES: Record<string, string> = {
  'Dynamic workflow size': 'size',
  'Ultracode keyword trigger': 'keyword',
}

// Highest tier first.
const MODEL_FAMILIES = ['Fable', 'Opus', 'Sonnet', 'Haiku'] as const

const ENDED_STATUSES = new Set(['completed', 'failed', 'killed'])
const MAX_RUN_MS = 3 * 60 * 60 * 1000
const PANE_ID = 'work-status'
const PANE_TITLE = 'Work status'
const COMMAND = 'work-status'

type Registry = { workflows?: Record<string, { mascot?: string; stable?: string; candidate?: string }> }

// `claude-opus-5-5[1m]` -> `Opus 5.5`; a bare alias -> `Opus`.
export function displayModel(model: string | undefined): string {
  if (!model) return ''
  const full = /(fable|opus|sonnet|haiku)-(\d+)(?:-(\d+))?/i.exec(model)
  const family = full?.[1] ?? /(fable|opus|sonnet|haiku)/i.exec(model)?.[1]
  if (!family) return model
  const name = family[0].toUpperCase() + family.slice(1).toLowerCase()
  if (!full) return name
  return full[3] ? `${name} ${full[2]}.${full[3]}` : `${name} ${full[2]}`
}

type Rates = { input: number; cache_write_5m: number; cache_write_1h: number; cache_read: number; output: number }
type PriceEntry = Rates | { tiers: (Rates & { max_prompt_tokens: number | null })[] }
type Pricing = { models?: Record<string, PriceEntry> }

export type RequestUsage = {
  input: number
  output: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
}

export type RequestUsd = { input: number; output: number; cacheRead: number; cacheWrite: number }

// API-equivalent USD for one request, split by item. Cache reads and cache writes are charged at
// their own rates, and a cache write at the 5-minute or the 1-hour rate as the request made it.
export function requestUsd(pricing: Pricing | undefined, model: string, usage: RequestUsage): RequestUsd {
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const key = Object.keys(pricing?.models ?? {}).find(id => model.startsWith(id))
  const entry = key ? pricing?.models?.[key] : undefined
  if (!entry) return zero
  let rates: Rates | undefined
  if ('tiers' in entry) {
    const prompt = usage.input + usage.cacheRead + usage.cacheWrite5m + usage.cacheWrite1h
    rates = entry.tiers.find(tier => tier.max_prompt_tokens === null || prompt <= tier.max_prompt_tokens)
  } else {
    rates = entry
  }
  if (!rates) return zero
  return {
    input: (usage.input * rates.input) / 1_000_000,
    output: (usage.output * rates.output) / 1_000_000,
    cacheRead: (usage.cacheRead * rates.cache_read) / 1_000_000,
    cacheWrite: (usage.cacheWrite5m * rates.cache_write_5m + usage.cacheWrite1h * rates.cache_write_1h) / 1_000_000,
  }
}

// One row per API request, as hooks/usage.py prints it.
export type UsageRow = [model: string, input: number, output: number, cacheRead: number, cacheWrite5m: number, cacheWrite1h: number]

// Totals by model family ('Opus', 'Sonnet', ...), each request priced on its own.
export function sumRows(pricing: Pricing | undefined, rows: readonly UsageRow[]): Record<string, UsageTotal> {
  const totals: Record<string, UsageTotal> = {}
  for (const [model, input, output, cacheRead, cacheWrite5m, cacheWrite1h] of rows) {
    const family = displayModel(model).split(' ')[0] || 'Other'
    const usd = requestUsd(pricing, model, { input, output, cacheRead, cacheWrite5m, cacheWrite1h })
    const t = (totals[family] ??= {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      usdInput: 0, usdOutput: 0, usdCacheRead: 0, usdCacheWrite: 0, usd: 0,
    })
    t.input += input
    t.output += output
    t.cacheRead += cacheRead
    t.cacheWrite += cacheWrite5m + cacheWrite1h
    t.usdInput += usd.input
    t.usdOutput += usd.output
    t.usdCacheRead += usd.cacheRead
    t.usdCacheWrite += usd.cacheWrite
    t.usd += usd.input + usd.output + usd.cacheRead + usd.cacheWrite
  }
  return totals
}

export function scopeUsd(scope: Record<string, UsageTotal>): number {
  return Object.values(scope).reduce((sum, t) => sum + t.usd, 0)
}

// '2 child sessions', '1 earlier session', '2 child sessions + 1 earlier session'.
export function linkedSessions(count: number, earlier = 0): string {
  const plural = (n: number, word: string) => `${n} ${word} session${n === 1 ? '' : 's'}`
  const children = Math.max(0, count - earlier)
  return [...(children ? [plural(children, 'child')] : []), ...(earlier ? [plural(earlier, 'earlier')] : [])].join(' + ')
}

export function money(s: Pick<Snapshot, 'usdJpy'>, usd: number): string {
  return s.usdJpy > 0 ? `¥${Math.round(usd * s.usdJpy).toLocaleString('ja-JP')}` : `$${usd.toFixed(2)}`
}

// The first row's total: '¥1,032（親 ¥918 · サブ ¥114）', or '' before anything is read.
export function spendSummary(s: Pick<Snapshot, 'spend' | 'usdJpy'>): string {
  const spend = s.spend ?? EMPTY_SPEND
  const main = scopeUsd(spend.main)
  const sub = scopeUsd(spend.sub)
  const child = spend.childCount ? scopeUsd(spend.child ?? {}) : 0
  if (main + sub + child === 0) return ''
  const parts = [`parent ${money(s, main)}`, `subagents ${money(s, sub)}`, ...(spend.childCount ? [`${spend.earlierCount ? 'linked' : 'children'} ${money(s, child)}`] : [])]
  return `${money(s, main + sub + child)} (${parts.join(' · ')})`
}

export function parseServices(raw: unknown): ServiceSpend[] {
  if (!Array.isArray(raw)) return []
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const rate = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null)
  return raw.flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const o = item as Record<string, unknown>
    if (typeof o.id !== 'string' || (o.kind !== 'api' && o.kind !== 'subscription')) return []
    return [{
      id: o.id,
      label: typeof o.label === 'string' && o.label ? o.label : o.id,
      kind: o.kind,
      unit: typeof o.unit === 'string' ? o.unit : undefined,
      amount: num(o.amount) ?? num(o.credits),
      jobs: num(o.jobs),
      yen: num(o.yen),
      unpriced: num(o.unpriced) ?? num(o.unpricedCredits),
      usd: num(o.usd),
      rates: Array.isArray(o.rates) ? o.rates.filter((r): r is number => typeof r === 'number' && r > 0) : undefined,
      yenPerUsd: Array.isArray(o.yenPerUsd) ? o.yenPerUsd.filter((r): r is number => typeof r === 'number' && r > 0) : undefined,
      sources: Array.isArray(o.sources) ? o.sources.filter((r): r is string => typeof r === 'string') : undefined,
      genre: typeof o.genre === 'string' ? o.genre : undefined,
      billing: o.billing === 'sub' || o.billing === 'api' || o.billing === 'flat' ? o.billing : undefined,
      countedBy: typeof o.countedBy === 'string' ? o.countedBy : undefined,
      rateNow: rate(o.rateNow),
      rateNote: typeof o.rateNote === 'string' && o.rateNote ? o.rateNote : undefined,
      units: num(o.units),
      yenPerUnit: rate(o.yenPerUnit),
      group: typeof o.group === 'string' && o.group ? o.group : undefined,
    } satisfies ServiceSpend]
  })
}

// The project block of hooks/usage.py's output, or null when there is none.
export function parseProject(raw: unknown): ProjectSpend | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  if (typeof o.name !== 'string' || !o.name || !Array.isArray(o.sessions)) return null
  const sessions = o.sessions.flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const r = item as Record<string, unknown>
    return [{
      ...(typeof r.id === 'string' ? { id: r.id } : {}),
      ...(typeof r.top === 'string' ? { top: r.top } : {}),
      ...(typeof r.parent === 'string' && r.parent ? { parent: r.parent } : {}),
      title: typeof r.title === 'string' ? r.title : '',
      relation: typeof r.relation === 'string' ? r.relation : '',
      isSelf: r.isSelf === true,
      claudeUsd: num(r.claudeUsd),
      genYen: num(r.genYen),
      genPartial: r.genPartial === true,
    }]
  })
  if (sessions.length < 2) return null
  return { name: o.name, count: num(o.count) || sessions.length, claudeUsd: num(o.claudeUsd), services: parseServices(o.services), sessions }
}

// A service's cost in yen and whether some of it has no rate yet. A generation service's jobs
// were priced by hooks/usage.py, each with the rate in force at its time (`yen`); jobs without a
// rate are left in their own unit (`unpriced`), or as a price in USD (`usd`: an API price, or an
// amount the assistant quoted).
export function serviceCost(s: Pick<Snapshot, 'usdJpy'>, svc: ServiceSpend): { yen: number | null; isPartial: boolean } {
  if (svc.kind === 'subscription') {
    return svc.yenPerUnit && svc.units !== undefined ? { yen: svc.units * svc.yenPerUnit, isPartial: false } : { yen: null, isPartial: true }
  }
  const usd = svc.usd ?? 0
  const usdYen = usd > 0 && s.usdJpy > 0 ? usd * s.usdJpy : 0
  const hasPriced = (svc.yen ?? 0) > 0 || usdYen > 0
  const isPartial = (svc.unpriced ?? 0) > 0 || (usd > 0 && s.usdJpy <= 0)
  return { yen: hasPriced || !isPartial ? (svc.yen ?? 0) + usdYen : null, isPartial }
}

export function serviceYen(s: Pick<Snapshot, 'usdJpy'>, svc: ServiceSpend): number | null {
  return serviceCost(s, svc).yen
}

function yen(n: number): string {
  return `¥${Math.round(n).toLocaleString('ja-JP')}`
}

// '37,220cr', '1,484k tok', '1,040 Tapies', '12.5 GPU分'.
export function quantity(n: number, unit = ''): string {
  const big = unit === 'tok' && n >= 10_000
  const value = big ? `${Math.round(n / 1000).toLocaleString('en-US')}k` : n >= 100 ? Math.round(n).toLocaleString('en-US') : `${Math.round(n * 10) / 10}`
  const sep = unit === 'cr' || unit === '' ? '' : ' '
  return `${value}${sep}${big ? 'tok' : unit}`
}

function isEstimated(svc: ServiceSpend): boolean {
  return (svc.sources ?? []).includes('chat')
}

// 'Magnific ¥980', 'Magnific ¥980＋1,200cr' (some jobs without a rate), 'Magnific 2,075cr'
// (none priced), 'PixVerse 約¥320' (estimated from the conversation), 'Codex画像 4枚 ¥320'.
export function serviceText(s: Pick<Snapshot, 'usdJpy'>, svc: ServiceSpend): string {
  const { yen: amount } = serviceCost(s, svc)
  if (svc.kind === 'subscription') {
    const count = `${svc.units ?? 0}${svc.unit ?? ' uses'}`
    return `${svc.label} ${count}${amount !== null ? ` ${yen(amount)}` : ''}`
  }
  const unpriced = svc.unpriced ?? 0
  const unpricedUsd = s.usdJpy <= 0 && (svc.usd ?? 0) > 0 ? `$${(svc.usd ?? 0).toFixed(2)}` : ''
  const rest = [unpriced > 0 ? quantity(unpriced, svc.unit) : '', unpricedUsd].filter(Boolean)
  const mark = isEstimated(svc) ? '~' : ''
  if (amount === null) return `${svc.label} ${mark}${rest.join('＋') || quantity(svc.amount ?? 0, svc.unit)}`
  return `${svc.label} ${mark}${[yen(amount), ...rest].join('＋')}`
}

// The third line's items: 'Claude ¥4,094', '生成AI ¥1,260', 'サブスク目安 ¥320'. Claude's split
// into the parent, subagents, and child sessions is in the details only.
// A group with some use not priced ends in '〜' (more than shown); a group with nothing priced
// reads '単価未確認'. The details break each group down.
// In a project of two or more sessions the items are the project's totals, led by its name, and
// end with the session count: '作品A Claude ¥41,800', 'Gen AI ¥54,600', '13 sessions'.
export function costItems(s: Pick<Snapshot, 'spend' | 'usdJpy' | 'services'> & Partial<Pick<Snapshot, 'project'>>): string[] {
  const items: string[] = []
  const spend = s.spend ?? EMPTY_SPEND
  const project = s.project ?? null
  const claude = project ? money(s, project.claudeUsd) : spendSummary(s).replace(/ \(.*\)$/, '')
  if (claude) items.push(`${project ? `${project.name} ` : ''}Claude ${claude}`)
  const services = project ? project.services : (s.services ?? [])
  const group = (title: string, list: ServiceSpend[], isAlwaysShown = false) => {
    if (list.length === 0) {
      if (isAlwaysShown) items.push(`${title} ${yen(0)}`)
      return
    }
    const costs = list.map(svc => serviceCost(s, svc))
    const known = costs.map(c => c.yen).filter((n): n is number => n !== null)
    const sum = known.reduce((a, b) => a + b, 0)
    const partial = costs.some(c => c.isPartial)
    items.push(known.length > 0 ? `${title} ${yen(sum)}${partial ? '+' : ''}` : `${title} rate unknown`)
  }
  group('Gen AI', services.filter(svc => svc.kind === 'api'), true)
  group('Subscriptions (est.)', services.filter(svc => svc.kind === 'subscription'))
  if (project) items.push(`${project.count} sessions`)
  return items
}

// '¥0.45/cr', '¥0.979/ktok', '¥30.8/run'.
function perUnit(rate: number, unit = ''): string {
  if (unit === 'tok') return `¥${Math.round(rate * 1_000_000) / 1000}/ktok`
  const value = rate >= 1 ? Math.round(rate * 100) / 100 : rate >= 0.01 ? Math.round(rate * 1000) / 1000 : Math.round(rate * 100_000) / 100_000
  const name = unit === 'runs' ? 'run' : unit === 'images' ? 'image' : unit === 'USD' ? '$' : unit
  return `¥${value}/${name}`
}

function rateText(s: Pick<Snapshot, 'usdJpy'>, svc: ServiceSpend): string {
  if (svc.kind === 'subscription') return svc.yenPerUnit ? `¥${svc.yenPerUnit}/${svc.unit ?? 'use'}` : 'not set'
  if (svc.rateNote) return svc.rateNote
  const rates = svc.rates ?? []
  if (rates.length === 1) return perUnit(rates[0] ?? 0, svc.unit)
  if (rates.length > 1) return 'by date'
  const perUsd = svc.yenPerUsd ?? []
  if (perUsd.length === 1) return `$1=¥${Math.round((perUsd[0] ?? 0) * 10) / 10}`
  if (perUsd.length > 1) return 'by date'
  if ((svc.usd ?? 0) > 0) return (svc.amount ?? 0) > 0 ? 'API price' : `$${(svc.usd ?? 0).toFixed(2)}`
  if (svc.rateNow) return perUnit(svc.rateNow, svc.unit)
  return 'unknown'
}

export type ServiceRow = { cells: string[]; kind: 'header' | 'group' | 'service' | 'idle' | 'total' }

// The generation genres in the band's order; services come from config/work-status/services.json
// in its order (video: API services first, then subscriptions).
const GENRES: [string, string][] = [
  ['agent', 'AI agents'],
  ['image', 'Image'],
  ['audio', 'Audio'],
  ['video', 'Video'],
  ['other', 'Other'],
]
const BILLING_NAMES: Record<string, string> = { sub: 'Sub', api: 'API', flat: 'Flat' }

function usedText(svc: ServiceSpend): string {
  const n = svc.amount ?? 0
  if (svc.unit === 'runs') return `${n} run${n === 1 ? '' : 's'}`
  if (svc.unit === 'images') return `${n} image${n === 1 ? '' : 's'}`
  if (svc.unit === 'USD') return `$${Math.round(n * 100) / 100}`
  return quantity(n, svc.unit)
}

// The details' generation table: a row per genre with its subtotal, then its services (used or
// not) with billing, use, rate, cost, and how the use is found; the total last.
// In a project the table is the project's total. A genre's services that share a "group"
// (Seedance) come first under their own subtotal row, in the catalog's order (Sunra first).
export function serviceTable(s: Pick<Snapshot, 'usdJpy' | 'services' | 'serviceFamily'> & Partial<Pick<Snapshot, 'serviceEarlier' | 'project'>>): ServiceRow[] {
  const project = s.project ?? null
  const services = project ? project.services : (s.services ?? [])
  const head = ['', 'Billing', 'Used', 'Rate', 'Cost', 'Counted by']
  const first = project ? `${project.name} total (${project.count} sessions)` : s.serviceFamily ? `incl. ${linkedSessions(s.serviceFamily, s.serviceEarlier)}` : ''
  const rows: ServiceRow[] = [{ cells: first ? [first, ...head.slice(1)] : head, kind: 'header' }]
  const generation = services.filter(svc => svc.kind === 'api')
  const all = generation.map(svc => serviceCost(s, svc))
  for (const [genre, title] of GENRES) {
    const inGenre = generation.filter(svc => (svc.genre ?? 'other') === genre)
    if (inGenre.length === 0) continue
    const groups = [...new Set(inGenre.map(svc => svc.group).filter((g): g is string => !!g))]
    const list = [...groups.flatMap(g => inGenre.filter(svc => svc.group === g)), ...inGenre.filter(svc => !svc.group)]
    const subtotal = (items: ServiceSpend[]) => {
      const costs = items.map(svc => serviceCost(s, svc))
      return `${yen(costs.reduce((n, c) => n + (c.yen ?? 0), 0))}${costs.some(c => c.isPartial) ? '+' : ''}`
    }
    rows.push({ cells: [title, '', '', '', subtotal(list), ''], kind: 'group' })
    let open = ''
    for (const svc of list) {
      if (svc.group && svc.group !== open) {
        open = svc.group
        rows.push({ cells: [`　${svc.group}`, '', '', '', subtotal(list.filter(x => x.group === open)), ''], kind: 'group' })
      }
      const cost = serviceCost(s, svc)
      const used = (svc.jobs ?? 0) > 0
      const shown = cost.yen !== null ? `${isEstimated(svc) ? '~' : ''}${yen(cost.yen)}${cost.isPartial ? '+' : ''}` : '—'
      const method = `${svc.countedBy || (svc.sources ?? []).join(', ') || '—'}${isEstimated(svc) ? ' (est.)' : ''}`
      rows.push({
        cells: [`${svc.group ? '　　' : '　'}${svc.label}`, BILLING_NAMES[svc.billing ?? 'api'] ?? 'API', used ? usedText(svc) : '—', rateText(s, svc), used ? shown : '—', method],
        kind: used ? 'service' : 'idle',
      })
    }
  }
  const subs = services.filter(svc => svc.kind === 'subscription')
  if (subs.length > 0) {
    const costs = subs.map(svc => serviceCost(s, svc))
    rows.push({ cells: ['Subscriptions (est.)', '', '', '', yen(costs.reduce((n, c) => n + (c.yen ?? 0), 0)), ''], kind: 'group' })
    subs.forEach((svc, i) => {
      const cost = costs[i]?.yen ?? null
      rows.push({
        cells: [`　${svc.label}`, 'Sub', `${svc.units ?? 0}${svc.unit ?? ' uses'}`, rateText(s, svc), cost !== null ? yen(cost) : '—', 'rate table (est.)'],
        kind: 'service',
      })
    })
  }
  const total = all.reduce((n, c) => n + (c.yen ?? 0), 0)
  rows.push({ cells: ['Gen AI total', '', '', '', `${yen(total)}${all.some(c => c.isPartial) ? '+' : ''}`, ''], kind: 'total' })
  return rows
}

// How each billing is turned into yen, drawn under the generation table.
export const BILLING_LEGEND = 'Sub: credits used × plan price per credit · API: use × API price · Flat: monthly fee ÷ runs that month'

// Column widths in terminal cells for the generation table.
const SERVICE_COLUMNS = [22, 5, 12, 12, 9, 30]

// The details' project table. Folded, a row per top-level session (the first one and each
// hand-off) with its child and grandchild sessions added in, and how many it holds; open, every
// session, each top-level one followed by its own descendants (indented) with its own figures.
// This session (or the top-level session that holds it) is marked ▶.
export function projectGroups(sessions: readonly ProjectSession[]): { top: ProjectSession; members: ProjectSession[] }[] {
  const ids = new Set(sessions.map(r => r.id).filter(Boolean))
  const groups: { top: ProjectSession; members: ProjectSession[] }[] = []
  const byTop = new Map<string, { top: ProjectSession; members: ProjectSession[] }>()
  for (const row of sessions) {
    const top = row.top && row.top !== row.id && ids.has(row.top) ? row.top : undefined
    if (!top) {
      const group = { top: row, members: [] as ProjectSession[] }
      groups.push(group)
      if (row.id) byTop.set(row.id, group)
      continue
    }
    const group = byTop.get(top)
    if (group) group.members.push(row)
    else {
      const own = { top: row, members: [] as ProjectSession[] }
      groups.push(own)
    }
  }
  return groups
}

export function projectTable(s: Pick<Snapshot, 'usdJpy'> & Partial<Pick<Snapshot, 'project'>>, isOpen = false): ServiceRow[] {
  const project = s.project
  if (!project) return []
  const total = (usd: number, gen: number) => (s.usdJpy > 0 ? yen(usd * s.usdJpy + gen) : `${money(s, usd)} + ${yen(gen)}`)
  const rows: ServiceRow[] = [{ cells: ['Session', 'Link', 'Claude', 'Gen AI', 'Total'], kind: 'header' }]
  const line = (rows: readonly ProjectSession[], title: string, relation: string, isSelf: boolean): ServiceRow => {
    const usd = rows.reduce((n, r) => n + r.claudeUsd, 0)
    const gen = rows.reduce((n, r) => n + r.genYen, 0)
    const plus = rows.some(r => r.genPartial) ? '+' : ''
    return { cells: [title, relation, money(s, usd), `${yen(gen)}${plus}`, `${total(usd, gen)}${plus}`], kind: isSelf ? 'group' : 'service' }
  }
  for (const { top, members } of projectGroups(project.sessions)) {
    const all = [top, ...members]
    const isSelf = all.some(r => r.isSelf)
    if (!isOpen) {
      const more = members.length > 0 ? ` +${members.length}` : ''
      rows.push(line(all, `${isSelf ? '▶ ' : ''}${clip(top.title || '(untitled)', 40)}`, `${top.relation}${more}`, isSelf))
      continue
    }
    rows.push(line([top], `${top.isSelf ? '▶ ' : ''}${clip(top.title || '(untitled)', 40)}`, top.relation, top.isSelf))
    for (const row of members) rows.push(line([row], `　${row.isSelf ? '▶ ' : '└ '}${clip(row.title || '(untitled)', 38)}`, row.relation, row.isSelf))
  }
  rows.push({ ...line(project.sessions, 'Project total', '', false), kind: 'total' })
  return rows
}

const PROJECT_COLUMNS = [42, 6, 10, 10, 10]

export function projectLines(s: Pick<Snapshot, 'usdJpy'> & Partial<Pick<Snapshot, 'project'>>, isOpen = false): string[] {
  return projectTable(s, isOpen)
    .slice(1)
    .map(row => `${row.cells[0]}${row.cells[1] ? `（${row.cells[1]}）` : ''}　Claude ${row.cells[2]} · Gen AI ${row.cells[3]} · ${row.cells[4]}`)
}

// The same table as plain lines, for narrow surfaces and the status text (services in use only).
export function serviceLines(s: Pick<Snapshot, 'usdJpy' | 'services' | 'serviceFamily'> & Partial<Pick<Snapshot, 'serviceEarlier' | 'project'>>): SpendLine[] {
  const rows = serviceTable(s)
  const note = rows[0]?.cells[0] ? [{ text: `Gen AI (${rows[0].cells[0]})`, dim: true }] : []
  return [
    ...note,
    ...rows
      .slice(1)
      .filter(row => row.kind !== 'idle')
      .map(row => ({
        text: row.kind === 'service' ? `${row.cells[0]}　${row.cells.slice(1).filter(c => c && c !== '—').join(' · ')}` : `${row.cells[0]}　${row.cells[4]}`,
        dim: false,
      })),
  ]
}

export type SpendLine = { text: string; dim: boolean }

// The usage rows of the details: the parent's and the subagents' four model families each, every
// item's tokens with its price, then the total of each item.
export function spendLines(s: Pick<Snapshot, 'spend' | 'usdJpy' | 'rateDate'>): SpendLine[] {
  const spend = s.spend ?? EMPTY_SPEND
  const m = (usd: number) => money(s, usd)
  const rate = s.usdJpy > 0 ? `, $1 = ¥${s.usdJpy.toFixed(2)} on ${s.rateDate}` : ', in USD (no exchange rate yet)'
  const whose = spend.childCount ? `This session + ${linkedSessions(spend.childCount, spend.earlierCount)}` : 'This session'
  const lines: SpendLine[] = [{ text: `${whose} (API price${rate})`, dim: true }]
  const scope = (title: string, totals: Record<string, UsageTotal>) => {
    lines.push({ text: `　${title}`, dim: false })
    const families = [...MODEL_FAMILIES, ...Object.keys(totals).filter(f => !(MODEL_FAMILIES as readonly string[]).includes(f))]
    for (const family of families) {
      const t = totals[family]
      const name = family.padEnd(6)
      lines.push(
        t
          ? {
              text: `　　${name}　in ${tokens(t.input)} ${m(t.usdInput)} · out ${tokens(t.output)} ${m(t.usdOutput)} · cache read ${tokens(t.cacheRead)} ${m(t.usdCacheRead)} · write ${tokens(t.cacheWrite)} ${m(t.usdCacheWrite)}　${m(t.usd)}`,
              dim: false,
            }
          : { text: `　　${name}　—`, dim: true },
      )
    }
  }
  scope('Parent', spend.main)
  scope(`Subagents (${spend.subCount})`, spend.sub)
  if (spend.childCount) scope(spend.earlierCount ? `Linked sessions (${linkedSessions(spend.childCount, spend.earlierCount)})` : `Child sessions (${spend.childCount})`, spend.child ?? {})
  const all = [...Object.values(spend.main), ...Object.values(spend.sub), ...Object.values(spend.childCount ? spend.child ?? {} : {})]
  const sum = (pick: (t: UsageTotal) => number) => all.reduce((n, t) => n + pick(t), 0)
  lines.push({
    text: `　Claude total　in ${m(sum(t => t.usdInput))} · out ${m(sum(t => t.usdOutput))} · cache read ${m(sum(t => t.usdCacheRead))} · write ${m(sum(t => t.usdCacheWrite))}　${m(sum(t => t.usd))}`,
    dim: false,
  })
  return lines
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
// Below this expected share (in percent) the ratio swings too far to mean anything.
const PACE_MIN_EXPECTED = 3
// Japan; used only to print the reset time before the weights file gives the offset.
const DEFAULT_UTC_OFFSET_MINUTES = 540

// The share (0 to 1) of a week's usage the weights expect between the window's start and `nowMs`.
// `weights` has 168 entries, Monday 0:00 first, in the local time `utcOffsetMinutes` gives.
export function expectedShare(weights: readonly number[], utcOffsetMinutes: number, resetsAtMs: number, nowMs: number): number {
  const start = resetsAtMs - WEEK_MS
  const end = Math.min(Math.max(nowMs, start), resetsAtMs)
  let share = 0
  let t = start
  while (t < end) {
    const local = new Date(t + utcOffsetMinutes * 60_000)
    const slot = ((local.getUTCDay() + 6) % 7) * 24 + local.getUTCHours()
    const intoHour = local.getUTCMinutes() * 60_000 + local.getUTCSeconds() * 1000 + local.getUTCMilliseconds()
    const stop = Math.min(t - intoHour + HOUR_MS, end)
    share += ((weights[slot] ?? 0) * (stop - t)) / HOUR_MS
    t = stop
  }
  return share
}

export type Pace = {
  percentUsed: number
  // What the weights expect by now, and plain elapsed time, both in percent of the week.
  expected: number
  linear: number
  // Rounded percent over (+) or under (-) the expected share; null while too early to judge.
  ratio: number | null
  // Hours ahead (+) of or behind (-) the usual pace: when the usual pace reaches this usage, less
  // now. Null while too early to judge.
  hoursAhead: number | null
  // The usual pace does not reach this usage before the reset; hoursAhead counts to the reset.
  isAheadCapped: boolean
  resetsAtMs: number
  // Hours left until the reset (0 once it has passed).
  hoursToReset: number
  isWeighted: boolean
  // The whole percent reported, and whether percentUsed is the estimate to one decimal.
  reported: number
  isEstimated: boolean
}

// The estimate when it refines the reading at hand (same window, same whole percent).
export function estimateFor(weekly: WeeklyLimit | null, estimate: WeeklyEstimate | null | undefined): number | null {
  if (!weekly || !estimate) return null
  if (Date.parse(estimate.resetsAt) !== Date.parse(weekly.resetsAt)) return null
  if (estimate.reported !== weekly.percentUsed) return null
  return estimate.estimate
}

// When (ms) a pace that follows `share` (the expected share, 0 to 1, by a time) reaches `target`,
// inside [startMs, endMs], to the minute; endMs when it does not get there.
export function timeAtShare(share: (t: number) => number, target: number, startMs: number, endMs: number): number {
  if (share(endMs) < target) return endMs
  let lo = startMs
  let hi = endMs
  while (hi - lo > 60_000) {
    const mid = (lo + hi) / 2
    if (share(mid) < target) lo = mid
    else hi = mid
  }
  return hi
}

export function paceOf(s: Pick<Snapshot, 'weekly' | 'paceWeights' | 'now'> & { weeklyEstimate?: WeeklyEstimate | null }): Pace | null {
  if (!s.weekly) return null
  const estimated = estimateFor(s.weekly, s.weeklyEstimate)
  const weekly = estimated === null ? s.weekly : { ...s.weekly, percentUsed: estimated }
  const resetsAtMs = Date.parse(s.weekly.resetsAt)
  if (Number.isNaN(resetsAtMs)) return null
  const linear = Math.min(Math.max((s.now - (resetsAtMs - WEEK_MS)) / WEEK_MS, 0), 1) * 100
  const w = s.paceWeights
  const isWeighted = !!w && w.weights.length === 168
  const expected = isWeighted ? expectedShare(w.weights, w.utcOffsetMinutes, resetsAtMs, s.now) * 100 : linear
  const ratio = expected < PACE_MIN_EXPECTED ? null : Math.round((weekly.percentUsed / expected - 1) * 100)
  const startMs = resetsAtMs - WEEK_MS
  const share = (t: number) =>
    w && isWeighted ? expectedShare(w.weights, w.utcOffsetMinutes, resetsAtMs, t) : Math.min(Math.max((t - startMs) / WEEK_MS, 0), 1)
  const target = weekly.percentUsed / 100
  const reached = ratio === null ? null : timeAtShare(share, target, startMs, resetsAtMs)
  const hoursAhead = reached === null ? null : (reached - Math.min(Math.max(s.now, startMs), resetsAtMs)) / HOUR_MS
  const isAheadCapped = reached !== null && share(resetsAtMs) < target
  return { percentUsed: weekly.percentUsed, expected, linear, ratio, hoursAhead, isAheadCapped, resetsAtMs, hoursToReset: Math.max(resetsAtMs - s.now, 0) / HOUR_MS, isWeighted, reported: s.weekly.percentUsed, isEstimated: estimated !== null }
}

// '23%' as reported, or '≈23.8%' when estimated.
export function weeklyUsedText(p: Pace): string {
  return p.isEstimated ? `≈${p.percentUsed.toFixed(1)}%` : `${Math.round(p.percentUsed)}%`
}

// '9h ahead', '2.5h behind', '≥30h ahead' (the usual pace does not get there before the reset),
// 'on time' (within a few minutes); null while too early. Under 10 hours, or with digits 1, one
// decimal.
export function hoursText(p: Pace): string | null {
  if (p.hoursAhead === null) return null
  const hours = Math.abs(p.hoursAhead)
  if (hours < 0.05) return '±0.0h'
  return `${p.hoursAhead > 0 ? '⏩' : '⏪'}${p.isAheadCapped ? '≥' : ''}${hours.toFixed(1)}h`
}

// The usage less the usual pace, in percent of the week, one decimal: '+5.7%' (more than usual),
// '−3.2%' (less), '±0.0%'. Null while too early.
export function diffText(p: Pace): string | null {
  const points = marginPoints(p)
  if (points === null) return null
  const diff = -points
  if (Math.abs(diff) < 0.05) return '±0.0%'
  return `${diff > 0 ? '+' : '−'}${Math.abs(diff).toFixed(1)}%`
}

// '▲12%' (over, red), '▼5%' or '±0%' (under or on pace, green), 'ペース判定前' (too early, dim).
export function paceMark(p: Pace): { text: string; color?: WeeklyColor } {
  if (p.ratio === null) return { text: 'too early' }
  const color = weeklyColor(p) ?? WEEKLY_COLORS.green
  if (p.ratio > 0) return { text: `▲${p.ratio}%`, color }
  return { text: p.ratio < 0 ? `▼${-p.ratio}%` : '±0%', color }
}

// The margin: how much more (+) or less (-) is left than the usual pace leaves by now, in percent
// of the whole week (the remaining share minus the expected remaining share). Null while too early
// to judge (the pace ratio is).
export function marginPoints(p: Pace): number | null {
  if (p.ratio === null) return null
  return p.expected - p.percentUsed
}

export function marginOf(p: Pace): number | null {
  const points = marginPoints(p)
  return points === null ? null : Math.round(points)
}

// The band's weekly item: what this week used against what the usual pace has used by now.
// '30% used ▲5%' (more than usual, red), '20% used ▼5%' (less, green), '25% used ±0%', or
// '1% used too early' (dim).
export function usedMark(p: Pace): { text: string; color?: WeeklyColor } {
  const used = `${weeklyUsedText(p)} used`
  const diff = diffText(p)
  if (diff === null) return { text: `${used} too early` }
  const hours = hoursText(p)
  const text = `${used} · pace ${p.expected.toFixed(1)}% · ${diff}${hours ? ` · ${hours}` : ''}`
  return { text, color: weeklyColor(p) ?? WEEKLY_COLORS.green }
}

// The weekly limit's colours, the one definition every view uses (the band's summary line, the
// details' framed table and rows, the pace mark): change a colour here and all of them follow.
export const WEEKLY_COLORS = { green: 'success', yellow: 'warning', red: 'error' } as const
export type WeeklyLevel = keyof typeof WEEKLY_COLORS
export type WeeklyColor = (typeof WEEKLY_COLORS)[WeeklyLevel]

// How far the lines have moved toward using the week up: 0 until 3 hours before the reset (or
// until the usual pace leaves 5 points of the week), rising in a straight line to 1 at 1 hour
// before it (or 2 points left), whichever comes first. The user's decision, 2026-11-12.
export const LENIENCE = { startHours: 3, endHours: 1, startPoints: 5, endPoints: 2 }
export function lenienceOf(p: Pick<Pace, 'hoursToReset' | 'expected'>): number {
  const byHours = (LENIENCE.startHours - p.hoursToReset) / (LENIENCE.startHours - LENIENCE.endHours)
  const byPoints = (LENIENCE.startPoints - (100 - p.expected)) / (LENIENCE.startPoints - LENIENCE.endPoints)
  return Math.min(Math.max(byHours, byPoints, 0), 1)
}

// The saving ratio: the overage as a share of what the usual pace still has to use, in percent.
// 100 means the limit is reached; 0 or less is on or under pace.
export function savingRatio(p: Pick<Pace, 'percentUsed' | 'expected'>): number {
  const left = 100 - p.expected
  const over = p.percentUsed - p.expected
  if (over <= 0) return 0
  return left > 0 ? (over / left) * 100 : 100
}

// The lines between green and yellow and between yellow and red, in saving ratio percent:
// 10 and 30 most of the week, both reaching 100 at the end of the lenience.
export function weeklyLines(p: Pick<Pace, 'hoursToReset' | 'expected'>): { green: number; yellow: number } {
  const t = lenienceOf(p)
  return { green: 10 + 90 * t, yellow: 30 + 70 * t }
}

// The weekly colour: red at the limit; otherwise the saving ratio against the lines (green up to
// the first, yellow up to the second, red above). Null while too early to judge.
export function weeklyLevel(p: Pace): WeeklyLevel | null {
  if (p.ratio === null) return null
  if (p.percentUsed >= 100) return 'red'
  const ratio = savingRatio(p)
  const lines = weeklyLines(p)
  if (ratio <= lines.green) return 'green'
  return ratio <= lines.yellow ? 'yellow' : 'red'
}

export function weeklyColor(p: Pace): WeeklyColor | null {
  const level = weeklyLevel(p)
  return level === null ? null : WEEKLY_COLORS[level]
}

function percent(n: number): string {
  return `${Math.round(n * 10) / 10}%`
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

// '11/1（日）0:00' in the weights' local time, rounded to the minute.
export function resetText(resetsAtMs: number, utcOffsetMinutes: number): string {
  const local = new Date(Math.round(resetsAtMs / 60_000) * 60_000 + utcOffsetMinutes * 60_000)
  const minutes = String(local.getUTCMinutes()).padStart(2, '0')
  return `${WEEKDAYS[local.getUTCDay()]} ${local.getUTCMonth() + 1}/${local.getUTCDate()} ${local.getUTCHours()}:${minutes}`
}

export function weeklyOf(limits: readonly { kind: string; percentUsed: number; resetsAt?: string }[]): WeeklyLimit | null {
  const w = limits.find(limit => limit.kind === 'seven_day')
  return w?.resetsAt ? { percentUsed: w.percentUsed, resetsAt: w.resetsAt } : null
}

// The details' weekly row: the reading, its pace, and the reset time.
export function paceLines(s: Pick<Snapshot, 'weekly' | 'paceWeights' | 'now'> & { weeklyEstimate?: WeeklyEstimate | null }): { head: string; mark: ReturnType<typeof usedMark>; tail: string } | null {
  const p = paceOf(s)
  if (!p) return null
  const mark = usedMark(p)
  const offset = s.paceWeights?.utcOffsetMinutes ?? DEFAULT_UTC_OFFSET_MINUTES
  return {
    head: `Used ${p.isEstimated ? `${weeklyUsedText(p)} (reported ${p.reported}%)` : percent(p.percentUsed)} · usual by now ${percent(p.expected)} · `,
    mark: { ...mark, text: marginText(p, mark.text) },
    tail: ` · resets ${resetText(p.resetsAtMs, offset)}`,
  }
}

function marginText(p: Pace, fallback: string): string {
  const points = marginPoints(p)
  if (points === null) return fallback
  const diff = diffText(p) ?? ''
  const hours = hoursText(p)
  const ahead = p.hoursAhead ?? 0
  const tail = hours && hours !== '±0.0h' ? ` · ${hours} ${ahead > 0 ? 'ahead of' : 'behind'} the usual pace` : ''
  if (p.percentUsed >= 100) return `limit reached · ${diff} over pace (of the week)`
  if (points < -0.05) {
    const lines = weeklyLines(p)
    const note = lines.green >= 100 ? ' · fine to use up before the reset' : ` · saving ${Math.round(savingRatio(p))}% of the usual rest (green ≤${Math.round(lines.green)}%, yellow ≤${Math.round(lines.yellow)}%)`
    return `${diff} over pace (of the week)${tail}${note}`
  }
  return points > 0.05 ? `${diff} under pace (of the week)${tail}` : `${diff} on pace`
}

export type SpendRow = { cells: string[]; kind: 'header' | 'group' | 'model' | 'empty' | 'total' }

// The usage as a table: a header, then the parent's and the subagents' four model families each,
// every item's price, and a total row.
export function spendTable(s: Pick<Snapshot, 'spend' | 'usdJpy'> & Partial<Pick<Snapshot, 'project'>>): SpendRow[] {
  const spend = s.spend ?? EMPTY_SPEND
  const m = (usd: number) => money(s, usd)
  const rows: SpendRow[] = [{ cells: ['', 'Input', 'Output', 'Cache read', 'Cache write', 'Subtotal'], kind: 'header' }]
  const scope = (title: string, totals: Record<string, UsageTotal>) => {
    rows.push({ cells: [title, '', '', '', '', m(scopeUsd(totals))], kind: 'group' })
    const families = [...MODEL_FAMILIES, ...Object.keys(totals).filter(f => !(MODEL_FAMILIES as readonly string[]).includes(f))]
    for (const family of families) {
      const t = totals[family]
      rows.push(
        t
          ? {
              cells: [
                `　${family}`,
                m(t.usdInput),
                m(t.usdOutput),
                m(t.usdCacheRead),
                m(t.usdCacheWrite),
                m(t.usd),
              ],
              kind: 'model',
            }
          : { cells: [`　${family}`, '—', '—', '—', '—', '—'], kind: 'empty' },
      )
    }
  }
  scope('Parent', spend.main)
  scope(`Subagents (${spend.subCount})`, spend.sub)
  if (spend.childCount) scope(spend.earlierCount ? `Linked sessions (${linkedSessions(spend.childCount, spend.earlierCount)})` : `Child sessions (${spend.childCount})`, spend.child ?? {})
  const all = [...Object.values(spend.main), ...Object.values(spend.sub), ...Object.values(spend.childCount ? spend.child ?? {} : {})]
  const sum = (pick: (t: UsageTotal) => number) => m(all.reduce((n, t) => n + pick(t), 0))
  rows.push({
    cells: ['Claude total', sum(t => t.usdInput), sum(t => t.usdOutput), sum(t => t.usdCacheRead), sum(t => t.usdCacheWrite), sum(t => t.usd)],
    kind: 'total',
  })
  // The work's total over all its sessions (past, handed-off, child), from the session ledger.
  if (s.project) rows.push({ cells: [`${s.project.name} total (${s.project.count} sessions)`, '', '', '', '', m(s.project.claudeUsd)], kind: 'total' })
  return rows
}

// Column widths in terminal cells (a full-width character takes two).
const SPEND_COLUMNS = [14, 8, 9, 13, 13, 10]

export function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

// Only the workflows running now, each once, in the mascot's color.
export function runningChips(s: Snapshot): { name: string; text: string; color: string }[] {
  return [...new Set(s.running.map(run => run.name))].map(name => {
    const runs = s.running.filter(run => run.name === name)
    const mascot = s.workflows.find(w => w.name === name)?.mascot ?? ''
    const agentCount = s.agents.filter(a => runs.some(run => run.runId === a.runId)).length
    const label = [mascot, name].filter(Boolean).join(' · ')
    return { name, text: ` ● ${label} · ${agents(agentCount)} `, color: MASCOT_COLORS[mascot] ?? FALLBACK_COLOR }
  })
}

export function domainOf(workflowName: string): string {
  return workflowName.split('-')[0] || workflowName
}

// '1 agent', '3 agents'.
export function agents(n: number): string {
  return `${n} agent${n === 1 ? '' : 's'}`
}

export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => {
      if (block && typeof block === 'object' && 'text' in block && typeof block.text === 'string') return block.text
      return ''
    })
    .join('\n')
}

async function readText($: EngineInterface, path: string): Promise<string | undefined> {
  try {
    return await $.fs.read(path)
  } catch {
    return undefined
  }
}

async function readWorkflows($: EngineInterface): Promise<WorkflowChip[]> {
  const home = await $.env.get('HOME')
  if (!home) return []
  const base = `${home}/.claude`
  const raw = await readText($, `${base}/config/workflows.json`)
  if (!raw) return []

  let registry: Registry
  try {
    registry = JSON.parse(raw) as Registry
  } catch {
    return []
  }

  const chips: WorkflowChip[] = []
  for (const [name, entry] of Object.entries(registry.workflows ?? {})) {
    if (!entry.stable) continue
    const stable = await readText($, `${base}/${entry.stable}`)
    if (stable === undefined) continue
    const candidate = entry.candidate ? await readText($, `${base}/${entry.candidate}`) : undefined
    chips.push({
      name,
      mascot: entry.mascot ?? '',
      isCandidateDifferent: candidate !== undefined && candidate !== stable,
    })
  }
  return chips
}

async function readGit($: EngineInterface): Promise<{ branch: string; dirtyCount: number }> {
  try {
    const root = await $.session.root()
    const branch = await $.process.run(['git', '-C', root, 'branch', '--show-current'])
    if (branch.exitCode !== 0) return { branch: '', dirtyCount: 0 }
    const status = await $.process.run(['git', '-C', root, 'status', '--porcelain'])
    const dirtyCount = status.stdout.split('\n').filter(line => line.trim() !== '').length
    return { branch: branch.stdout.trim() || '(detached)', dirtyCount }
  } catch {
    return { branch: '', dirtyCount: 0 }
  }
}

async function readSettings($: EngineInterface): Promise<string[]> {
  try {
    const rows = await $.config.list()
    return rows
      .filter(row => /workflow|ultracode/i.test(row.label))
      .map(row => `${SETTING_NAMES[row.label] ?? row.label}: ${String(row.value)}`)
  } catch {
    return []
  }
}

let pricing: Pricing | undefined

// A bare alias (`opus[1m]`) gets its version from the pricing table's model ids.
function fullModelName(model: string): string {
  const name = displayModel(model)
  if (!name || name.includes(' ')) return name
  const id = Object.keys(pricing?.models ?? {}).find(key => displayModel(key).startsWith(`${name} `))
  return id ? displayModel(id) : name
}

// ~/.claude, found from this mod's folder.
function configDirOf($: EngineInterface): string | undefined {
  const at = $.plugin.root.indexOf('/.claude/')
  return at < 0 ? undefined : `${$.plugin.root.slice(0, at)}/.claude`
}

// Where the desktop app files this session in its Code sidebar: archived, pinned (isStarred), a
// custom group (dframe-group-scopes assignments in claude_desktop_config.json), or Recent (none).
export type SidebarPlace = 'archived' | 'pinned' | 'group' | 'recent'

export function sidebarPlace(record: unknown, config: unknown, scope: string, local: string): SidebarPlace {
  const r = (record ?? {}) as { isArchived?: unknown; isStarred?: unknown }
  if (r.isArchived === true) return 'archived'
  if (r.isStarred === true) return 'pinned'
  const scopes = (config as { preferences?: { epitaxyPrefs?: Record<string, unknown> } } | undefined)
    ?.preferences?.epitaxyPrefs?.['dframe-group-scopes'] as Record<string, unknown> | undefined
  const entry = scopes?.[scope] as { groups?: { id?: unknown }[]; assignments?: Record<string, unknown> } | undefined
  const group = entry?.assignments?.[`code:${local}`]
  const known = Array.isArray(entry?.groups) && entry.groups.some(g => g?.id === group)
  return typeof group === 'string' && known ? 'group' : 'recent'
}

// Sessions left in Recent (or archived) skip the timed refreshes: with dozens of sessions open,
// usage.py every minute and memory.py every 15 s in each of them loaded the Mac. A turn's own end
// still refreshes the band. Outside the desktop app (no host id) nothing is skipped.
const APP_DIR = 'Library/Application Support/Claude'
const PLACE_TTL_MS = 30_000
let recordAt: { path: string; scope: string } | null | undefined
let placeChecked: { at: number; idle: boolean } | undefined

async function findRecord($: EngineInterface, home: string, local: string): Promise<{ path: string; scope: string } | null> {
  const root = `${home}/${APP_DIR}/claude-code-sessions`
  const outer = await $.fs.list(root).catch(() => [])
  for (const a of outer) {
    if (a.kind !== 'dir') continue
    const inner = await $.fs.list(`${root}/${a.name}`).catch(() => [])
    for (const b of inner) {
      if (b.kind !== 'dir') continue
      const path = `${root}/${a.name}/${b.name}/${local}.json`
      if (await $.fs.exists(path).catch(() => false)) return { path, scope: `${a.name}/${b.name}` }
    }
  }
  return null
}

async function isIdlePlace($: EngineInterface): Promise<boolean> {
  const now = await $.clock.now()
  if (placeChecked && now - placeChecked.at < PLACE_TTL_MS) return placeChecked.idle
  let idle = false
  try {
    const local = await $.env.get('CLAUDE_CODE_HOST_SESSION_ID')
    const home = await $.env.get('HOME')
    if (local && home) {
      if (!recordAt) recordAt = await findRecord($, home, local)
      if (recordAt) {
        const record = JSON.parse((await readText($, recordAt.path)) ?? '{}')
        const config = JSON.parse((await readText($, `${home}/${APP_DIR}/claude_desktop_config.json`)) ?? '{}')
        const place = sidebarPlace(record, config, recordAt.scope, local)
        idle = place === 'recent' || place === 'archived'
      }
    }
  } catch {
    idle = false
  }
  placeChecked = { at: now, idle }
  return idle
}

// Python for the bundled scripts; the app's PATH may not hold Homebrew's or uv's.
function pythonsFor(configDir: string): string[] {
  const home = configDir.slice(0, -'/.claude'.length)
  return [`${home}/.local/bin/python3.14`, '/opt/homebrew/bin/python3', '/usr/local/bin/python3', 'python3']
}

let memoryRunning = false

// Memory use of the machine and of this session's process tree, from hooks/memory.py.
export function parseMemory(raw: string): MemoryUse | null {
  try {
    const body = JSON.parse(raw) as Partial<MemoryUse>
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
    const memory = {
      systemPct: num(body.systemPct),
      sessionPct: num(body.sessionPct),
      sessionMb: num(body.sessionMb),
      cpuSystemPct: num(body.cpuSystemPct),
      cpuSessionPct: num(body.cpuSessionPct),
      gpuSystemPct: num(body.gpuSystemPct),
      gpuSessionPct: num(body.gpuSessionPct),
      intervalSec: num(body.intervalSec),
      diskFreeBytes: num(body.diskFreeBytes),
      diskTotalBytes: num(body.diskTotalBytes),
      family: parseFamily(body.family),
    }
    const values = [memory.systemPct, memory.sessionPct, memory.cpuSystemPct, memory.cpuSessionPct, memory.gpuSystemPct]
    return values.every(v => v === null) ? null : memory
  } catch {
    return null
  }
}

function parseFamily(raw: unknown): FamilyUse | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const count = num(o.count)
  if (!count) return null
  return { count, running: num(o.running) ?? 0, cpu: num(o.cpu), mem: num(o.mem), mb: num(o.mb), gpu: num(o.gpu) }
}

async function refreshMemory($: EngineInterface): Promise<void> {
  if (memoryRunning) return
  memoryRunning = true
  try {
    const configDir = configDirOf($)
    if (!configDir) return
    for (const python of pythonsFor(configDir)) {
      const run = await $.process.run([python, '-I', `${$.plugin.root}/hooks/memory.py`]).catch(() => undefined)
      if (!run || run.exitCode !== 0) continue
      const memory = parseMemory(run.stdout)
      if (memory) await update($, snapshot, s => ({ ...(s ?? EMPTY), memory }))
      return
    }
  } finally {
    memoryRunning = false
  }
}

let spendRunning: Promise<void> | undefined

// The session's usage, read again from its transcript files (the parent's and every subagent's),
// so the totals survive app restarts, resumes, and mod reloads.
async function refreshSpend($: EngineInterface, usdJpy?: number): Promise<void> {
  if (spendRunning) return spendRunning
  spendRunning = (async () => {
    try {
      const configDir = configDirOf($)
      if (!configDir) return
      const script = `${$.plugin.root}/hooks/usage.py`
      const sessionId = await $.session.id()
      const rate = usdJpy ?? (await read($, snapshot)).usdJpy ?? 0
      for (const python of pythonsFor(configDir)) {
        const run = await $.process.run([python, '-I', script, configDir, sessionId, String(rate)]).catch(() => undefined)
        if (!run || run.exitCode !== 0) continue
        const body = JSON.parse(run.stdout) as {
          main?: UsageRow[]
          sub?: UsageRow[]
          subCount?: number
          services?: unknown
          family?: { count?: number; earlier?: number; rows?: UsageRow[]; services?: unknown }
          project?: unknown
        }
        const spend: Spend = {
          main: sumRows(pricing, body.main ?? []),
          sub: sumRows(pricing, body.sub ?? []),
          subCount: body.subCount ?? 0,
          // The sessions started from this one count toward Claude's total too.
          ...(body.family?.count ? { child: sumRows(pricing, body.family.rows ?? []), childCount: body.family.count, earlierCount: body.family.earlier ?? 0 } : {}),
        }
        // Generation is counted for this session and the sessions started from it.
        const services = parseServices(body.family?.services ?? body.services)
        const serviceFamily = body.family ? (body.family.count ?? 0) : 0
        const serviceEarlier = body.family ? (body.family.earlier ?? 0) : 0
        const project = parseProject(body.project)
        await update($, snapshot, s => ({ ...(s ?? EMPTY), spend, services, serviceFamily, serviceEarlier, project }))
        return
      }
    } catch {
      // Keep the last totals.
    }
  })()
  try {
    await spendRunning
  } finally {
    spendRunning = undefined
  }
}

// A weights file older than this is rebuilt by the band (launchd rebuilds it every Sunday 04:00).
const WEIGHTS_MAX_AGE_MS = 8 * 24 * 60 * 60 * 1000
const WEIGHTS_RETRY_MS = 24 * 60 * 60 * 1000
const WEIGHTS_ATTEMPT_KEY = 'paceWeightsAttemptAt'
let weightsBuilding = false

// The one-time generation backfill (hooks/backfill.py through usage.py): started on the person's
// first prompt after the band loads, for this session and every session started from it.
export type BackfillPending = {
  service: string
  label: string
  session: string | null
  title: string
  first: string
  last: string
  actions: number
}

let backfillRun: Promise<BackfillPending[]> | undefined

// Prompts from a person (typed, a phone, the desktop app); not notifications, peers, or schedules.
const PERSON_ORIGINS = new Set(['composer', 'bridge', 'sdk'])

export function parseBackfill(raw: string): BackfillPending[] {
  try {
    const body = JSON.parse(raw) as { pending?: unknown }
    if (!Array.isArray(body.pending)) return []
    return body.pending.flatMap(item => {
      if (!item || typeof item !== 'object') return []
      const o = item as Record<string, unknown>
      const text = (v: unknown) => (typeof v === 'string' ? v : '')
      if (!text(o.service)) return []
      return [
        {
          service: text(o.service),
          label: text(o.label) || text(o.service),
          session: text(o.session) || null,
          title: text(o.title),
          first: text(o.first),
          last: text(o.last),
          actions: typeof o.actions === 'number' ? o.actions : 0,
        },
      ]
    })
  } catch {
    return []
  }
}

export function backfillKey(p: BackfillPending): string {
  return `${p.service}:${p.session ?? p.title}`
}

// The note handed to the model beside the person's prompt (never shown to the person), once per
// pending service and session.
export function backfillNote(pending: BackfillPending[], script: string): string {
  const span = (p: BackfillPending) => `${p.first.slice(0, 16).replace('T', ' ')} – ${p.last.slice(0, 16).replace('T', ' ')} UTC`
  const lines = pending.map(
    p => `- ${p.label} (\`${p.service}\`) in "${p.title}" (session ${p.session ?? 'unknown'}): ${span(p)}, ${p.actions} Chrome actions`,
  )
  return [
    '[work-status band] Generation backfill. These sessions worked on generation sites in Chrome and recorded no credits for them, so the band cannot price that spending:',
    ...lines,
    'First answer the person\'s request as usual. Then ask them once, in one short question, whether to read these services\' own usage records in Chrome now (for PixVerse, each Canvas\'s Credits drawer and its Generation Records). Do not ask again later in this session.',
    `If they agree: read only (no Generate, buy, or settings clicks; follow the Site Blocker rule), take the credits used inside each span above, and record each job or day with \`python3 -I ${script} log <service> <credits> --session <session> --at <ISO time> --job backfill-<service>-<record id or date>\`. Report what was recorded and what could not be matched to a session.`,
    'If they decline, record nothing.',
  ].join('\n')
}

async function runBackfill($: EngineInterface): Promise<BackfillPending[]> {
  const configDir = configDirOf($)
  if (!configDir) return []
  const script = `${$.plugin.root}/hooks/usage.py`
  const sessionId = await $.session.id()
  for (const python of pythonsFor(configDir)) {
    const run = await $.process.run([python, '-I', script, 'backfill', configDir, sessionId]).catch(() => undefined)
    if (!run || run.exitCode !== 0) continue
    void refreshSpend($)
    return parseBackfill(run.stdout)
  }
  return []
}

// Starts the backfill on the first prompt and, when it has finished (waiting a few seconds at most,
// so the prompt is not held up), returns the note for the pending services not raised before.
async function backfillContext($: EngineInterface): Promise<string | undefined> {
  backfillRun ??= runBackfill($).catch(() => [])
  const pending = await Promise.race([backfillRun, $.clock.sleep(5_000).then(() => undefined)])
  if (!pending || pending.length === 0) return undefined
  const sessionId = await $.session.id()
  const storeKey = `backfill-raised:${sessionId}`
  const raised = new Set(((await $.store.get(storeKey)) as string[] | undefined) ?? [])
  const fresh = pending.filter(p => !raised.has(backfillKey(p)))
  if (fresh.length === 0) return undefined
  await $.store.set(storeKey, [...raised, ...fresh.map(backfillKey)])
  return backfillNote(fresh, `${$.plugin.root}/hooks/usage.py`)
}

export function parseWeights(raw: string | undefined): PaceWeights | null {
  if (!raw) return null
  try {
    const body = JSON.parse(raw) as Partial<PaceWeights>
    if (!Array.isArray(body.weights) || body.weights.length !== 168) return null
    return {
      weights: body.weights.map(Number),
      utcOffsetMinutes: Number(body.utcOffsetMinutes) || 0,
      from: String(body.from ?? ''),
      to: String(body.to ?? ''),
      generatedAt: String(body.generatedAt ?? ''),
    }
  } catch {
    return null
  }
}

// The weekly window from the session's usage reading (free; no request is made).
// Each new raw reading of the rate-limit windows, newest last, so their precision and history can
// be checked (`data/work-status/weekly-readings.json`, the last READINGS_MAX readings).
const READINGS_FILE = 'data/work-status/weekly-readings.json'
const READINGS_MAX = 1000
let lastReading = ''

async function logReadings($: EngineInterface, limits: readonly { kind: string; percentUsed: number; resetsAt?: string }[]): Promise<void> {
  const key = JSON.stringify(limits)
  if (limits.length === 0 || key === lastReading) return
  lastReading = key
  const configDir = configDirOf($)
  if (!configDir) return
  const path = `${configDir}/${READINGS_FILE}`
  let list: unknown[] = []
  try {
    const parsed: unknown = JSON.parse((await readText($, path)) ?? '[]')
    if (Array.isArray(parsed)) list = parsed
  } catch {
    list = []
  }
  const last = list[list.length - 1] as { limits?: unknown } | undefined
  if (last && JSON.stringify(last.limits) === key) return
  list.push({ at: new Date(await $.clock.now()).toISOString(), limits })
  await $.fs.write(path, JSON.stringify(list.slice(-READINGS_MAX))).catch(() => undefined)
}

async function readWeekly($: EngineInterface): Promise<WeeklyLimit | null> {
  try {
    return weeklyOf((await $.session.usage()).rateLimits)
  } catch {
    return null
  }
}

// The pace weights; a missing or stale file is rebuilt in the background, at most once a day.
async function readPaceWeights($: EngineInterface): Promise<PaceWeights | null> {
  const configDir = configDirOf($)
  if (!configDir) return null
  const weights = parseWeights(await readText($, `${configDir}/data/work-status/pace-weights.json`))
  const now = await $.clock.now()
  const generated = weights ? Date.parse(weights.generatedAt) : NaN
  if (!weightsBuilding && !(now - generated < WEIGHTS_MAX_AGE_MS)) {
    const last = Number((await $.store.get(WEIGHTS_ATTEMPT_KEY).catch(() => 0)) ?? 0)
    if (!(now - last < WEIGHTS_RETRY_MS)) {
      weightsBuilding = true
      await $.store.set(WEIGHTS_ATTEMPT_KEY, now).catch(() => undefined)
      void buildWeights($, configDir).finally(() => {
        weightsBuilding = false
      })
    }
  }
  return weights
}

async function buildWeights($: EngineInterface, configDir: string): Promise<void> {
  const script = `${configDir}/src/work_status_pace/weights.py`
  for (const python of pythonsFor(configDir)) {
    const run = await $.process.run([python, '-I', script], { timeoutMs: 10 * 60 * 1000 }).catch(() => undefined)
    if (!run || run.exitCode !== 0) continue
    const weights = parseWeights(await readText($, `${configDir}/data/work-status/pace-weights.json`))
    if (weights) await update($, snapshot, s => ({ ...(s ?? EMPTY), paceWeights: weights }))
    return
  }
}

async function readPricing($: EngineInterface): Promise<void> {
  const home = await $.env.get('HOME')
  const raw = home ? await readText($, `${home}/.claude/config/pricing.json`) : undefined
  if (!raw) return
  try {
    pricing = JSON.parse(raw) as Pricing
  } catch {
    pricing = undefined
  }
}

const RATE_URL = 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=JPY'
const RATE_STORE_KEY = 'usdJpy'

// The USD to JPY rate, fetched at most once a day and kept in $.store across sessions.
async function readRate($: EngineInterface): Promise<{ usdJpy: number; rateDate: string }> {
  const today = new Date(await $.clock.now()).toISOString().slice(0, 10)
  const kept = (await $.store.get(RATE_STORE_KEY).catch(() => undefined)) as
    | { rate?: number; date?: string; fetchedOn?: string }
    | undefined
  if (kept?.rate && kept.fetchedOn === today) return { usdJpy: kept.rate, rateDate: kept.date ?? today }
  try {
    const response = await $.http.fetch(RATE_URL)
    const body = JSON.parse(response.text) as { date?: string; rates?: { JPY?: number } }
    const rate = body.rates?.JPY
    if (response.ok && typeof rate === 'number' && rate > 0) {
      const date = body.date ?? today
      await $.store.set(RATE_STORE_KEY, { rate, date, fetchedOn: today }).catch(() => undefined)
      return { usdJpy: rate, rateDate: date }
    }
  } catch {
    // Fall through to the last kept rate.
  }
  return kept?.rate ? { usdJpy: kept.rate, rateDate: kept.date ?? '' } : { usdJpy: 0, rateDate: '' }
}

export function parseEstimate(raw: string | undefined): WeeklyEstimate | null {
  if (!raw) return null
  try {
    const o = JSON.parse(raw) as Record<string, unknown>
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
    const estimate = num(o.estimate)
    const reported = num(o.reported)
    const usdPerPercent = num(o.usdPerPercent)
    if (o.ok !== true || estimate === null || reported === null || usdPerPercent === null || typeof o.resetsAt !== 'string') return null
    return { estimate, reported, resetsAt: o.resetsAt, usdPerPercent, usdNow: num(o.usdNow) ?? 0, steps: num(o.steps) ?? 0, at: typeof o.at === 'string' ? o.at : '' }
  } catch {
    return null
  }
}

// hooks/ledger.py: this Mac's weekly spend to the shared ledger, and the estimate from every Mac.
// It runs at most every 10 minutes across sessions (its own lock and state file).
const LEDGER_TRY_MS = 2 * 60 * 1000
let ledgerTriedAt = 0
let ledgerRunning = false

async function runLedger($: EngineInterface, now: number): Promise<void> {
  if (ledgerRunning || now - ledgerTriedAt < LEDGER_TRY_MS) return
  ledgerRunning = true
  ledgerTriedAt = now
  try {
    const configDir = configDirOf($)
    if (!configDir) return
    for (const python of pythonsFor(configDir)) {
      const run = await $.process.run([python, '-I', `${$.plugin.root}/hooks/ledger.py`, 'run', configDir], { timeoutMs: 5 * 60 * 1000 }).catch(() => undefined)
      if (!run || run.exitCode !== 0) continue
      const weeklyEstimate = parseEstimate(await readText($, `${configDir}/data/work-status/weekly-estimate.json`))
      if (weeklyEstimate) await update($, snapshot, s => ({ ...(s ?? EMPTY), weeklyEstimate }))
      return
    }
  } finally {
    ledgerRunning = false
  }
}

async function readEstimate($: EngineInterface): Promise<WeeklyEstimate | null> {
  const configDir = configDirOf($)
  return configDir ? parseEstimate(await readText($, `${configDir}/data/work-status/weekly-estimate.json`)) : null
}

async function refresh($: EngineInterface): Promise<void> {
  const [git, settings, workflows, model, rate, weekly, paceWeights, weeklyEstimate] = await Promise.all([
    readGit($),
    readSettings($),
    readWorkflows($),
    $.session.model().catch(() => ''),
    readRate($),
    readWeekly($),
    readPaceWeights($),
    readEstimate($),
    readPricing($),
  ])
  await refreshSpend($, rate.usdJpy)
  const now = await $.clock.now()
  await update($, snapshot, s => ({
    ...(s ?? EMPTY),
    ...git,
    ...rate,
    settings,
    workflows,
    weekly: weekly ?? (s ?? EMPTY).weekly ?? null,
    paceWeights: paceWeights ?? (s ?? EMPTY).paceWeights ?? null,
    weeklyEstimate: weeklyEstimate ?? (s ?? EMPTY).weeklyEstimate ?? null,
    mainModel: (s ?? EMPTY).mainModel || model,
    now,
  }))
  void runLedger($, now)
  await publishWidget($)
  await noticeGuard($)
}

// A run of the memory guard (~/.claude/src/session_memory_guard) that stopped sessions.
export type GuardRun = { at: string; stopped: number; freedMb: number; freeBefore: number; freeAfter: number }

// The guard's runs after `after` (its ISO time, one fixed zone, so strings compare in order).
export function guardRunsAfter(log: string, after: string): GuardRun[] {
  const runs: GuardRun[] = []
  for (const line of log.split('\n')) {
    try {
      const e = JSON.parse(line) as Record<string, unknown>
      if (e.event !== 'run' || typeof e.at !== 'string' || !(Number(e.stopped) > 0) || e.at <= after) continue
      runs.push({
        at: e.at,
        stopped: Number(e.stopped),
        freedMb: Number(e.freed_mb) || 0,
        freeBefore: Number(e.free_before) || 0,
        freeAfter: Number(e.free_after) || 0,
      })
    } catch {
      // A partial or foreign line.
    }
  }
  return runs
}

export function guardText(runs: GuardRun[]): string {
  const stopped = runs.reduce((n, r) => n + r.stopped, 0)
  const mb = runs.reduce((n, r) => n + r.freedMb, 0)
  const first = runs[0]
  const last = runs[runs.length - 1]
  return `空きメモリ ${first?.freeBefore ?? 0}% → ${last?.freeAfter ?? 0}%。放置中のセッション ${stopped} 個のプロセスを止めました（約${mb}MB）。開けば復帰します。`
}

// The guard runs under launchd, where its own notification does not show. One open session claims
// each new run through a marker file and raises it as a toast and a native notification.
async function noticeGuard($: EngineInterface): Promise<void> {
  try {
    const home = await $.env.get('HOME')
    if (!home) return
    const log = await readText($, `${home}/.local/state/claude-session-memory-guard/guard.log`)
    if (!log) return
    const markerPath = `${home}/.claude/data/work-status/guard-noticed`
    const marker = (await readText($, markerPath)) ?? ''
    const after = marker.split('\t')[0] ?? ''
    const runs = guardRunsAfter(log, after)
    const latest = runs[runs.length - 1]
    if (!latest) return
    const claim = `${latest.at}\t${await $.session.id()}`
    await $.fs.write(markerPath, claim)
    if (!marker) return // first sight: remember the log as it is, announce nothing old
    if ((await readText($, markerPath)) !== claim) return
    const text = guardText(runs)
    $.ui.toast(text)
    await $.ui.notify(text, { title: 'Claude メモリ監視' }).catch(() => undefined)
  } catch {
    // The band works without the notice.
  }
}

async function tick($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  let listed: ListedAgent[] | undefined
  try {
    listed = (await $.agent.list()).map(a => ({ id: a.id, type: a.type, description: a.description, status: a.status }))
  } catch {
    listed = undefined
  }

  await update($, snapshot, s => {
    const current = s ?? EMPTY
    const running = current.running.filter(run => now - run.startedAt < MAX_RUN_MS)
    return { ...current, running, agents: reconcileAgents(current.agents, running, listed, now), now }
  })
  await publishWidget($)
}

type ListedAgent = { id: string; type: string; description: string; status: string }

// The agents still working: a workflow's (no list names them) until their turn completes or the run
// ends, and every other one by $.agent.list(), which also brings back a spawn the hooks missed (a
// spawn during a mod reload, or one raised before its workflow run was recorded).
export function reconcileAgents(
  agents: RunningAgent[],
  running: RunningWorkflow[],
  listed: ListedAgent[] | undefined,
  now: number,
): RunningAgent[] {
  const runIds = new Set(running.map(run => run.runId))
  const status = new Map((listed ?? []).map(a => [a.id, a.status]))
  const kept = agents.filter(agent => {
    if (agent.runId) return runIds.has(agent.runId) || now - agent.startedAt < MAX_RUN_MS
    const st = status.get(agent.id)
    return st === undefined ? listed === undefined : !ENDED_STATUSES.has(st)
  })
  const known = new Set(kept.map(a => a.id))
  const missed = (listed ?? [])
    .filter(a => !known.has(a.id) && !ENDED_STATUSES.has(a.status))
    .map(a => ({ id: a.id, label: `${a.type} · ${a.description}`.trim(), model: '', effort: '', runId: '', startedAt: now }))
  return [...kept, ...missed]
}

// What the iPhone widget shows for this session; a Mac job gathers these files into iCloud Drive.
export type WidgetRecord = {
  sessionId: string
  cwd: string
  updatedAt: number
  ended: boolean
  branch: string
  dirtyCount: number
  model: string
  running: { name: string; agents: number }[]
  agents: { label: string; model: string; startedAt: number }[]
  usd: number
  usdJpy: number
}

export function widgetRecord(s: Snapshot, sessionId: string, cwd: string, ended = false): WidgetRecord {
  const spend = s.spend ?? EMPTY_SPEND
  return {
    sessionId,
    cwd,
    updatedAt: s.now,
    ended,
    branch: s.branch,
    dirtyCount: s.dirtyCount,
    model: [fullModelName(s.mainModel), s.mainEffort].filter(Boolean).join(' '),
    running: s.running.map(run => ({ name: run.name, agents: s.agents.filter(a => a.runId === run.runId).length })),
    agents: s.agents.map(a => ({ label: clip(a.label, 40), model: fullModelName(a.model), startedAt: a.startedAt })),
    usd: scopeUsd(spend.main) + scopeUsd(spend.sub),
    usdJpy: s.usdJpy,
  }
}

const WIDGET_HEARTBEAT_MS = 60_000
let lastWidget = ''
let lastWidgetAt = 0

// ~/.claude/data/work-status/sessions/<session id>.json, found from this mod's folder.
async function widgetPath($: EngineInterface): Promise<string | undefined> {
  const at = $.plugin.root.indexOf('/.claude/')
  if (at < 0) return undefined
  return `${$.plugin.root.slice(0, at)}/.claude/data/work-status/sessions/${await $.session.id()}.json`
}

async function publishWidget($: EngineInterface, ended = false): Promise<void> {
  try {
    const path = await widgetPath($)
    if (!path) return
    const record = widgetRecord(await read($, snapshot), await $.session.id(), await $.session.cwd(), ended)
    const body = JSON.stringify({ ...record, updatedAt: 0 })
    if (body === lastWidget && record.updatedAt - lastWidgetAt < WIDGET_HEARTBEAT_MS && !ended) return
    await $.fs.write(path, JSON.stringify(record))
    lastWidget = body
    lastWidgetAt = record.updatedAt
  } catch {
    // The band works without the widget file.
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    // Clear the status line that version 0.4.0 pinned; it stays on screen across reloads otherwise.
    $.ui.status(undefined)
    await $.command.register({ name: COMMAND, description: 'Open the work status (branch, model, workflows, spend) in a pane' })
    await refresh($)
    $.clock.every(5_000, () => {
      void tick($)
    })
    $.clock.every(60_000, () => {
      void isIdlePlace($).then(idle => (idle ? undefined : refresh($)))
    })
    void refreshMemory($)
    $.clock.every(15_000, () => {
      void isIdlePlace($).then(idle => (idle ? undefined : refreshMemory($)))
    })
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta || !PERSON_ORIGINS.has(e.origin.kind)) return next(e)
    const note = await backfillContext($).catch(() => undefined)
    return next(note ? { ...e, context: [...(e.context ?? []), note] } : e)
  })

  on('session.end', async ($, e, next) => {
    const result = await next(e)
    await update($, snapshot, s => ({ ...(s ?? EMPTY), running: [], agents: [] }))
    await publishWidget($, true)
    return result
  })

  // The reply is a transcript row, so it also reaches a phone, whose app draws no pane.
  on('command.run', { command: COMMAND }, async $ => {
    void $.ui.open({ id: PANE_ID, title: PANE_TITLE })
    return { text: statusText(await read($, snapshot)) }
  })

  on('tool.call', { tool: 'Workflow' }, async ($, e, next) => {
    const result = await next(e)
    if (!('result' in result) || result.result === undefined || result.isError) return result

    const launched = result.result as { status?: string; taskId?: string; workflowName?: string; runId?: string }
    if (launched.status !== 'async_launched' || !launched.taskId) return result

    const input = e.input as { name?: string; scriptPath?: string }
    const run: RunningWorkflow = {
      name: launched.workflowName ?? input.name ?? 'workflow',
      runId: launched.runId ?? '',
      taskId: launched.taskId,
      isCandidate: typeof input.scriptPath === 'string' && input.scriptPath.includes('workflow_candidates'),
      startedAt: await $.clock.now(),
    }
    await update($, snapshot, s => ({ ...(s ?? EMPTY), running: [...(s ?? EMPTY).running, run] }))
    return result
  }).catch(($, e, next) => next(e))

  on('agent.spawn', async ($, e, next) => {
    const result = await next(e)
    if (!('agentId' in result) || !result.agentId) return result

    const runId = e.workflow?.runId ?? ''
    const startedAt = await $.clock.now()
    await update($, snapshot, s => {
      const current = s ?? EMPTY
      const run = runId ? current.running.find(r => r.runId === runId) : undefined
      const owner = runId ? domainOf(run?.name ?? 'workflow') : e.subagentType
      const agent: RunningAgent = {
        id: result.agentId,
        label: `${owner} · ${e.description ?? ''}`.trim(),
        model: result.model ?? '',
        effort: '',
        runId,
        startedAt,
      }
      return { ...current, agents: [...current.agents.filter(a => a.id !== agent.id), agent] }
    })
    return result
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    const model = e.model
    const effort = e.effort === undefined ? '' : String(e.effort)
    await update($, snapshot, s => {
      const current = s ?? EMPTY
      if (!e.agentId) {
        if (current.mainModel === model && current.mainEffort === effort) return current
        return { ...current, mainModel: model, mainEffort: effort }
      }
      const agent = current.agents.find(a => a.id === e.agentId)
      if (!agent || (agent.model === model && agent.effort === effort)) return current
      return {
        ...current,
        agents: current.agents.map(a => (a.id === e.agentId ? { ...a, model, effort } : a)),
      }
    })

    // Forward the stream; usage is read from the transcript files, not from here.
    const stream = next(e)
    while (true) {
      const item = await stream.next()
      if (item.done) return item.value
      yield item.value
    }
  })

  // A weekly reading moved: keep it for the pace.
  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    const weekly = weeklyOf(e.rateLimits)
    if (weekly) await update($, snapshot, s => ({ ...(s ?? EMPTY), weekly }))
    await logReadings($, e.rateLimits).catch(() => undefined)
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId) {
      await update($, snapshot, s => ({
        ...(s ?? EMPTY),
        agents: (s ?? EMPTY).agents.filter(a => a.id !== e.agentId),
      }))
      await refreshSpend($)
    } else {
      await refresh($)
    }
    return result
  })

  // A workflow ends when its task notification reaches the conversation.
  on('session.append', async ($, e, next) => {
    const result = await next(e)
    if (e.door === 'tool-result' || e.message.role !== 'user') return result

    const current = await read($, snapshot)
    if (current.running.length === 0) return result
    const text = textOf(e.message.content)
    const ended = current.running.filter(run => text.includes(run.taskId))
    if (ended.length === 0) return result

    const endedRuns = new Set(ended.map(run => run.runId))
    await update($, snapshot, s => {
      const latest = s ?? EMPTY
      return {
        ...latest,
        running: latest.running.filter(run => !ended.some(x => x.taskId === run.taskId)),
        agents: latest.agents.filter(agent => !agent.runId || !endedRuns.has(agent.runId)),
      }
    })
    return result
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    const s = await read($, snapshot)
    const open = await read($, isOpen)
    const { Box, Button, Text, Svg, Markdown } = $.ui.resolve(e) as ReturnType<typeof $.ui.resolve> & { Svg?: TextElement; Markdown?: TextElement }
    // Tables are drawn as markdown tables where the font is proportional, so their lines meet.
    const table = e.surface === 'terminal' ? undefined : Markdown
    const chips = chipRow(s, Text)
    const art = open && Svg ? await mascotArt($, s, Svg) : {}

    return (
      <Box flexDirection="column" rowGap={1}>
        <Box flexDirection="column" rowGap={1} backgroundColor={STRIP_COLOR} paddingX={1} paddingY={1}>
          <Box flexDirection="row" columnGap={1} alignItems="flex-start">
            <Button
              key="toggle"
              label={open ? '▼ Close' : '▶ Details'}
              onPress={() => update($, isOpen, value => !value)}
            />
            <Box flexDirection="column" flexShrink={1}>
              <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                {summaryRow(s, Text)}
              </Box>
              {weeklyRow(s, Text).length > 0 ? (
                <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                  {weeklyRow(s, Text)}
                </Box>
              ) : null}
              {meterRow(s, Text).length > 0 ? (
                <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                  {meterRow(s, Text)}
                </Box>
              ) : null}
              {costRow(s, Text).length > 0 ? (
                <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                  {costRow(s, Text)}
                </Box>
              ) : null}
            </Box>
          </Box>
          {chips.length > 0 ? (
            <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
              {chips}
            </Box>
          ) : null}
        </Box>
        {open ? details(s, Box, Text, art, false, table, e.surface === 'desktop') : null}
      </Box>
    )
  })

  // The band is drawn on the terminal and desktop only; a phone gets the same content in a pane.
  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => {
    const s = await read($, snapshot)
    const { Box, Text, Markdown } = $.ui.resolve(e) as ReturnType<typeof $.ui.resolve> & { Markdown?: TextElement }

    return (
      <Box flexDirection="column">
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          {summaryRow(s, Text)}
        </Box>
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          {weeklyRow(s, Text)}
        </Box>
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          {meterRow(s, Text)}
        </Box>
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          {costRow(s, Text)}
        </Box>
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          {chipRow(s, Text)}
        </Box>
        {details(s, Box, Text, {}, e.surface === 'mobile', e.surface === 'terminal' ? undefined : Markdown, e.surface === 'desktop')}
      </Box>
    )
  })
}

export type TextElement = (props: Record<string, unknown>, ...children: unknown[]) => unknown
type BoxElement = TextElement

function mainLineOf(s: Snapshot): string {
  return [fullModelName(s.mainModel) || '—', s.mainEffort].filter(Boolean).join(' · ')
}

// First line: the branch. The model and the agents are in the details.
export function summaryRow(s: Snapshot, Text: TextElement) {
  return [<Text key="branch">{`⎇ ${s.branch || '—'}`}</Text>]
}

// Second line: the weekly limit against the usual pace; empty before the first reading.
export function weeklyRow(s: Snapshot, Text: TextElement) {
  const p = paceOf(s)
  if (!p) return []
  const mark = usedMark(p)
  return [
    <Text key="weekly" color={mark.color} dimColor={!mark.color}>
      {`Week ${mark.text}`}
    </Text>,
  ]
}

// Third line: the machine's CPU, GPU, memory, and free disk; nothing before each is read. The
// details break them down.
export function meterRow(s: Snapshot, Text: TextElement) {
  const items = []
  for (const meter of meters(s.memory)) {
    if (items.length > 0) items.push(<Text key={`sep-${meter.key}`} dimColor>│</Text>)
    items.push(
      <Text key={meter.key} color={meter.isAlert ? 'error' : undefined}>
        {meter.text}
      </Text>,
    )
  }
  return items
}

// The machine's use at or above these percents is drawn red.
const MEMORY_ALERT_PCT = 85
const CPU_ALERT_PCT = 80
const GPU_ALERT_PCT = 80
// Free disk space at or under this share of the disk is drawn red.
const DISK_ALERT_FREE_PCT = 10

// Bytes in decimal units, as Finder shows them: '322 GB', '1.2 TB'.
export function sizeText(bytes: number): string {
  const gb = bytes / 1e9
  return gb >= 1000 ? `${(gb / 1000).toFixed(1)} TB` : `${Math.round(gb).toLocaleString('en-US')} GB`
}

function diskAlert(m: MemoryUse): boolean {
  const free = m.diskFreeBytes
  const total = m.diskTotalBytes
  return typeof free === 'number' && typeof total === 'number' && total > 0 && (free * 100) / total <= DISK_ALERT_FREE_PCT
}

// The second line's meters: 'CPU 43%', 'GPU 20%', 'Memory 21%', 'Disk 322 GB free' (the machine's),
// each left out before it is read.
export function meters(m: MemoryUse | null | undefined): { key: string; text: string; isAlert: boolean }[] {
  if (!m) return []
  const out = []
  const add = (key: string, name: string, value: number | null | undefined, alert: number) => {
    if (typeof value === 'number') out.push({ key, text: `${name} ${Math.round(value)}%`, isAlert: value >= alert })
  }
  add('cpu', 'CPU', m.cpuSystemPct, CPU_ALERT_PCT)
  add('gpu', 'GPU', m.gpuSystemPct, GPU_ALERT_PCT)
  add('memory', 'Memory', m.systemPct, MEMORY_ALERT_PCT)
  if (typeof m.diskFreeBytes === 'number') out.push({ key: 'disk', text: `Disk ${sizeText(m.diskFreeBytes)} free`, isAlert: diskAlert(m) })
  return out
}

export type UseRow = { cells: string[]; kind: 'header' | 'row' }

// The details' use table: the machine, this session with the sessions started from it, and this
// session alone (the CLI process and everything under it), each by CPU, GPU, and memory; the disk
// is the machine's alone.
export function useTable(m: MemoryUse | null | undefined): UseRow[] {
  if (!m) return []
  const pct = (v: number | null | undefined, digits: number) => (typeof v === 'number' ? `${v.toFixed(digits)}%` : '—')
  const mem = (v: number | null | undefined, mb: number | null | undefined) =>
    typeof v === 'number' ? `${v.toFixed(1)}%${typeof mb === 'number' ? ` (${mb.toLocaleString('en-US')} MB)` : ''}` : '—'
  const f = m.family
  const family = f
    ? [`This session + ${f.count} children (${f.running} running)`, pct(f.cpu, 1), pct(f.gpu, 1), mem(f.mem, f.mb), '—']
    : ['This session + children (none)', pct(m.cpuSessionPct, 1), pct(m.gpuSessionPct, 1), mem(m.sessionPct, m.sessionMb), '—']
  const disk =
    typeof m.diskFreeBytes === 'number'
      ? `${sizeText(m.diskFreeBytes)} free${typeof m.diskTotalBytes === 'number' ? ` / ${sizeText(m.diskTotalBytes)}` : ''}`
      : '—'
  return [
    { cells: ['', 'CPU', 'GPU', 'Memory', 'Disk'], kind: 'header' },
    { cells: ['Machine', pct(m.cpuSystemPct, 0), pct(m.gpuSystemPct, 0), pct(m.systemPct, 0), disk], kind: 'row' },
    { cells: family, kind: 'row' },
    { cells: ['This session', pct(m.cpuSessionPct, 1), pct(m.gpuSessionPct, 1), mem(m.sessionPct, m.sessionMb), '—'], kind: 'row' },
  ]
}

// Column widths in terminal cells for the use table.
const USE_COLUMNS = [36, 8, 8, 18, 22]

// The same table as plain lines, for narrow surfaces and the status text.
export function useLines(m: MemoryUse | null | undefined): string[] {
  return useTable(m)
    .slice(1)
    .map(row => `${row.cells[0]}: CPU ${row.cells[1]} · GPU ${row.cells[2]} · Memory ${row.cells[3]}${row.cells[4] && row.cells[4] !== '—' ? ` · Disk ${row.cells[4]}` : ''}`)
}

// Third line: what the session spent. Claude's API-equivalent price, the generation APIs, the
// subscription estimates, and the total; a group with nothing in it is left out.
export function costRow(s: Snapshot, Text: TextElement) {
  const items = []
  for (const [i, text] of costItems(s).entries()) {
    if (i > 0) items.push(<Text key={`sep-cost-${i}`} dimColor>│</Text>)
    items.push(<Text key={`cost-${i}`}>{text}</Text>)
  }
  return items
}

// Second row: one chip per running workflow; none while nothing runs.
function chipRow(s: Snapshot, Text: TextElement) {
  return runningChips(s).map(chip => (
    <Text key={`wf-${chip.name}`} color="#FFFFFF" backgroundColor={chip.color} bold>
      {chip.text}
    </Text>
  ))
}

async function mascotArt($: EngineInterface, s: Snapshot, Svg: TextElement): Promise<Record<string, unknown>> {
  const art: Record<string, unknown> = {}
  for (const run of s.running) {
    const mascot = s.workflows.find(w => w.name === run.name)?.mascot ?? ''
    if (!mascot || art[mascot]) continue
    const source = await mascotSvg($, mascot)
    if (source) art[mascot] = <Svg source={source} alt={mascot} width={56} height={56} />
  }
  return art
}

// The first rows of the details: a fixed-width label column, so the values line up on every
// surface, and each value split into parts with faint separators.
function infoRow(key: string, label: string, parts: unknown[], Box: BoxElement, Text: TextElement) {
  const items = parts.flatMap((part, i) => [
    ...(i > 0
      ? [
          <Text key={`sep-${i}`} dimColor>
            ·
          </Text>,
        ]
      : []),
    part,
  ])
  return (
    <Box key={key} flexDirection="row">
      <Box width={18} flexShrink={0}>
        <Text dimColor>{label}</Text>
      </Box>
      <Box flexDirection="row" flexWrap="wrap" columnGap={1} flexShrink={1}>
        {items}
      </Box>
    </Box>
  )
}

// The info rows as a framed table (the desktop): a label column, and each value on lines of its
// own, the weekly limit as its use, its pace against the usual week, and its reset.
function infoTable(s: Snapshot, Box: BoxElement, Text: TextElement) {
  const p = paceOf(s)
  const offset = s.paceWeights?.utcOffsetMinutes ?? DEFAULT_UTC_OFFSET_MINUTES
  const mark = p ? usedMark(p) : null
  const row = (key: string, label: string, lines: unknown[], isLast = false) => (
    <Box key={key} flexDirection="row" columnGap={1} marginBottom={isLast ? 0 : 1}>
      <Box width={`${TITLE_SHARE}%`} flexShrink={0}>
        <Text dimColor>{label}</Text>
      </Box>
      <Box flexDirection="column" flexShrink={1} width={`${100 - TITLE_SHARE}%`}>
        {lines}
      </Box>
    </Box>
  )
  const weekly = p
    ? [
        <Box key="used" flexDirection="row" columnGap={1} flexWrap="wrap">
          <Text bold>{p.isEstimated ? `${weeklyUsedText(p)} used` : `${percent(p.percentUsed)} used`}</Text>
          <Text dimColor>{`${p.isEstimated ? `reported ${p.reported}% · ` : ''}usual by now ${percent(p.expected)}`}</Text>
        </Box>,
        <Text key="mark" color={mark?.color} dimColor={!mark?.color} wrap="wrap">
          {marginText(p, mark?.text ?? '')}
        </Text>,
        <Text key="reset" dimColor>{`resets ${resetText(p.resetsAtMs, offset)}`}</Text>,
      ]
    : [<Text key="none">—</Text>]
  return (
    <Box key="info" flexDirection="column" borderStyle="round" borderDimColor paddingX={1} width="100%">
      {row('branch', 'Branch', [
        <Text key="name" wrap="truncate-end">{s.branch || '—'}</Text>,
        <Text key="dirty" dimColor>{`${s.dirtyCount} uncommitted`}</Text>,
      ])}
      {row('main', 'Main', [<Text key="model">{mainLineOf(s)}</Text>])}
      {row('settings', 'Workflow settings', s.settings.length > 0 ? s.settings.map(item => <Text key={item}>{item}</Text>) : [<Text key="none">—</Text>])}
      {row('weekly', 'Weekly limit', weekly, true)}
    </Box>
  )
}

function infoRows(s: Snapshot, Box: BoxElement, Text: TextElement) {
  const p = paceOf(s)
  const offset = s.paceWeights?.utcOffsetMinutes ?? DEFAULT_UTC_OFFSET_MINUTES
  const mark = p ? usedMark(p) : null
  const weekly = p
    ? [
        <Text key="used" bold>{p.isEstimated ? `${weeklyUsedText(p)} used (reported ${p.reported}%)` : `${percent(p.percentUsed)} used`}</Text>,
        <Text key="usual" dimColor>{`usual by now ${percent(p.expected)}`}</Text>,
        <Text key="mark" color={mark?.color} dimColor={!mark?.color}>
          {marginText(p, mark?.text ?? '')}
        </Text>,
        <Text key="reset" dimColor>{`resets ${resetText(p.resetsAtMs, offset)}`}</Text>,
      ]
    : [<Text key="none">—</Text>]
  const settings = s.settings.length > 0 ? s.settings.map(item => <Text key={item}>{item}</Text>) : [<Text key="none">—</Text>]
  return [
    infoRow('branch', 'Branch', [<Text key="name">{s.branch || '—'}</Text>, <Text key="dirty" dimColor>{`${s.dirtyCount} uncommitted`}</Text>], Box, Text),
    infoRow('main', 'Main', [<Text key="model">{mainLineOf(s)}</Text>], Box, Text),
    infoRow('settings', 'Workflow settings', settings, Box, Text),
    infoRow('weekly', 'Weekly limit', weekly, Box, Text),
  ]
}

type GridRow = { cells: string[]; kind: string }
type GridStyle = {
  align?: (c: number) => 'flex-start' | 'flex-end'
  dim?: (row: GridRow, c: number) => boolean
  bold?: (row: GridRow, c: number) => boolean
  label?: (row: GridRow, i: number, c: number) => string
  // A row's text colour (desktop and terminal; a markdown table has none).
  color?: (row: GridRow, i: number) => string | undefined
  // Draw the table as boxes sized in shares of the width (the desktop), so a proportional font
  // still lines the columns up and every row can carry its colour.
  boxes?: boolean
}

// Each genre's colour in the generation table, a frame inside a genre a lighter one, and the
// totals in the colour of their section's heading.
export const GENRE_COLORS: Record<string, string> = {
  'AI agents': '#C9A227',
  Image: '#4FA3D9',
  Audio: '#4CAF7D',
  Video: '#A07CD8',
  Other: '#8A94A6',
  'Subscriptions (est.)': '#8A94A6',
}
const FRAME_COLORS: Record<string, string> = { 'AI agents': '#D8BC5A', Image: '#7DBBE3', Audio: '#7CC59F', Video: '#BBA0E6', Other: '#A7AFBD' }

// The colour of each row of the generation table: a genre row and a frame row in their colours,
// the total in the section's; service rows keep the text colour.
export function serviceRowColors(rows: readonly GridRow[]): (string | undefined)[] {
  let genre = ''
  return rows.map(row => {
    if (row.kind === 'total') return SECTION_COLORS.generation
    if (row.kind !== 'group') return undefined
    const label = row.cells[0] ?? ''
    if (!label.startsWith('　')) {
      genre = label
      return GENRE_COLORS[label] ?? GENRE_COLORS.Other
    }
    return FRAME_COLORS[genre] ?? FRAME_COLORS.Other
  })
}

// The generation table as an SVG (kept for a page or report; the band draws boxes, since the
// app scales an SVG down to a thumbnail inside the details): every cell in a grid of faint lines, the header in a
// band, each genre row tinted in its colour with a mark on the left, a frame row in a lighter
// tint, idle rows dim, and the total under a heavier line. Colours follow the app's light or
// dark theme through prefers-color-scheme. Hovering a row shows its full text.
export const SVG_SERVICE_COLUMNS = [210, 72, 112, 128, 96, 226]
const SVG_ROW = 26
const SVG_FONT = 13

function xml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// A cell's text cut to fit its column: a wide (CJK) character counts as one font size, others
// as about 0.6 of it.
export function fitText(text: string, width: number, size = SVG_FONT): string {
  const unit = (ch: string) => (/[　-鿿＀-￯]/.test(ch) ? size : size * 0.6)
  let used = 0
  const chars = [...text]
  for (let i = 0; i < chars.length; i++) {
    used += unit(chars[i] as string)
    if (used > width) return `${chars.slice(0, Math.max(0, i - 1)).join('')}…`
  }
  return text
}

export function svgTable(rows: readonly GridRow[], columns: readonly number[], style: GridStyle & { tint?: (row: GridRow, i: number) => string | undefined } = {}): string {
  const pad = 8
  const width = columns.reduce((a, b) => a + b, 0)
  const height = rows.length * SVG_ROW
  const align = style.align ?? ((c: number) => (c === 0 ? 'flex-start' : 'flex-end'))
  const xs = columns.reduce<number[]>((out, w, i) => [...out, (out[i] ?? 0) + w], [0])
  const parts: string[] = []
  rows.forEach((row, i) => {
    const y = i * SVG_ROW
    const color = style.color?.(row, i)
    const tint = style.tint?.(row, i)
    const cls = row.kind === 'header' ? 'head' : row.kind === 'idle' ? 'idle' : row.kind === 'total' ? 'total' : ''
    const full = row.cells.map((c, n) => style.label?.(row, i, n) ?? c).map(c => c.trim()).filter(c => c && c !== '—').join(' · ')
    parts.push(`<g class="row ${cls}">${full ? `<title>${xml(full)}</title>` : ''}`)
    if (row.kind === 'header') parts.push(`<rect class="headbg" x="0" y="${y}" width="${width}" height="${SVG_ROW}"/>`)
    else if (tint) parts.push(`<rect x="0" y="${y}" width="${width}" height="${SVG_ROW}" fill="${tint}" fill-opacity="0.16"/>`)
    else parts.push(`<rect class="hover" x="0" y="${y}" width="${width}" height="${SVG_ROW}"/>`)
    if (tint && row.kind === 'group') parts.push(`<rect x="0" y="${y}" width="4" height="${SVG_ROW}" fill="${tint}"/>`)
    row.cells.forEach((cell, c) => {
      const text = (style.label?.(row, i, c) ?? cell).replace(/^[　]+/, '')
      if (!text) return
      const indent = c === 0 ? ([...(style.label?.(row, i, c) ?? cell)].findIndex(ch => ch !== '　') || 0) * 14 : 0
      const w = (columns[c] ?? 0) - pad * 2 - indent
      const right = align(c) === 'flex-end'
      const x = right ? (xs[c + 1] ?? 0) - pad : (xs[c] ?? 0) + pad + indent
      const isBold = row.kind !== 'header' && (style.bold?.(row, c) ?? false)
      const isDim = style.dim?.(row, c) ?? row.kind === 'header'
      const fill = color && !isDim ? ` style="fill:${color}"` : ''
      parts.push(`<text x="${x}" y="${y + SVG_ROW / 2}" class="${isDim ? 'dim' : 'fg'}${isBold ? ' b' : ''}"${right ? ' text-anchor="end"' : ''}${fill}>${xml(fitText(text, w))}</text>`)
    })
    parts.push('</g>')
  })
  // Lines: every row a faint one, the header's and the totals' heavier; columns faint.
  const lines: string[] = []
  rows.forEach((row, i) => {
    if (i === 0) return
    const prev = rows[i - 1]
    const heavy = prev?.kind === 'header' || row.kind === 'total' || (row.kind === 'group' && !(row.cells[0] ?? '').startsWith('　'))
    lines.push(`<line x1="0" x2="${width}" y1="${i * SVG_ROW}" y2="${i * SVG_ROW}" class="${heavy ? 'rule' : 'hair'}"/>`)
  })
  xs.slice(1, -1).forEach(x => lines.push(`<line x1="${x}" x2="${x}" y1="0" y2="${height}" class="hair"/>`))
  const css = [
    `text{font-family:-apple-system,"Hiragino Sans",system-ui,sans-serif;font-size:${SVG_FONT}px;dominant-baseline:central;font-variant-numeric:tabular-nums}`,
    '.fg{fill:#1d2330}.dim{fill:#6b7280}.b{font-weight:600}.idle .fg{fill:#9aa1ad}',
    '.headbg{fill:rgba(127,127,127,0.12)}.hover{fill:transparent}.row:hover .hover{fill:rgba(127,127,127,0.08)}',
    '.hair{stroke:rgba(127,127,127,0.22);stroke-width:1}.rule{stroke:rgba(127,127,127,0.5);stroke-width:1}.frame{fill:none;stroke:rgba(127,127,127,0.45)}',
    '@media (prefers-color-scheme: dark){.fg{fill:#e6e8ee}.dim{fill:#9aa2b2}.idle .fg{fill:#6f7787}}',
  ].join('')
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 ${width + 2} ${height + 2}" width="${width + 2}" height="${height + 2}">`,
    `<style>${css}</style>`,
    `<rect class="frame" x="0" y="0" width="${width}" height="${height}" rx="6"/>`,
    ...parts,
    ...lines,
    '</svg>',
  ].join('')
}

// What the generation SVG says, for a reader that cannot see it.
export function serviceAlt(s: Parameters<typeof serviceLines>[0]): string {
  return serviceLines(s).map(line => line.text).join('\n')
}

// The tint of each generation row: genre and frame rows in their colours, the total in the
// section's.
export function serviceRowTints(rows: readonly GridRow[]): (string | undefined)[] {
  return serviceRowColors(rows).map((c, i) => (rows[i]?.kind === 'group' || rows[i]?.kind === 'total' ? c : undefined))
}

// A table in a faint frame, with faint lines between the columns, under the header, between
// groups, and over each total row.
export function gridLines(rows: readonly GridRow[]): ('row' | 'rule')[] {
  const out: ('row' | 'rule')[] = []
  rows.forEach((row, i) => {
    const prev = rows[i - 1]
    const isBreak = i > 0 && (prev?.kind === 'header' || row.kind === 'total' || (row.kind === 'group' && prev?.kind !== 'header'))
    if (isBreak) out.push('rule')
    out.push('row')
  })
  return out
}

// The same table as a markdown table, for surfaces with a proportional font: the surface draws
// its own lines, which meet whatever the text's width. Bold rows are wrapped in **.
export function markdownTable(rows: readonly GridRow[], style: GridStyle = {}): string {
  if (rows.length === 0) return ''
  const align = style.align ?? ((c: number) => (c === 0 ? 'flex-start' : 'flex-end'))
  const cell = (row: GridRow, i: number, c: number) => {
    const text = (style.label?.(row, i, c) ?? row.cells[c] ?? '').replace(/\|/g, '\\|').trim()
    return text && row.kind !== 'header' && style.bold?.(row, c) ? `**${text}**` : text || ' '
  }
  const line = (row: GridRow, i: number) => `| ${row.cells.map((_, c) => cell(row, i, c)).join(' | ')} |`
  const head = rows[0] as GridRow
  const marks = head.cells.map((_, c) => (align(c) === 'flex-end' ? '---:' : ':---'))
  return [line(head, 0), `| ${marks.join(' | ')} |`, ...rows.slice(1).map((row, i) => line(row, i + 1))].join('\n')
}

// The desktop's column widths, in percent: the title column a fixed share, so only the start
// of a long title shows, and the other columns equal shares of the rest. Every table lines up
// the same way.
export const TITLE_SHARE = 34
export function boxShares(count: number): number[] {
  if (count <= 1) return [100]
  const rest = Math.floor((100 - TITLE_SHARE) / (count - 1))
  return [TITLE_SHARE, ...Array.from({ length: count - 1 }, () => rest)]
}

// The desktop's table: the title column and equal value columns, each row in its colour.
function boxGrid(key: string, rows: readonly GridRow[], columns: readonly number[], Box: BoxElement, Text: TextElement, style: GridStyle) {
  const align = style.align ?? ((c: number) => (c === 0 ? 'flex-start' : 'flex-end'))
  const shares = boxShares(columns.length)
  const lines = rows.map((row, i) => {
    const color = style.color?.(row, i)
    return (
      <Box key={`${key}-${i}`} flexDirection="row" columnGap={1} marginTop={i > 0 && (row.kind === 'total' || (row.kind === 'group' && rows[i - 1]?.kind !== 'header' && !(row.cells[0] ?? '').startsWith('　'))) ? 1 : 0}>
        {row.cells.map((cell, c) => (
          <Box key={`cell-${c}`} width={`${shares[c] ?? 1}%`} flexShrink={1} justifyContent={align(c)}>
            <Text color={color} dimColor={style.dim?.(row, c) ?? row.kind === 'header'} bold={style.bold?.(row, c) ?? false} wrap="truncate-end">
              {style.label?.(row, i, c) ?? cell}
            </Text>
          </Box>
        ))}
      </Box>
    )
  })
  return (
    <Box key={key} flexDirection="column" borderStyle="round" borderDimColor paddingX={1} width="100%">
      {lines}
    </Box>
  )
}

function grid(key: string, rows: readonly GridRow[], columns: readonly number[], Box: BoxElement, Text: TextElement, Markdown: TextElement | undefined, style: GridStyle = {}) {
  if (style.boxes) return boxGrid(key, rows, columns, Box, Text, style)
  if (Markdown) return <Markdown key={key} text={markdownTable(rows, style)} />
  const align = style.align ?? ((c: number) => (c === 0 ? 'flex-start' : 'flex-end'))
  const rule = columns.map(w => '─'.repeat(w)).join('─┼─')
  let r = 0
  const lines = gridLines(rows).map((kind, n) => {
    if (kind === 'rule') {
      return (
        <Text key={`${key}-rule-${n}`} dimColor wrap="truncate-end">
          {rule}
        </Text>
      )
    }
    const i = r++
    const row = rows[i] as GridRow
    const cells = row.cells.flatMap((cell, c) => [
      ...(c > 0
        ? [
            <Text key={`sep-${c}`} dimColor>
              {' │ '}
            </Text>,
          ]
        : []),
      <Box key={`cell-${c}`} width={columns[c]} flexShrink={0} justifyContent={align(c)}>
        <Text color={style.color?.(row, i)} dimColor={style.dim?.(row, c) ?? row.kind === 'header'} bold={style.bold?.(row, c) ?? false} wrap="truncate-end">
          {style.label?.(row, i, c) ?? cell}
        </Text>
      </Box>,
    ])
    return (
      <Box key={`${key}-${n}`} flexDirection="row">
        {cells}
      </Box>
    )
  })
  const width = columns.reduce((a, b) => a + b, 0) + 3 * (columns.length - 1) + 4
  return (
    <Box key={key} flexDirection="column" borderStyle="round" borderDimColor paddingX={1} width={width}>
      {lines}
    </Box>
  )
}

// Each table's colour, used in its heading so the three read apart at a glance.
export const SECTION_COLORS = { use: '#5BA4CF', claude: '#D97757', generation: '#A07CD8', project: '#4CAF7D' } as const

// A table's heading: a coloured mark and title, then a dim note on what it covers.
// What the use table's figures cover: CPU and GPU averaged since the previous reading.
export function useNote(m: MemoryUse | null | undefined): string {
  const seconds = m?.intervalSec
  return typeof seconds === 'number' && seconds > 0
    ? `CPU · GPU averaged over the last ${Math.round(seconds)} s · Memory and disk now`
    : 'CPU · GPU · Memory · Disk'
}

export function sectionTitles(s: Snapshot): Record<keyof typeof SECTION_COLORS, { title: string; note: string }> {
  const spendNote = spendLines(s)[0]?.text ?? ''
    return {
    use: { title: 'Usage', note: useNote(s.memory) },
    claude: { title: 'Claude cost', note: spendNote },
    generation: {
      title: 'Gen AI cost',
      note: s.project ? `${s.project.name} total (${s.project.count} sessions)` : s.serviceFamily ? `This session + ${linkedSessions(s.serviceFamily, s.serviceEarlier)}` : 'This session',
    },
    project: { title: 'Project cost', note: s.project ? `${s.project.name} · ${s.project.count} sessions, oldest first` : '' },
  }
}

function heading(key: keyof typeof SECTION_COLORS, s: Snapshot, Box: BoxElement, Text: TextElement) {
  const { title, note } = sectionTitles(s)[key]
  return (
    <Box key={`heading-${key}`} flexDirection="row" columnGap={1} marginTop={1}>
      <Text color={SECTION_COLORS[key]} bold>
        {`■ ${title}`}
      </Text>
      {note ? (
        <Text dimColor wrap="truncate-end">
          {note}
        </Text>
      ) : null}
    </Box>
  )
}

function details(s: Snapshot, Box: BoxElement, Text: TextElement, art: Record<string, unknown>, isNarrow = false, Markdown?: TextElement, boxes = false) {
  // The Gen AI table leaves out how each use is counted (in the status text still).
  const serviceRows = serviceTable(s).map(row => ({ ...row, cells: row.cells.slice(0, 5) }))
  const serviceColors = serviceRowColors(serviceRows)
  const serviceStyle: GridStyle = {
    boxes,
    color: (_, i) => serviceColors[i],
    // Whether child sessions are counted is said in the heading.
    label: (row, i, c) => (i === 0 && c === 0 ? '' : (row.cells[c] ?? '')),
    align: c => (c === 0 || c === 1 ? 'flex-start' : 'flex-end'),
    dim: row => row.kind === 'header' || row.kind === 'idle',
    bold: row => row.kind === 'group' || row.kind === 'total',
  }
  return (
    <Box flexDirection="column" paddingX={2}>
      {boxes ? infoTable(s, Box, Text) : infoRows(s, Box, Text)}
      {heading('use', s, Box, Text)}
      {isNarrow || useTable(s.memory).length === 0
        ? [
            ...(useLines(s.memory).length > 0 ? useLines(s.memory) : ['—']).map((line, i) => (
              <Text key={`use-${i}`} wrap="truncate-end">
                {`　${line}`}
              </Text>
            )),
          ]
        : grid('use', useTable(s.memory), USE_COLUMNS, Box, Text, Markdown, { boxes })}
      {s.running.length > 0 ? (
        <Box flexDirection="row" flexWrap="wrap" columnGap={2} rowGap={1}>
          {s.running.map(run => {
            const mascot = s.workflows.find(w => w.name === run.name)?.mascot ?? ''
            const count = s.agents.filter(a => a.runId === run.runId).length
            return (
              <Box key={`run-${run.taskId}`} flexDirection="row" columnGap={1} alignItems="center">
                {art[mascot] ?? null}
                <Box flexDirection="column">
                  <Text bold>{mascot || run.name}</Text>
                  <Text dimColor>
                    {`${run.name}${run.isCandidate ? ' (candidate)' : ''} · ${agents(count)} · ${elapsed(s.now - run.startedAt)}`}
                  </Text>
                </Box>
              </Box>
            )
          })}
        </Box>
      ) : null}
      <Text dimColor>Subagents</Text>
      {s.agents.length === 0 ? (
        <Text dimColor>　none</Text>
      ) : (
        s.agents.map(agent => (
          <Text key={`agent-${agent.id}`} wrap="truncate-end">
            {`　${clip(agent.label, 40)}　${fullModelName(agent.model) || '—'} · ${agent.effort || '—'} · ${elapsed(s.now - agent.startedAt)}`}
          </Text>
        ))
      )}
      {heading('claude', s, Box, Text)}
      {isNarrow
        ? spendLines(s)
            .slice(1)
            .map((line, i) => (
              <Text key={`spend-${i}`} dimColor={line.dim} wrap="truncate-end">
                {line.text}
              </Text>
            ))
        : [
            grid('spend', spendTable(s), SPEND_COLUMNS, Box, Text, Markdown, {
              boxes,
              color: row => (row.kind === 'group' || row.kind === 'total' ? SECTION_COLORS.claude : undefined),
              dim: row => row.kind === 'header' || row.kind === 'empty',
              bold: row => row.kind === 'group' || row.kind === 'total',
            }),
          ]}
      {heading('generation', s, Box, Text)}
      {isNarrow
        ? serviceLines(s)
            .filter(line => !line.dim)
            .map((line, i) => (
            <Text key={`service-${i}`} dimColor={line.dim} wrap="truncate-end">
              {line.text}
            </Text>
          ))
        : serviceRows.length > 0
          ? grid('service', serviceRows, SERVICE_COLUMNS.slice(0, 5), Box, Text, Markdown, serviceStyle)
          : null}
      <Text dimColor wrap="wrap">
        {BILLING_LEGEND}
      </Text>
    </Box>
  )
}

export function statusText(s: Snapshot): string {
  const running = s.running.map(run => {
    const chip = s.workflows.find(w => w.name === run.name)
    const count = s.agents.filter(a => a.runId === run.runId).length
    return `${domainOf(run.name)}${chip?.mascot ? ` (${chip.mascot})` : ''} ${agents(count)} · ${elapsed(s.now - run.startedAt)}`
  })
  const lines = [
    `Branch: ${s.branch || '—'} (${s.dirtyCount} uncommitted)`,
    `Main: ${mainLineOf(s)}`,
    `Workflows: ${s.settings.join(' · ') || '—'}`,
    ...(() => {
      const lines = paceLines(s)
      return lines ? [`Weekly limit: ${lines.head}${lines.mark.text}${lines.tail}`] : ['Weekly limit: —']
    })(),
    'Usage:',
    ...useLines(s.memory).map(line => `・${line}`),
    `Running workflows: ${running.length > 0 ? running.join(', ') : 'none'}`,
    `Subagents: ${s.agents.length === 0 ? 'none' : ''}`,
    ...s.agents.map(a => `・${clip(a.label, 40)}　${fullModelName(a.model) || '—'} · ${a.effort || '—'} · ${elapsed(s.now - a.startedAt)}`),
    ...spendLines(s).map(line => line.text),
    ...serviceLines(s).map(line => line.text),
    ...(s.project ? [`Project ${s.project.name} (${s.project.count} sessions):`, ...projectLines(s).map(line => `・${line}`)] : []),
  ]
  return lines.join('\n')
}
