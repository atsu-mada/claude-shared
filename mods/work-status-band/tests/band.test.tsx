import { expect, test } from 'claude-code/testing'

import { WEEKLY_COLORS, weeklyLevel, lenienceOf, savingRatio, weeklyLines, weeklyColor, estimateFor, parseEstimate, weeklyUsedText, hoursText, timeAtShare, backfillKey, backfillNote, parseBackfill, sizeText, costItems, costRow, gridLines, markdownTable, sectionTitles, meters, useLines, useTable, parseProject, parseServices, serviceRowColors, GENRE_COLORS, svgTable, fitText, serviceRowTints, SVG_SERVICE_COLUMNS, projectLines, projectTable, boxShares, quantity, serviceLines, serviceTable, serviceText, displayModel, linkedSessions, parseMemory, usedMark, domainOf, expectedShare, guardRunsAfter, guardText, mascotSvgSource, meterRow, weeklyRow, spendTable, summaryRow, elapsed, paceLines, paceMark, paceOf, parseWeights, reconcileAgents, requestUsd, resetText, runningChips, spendLines, spendSummary, statusText, sumRows, tokens, weeklyOf, widgetRecord } from '../hooks/register'

const BAND = {
  plugin: 'work-status-band',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isWorking: false,
    maxRows: 12,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 11 },
    view: {},
  },
} as const

const PRICING = {
  models: {
    'claude-opus-5-5': { input: 4, cache_write_5m: 5, cache_write_1h: 8, cache_read: 0.2, output: 20 },
    'claude-sonnet-5-5': { input: 2, cache_write_5m: 2.5, cache_write_1h: 4, cache_read: 0.1, output: 10 },
    'claude-haiku-5-5': {
      tiers: [
        { max_prompt_tokens: 100000, input: 0.1, cache_write_5m: 0.125, cache_write_1h: 0.2, cache_read: 0.01, output: 0.5 },
        { max_prompt_tokens: null, input: 0.5, cache_write_5m: 0.625, cache_write_1h: 1, cache_read: 0.05, output: 2.5 },
      ],
    },
  },
}

test('helpers name models, price requests and shorten numbers', async () => {
  expect(displayModel('claude-sonnet-5-5')).toBe('Sonnet 5.5')
  expect(displayModel('claude-opus-5-5[1m]')).toBe('Opus 5.5')
  expect(displayModel('claude-fable-5-1')).toBe('Fable 5.1')
  expect(displayModel('opus')).toBe('Opus')
  const none = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }
  expect(requestUsd(PRICING, 'claude-opus-5-5[1m]', { ...none, input: 1_000_000, output: 1_000_000 })).toEqual({ input: 4, output: 20, cacheRead: 0, cacheWrite: 0 })
  // Cache reads and both kinds of cache writes are charged at their own rates.
  expect(requestUsd(PRICING, 'claude-opus-5-5', { ...none, cacheRead: 1_000_000, cacheWrite5m: 1_000_000, cacheWrite1h: 1_000_000 }))
    .toEqual({ input: 0, output: 0, cacheRead: 0.2, cacheWrite: 13 })
  expect(requestUsd(PRICING, 'claude-haiku-5-5', { ...none, input: 200_000 }).input).toBe(0.1)
  expect(requestUsd(PRICING, 'unknown-model', { ...none, input: 1, output: 1 })).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  expect(tokens(1_234)).toBe('1.2k')
  expect(tokens(2_500_000)).toBe('2.5M')
  expect(domainOf('video-prompt-review')).toBe('video')
  expect(elapsed(42_000)).toBe('42s')
  expect(elapsed(75_000)).toBe('1m15s')
})

test('usage rows are summed by family and drawn for the parent and the subagents', async () => {
  const main = sumRows(PRICING, [
    ['claude-opus-5-5', 100, 10_000, 1_000_000, 0, 100_000],
    ['claude-opus-5-5[1m]', 16, 26_919, 8_637_100, 0, 298_585],
  ])
  const sub = sumRows(PRICING, [['claude-sonnet-5-5', 20, 16_347, 1_114_056, 181_304, 0]])
  expect(Object.keys(main)).toEqual(['Opus'])
  expect(main.Opus?.cacheWrite).toBe(398_585)
  const s = { spend: { main, sub, subCount: 1 }, usdJpy: 156.8, rateDate: '2026-10-23' }
  // The numbers of a real session: parent ¥918, one Sonnet subagent ¥114 (its 5-minute cache writes ¥71).
  expect(spendSummary(s)).toBe('¥1,032 (parent ¥918 · subagents ¥114)')
  const lines = spendLines(s).map(l => l.text)
  expect(lines[0]).toBe('This session (API price, $1 = ¥156.80 on 2026-10-23)')
  expect(lines).toContain('　Parent')
  expect(lines).toContain('　　Opus  　in 116 ¥0 · out 36.9k ¥116 · cache read 9.6M ¥302 · write 398.6k ¥500　¥918')
  expect(lines).toContain('　Subagents (1)')
  expect(lines).toContain('　　Sonnet　in 20 ¥0 · out 16.3k ¥26 · cache read 1.1M ¥17 · write 181.3k ¥71　¥114')
  expect(lines.filter(l => l.endsWith('　—'))).toHaveLength(6)
  expect(lines.at(-1)).toBe('　Claude total　in ¥0 · out ¥141 · cache read ¥320 · write ¥571　¥1,032')
  expect(spendSummary({ spend: { main: {}, sub: {}, subCount: 0 }, usdJpy: 150 })).toBe('')
  // The table form of the same numbers.
  const table = spendTable(s)
  expect(table[0]).toEqual({ cells: ['', 'Input', 'Output', 'Cache read', 'Cache write', 'Subtotal'], kind: 'header' })
  expect(table[1]).toEqual({ cells: ['Parent', '', '', '', '', '¥918'], kind: 'group' })
  expect(table.find(r => r.cells[0] === '　Opus' && r.kind === 'model')?.cells).toEqual(['　Opus', '¥0', '¥116', '¥302', '¥500', '¥918'])
  expect(table.find(r => r.kind === 'group' && r.cells[0].startsWith('Subagents'))?.cells).toEqual(['Subagents (1)', '', '', '', '', '¥114'])
  expect(table.filter(r => r.kind === 'empty')).toHaveLength(6)
  expect(table.at(-1)).toEqual({ cells: ['Claude total', '¥0', '¥141', '¥320', '¥571', '¥1,032'], kind: 'total' })
})

