export type WorkflowChip = {
  name: string
  mascot: string
  isCandidateDifferent: boolean
}

export type RunningWorkflow = {
  name: string
  runId: string
  taskId: string
  isCandidate: boolean
  startedAt: number
}

export type RunningAgent = {
  id: string
  label: string
  model: string
  effort: string
  runId: string
  startedAt: number
}

// One model's tokens and their API-equivalent USD, read from the session's transcript files.
export type UsageTotal = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  usdInput: number
  usdOutput: number
  usdCacheRead: number
  usdCacheWrite: number
  usd: number
}

// The parent agent's usage and the subagents' usage, each by model family.
export type Spend = {
  main: Record<string, UsageTotal>
  sub: Record<string, UsageTotal>
  subCount: number
  // The sessions started from this one (their subagents included), when there are any.
  child?: Record<string, UsageTotal>
  childCount?: number
  // Of childCount, the sessions this one continues after a hand-off (and the sessions started from them).
  earlierCount?: number
}

// The weekly limit window as the last response reported it.
export type WeeklyLimit = {
  percentUsed: number
  resetsAt: string
}

// The weekly percent to one decimal, estimated from the API-equivalent spend of every Mac
// (hooks/ledger.py, data/work-status/weekly-estimate.json).
export type WeeklyEstimate = {
  estimate: number
  // The whole percent it refines, and the window it belongs to.
  reported: number
  resetsAt: string
  usdPerPercent: number
  usdNow: number
  steps: number
  at: string
}

// How much of a week's usage each hour usually takes, from src/work_status_pace/weights.py.
export type PaceWeights = {
  weights: number[]
  utcOffsetMinutes: number
  from: string
  to: string
  generatedAt: string
}

// Use of the sessions started from this one (its children in the desktop app) together with
// this session: how many children there are, how many run now, and their CPU, memory, and GPU.
export type FamilyUse = {
  count: number
  running: number
  cpu: number | null
  mem: number | null
  mb: number | null
  gpu: number | null
}

// Memory use from hooks/memory.py: the machine's used percent, and this session's process tree
// (the CLI process and everything under it) as a percent of RAM and in MB.
// CPU and GPU are averages over `intervalSec`, the time since the previous reading (about 15 s):
// the machine's CPU ticks that were not idle, the session tree's CPU time over all logical cores,
// and GPU time of every client (the machine) or of the tree's processes. Memory is read at the moment.
// Disk is the free and total bytes of the data volume.
export type MemoryUse = {
  systemPct: number | null
  sessionPct: number | null
  sessionMb: number | null
  cpuSystemPct?: number | null
  cpuSessionPct?: number | null
  gpuSystemPct?: number | null
  gpuSessionPct?: number | null
  intervalSec?: number | null
  diskFreeBytes?: number | null
  diskTotalBytes?: number | null
  family?: FamilyUse | null
}

// Spending on generation, from hooks/usage.py. A generation service ('api'): its use in its own
// unit (credits, tokens, Tapies, GPU minutes), priced job by job with the contract rate in force
// then (`yen`, the distinct `rates`, and `yenPerUsd` for USD balances priced at the yen paid per dollar), the use no rate covered (`unpriced`), USD amounts priced as
// such (`usd`: an API price), and where the figures came from (`sources`: reported, log; 'chat' in
// snapshots from before 0.15, when the conversation was read). A subscription rule ('subscription'): its counted units
// and the rate from service-rates.json (null when unset).
export type ServiceSpend = {
  id: string
  label: string
  kind: 'api' | 'subscription'
  // From config/work-status/services.json: the genre (agent, image, audio, video), how the service
  // bills ('sub' credits of a plan, 'api' pay as you go, 'flat' a fee with no meter), how the band
  // finds its use, and its yen per unit now (null while no rate is known).
  genre?: string
  billing?: 'sub' | 'api' | 'flat'
  countedBy?: string
  rateNow?: number | null
  // The price when it is not one number per unit: '$2/$12 per 1M in/out'.
  rateNote?: string
  unit?: string
  amount?: number
  jobs?: number
  yen?: number
  unpriced?: number
  usd?: number
  rates?: number[]
  yenPerUsd?: number[]
  sources?: string[]
  units?: number
  yenPerUnit?: number | null
  // A frame inside the genre (services.json "group"), listed first with its own subtotal.
  group?: string
}

// One session of a project (hooks/project.py): its title, how it joined the project (最初,
// 引き継ぎ, 子, 孫, 子孫), its own Claude cost (USD, API price) and generation cost (yen).
export type ProjectSession = {
  // The app's session id, and the top-level session it was started under (itself when it is one).
  id?: string
  top?: string
  // The session it was started from (spawnedFrom), when that one is in the project.
  parent?: string
  title: string
  relation: string
  isSelf: boolean
  claudeUsd: number
  genYen: number
  genPartial: boolean
}

// Every session of this session's project together, when it has two or more.
export type ProjectSpend = {
  name: string
  count: number
  claudeUsd: number
  services: ServiceSpend[]
  sessions: ProjectSession[]
}


export type Snapshot = {
  branch: string
  dirtyCount: number
  mainModel: string
  mainEffort: string
  settings: string[]
  workflows: WorkflowChip[]
  running: RunningWorkflow[]
  agents: RunningAgent[]
  spend: Spend
  services?: ServiceSpend[]
  // How many sessions started from this one are counted in `services` (0: this session only).
  serviceFamily?: number
  // Of serviceFamily, the sessions this one continues after a hand-off.
  serviceEarlier?: number
  // This session's project (all its sessions), when it has two or more; the cost row and the
  // generation table then show the project's total.
  project?: ProjectSpend | null
  weekly: WeeklyLimit | null
  weeklyEstimate?: WeeklyEstimate | null
  paceWeights: PaceWeights | null
  usdJpy: number
  rateDate: string
  now: number
  memory?: MemoryUse | null
}

declare module 'claude-code' {
  interface PluginState {
    'work-status-band': { snapshot: Snapshot; isOpen: boolean }
  }
}
