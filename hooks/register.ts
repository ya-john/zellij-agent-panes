import type { EngineInterface, Register } from 'claude-code'

const DONE = '::cc-done::'
const BASE = '::cc-base::'
const NAME_PREFIX = 'cc:'
const KEEP_LINES = 3000

type Zellij = { bin: string; session: string; parentPane: string; isWindows: boolean }
type Settings = { linger: number; max: number }

/** One subagent run and its pane. A resumed agent gets a new run. */
type Run = {
  agentId: string
  label: string
  lines: string[]
  /** How many lines were trimmed off the front; the viewer offsets by it. */
  base: number
  logPath?: string
  /** Settles once the log path is known and the pane is open (or failed). */
  ready: Promise<void>
  /** Serialises rewrites of this run's log. */
  writes: Promise<void>
  paneId?: string
  isDone: boolean
  isClosed: boolean
}

const runs = new Set<Run>()
const latest = new Map<string, Run>()
/** Every agent given a pane this session, by its last run: what a resume reopens. */
const known = new Map<string, Run>()
/** Refreshed from CLAUDE_ZELLIJ_PANES_MAX at each start; read synchronously at spawn. */
let maxPanes = 6

/** Agent text as log lines: any line break counts, and a line equal to a marker is escaped. */
const toLines = (s: string, max: number) =>
  s.split(/\r\n|\r|\n/).slice(0, max).map(l => (l.startsWith('::cc-') ? ` ${l}` : l))

const clip = (s: string, n: number) => {
  // eslint-disable-next-line no-control-regex
  const flat = s.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat
}

const stamp = () => new Date().toTimeString().slice(0, 8)

const intOr = (raw: string | undefined, fallback: number) => {
  const n = Number(raw)
  return raw !== undefined && raw !== '' && Number.isInteger(n) && n >= 0 ? n : fallback
}

async function zellijEnv($: EngineInterface): Promise<Zellij | undefined> {
  if ((await $.env.get('CLAUDE_ZELLIJ_PANES')) === 'off') return undefined
  const session = await $.env.get('ZELLIJ_SESSION_NAME')
  const parentPane = await $.env.get('ZELLIJ_PANE_ID')
  if (!session || !parentPane) return undefined
  const bin = (await $.env.get('CLAUDE_ZELLIJ_PANES_BIN')) || 'zellij'
  const isWindows = (await $.env.get('OS')) === 'Windows_NT'
  return { bin, session, parentPane, isWindows }
}

async function settings($: EngineInterface): Promise<Settings> {
  return {
    linger: intOr(await $.env.get('CLAUDE_ZELLIJ_PANES_LINGER'), 3),
    max: intOr(await $.env.get('CLAUDE_ZELLIJ_PANES_MAX'), 6),
  }
}

export const paneName = (agentId: string, label: string) =>
  clip(`${NAME_PREFIX}${agentId.slice(0, 8)} ${label}`, 60)

/** The command the pane runs: the viewer tailing one run's log. */
export function viewerArgv(
  isWindows: boolean, root: string, logPath: string, linger: number, pid: string, title: string,
): string[] {
  return isWindows
    ? ['pwsh', '-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
       `${root}/viewer/viewer.ps1`, '-LogPath', logPath, '-Linger', String(linger),
       '-ParentPid', pid, '-Title', title]
    : ['sh', `${root}/viewer/viewer.sh`, logPath, String(linger), pid, title]
}

/** zellij new-pane in the given tab, closing itself when the viewer exits. */
export function newPaneArgv(
  z: Pick<Zellij, 'bin' | 'session'>, tab: string, dirArgs: string[], name: string, viewer: string[],
): string[] {
  return [z.bin, '--session', z.session, 'action', 'new-pane', '--tab-id', tab, ...dirArgs,
    '--name', name, '--close-on-exit', '--', ...viewer]
}

/** zellij close-pane for one pane id. */
export const closePaneArgv = (bin: string, session: string, paneId: string) =>
  [bin, '--session', session, 'action', 'close-pane', '--pane-id', paneId]