// Even weights: every hour of the week the same.
const EVEN = Array.from({ length: 168 }, () => 1 / 168)
// Monday 0:00 to 18:00 JST weighs 3 (1/6 each hour); every other hour weighs 0.
const MONDAY_DAY = Array.from({ length: 168 }, (_, i) => (i < 18 ? 1 / 6 : 0))
// The week of 2026-10-25 (JST) resets at Sunday 11/1 0:00 JST.
const RESET = '2026-10-31T14:59:59.633Z'
const at = (iso: string) => Date.parse(iso)
const near = (a: number, b: number) => expect(Math.abs(a - b) < 1e-3).toBe(true)

test('the expected share follows the weights hour by hour', async () => {
  const reset = at(RESET)
  // Even weights: Monday 18:10 JST is 42 h 10 m into the week, the same as plain time.
  near(expectedShare(EVEN, 540, reset, at('2026-10-26T09:10:00Z')), (42 + 10 / 60) / 168)
  // All the weight is Monday 0-18 JST: none by Sunday night, half by 9:00, all by 18:00 and after.
  near(expectedShare(MONDAY_DAY, 540, reset, at('2026-10-25T14:00:00Z')), 0)
  near(expectedShare(MONDAY_DAY, 540, reset, at('2026-10-26T00:00:00Z')), 1.5)
  near(expectedShare(MONDAY_DAY, 540, reset, at('2026-10-27T00:00:00Z')), 3)
  // Outside the window it stops at the edges.
  near(expectedShare(EVEN, 540, reset, at('2026-11-05T00:00:00Z')), 1)
})

test('the pace is over, under, or too early to judge', async () => {
  const weights = { weights: EVEN, utcOffsetMinutes: 540, from: '2026-09-25', to: '2026-10-26', generatedAt: '2026-10-26T21:36:35+09:00' }
  const now = at('2026-10-26T09:10:00Z') // Monday 18:10 JST, 25.1% of the week
  const over = paceOf({ weekly: { percentUsed: 30, resetsAt: RESET }, paceWeights: weights, now })
  expect(over?.ratio).toBe(20)
  expect(paceMark(over!)).toEqual({ text: '▲20%', color: 'success' })
  const under = paceOf({ weekly: { percentUsed: 20, resetsAt: RESET }, paceWeights: weights, now })
  expect(paceMark(under!)).toEqual({ text: '▼20%', color: 'success' })
  const even = paceOf({ weekly: { percentUsed: 25.1, resetsAt: RESET }, paceWeights: weights, now })
  expect(paceMark(even!).text).toBe('±0%')
  // Sunday 2:00 JST: 1.2% expected, too early.
  const early = paceOf({ weekly: { percentUsed: 1, resetsAt: RESET }, paceWeights: weights, now: at('2026-10-24T17:00:00Z') })
  expect(early?.ratio).toBeNull()
  expect(paceMark(early!)).toEqual({ text: 'too early' })
  // Without weights the plain time share stands in.
  expect(paceOf({ weekly: { percentUsed: 30, resetsAt: RESET }, paceWeights: null, now })?.isWeighted).toBe(false)
  expect(paceOf({ weekly: null, paceWeights: weights, now })).toBeNull()

  const lines = paceLines({ weekly: { percentUsed: 30, resetsAt: RESET }, paceWeights: weights, now })
  expect(lines?.head).toBe('Used 30% · usual by now 25.1% · ')
  // 4.9 points over with 74.9 of the usual rest left: a saving ratio of 7%, green (2026-11-12).
  expect(lines?.mark).toEqual({ text: '+4.9% over pace (of the week) · ⏩8.2h ahead of the usual pace · saving 7% of the usual rest (green ≤10%, yellow ≤30%)', color: 'success' })
  // The margin: the remaining share minus the remaining share the usual pace leaves by now, both
  // in percent of the whole week.
  expect(usedMark(over!)).toEqual({ text: '30% used · pace 25.1% · +4.9% · ⏩8.2h', color: 'success' })
  expect(usedMark(under!)).toEqual({ text: '20% used · pace 25.1% · −5.1% · ⏪8.6h', color: 'success' })
  expect(usedMark(even!)).toEqual({ text: '25% used · pace 25.1% · ±0.0% · ±0.0h', color: 'success' })
  expect(usedMark(early!)).toEqual({ text: '1% used too early' })
  expect(paceLines({ weekly: { percentUsed: 20, resetsAt: RESET }, paceWeights: weights, now })?.mark).toEqual({ text: '−5.1% under pace (of the week) · ⏪8.6h behind the usual pace', color: 'success' })
  // Hours: when the usual pace reaches the usage, less now (8.2 h = 4.9% of 168 h with even weights).
  expect(Math.abs(over!.hoursAhead! - (30 - 100 * (42 + 10 / 60) / 168) * 1.68)).toBeLessThan(1 / 60)
  expect(early?.hoursAhead).toBeNull()
  // Uneven weights: all of Monday 0-18 JST. 50% used at Monday 3:00 JST is where the pace is at 9:00.
  const monday = { ...weights, weights: MONDAY_DAY.map(x => x / 3) }
  const mon = paceOf({ weekly: { percentUsed: 50, resetsAt: RESET }, paceWeights: monday, now: at('2026-10-25T18:00:00Z') })
  expect(Math.abs(mon!.hoursAhead! - 6)).toBeLessThan(1 / 60)
  // More than the pace reaches by the reset: counted to the reset and marked.
  const capped = paceOf({ weekly: { percentUsed: 101, resetsAt: RESET }, paceWeights: weights, now })
  expect(capped?.isAheadCapped).toBe(true)
  expect(hoursText(capped!)).toBe('⏩≥125.8h')
  expect(Math.abs(timeAtShare(t => t / 7_200_000, 0.5, 0, 7_200_000) - 3_600_000)).toBeLessThanOrEqual(60_000)
  // Near the reset the margin stays a plain difference (no division by a tiny remaining share).
  const late = paceOf({ weekly: { percentUsed: 90, resetsAt: RESET }, paceWeights: weights, now: at('2026-10-31T14:30:00Z') })
  expect(usedMark(late!)).toEqual({ text: '90% used · pace 99.7% · −9.7% · ⏪16.3h', color: 'success' })
  expect(lines?.tail).toBe(' · resets Sun 11/1 0:00')
  expect(lines && 'note' in lines).toBe(false)
  expect(resetText(at(RESET), 540)).toBe('Sun 11/1 0:00')
})

test('the weekly percent is refined by the spend estimate of the same window and whole percent', async () => {
  const weights = { weights: EVEN, utcOffsetMinutes: 540, from: '2026-09-25', to: '2026-10-26', generatedAt: '2026-10-26T21:36:35+09:00' }
  const now = at('2026-10-26T09:10:00Z')
  const raw = JSON.stringify({ ok: true, estimate: 30.6, reported: 30, resetsAt: '2026-10-31T14:59:59.633Z', usdPerPercent: 30.1, usdNow: 921, steps: 2, at: '2026-10-26T09:09:00Z' })
  const est = parseEstimate(raw)!
  expect(est.estimate).toBe(30.6)
  expect(parseEstimate(JSON.stringify({ ok: false, reason: 'no weekly reading' }))).toBeNull()
  expect(parseEstimate('nonsense')).toBeNull()
  const weekly = { percentUsed: 30, resetsAt: RESET }
  expect(estimateFor(weekly, est)).toBe(30.6)
  // Another whole percent or another window: the reading stands.
  expect(estimateFor({ ...weekly, percentUsed: 31 }, est)).toBeNull()
  expect(estimateFor({ ...weekly, resetsAt: '2026-11-07T15:00:00Z' }, est)).toBeNull()
  const p = paceOf({ weekly, weeklyEstimate: est, paceWeights: weights, now })!
  expect(p.isEstimated).toBe(true)
  expect(p.reported).toBe(30)
  expect(weeklyUsedText(p)).toBe('≈30.6%')
  expect(usedMark(p).text).toMatch(/^≈30\.6% used · pace 25\.1% · \+5\.5% · ⏩/)
  expect(paceLines({ weekly, weeklyEstimate: est, paceWeights: weights, now })?.head).toBe('Used ≈30.6% (reported 30%) · usual by now 25.1% · ')
  expect(weeklyUsedText(paceOf({ weekly, paceWeights: weights, now })!)).toBe('30%')
})

test('the weekly window and the weights file are read safely', async () => {
  expect(weeklyOf([{ kind: 'five_hour', percentUsed: 3, resetsAt: 'x' }, { kind: 'seven_day', percentUsed: 26, resetsAt: RESET }]))
    .toEqual({ percentUsed: 26, resetsAt: RESET })
  expect(weeklyOf([])).toBeNull()
  expect(parseWeights(JSON.stringify({ weights: EVEN, utcOffsetMinutes: 540, from: 'a', to: 'b', generatedAt: 'c' }))?.weights.length).toBe(168)
  expect(parseWeights(JSON.stringify({ weights: [1, 2] }))).toBeNull()
  expect(parseWeights('not json')).toBeNull()
  expect(parseWeights(undefined)).toBeNull()
})