const zj = ($: EngineInterface, z: Zellij, args: string[]) =>
  $.process.run([z.bin, '--session', z.session, 'action', ...args], { timeoutMs: 15000 })

async function parentTabId($: EngineInterface, z: Zellij): Promise<string | undefined> {
  const res = await zj($, z, ['list-panes', '--json', '--tab', '--all'])
  if (res.exitCode !== 0) return undefined
  const panes = JSON.parse(res.stdout) as Array<{ id: number; is_plugin: boolean; tab_id?: number }>
  const mine = panes.find(p => !p.is_plugin && String(p.id) === z.parentPane)
  return mine?.tab_id === undefined ? undefined : String(mine.tab_id)
}

/** Rewrites the run's log: to a temp file, then renamed over, so a viewer never reads half a file. */
function flush($: EngineInterface, run: Run): Promise<void> {
  run.writes = run.writes
    .then(async () => {
      if (!run.logPath) return
      const text = `${BASE}${run.base}\n${run.lines.join('\n')}\n`
      const tmp = `${run.logPath}.tmp`
      await $.fs.write(tmp, text)
      // On Windows the rename fails while a viewer has the file open; that is brief.
      await $.fs.rename(tmp, run.logPath)
        .catch(() => $.clock.sleep(60).then(() => $.fs.rename(tmp, run.logPath!)))
        .catch(() => $.fs.write(run.logPath!, text))
    })
    .catch(() => undefined)
  return run.writes
}

function append($: EngineInterface, run: Run, lines: string[]): Promise<void> {
  if (run.isClosed) return Promise.resolve()
  run.lines.push(...lines)
  const over = run.lines.length - KEEP_LINES
  if (over > 0) {
    run.lines.splice(0, over)
    run.base += over
  }
  return flush($, run)
}

async function openPane($: EngineInterface, run: Run, z: Zellij, s: Settings, pid: string) {
  const tab = await parentTabId($, z)
  if (!tab || run.isClosed) return

  const name = paneName(run.agentId, run.label)
  const viewer = viewerArgv(z.isWindows, $.plugin.root, run.logPath!, s.linger, pid, name)
  const othersOpen = [...runs].some(r => r !== run && r.paneId && !r.isClosed)
  const direction = othersOpen ? 'down' : 'right'
  const create = (dirArgs: string[]) =>
    $.process.run(newPaneArgv(z, tab, dirArgs, name, viewer), { timeoutMs: 15000 })

  // zellij exits 0 without creating a pane when it cannot place or start it,
  // so only a printed terminal_<n> id counts as success.
  let res = await create(['--direction', direction])
  if (res.exitCode !== 0 || !res.stdout.trim().startsWith('terminal_')) res = await create([])
  const paneId = res.stdout.trim()
  if (res.exitCode !== 0 || !paneId.startsWith('terminal_')) {
    $.ui.log(`zellij-agent-panes: new-pane failed: ${clip(res.stderr || res.stdout, 200)}`, { to: 'debug' })
    return
  }
  run.paneId = paneId
}

function discard(run: Run) {
  run.isClosed = true
  runs.delete(run)
  if (latest.get(run.agentId) === run) latest.delete(run.agentId)
  if (known.get(run.agentId) === run) known.delete(run.agentId)
}

/** The lines a pane opens with: a new agent's task, or a resumed one's recent past and its new message. */
export function openingLines(
  agentId: string, label: string, prompt: string, time: string, earlier?: readonly string[],
): string[] {
  if (!earlier) {
    return [`== ${label}`, `   agent ${agentId}  started ${time}`, `> task: ${clip(prompt, 400)}`, '']
  }
  const past = earlier.filter(l => !l.startsWith('::cc-')).slice(-30)
  return [
    `== ${label}  (resumed)`, `   agent ${agentId}  resumed ${time}`,
    '-- earlier --', ...past, '-- resumed --',
    ...(prompt ? [`> message: ${clip(prompt, 400)}`] : []), '',
  ]
}