test('the lines carry the branch, the pace with CPU and memory, and the spend', async ($, on) => {
  const value = {
    branch: 'feature/patchwork-dead-graph-20261001', dirtyCount: 0, mainModel: 'claude-opus-5-5', mainEffort: 'medium',
    settings: [], workflows: [], running: [], agents: [], rateDate: '', usdJpy: 150,
    now: at('2026-10-26T09:10:00Z'),
    weekly: { percentUsed: 30, resetsAt: RESET },
    paceWeights: { weights: EVEN, utcOffsetMinutes: 540, from: '2026-09-25', to: '2026-10-26', generatedAt: '' },
    spend: { main: sumRows(PRICING, [['claude-opus-5-5', 0, 50_000, 0, 0, 0]]), sub: {}, subCount: 0 },
    memory: { systemPct: 11, sessionPct: 1.2, sessionMb: 779, cpuSystemPct: 18.4, cpuSessionPct: 2.43 },
    services: [] as ReturnType<typeof parseServices>,
  }
  // Draw the two lines with a Text that keeps its color and text, and read them back.
  const Text = (props: { color?: string; children?: unknown[] }) => ({
    text: (props.children ?? []).flat().join(''),
    color: props.color,
  })
  const read = (items: unknown[]) => items as { text: string; color?: string }[]
  const first = read(summaryRow(value, Text)).map(i => i.text)
  expect(first).toEqual(['⎇ feature/patchwork-dead-graph-20261001'])
  // The weekly item has a line of its own; none before the first reading.
  expect(read(weeklyRow(value, Text))).toEqual([{ text: 'Week 30% used · pace 25.1% · +4.9% · ⏩8.2h', color: 'success' }])
  expect(weeklyRow({ ...value, weekly: null }, Text)).toEqual([])
  const second = read(meterRow(value, Text))
  expect(second).toEqual([
    { text: 'CPU 18%', color: undefined },
    { text: '│', color: undefined },
    { text: 'Memory 11%', color: undefined },
  ])
  // The machine's CPU, GPU, and memory in that order, each red at its alert level.
  const busy = { systemPct: 90, sessionPct: 3, sessionMb: 2000, cpuSystemPct: 95, cpuSessionPct: 40, gpuSystemPct: 81, gpuSessionPct: 2 }
  expect(read(meterRow({ ...value, memory: busy }, Text)))
    .toEqual([
      { text: 'CPU 95%', color: 'error' },
      { text: '│', color: undefined },
      { text: 'GPU 81%', color: 'error' },
      { text: '│', color: undefined },
      { text: 'Memory 90%', color: 'error' },
    ])
  // Older readings without CPU or GPU still draw the memory alone.
  expect(meters({ systemPct: 11, sessionPct: 1.2, sessionMb: 779 }).map(m => m.text)).toEqual(['Memory 11%'])
  // The details' table: the machine, this session with its children, and this session alone.
  const family = { count: 2, running: 1, cpu: 5.25, mem: 3.1, mb: 2400, gpu: 12 }
  expect(useTable({ ...busy, family }).map(r => r.cells)).toEqual([
    ['', 'CPU', 'GPU', 'Memory', 'Disk'],
    ['Machine', '95%', '81%', '90%', '—'],
    ['This session + 2 children (1 running)', '5.3%', '12.0%', '3.1% (2,400 MB)', '—'],
    ['This session', '40.0%', '2.0%', '3.0% (2,000 MB)', '—'],
  ])
  expect(useTable({ systemPct: 11, sessionPct: 1.2, sessionMb: 779 })[2]?.cells).toEqual(['This session + children (none)', '—', '—', '1.2% (779 MB)', '—'])
  // Free disk space follows memory, red at 10% free or less; the table shows it against the disk's size.
  const disk = { ...busy, diskFreeBytes: 321_724_170_240, diskTotalBytes: 994_662_584_320, intervalSec: 14.6 }
  expect(meters(disk).at(-1)).toEqual({ key: 'disk', text: 'Disk 322 GB free', isAlert: false })
  expect(meters({ ...disk, diskFreeBytes: 90e9 }).at(-1)?.isAlert).toBe(true)
  expect(useTable(disk)[1]?.cells[4]).toBe('322 GB free / 995 GB')
  expect(useLines(disk)[0]).toBe('Machine: CPU 95% · GPU 81% · Memory 90% · Disk 322 GB free / 995 GB')
  expect(sectionTitles({ ...value, memory: disk, services: [] }).use.note).toBe('CPU · GPU averaged over the last 15 s · Memory and disk now')
  expect(sizeText(2.4e12)).toBe('2.4 TB')
  expect(parseMemory(JSON.stringify(disk))?.diskFreeBytes).toBe(321_724_170_240)
  expect(useLines({ ...busy, family })[0]).toBe('Machine: CPU 95% · GPU 81% · Memory 90%')
  expect(useTable(null)).toEqual([])
  // Each table has a heading saying what it covers.
  const titles = sectionTitles({ ...value, serviceFamily: 2, services: [] })
  expect(titles.use.title).toBe('Usage')
  expect(titles.claude.note).toMatch(/^This session \(API price/)
  expect(titles.generation.note).toBe('This session + 2 child sessions')
  expect(sectionTitles({ ...value, services: [] }).generation.note).toBe('This session')
  // Where the font is proportional the tables are markdown tables, so their lines meet.
  expect(markdownTable(useTable({ ...busy, family }), { label: (row, i, c) => (i === 0 && c === 0 ? 'Usage' : (row.cells[c] ?? '')) }).split('\n').slice(0, 3))
    .toEqual(['| Usage | CPU | GPU | Memory | Disk |', '| :--- | ---: | ---: | ---: | ---: |', '| Machine | 95% | 81% | 90% | — |'])
  expect(markdownTable([{ cells: ['', 'a|b'], kind: 'header' }, { cells: ['合計', '¥1'], kind: 'total' }], { bold: row => row.kind === 'total' }))
    .toBe('|   | a\\|b |\n| :--- | ---: |\n| **合計** | **¥1** |')
  // Faint lines go under the header, between groups, and over each total.
  expect(gridLines([{ cells: [], kind: 'header' }, { cells: [], kind: 'group' }, { cells: [], kind: 'service' }, { cells: [], kind: 'total' }, { cells: [], kind: 'group' }, { cells: [], kind: 'total' }]))
    .toEqual(['row', 'rule', 'row', 'row', 'rule', 'row', 'rule', 'row', 'rule', 'row'])
  // Third line: Claude, and generation at ¥0 until a service is used.
  expect(read(costRow(value, Text)).map(i => i.text)).toEqual(['Claude ¥150', '│', 'Gen AI ¥0'])
  expect(parseMemory('{"systemPct": 11, "sessionPct": 1.2, "sessionMb": 779}')).toEqual({
    systemPct: 11, sessionPct: 1.2, sessionMb: 779, cpuSystemPct: null, cpuSessionPct: null, gpuSystemPct: null, gpuSessionPct: null, intervalSec: null, diskFreeBytes: null, diskTotalBytes: null, family: null,
  })
  expect(parseMemory('{"systemPct": 20, "gpuSystemPct": 7, "family": {"count": 3, "running": 2, "cpu": 1.5, "mem": 2, "mb": 900, "gpu": 0}}')?.family)
    .toEqual({ count: 3, running: 2, cpu: 1.5, mem: 2, mb: 900, gpu: 0 })
  expect(parseMemory('{"systemPct": 20, "family": {"count": 0}}')?.family).toBeNull()
  expect(parseMemory('{"systemPct": null, "sessionPct": null, "cpuSystemPct": 12.5}')?.cpuSystemPct).toBe(12.5)
  expect(parseMemory('{"systemPct": null, "sessionPct": null}')).toBeNull()
  expect(parseMemory('oops')).toBeNull()
  // Before any reading, the second line is empty and is not drawn.
  expect(meterRow({ ...value, weekly: null, memory: null, spend: { main: {}, sub: {}, subCount: 0 } }, Text)).toEqual([])
})

test('the band starts folded and opens on the toggle', async $ => {
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ text: /agents/ })).toBeUndefined()
    expect(await ui.find({ text: /Subagents/ })).toBeUndefined()

    expect(await ui.find({ text: /▶ Details/ })).toBeDefined()
    await ui.press({ key: 'toggle' })
    expect(await ui.find({ text: /Subagents/ })).toBeDefined()
    expect(await ui.find({ text: /Opus/ })).toBeDefined()
    expect(await ui.find({ text: /total/ })).toBeDefined()

    await ui.press({ key: 'toggle' })
    expect(await ui.find({ text: /Subagents/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('a spawned subagent is listed with its model', async ($, on) => {
  on('clock.now', () => ({ value: 1_000 }))
  on('agent.spawn', () => ({ agentId: 'agent-1', model: 'claude-sonnet-5-5' }))
  await $.agent.spawn({ prompt: 'find the settings', description: '設定を検索', subagentType: 'Explore' })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    await ui.press({ key: 'toggle' })
    expect(await ui.find({ text: /Explore · 設定を検索.*Sonnet 5.5/ })).toBeDefined()
    await ui.press({ key: 'toggle' })
    await ui.unmount()
  }
})

test('the work-status pane draws the details on a phone and on the desktop', async $ => {
  for (const surface of ['mobile', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'work-status-band',
      surface,
      component: 'Pane',
      requestId: 'work-status',
      props: {
        title: '作業状況',
        isFocused: false,
        bodyColumns: 40,
        placement: 'inline',
        scroll: { offset: 0, bodyRows: 30 },
        view: {},
      },
    })
    expect(await ui.find({ text: /Subagents/ })).toBeDefined()
    expect(await ui.find({ text: /total/ })).toBeDefined()
    await ui.unmount()
  }
})

test('the /work-status reply carries the status as text', async () => {
  const text = statusText({
    branch: 'develop', dirtyCount: 2, mainModel: 'claude-opus-5-5', mainEffort: 'medium', settings: ['size: medium'],
    workflows: [], running: [], agents: [], now: 0, usdJpy: 150, rateDate: '2026-10-22', weekly: null, paceWeights: null,
    spend: { main: sumRows(PRICING, [['claude-opus-5-5', 0, 50_000, 0, 0, 0]]), sub: {}, subCount: 0 },
  })
  expect(text).toContain('Branch: develop (2 uncommitted)')
  expect(text).toContain('Main: Opus 5.5 · medium')
  expect(text).toContain('¥150')
  expect(text.indexOf('Fable')).toBeLessThan(text.indexOf('Opus  '))
})

test('the widget record carries what the iPhone widget shows', async () => {
  const record = widgetRecord({
    branch: 'develop', dirtyCount: 1, mainModel: 'claude-opus-5-5', mainEffort: 'medium', settings: [],
    workflows: [], now: 5, usdJpy: 150, rateDate: '', weekly: null, paceWeights: null,
    running: [{ name: 'build-audit', runId: 'wf_1', taskId: 't', isCandidate: false, startedAt: 0 }],
    agents: [{ id: 'a', label: 'review', model: 'claude-sonnet-5-5', effort: '', runId: 'wf_1', startedAt: 1 }],
    spend: {
      main: sumRows(PRICING, [['claude-opus-5-5', 0, 10_000, 0, 0, 0]]),
      sub: sumRows(PRICING, [['claude-sonnet-5-5', 0, 10_000, 0, 0, 0]]),
      subCount: 1,
    },
  }, 'sid', '/repo')
  expect(record).toEqual({
    sessionId: 'sid', cwd: '/repo', updatedAt: 5, ended: false, branch: 'develop', dirtyCount: 1,
    model: 'Opus 5.5 medium', running: [{ name: 'build-audit', agents: 1 }],
    agents: [{ label: 'review', model: 'Sonnet 5.5', startedAt: 1 }], usd: 0.2 + 0.1, usdJpy: 150,
  })
})

test('only running workflows get a chip, once each, in the mascot color', async () => {
  const run = (name: string, runId: string) => ({ name, runId, taskId: runId, isCandidate: false, startedAt: 0 })
  const chips = runningChips({
    branch: '', dirtyCount: 0, mainModel: '', mainEffort: '', settings: [], now: 0, usdJpy: 0, rateDate: '', spend: { main: {}, sub: {}, subCount: 0 }, weekly: null, paceWeights: null,
    workflows: [
      { name: 'build-audit', mascot: 'つむぎ', isCandidateDifferent: false },
      { name: 'sns-post-copy', mascot: 'ことり', isCandidateDifferent: false },
      { name: 'sns-post-prep', mascot: 'ことり', isCandidateDifferent: false },
    ],
    running: [run('sns-post-copy', 'wf_1'), run('sns-post-copy', 'wf_2')],
    agents: [{ id: 'a', label: 'x', model: '', effort: '', runId: 'wf_2', startedAt: 0 }],
  })
  expect(chips).toEqual([{ name: 'sns-post-copy', text: ' ● ことり · sns-post-copy · 1 agent ', color: '#2F8FCB' }])
})

test('agents are reconciled with the agent list', async () => {
  const agent = (id: string, runId = '', startedAt = 0) => ({ id, label: id, model: '', effort: '', runId, startedAt })
  const run = { name: 'build-audit', runId: 'wf_1', taskId: 't', isCandidate: false, startedAt: 0 }
  const listed = [
    { id: 'done', type: 'Explore', description: 'd', status: 'completed' },
    { id: 'live', type: 'Explore', description: 'l', status: 'running' },
    { id: 'missed', type: 'general-purpose', description: '設定を検索', status: 'running' },
  ]
  const now = 60_000
  const out = reconcileAgents(
    [agent('done'), agent('live'), agent('gone'), agent('wf-a', 'wf_1'), agent('wf-unrecorded', 'wf_2', 1_000)],
    [run], listed, now)
  expect(out.map(a => a.id)).toEqual(['live', 'wf-a', 'wf-unrecorded', 'missed'])
  expect(out[3]?.label).toBe('general-purpose · 設定を検索')
  // Without a list (the call failed), nothing that is not a workflow's is dropped.
  expect(reconcileAgents([agent('gone')], [], undefined, now).map(a => a.id)).toEqual(['gone'])
  // A workflow agent whose run was never recorded is dropped after the run limit.
  expect(reconcileAgents([agent('old', 'wf_9')], [], [], 4 * 60 * 60 * 1000)).toEqual([])
})

test('the memory guard runs that stopped sessions are read after the marker', async () => {
  const log = [
    '{"at": "2026-10-22T23:21:21+0900", "event": "stopped", "pid": 1, "mb": 29}',
    '{"at": "2026-10-22T23:21:23+0900", "event": "run", "free_before": 18, "free_after": 25, "stopped": 1, "freed_mb": 29}',
    '{"at": "2026-10-22T23:26:23+0900", "event": "run", "free_before": 25, "free_after": 31, "stopped": 2, "freed_mb": 300}',
    '{"at": "2026-10-22T23:31:23+0900", "event": "run", "free_before": 19, "free_after": 19, "stopped": 0, "freed_mb": 0}',
    'not json',
  ].join('\n')
  expect(guardRunsAfter(log, '').map(r => r.stopped)).toEqual([1, 2])
  expect(guardRunsAfter(log, '2026-10-22T23:21:23+0900').map(r => r.at)).toEqual(['2026-10-22T23:26:23+0900'])
  expect(guardText(guardRunsAfter(log, ''))).toBe('空きメモリ 18% → 31%。放置中のセッション 3 個のプロセスを止めました（約329MB）。開けば復帰します。')
})

test('a mascot picture is wrapped in a rounded 56 px svg', async () => {
  const svg = mascotSvgSource('AAAA')
  expect(svg.startsWith('<svg')).toBe(true)
  expect(svg).toContain('href="data:image/jpeg;base64,AAAA"')
  expect(svg).toContain('rx="9"')
})

test('generation is priced at the rate of its time, grouped by genre, tabled, and totalled', async () => {
  const services = parseServices([
    // A flat subscription: runs priced as the month's fee over the month's runs.
    { id: 'grok', label: 'Grok', kind: 'api', genre: 'agent', billing: 'flat', unit: 'runs', countedBy: 'grok CLI runs', amount: 10, jobs: 10, yen: 308, unpriced: 0, usd: 0, rates: [30.8], rateNow: 14.65, sources: ['reported'] },
    // Not used: still listed, with the rate in force now.
    { id: 'suno', label: 'Suno', kind: 'api', genre: 'audio', billing: 'sub', unit: 'cr', countedBy: 'usage.py log', amount: 0, jobs: 0, yen: 0, unpriced: 0, usd: 0, rates: [], rateNow: 0.45, sources: [] },
    // Subscription credits: 1,075 priced at the rate then in force (¥209), 1,000 with no rate yet.
    { id: 'magnific-video', label: 'Magnific', kind: 'api', genre: 'video', billing: 'sub', unit: 'cr', countedBy: 'credits in MCP results', amount: 2075, jobs: 3, yen: 208.55, unpriced: 1000, usd: 0, rates: [0.194], sources: ['reported'] },
    // Priced by the plan's credits (¥100) and, for a job no plan covered, by the API price ($0.50).
    { id: 'elevenlabs', label: 'ElevenLabs', kind: 'api', genre: 'audio', billing: 'sub', unit: 'cr', countedBy: 'credits and price in MCP results', amount: 4000, jobs: 2, yen: 100, unpriced: 0, usd: 0.5, rates: [0.025], sources: ['reported'] },
    // API tokens at a USD token rate, listed before the subscriptions of its genre.
    { id: 'byteplus', label: 'Seedance (BytePlus)', kind: 'api', genre: 'video', billing: 'api', unit: 'tok', countedBy: 'tokens in script output', amount: 1_484_150, jobs: 12, yen: 1453.2, unpriced: 0, usd: 0, rates: [0.0009792], sources: ['reported'] },
    { id: 'broken' },
    'nonsense',
  ])
  expect(services.map(s => s.id)).toEqual(['grok', 'suno', 'magnific-video', 'elevenlabs', 'byteplus'])
  const spend = { main: sumRows(PRICING, [['claude-opus-5-5', 0, 50_000, 0, 0, 0]]), sub: {}, subCount: 0 }
  expect(costItems({ spend, usdJpy: 150, services })).toEqual(['Claude ¥150', 'Gen AI ¥2,145+'])
  expect(serviceText({ usdJpy: 150 }, services[2]!)).toBe('Magnific ¥209＋1,000cr')
  // Old snapshots that still carry credits and unpricedCredits read the same way.
  const old = parseServices([{ id: 'magnific', label: 'Magnific', kind: 'api', credits: 2075, jobs: 3, yen: 0, unpricedCredits: 2075 }])
  expect(costItems({ spend, usdJpy: 150, services: old })[1]).toBe('Gen AI rate unknown')
  // Genres in order, each with its subtotal; services in the order given; unused ones dimmed.
  const table = serviceTable({ usdJpy: 150, services })
  expect(table.map(r => r.cells)).toEqual([
    ['', 'Billing', 'Used', 'Rate', 'Cost', 'Counted by'],
    ['AI agents', '', '', '', '¥308', ''],
    ['　Grok', 'Flat', '10 runs', '¥30.8/run', '¥308', 'grok CLI runs'],
    ['Audio', '', '', '', '¥175', ''],
    ['　Suno', 'Sub', '—', '¥0.45/cr', '—', 'usage.py log'],
    ['　ElevenLabs', 'Sub', '4,000cr', '¥0.025/cr', '¥175', 'credits and price in MCP results'],
    ['Video', '', '', '', '¥1,662+', ''],
    ['　Magnific', 'Sub', '2,075cr', '¥0.194/cr', '¥209+', 'credits in MCP results'],
    ['　Seedance (BytePlus)', 'API', '1,484k tok', '¥0.979/ktok', '¥1,453', 'tokens in script output'],
    ['Gen AI total', '', '', '', '¥2,145+', ''],
  ])
  expect(table.find(r => r.cells[0] === '　Suno')?.kind).toBe('idle')
  // A price in input and output tokens is shown as written.
  const tokens2 = parseServices([{ id: 'gemini', label: 'Gemini API', kind: 'api', genre: 'agent', billing: 'api', unit: 'tok', amount: 5649, jobs: 2, yen: 0, unpriced: 0, usd: 0.048, rates: [], rateNote: '$2/$12 per 1M in/out', sources: ['reported'] }])
  expect(serviceTable({ usdJpy: 150, services: tokens2 })[2]?.cells).toEqual(['　Gemini API', 'API', '5,649 tok', '$2/$12 per 1M in/out', '¥7', 'reported'])
  // The plain lines leave out the services not used.
  expect(serviceLines({ usdJpy: 150, services }).map(l => l.text)).not.toContain('　Suno　Sub · ¥0.45/cr · usage.py log')
  expect(serviceLines({ usdJpy: 150, services }).map(l => l.text)[1]).toBe('　Grok　Flat · 10 runs · ¥30.8/run · ¥308 · grok CLI runs')
  // No generation yet still shows the generation total, at ¥0.
  expect(serviceTable({ usdJpy: 150, services: [] }).map(r => r.cells[0])).toEqual(['', 'Gen AI total'])
  expect(costItems({ spend, usdJpy: 150, services: [] })).toEqual(['Claude ¥150', 'Gen AI ¥0'])
  // The sessions started from this one count toward Claude's total.
  const withChild = { ...spend, child: sumRows(PRICING, [['claude-opus-5-5', 0, 50_000, 0, 0, 0]]), childCount: 2 }
  expect(costItems({ spend: withChild, usdJpy: 150, services: [] })[0]).toBe('Claude ¥300')
  expect(spendTable({ spend: withChild, usdJpy: 150 }).map(r => r.cells[0])).toContain('Child sessions (2)')
  expect(spendTable({ spend: withChild, usdJpy: 150 }).at(-1)?.cells[5]).toBe('¥300')
  // With sessions started from this one, the header says they are included.
  const withChildren = serviceTable({ usdJpy: 150, services, serviceFamily: 2 })
  expect(withChildren[0]?.cells[0]).toBe('incl. 2 child sessions')
  expect(withChildren[1]?.cells[0]).toBe('AI agents')
  expect(serviceLines({ usdJpy: 150, services, serviceFamily: 2 })[0]?.text).toBe('Gen AI (incl. 2 child sessions)')
  expect(serviceLines({ usdJpy: 150, services, serviceFamily: 2 }).map(l => l.text).find(t => t.startsWith('Gen AI total'))).toMatch(/^Gen AI total　¥/)
  expect(quantity(12.34, 'GPU min')).toBe('12.3 GPU min')
  expect(quantity(1040, 'Tapies')).toBe('1,040 Tapies')
  // A USD balance priced at the yen paid per dollar; a service with no genre goes under Other.
  const paid = parseServices([{ id: 'minimax', label: 'MiniMax', kind: 'api', billing: 'api', unit: 'USD', amount: 10.78, jobs: 1, yen: 1766.8, unpriced: 0, usd: 0, rates: [], yenPerUsd: [164.2], sources: ['log'] }])
  expect(serviceTable({ usdJpy: 150, services: paid }).slice(1, 3).map(r => r.cells)).toEqual([
    ['Other', '', '', '', '¥1,767', ''],
    ['　MiniMax', 'API', '$10.78', '$1=¥164.2', '¥1,767', 'log'],
  ])
})

test('the backfill lists Chrome work with no recorded credits, once per service and session', () => {
  const raw = JSON.stringify({ found: 3, pending: [{ service: 'pixverse', label: 'PixVerse', session: 'local_a', title: 'Test takes', first: '2026-10-30T22:31:00.000Z', last: '2026-10-31T01:33:00.000Z', actions: 390 }, { label: 'no service' }] })
  const pending = parseBackfill(raw)
  expect(pending).toHaveLength(1)
  expect(backfillKey(pending[0]!)).toBe('pixverse:local_a')
  const note = backfillNote(pending, '/band/hooks/usage.py')
  expect(note).toContain('- PixVerse (`pixverse`) in "Test takes" (session local_a): 2026-10-30 22:31 – 2026-10-31 01:33 UTC, 390 Chrome actions')
  expect(note).toContain('python3 -I /band/hooks/usage.py log <service> <credits> --session <session>')
  expect(parseBackfill('not json')).toEqual([])
})

test('sessions continued after a hand-off are named apart from child sessions', () => {
  expect(linkedSessions(2)).toBe('2 child sessions')
  expect(linkedSessions(4, 4)).toBe('4 earlier sessions')
  expect(linkedSessions(5, 1)).toBe('4 child sessions + 1 earlier session')
  expect(serviceTable({ usdJpy: 150, services: [], serviceFamily: 3, serviceEarlier: 1 })[0]?.cells[0]).toBe('incl. 2 child sessions + 1 earlier session')
})

test('a project shows its total, a Seedance frame first in Video, and a table of its sessions', async () => {
  const services = [
    { id: 'grok', label: 'Grok', kind: 'api', genre: 'agent', billing: 'flat', unit: 'runs', amount: 1, jobs: 1, yen: 30, rates: [30] },
    { id: 'sunra', label: 'Sunra', kind: 'api', genre: 'video', group: 'Seedance', billing: 'sub', unit: 'cr', amount: 100, jobs: 2, yen: 1000, rates: [10] },
    { id: 'byteplus', label: 'Seedance (BytePlus)', kind: 'api', genre: 'video', group: 'Seedance', billing: 'api', unit: 'tok', amount: 0, jobs: 0, yen: 0, rates: [] },
    { id: 'kling', label: 'Kling', kind: 'api', genre: 'video', billing: 'api', unit: 'units', amount: 5, jobs: 1, yen: 500, rates: [100] },
  ]
  const project = parseProject({
    name: '作品A', count: 2, claudeUsd: 20, services,
    sessions: [
      { title: '【作品A】構成', relation: '最初', isSelf: false, claudeUsd: 12, genYen: 1030, genPartial: false },
      { title: '【作品A / 寄り】v21', relation: '子', isSelf: true, claudeUsd: 8, genYen: 500, genPartial: false },
    ],
  })
  expect(project?.services.map(s => s.group ?? '')).toEqual(['', 'Seedance', 'Seedance', ''])
  // A project of one session is no project.
  expect(parseProject({ name: 'x', sessions: [{ title: 'a' }] })).toBeNull()
  const spend = { main: sumRows(PRICING, [['claude-opus-5-5', 0, 400_000, 0, 0, 0]]), sub: {}, subCount: 0 }
  const own = parseServices([services[3]])
  expect(spendTable({ spend, usdJpy: 150, project }).at(-1)?.cells).toEqual(['作品A total (2 sessions)', '', '', '', '', '¥3,000'])
  expect(costItems({ spend, usdJpy: 150, services: own, project })).toEqual(['作品A Claude ¥3,000', 'Gen AI ¥1,530', '2 sessions'])
  expect(serviceTable({ usdJpy: 150, services: own, project }).map(r => r.cells[0])).toEqual([
    '作品A total (2 sessions)', 'AI agents', '　Grok', 'Video', '　Seedance', '　　Sunra', '　　Seedance (BytePlus)', '　Kling', 'Gen AI total',
  ])
  expect(serviceTable({ usdJpy: 150, services: own, project }).find(r => r.cells[0] === '　Seedance')?.cells[4]).toBe('¥1,000')
  // Genre rows in their colours, the Seedance frame lighter than Video, services in the text colour.
  const colors = serviceRowColors(serviceTable({ usdJpy: 150, services: own, project }))
  expect(colors[1]).toBe(GENRE_COLORS['AI agents'])
  expect(colors[2]).toBeUndefined()
  expect(colors[3]).toBe(GENRE_COLORS.Video)
  expect(colors[4]).toBe('#BBA0E6')
  expect(colors.at(-1)).toBe('#A07CD8')
  expect(projectTable({ usdJpy: 150, project }).map(r => r.cells)).toEqual([
    ['Session', 'Link', 'Claude', 'Gen AI', 'Total'],
    ['【作品A】構成', '最初', '¥1,800', '¥1,030', '¥2,830'],
    ['▶ 【作品A / 寄り】v21', '子', '¥1,200', '¥500', '¥1,700'],
    ['Project total', '', '¥3,000', '¥1,530', '¥4,530'],
  ])
  expect(projectLines({ usdJpy: 150, project })[0]).toBe('【作品A】構成（最初）　Claude ¥1,800 · Gen AI ¥1,030 · ¥2,830')
  expect(sectionTitles({ spend, usdJpy: 150, rateDate: '', memory: null, project } as never).generation.note).toBe('作品A total (2 sessions)')
})

test('the desktop generation table is an svg grid with tinted genre rows', () => {
  const services = parseServices([
    { id: 'sunra', label: 'Sunra', kind: 'api', genre: 'video', group: 'Seedance', billing: 'sub', unit: 'cr', amount: 100, jobs: 2, yen: 1000, rates: [10] },
    { id: 'kling', label: 'Kling <x>', kind: 'api', genre: 'video', billing: 'api', unit: 'units', amount: 0, jobs: 0, yen: 0, rates: [] },
  ])
  const rows = serviceTable({ usdJpy: 150, services })
  const tints = serviceRowTints(rows)
  const svg = svgTable(rows, SVG_SERVICE_COLUMNS, { tint: (_, i) => tints[i], align: c => (c === 0 || c === 1 || c === 5 ? 'flex-start' : 'flex-end') })
  expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true)
  expect(svg.length < 131072).toBe(true)
  // Escaped text, a row per table row, the Video row tinted, vertical lines between the columns.
  expect(svg.includes('Kling &lt;x&gt;')).toBe(true)
  expect((svg.match(/<g class="row/g) ?? []).length).toBe(rows.length)
  expect(svg.includes(`fill="${GENRE_COLORS.Video}" fill-opacity="0.16"`)).toBe(true)
  expect((svg.match(/<line x1="\d+" x2="\d+" y1="0"/g) ?? []).length).toBe(SVG_SERVICE_COLUMNS.length - 1)
  expect(svg.includes('prefers-color-scheme: dark')).toBe(true)
  expect(fitText('abcdefghij', 30)).toBe('ab…')
  expect(fitText('短い', 100)).toBe('短い')
})

test('the project table folds child sessions into their top-level session', () => {
  const project = parseProject({
    name: '作品B', count: 4, claudeUsd: 40, services: [],
    sessions: [
      { id: 'a', top: 'a', title: '【作品B】構成', relation: '最初', claudeUsd: 10, genYen: 100 },
      { id: 'b', top: 'a', title: '【作品B / 画】子', relation: '子', claudeUsd: 5, genYen: 50, genPartial: true },
      { id: 'c', top: 'c', title: '【作品B】続き', relation: '引き継ぎ', claudeUsd: 20, genYen: 0 },
      { id: 'd', top: 'c', title: '【作品B / 音】子', relation: '子', isSelf: true, claudeUsd: 5, genYen: 0 },
    ],
  })
  expect(projectTable({ usdJpy: 100, project }).map(r => r.cells)).toEqual([
    ['Session', 'Link', 'Claude', 'Gen AI', 'Total'],
    ['【作品B】構成', '最初 +1', '¥1,500', '¥150+', '¥1,650+'],
    ['▶ 【作品B】続き', '引き継ぎ +1', '¥2,500', '¥0', '¥2,500'],
    ['Project total', '', '¥4,000', '¥150+', '¥4,150+'],
  ])
  expect(projectTable({ usdJpy: 100, project }, true).map(r => r.cells[0])).toEqual([
    'Session', '【作品B】構成', '　└ 【作品B / 画】子', '【作品B】続き', '　▶ 【作品B / 音】子', 'Project total',
  ])
})

test('box tables give the title a fixed share and equal columns after it', () => {
  expect(boxShares(5)).toEqual([34, 16, 16, 16, 16])
})

test('the weekly colour follows the saving ratio, and its lines rise to the limit near the reset', () => {
  const pace = (percentUsed: number, expected: number, hoursToReset: number) =>
    ({ percentUsed, expected, linear: expected, ratio: 1, hoursAhead: 1, isAheadCapped: false, resetsAtMs: 0, hoursToReset, isWeighted: true, reported: Math.round(percentUsed), isEstimated: false })
  // Most of the week: green up to 10%, yellow up to 30%, red above.
  expect(weeklyLines(pace(50, 50, 40))).toEqual({ green: 10, yellow: 30 })
  expect(savingRatio(pace(55, 50, 40))).toBe(10)
  expect(weeklyColor(pace(55, 50, 40))).toBe('success')
  expect(weeklyColor(pace(60, 50, 40))).toBe('warning')
  expect(weeklyColor(pace(70, 50, 40))).toBe('error')
  expect(weeklyColor(pace(40, 50, 40))).toBe('success')
  // From 3 hours before the reset the lines rise in a straight line, reaching 100 at 1 hour.
  expect(lenienceOf(pace(90, 90, 3))).toBe(0)
  expect(lenienceOf(pace(90, 90, 2))).toBe(0.5)
  expect(weeklyLines(pace(90, 90, 2))).toEqual({ green: 55, yellow: 65 })
  expect(weeklyLines(pace(90, 90, 1.5))).toEqual({ green: 77.5, yellow: 82.5 })
  expect(lenienceOf(pace(90, 90, 0.5))).toBe(1)
  // 2% left: red with 5 usual points left at 3 hours, green at 2 hours with 3.3 left, green in the last hour.
  expect(weeklyColor(pace(98, 95, 3))).toBe('error')
  expect(weeklyColor(pace(98, 96.7, 2))).toBe('success')
  expect(weeklyColor(pace(98, 98.9, 0.67))).toBe('success')
  // The usual rest counts too: 3.5 points left halfway the lenience even 10 hours out.
  expect(lenienceOf(pace(50, 96.5, 10))).toBe(0.5)
  // At the limit: red whenever it is.
  expect(weeklyColor(pace(100, 99.5, 0.2))).toBe('error')
  expect(weeklyColor({ ...pace(50, 50, 40), ratio: null })).toBeNull()
})

test('the summary and the details take the weekly colour from one definition', () => {
  const weights = { weights: EVEN, utcOffsetMinutes: 540, from: '2026-09-25', to: '2026-10-26', generatedAt: '2026-10-26T21:36:35+09:00' }
  const now = at('2026-10-26T09:10:00Z')
  for (const percentUsed of [20, 30, 45, 70]) {
    const s = { weekly: { percentUsed, resetsAt: RESET }, paceWeights: weights, now }
    const p = paceOf(s)!
    const color = WEEKLY_COLORS[weeklyLevel(p)!]
    expect(usedMark(p).color).toBe(color)
    expect(paceMark(p).color).toBe(color)
    expect(paceLines(s)?.mark.color).toBe(color)
  }
  expect(Object.values(WEEKLY_COLORS)).toEqual(['success', 'warning', 'error'])
})