/** `<claude pid>-<agent id>-<time>.log`: the pid says whose log it is, for the crash sweep. */
export const logName = (pid: string, agentId: string, t: number) =>
  `${pid || '0'}-${agentId}-${t.toString(36)}.log`

/** The Claude pid a log belongs to, or undefined for a name this plugin did not make. */
export const logOwner = (name: string) => /^(\d+)-[^-]+-[0-9a-z]+\.log(\.tmp)?$/.exec(name)?.[1]

/**
 * Starts a run synchronously, before any await, so the agent's first tool call
 * and a fast report both find it. The zellij checks follow; a run that turns
 * out to have no zellij is discarded.
 */
function startRun(
  $: EngineInterface, agentId: string, label: string, prompt: string,
  earlier?: { lines: readonly string[] },
): Run {
  const run: Run = {
    agentId, label,
    lines: openingLines(agentId, label, prompt, stamp(), earlier?.lines),
    base: 0, ready: Promise.resolve(), writes: Promise.resolve(),
    isDone: false, isClosed: false,
  }
  runs.add(run)
  latest.set(agentId, run)
  known.set(agentId, run)
  run.ready = (async () => {
    const z = await zellijEnv($)
    if (!z) return discard(run)
    const s = await settings($)
    maxPanes = s.max
    const env = await $.process.hookEnv()
    const dataDir = env.CLAUDE_PLUGIN_DATA
    if (!dataDir) return discard(run)
    run.logPath = `${dataDir}/logs/${logName(env.CLAUDE_PID ?? '', agentId, Date.now())}`
    await flush($, run)
    await openPane($, run, z, s, env.CLAUDE_PID ?? '')
  })().catch(err => $.ui.log(`zellij-agent-panes: ${String(err)}`, { to: 'debug' }))
  return run
}

async function closePane($: EngineInterface, run: Run, bin: string, session: string) {
  if (run.isClosed) return
  run.isClosed = true
  runs.delete(run)
  if (latest.get(run.agentId) === run) latest.delete(run.agentId)
  if (run.paneId) {
    await $.process
      .run(closePaneArgv(bin, session, run.paneId), { timeoutMs: 15000 })
      .catch(() => undefined)
  }
  await run.writes
  if (run.logPath) {
    await $.fs.remove(run.logPath).catch(() => undefined)
    await $.fs.remove(`${run.logPath}.tmp`).catch(() => undefined)
  }
}

function describeCall(e: Record<string, unknown>): string {
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt']) {
    const v = e[key]
    if (typeof v === 'string' && v.length > 0) return clip(v, 140)
  }
  return ''
}

const liveRun = (agentId: string | undefined) => {
  const run = agentId ? latest.get(agentId) : undefined
  return run && !run.isDone ? run : undefined
}

const hasRoom = () => [...runs].filter(r => !r.isDone).length < maxPanes

async function isAlive($: EngineInterface, pid: string, isWindows: boolean): Promise<boolean> {
  const res = isWindows
    ? await $.process.run(['tasklist', '/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], { timeoutMs: 10000 })
    : await $.process.run(['sh', '-c', 'kill -0 "$1" 2>/dev/null', 'sh', pid], { timeoutMs: 10000 })
  return isWindows ? res.stdout.includes(`"${pid}"`) : res.exitCode === 0
}

/**
 * Removes logs left by a Claude that crashed or was killed: those whose pid
 * no longer runs, and any older than a day (a pid can be reused).
 */
async function sweepLogs($: EngineInterface) {
  const env = await $.process.hookEnv()
  const dataDir = env.CLAUDE_PLUGIN_DATA
  if (!dataDir) return
  const dir = `${dataDir}/logs`
  const entries = await $.fs.list(dir).catch(() => [])
  const now = Date.now()
  const isWindows = (await $.env.get('OS')) === 'Windows_NT'
  const alive = new Map<string, boolean>()
  for (const entry of entries) {
    if (entry.kind !== 'file') continue
    const owner = logOwner(entry.name)
    const isStale = now - entry.mtimeMs > 24 * 3600 * 1000
    let isOrphan = isStale
    if (!isOrphan && owner && owner !== env.CLAUDE_PID) {
      if (!alive.has(owner)) alive.set(owner, await isAlive($, owner, isWindows).catch(() => true))
      isOrphan = alive.get(owner) === false
    }
    if (isOrphan) await $.fs.remove(`${dir}/${entry.name}`).catch(() => undefined)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    $.session.waitUntil(sweepLogs($).catch(() => undefined), { label: 'zellij-agent-panes sweep' })
    return started
  }).catch(($, e, next) => next(e))

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    // Teammates and workflow agents never raise agent.report, so a pane opened
    // for them would never close; a spawn with no tool call is a command's fork,
    // unless it resumes an agent.
    if (!started.agentId || e.isTeammate || e.workflow || (!e.tool_use_id && !e.resume)) return started
    if (liveRun(started.agentId) || !hasRoom()) return started
    const earlier = e.resume ? known.get(started.agentId) : undefined
    const label = earlier?.label ?? `${e.subagentType}: ${e.description}`
    startRun($, started.agentId, label, e.prompt, earlier ?? (e.resume ? { lines: [] } : undefined))
    return started
  }).catch(($, e, next) => next(e))

  // Each run of a subagent is one turn. A turn of an agent shown before, with
  // no pane open, is a resume that raised no spawn here: open its pane again.
  on('turn.start', async ($, e, next) => {
    const started = await next(e)
    const earlier = e.agentId ? known.get(e.agentId) : undefined
    if (earlier && !liveRun(e.agentId) && hasRoom()) startRun($, earlier.agentId, earlier.label, e.text, earlier)
    return started
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    const run = liveRun(e.agentId)
    if (run) {
      const failed = ran.deny !== undefined || ran.isError === true
      const what = describeCall(e as unknown as Record<string, unknown>)
      void append($, run, [`${failed ? '!' : '>'} ${stamp()} ${e.tool}${what ? `  ${what}` : ''}`])
    }
    return ran
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    const run = liveRun(e.agentId)
    if (run && e.answer) void append($, run, ['', ...toLines(e.answer, 60), ''])
    return done
  }).catch(($, e, next) => next(e))

  on('agent.report', async ($, e, next) => {
    const reported = await next(e)
    const run = liveRun(e.agentId)
    if (!run) return reported
    run.isDone = true
    const work = (async () => {
      const z = await zellijEnv($)
      const s = await settings($)
      await run.ready
      // A subagent's turn.complete arrives after its report, so the report
      // text is the answer the pane would otherwise never show.
      const body = e.text ? ['', ...toLines(e.text, 60), ''] : []
      await append($, run, [...body, `== ${e.status} ${stamp()}`, DONE])
      // The viewer exits on DONE and --close-on-exit removes the pane;
      // close-pane afterwards covers a viewer that hung.
      await $.clock.sleep((s.linger + 4) * 1000)
      if (z) await closePane($, run, z.bin, z.session)
    })().catch(err => $.ui.log(`zellij-agent-panes: ${String(err)}`, { to: 'debug' }))
    $.session.waitUntil(work, { label: 'zellij-agent-panes close' })
    return reported
  }).catch(($, e, next) => next(e))

  on('session.end', async ($, e, next) => {
    // One short budget covers every session.end hook: tell each viewer to exit
    // first (cheap, and it closes its own pane), then fire close-pane in parallel.
    const open = [...runs]
    for (const run of open) {
      if (!run.isDone) run.lines.push(DONE)
      run.isDone = true
    }
    await Promise.all(open.map(run => flush($, run))).catch(() => undefined)
    const z = await zellijEnv($).catch(() => undefined)
    if (z) {
      for (const run of open) {
        if (run.paneId) void closePane($, run, z.bin, z.session)
      }
    }
    return next(e)
  })
}
