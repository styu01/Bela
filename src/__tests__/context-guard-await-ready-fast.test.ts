// PROGI2 7329 -- the 2026-11-30 PROGI incident, end to end through the live
// runner (startContextGuardRunner + its timers, real detectPaneState).
//
// Measured that morning (dashboard log + PROGI transcripts): the guard
// restarted PROGI at 04:27:28 and 06:41:32. Both fresh sessions were
// prompt-ready within ~15 s -- the message router, using the very same
// isSessionReadyForPrompt(), delivered a supervisor message to them at
// 04:28:01 and 06:43:59. The agent then worked for 20+ minutes without one
// idle moment at a guard sweep (every transcript gap was a running tool call
// or a model request), the 5-minute sweep never caught the session free, and
// at the 20-minute deadline the guard dropped the resume with a notice saying
// the session "never became ready" -- which it had, in seconds.
//
// What is pinned here:
//  - the resume goes out on a FAST follow-up (~20 s), not on the next sweep;
//  - not before the ~13 s identity setup (`/name`) is through;
//  - while it is owed, the delivery hold keeps other prompts out, and ends
//    with the delivery (or on its own after RESUME_DELIVERY_HOLD_MS);
//  - a session that is WORKING when the ready deadline passes keeps the resume
//    owed until RESUME_BUSY_CAP_MS, and gets it at its first free moment,
//    worded so it does not tear the agent off the other work;
//  - a give-up tells the truth: "worked on another prompt" vs "not ready",
//    with the last pane state the guard saw;
//  - a sweep and a follow-up never decide for the same agent at once.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ROOT = mkdtempSync(join(homedir(), '.cg-fast-test-'))
const STORE = join(ROOT, 'store')
const PENDING = join(STORE, 'context-guard-pending-resume.json')

vi.mock('../config.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  MAIN_AGENT_ID: 'marveen',
  PROJECT_ROOT: ROOT,
}))

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }))
vi.mock('../logger.js', () => ({ logger: log }))

// Pane shapes of the CURRENT Claude Code surface (captured 2026-11-30 from
// live agent panes: an idle OKOSKA prompt and a working session footer).
const RULE = '─'.repeat(80)
const SATURATED_PANE = [
  '  some prior assistant output',
  '',
  'Context limit reached · use /compact or /clear to continue',
  RULE,
  '❯ ',
  RULE,
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
].join('\n')
const IDLE_PANE = [
  '',
  RULE.slice(0, 71) + ' PROGI ─',
  '❯ ',
  RULE,
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · install gh for PR status',
].join('\n')
const BUSY_PANE = [
  '● Bash(cd /home/x && npx vitest run)',
  '  ⎿  Running…',
  '',
  '✶ Zigzagging… (5m 4s · ↓ 24.1k tokens · thought for 6s)',
  '  ⎿  Tip: Use /btw to ask a side question without interrupting Claude',
  '',
  RULE,
  '❯ ',
  RULE,
  '  ⏵⏵ bypass permissions on · install gh for PR status · esc to interrupt',
].join('\n')
const DIALOG_PANE = [
  ' Do you trust the files in this folder?',
  '',
  ' ❯ 1. Yes, proceed',
  '   2. No, exit',
].join('\n')

const h = vi.hoisted(() => ({
  pane: null as string | null,
  sessionReady: false,
  readyGate: null as null | Promise<void>,
  sends: [] as Array<{ session: string; text: string }>,
  messages: [] as Array<[string, string, string, string?]>,
}))

vi.mock('../web/agent-process.js', () => ({
  agentRunState: () => 'running',
  agentSessionName: (n: string) => `agent-${n}`,
  restartAgentProcess: async () => ({ ok: true }),
  capturePane: (session: string) => (session.startsWith('agent-') ? h.pane : null),
  isSessionReadyForPrompt: async () => {
    if (h.readyGate) await h.readyGate
    return h.sessionReady
  },
  noteSaturationBannerUntrusted: () => {},
  clearSaturationBannerOverride: () => {},
  sendPromptToSession: async (session: string, text: string) => {
    h.sends.push({ session, text })
    return 'sent'
  },
}))
vi.mock('../web/channel-monitor.js', () => ({
  hardRestartMarveenChannels: () => ({ ok: true }),
  lastMainRespawnAt: () => null,
  MARVEEN_POST_RESPAWN_GRACE_MS: 0,
  markAgentRestartPending: () => {},
}))
vi.mock('../web/stuck-tool-call-watcher.js', () => ({ shouldDeferForRecentRespawn: () => false }))
vi.mock('../web/agent-config.js', () => ({
  listAgentNames: () => ['progi'],
  listAllAgentNames: () => ['progi'],
  agentDir: (n: string) => join(ROOT, 'agents', n),
  readAgentModel: () => null,
  readAgentRemoteHost: () => null,
  readAgentClaudeConfigDir: () => null,
}))
vi.mock('../web/active-model.js', () => ({
  readContextTokensFromProjectDir: () => null,
  readActiveModelFromProjectDir: () => null,
  readTranscriptMtimeFromProjectDir: () => null,
  readLastTurnActivityMs: () => null,
}))
vi.mock('../web/main-agent.js', () => ({ MAIN_CHANNELS_SESSION: 'marveen-channels' }))
vi.mock('../notify.js', () => ({ notifyChannel: async () => {} }))
vi.mock('../db.js', () => ({
  createAgentMessage: (from: string, to: string, text: string, note?: string) => {
    h.messages.push([from, to, text, note])
    return { id: 1 }
  },
}))

const INITIAL_DELAY_MS = 270_000
const INTERVAL_MS = 300_000
const T0 = 1_790_000_000_000
const AGENT = 'progi'

type Runner = typeof import('../web/context-guard-runner.js')
type Hold = typeof import('../web/resume-delivery-hold.js')
let timers: NodeJS.Timeout[] = []
let runner: Runner
let hold: Hold
let restartAt = 0

const resumes = () => h.sends.filter((s) => s.text.includes('Friss kontextussal'))
const giveUps = () => h.messages.filter((m) => m[3] === 'context-guard resume give-up notice')
const readPending = (): Record<string, unknown> => (existsSync(PENDING) ? JSON.parse(readFileSync(PENDING, 'utf-8')) : {})

/** Boot the runner and let the saturation net restart PROGI (two confirming sweeps). */
async function bootAndRestart(): Promise<void> {
  vi.resetModules()
  runner = await import('../web/context-guard-runner.js')
  hold = await import('../web/resume-delivery-hold.js')
  timers.push(runner.startContextGuardRunner())
  h.pane = SATURATED_PANE
  await vi.advanceTimersByTimeAsync(INTERVAL_MS + 1)
  expect(runner.getHardGuardPhase(AGENT)).toBe('await-ready')
  restartAt = Date.now() - 1
  // The fresh session is up from here on unless a test says otherwise.
  h.pane = IDLE_PANE
  h.sessionReady = false
}

beforeEach(() => {
  rmSync(STORE, { recursive: true, force: true })
  mkdirSync(STORE, { recursive: true })
  vi.useFakeTimers()
  vi.setSystemTime(new Date(T0))
  h.pane = null
  h.sessionReady = false
  h.readyGate = null
  h.sends = []
  h.messages = []
  for (const f of Object.values(log)) f.mockClear()
})

afterEach(() => {
  for (const t of timers) clearInterval(t)
  timers = []
  runner?._stopAwaitReadyFollowUpsForTest()
  vi.clearAllTimers()
  vi.useRealTimers()
})

afterAll(() => { rmSync(ROOT, { recursive: true, force: true }) })

describe('fixture sanity: the pane shapes classify as on the live surface', () => {
  it('idle / busy / dialog', async () => {
    const { detectPaneState } = await import('../pane-state.js')
    expect(detectPaneState(IDLE_PANE)).toBe('idle')
    expect(detectPaneState(BUSY_PANE)).toBe('busy')
    expect(['unknown', 'error']).toContain(detectPaneState(DIALOG_PANE))
  })
})

describe('context-guard await-ready after a restart (2026-11-30 PROGI incident)', () => {
  it('delivers the resume on a fast follow-up (~20 s), not on the next 5-minute sweep', async () => {
    await bootAndRestart()
    h.sessionReady = true
    await vi.advanceTimersByTimeAsync(runner.AWAIT_READY_FIRST_CHECK_MS + 1)
    expect(resumes()).toHaveLength(1)
    expect(resumes()[0].session).toBe(`agent-${AGENT}`)
    expect(resumes()[0].text).not.toContain('már kapott és végzett más munkát')
    expect(runner.getHardGuardPhase(AGENT)).toBe('cooldown')
    expect(readPending()).toEqual({})
    expect(giveUps()).toHaveLength(0)
  })

  it('never types before the identity setup (`/name`, ~13 s) is through', async () => {
    await bootAndRestart()
    h.sessionReady = true
    await vi.advanceTimersByTimeAsync(runner.AWAIT_READY_FIRST_CHECK_MS - 1_000)
    expect(resumes()).toHaveLength(0)
    expect(runner.AWAIT_READY_FIRST_CHECK_MS).toBeGreaterThanOrEqual(15_000)
  })

  it('holds the other prompt paths while the resume is owed, releases on delivery', async () => {
    await bootAndRestart()
    expect(hold.resumeDeliveryHoldActive(AGENT)).toBe(true)
    h.sessionReady = true
    await vi.advanceTimersByTimeAsync(runner.AWAIT_READY_FIRST_CHECK_MS + 1)
    expect(resumes()).toHaveLength(1)
    expect(hold.resumeDeliveryHoldActive(AGENT)).toBe(false)
  })

  it('the hold ends on its own after RESUME_DELIVERY_HOLD_MS even if the session never gets ready', async () => {
    await bootAndRestart()
    h.pane = DIALOG_PANE
    await vi.advanceTimersByTimeAsync(hold.RESUME_DELIVERY_HOLD_MS - 2_000)
    expect(hold.resumeDeliveryHoldActive(AGENT)).toBe(true)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(hold.resumeDeliveryHoldActive(AGENT)).toBe(false)
    expect(runner.getHardGuardPhase(AGENT)).toBe('await-ready') // still owed, only the hold is gone
  })

  it('a session WORKING on another prompt past the ready deadline keeps the resume owed and gets it at its first free moment', async () => {
    const { READY_TIMEOUT_MS } = await import('../context-guard.js')
    await bootAndRestart()
    // The 2026-11-30 shape: something else reached the fresh session first.
    h.pane = BUSY_PANE
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS + 60_000)
    expect(giveUps()).toHaveLength(0)
    expect(runner.getHardGuardPhase(AGENT)).toBe('await-ready')
    expect(readPending()).toHaveProperty(AGENT)
    const extension = log.warn.mock.calls.filter((c) => String(c[1]).includes('resume kept owed until the cap'))
    expect(extension).toHaveLength(1) // logged once, not every 10 s
    // The agent finishes its turn at ~25 min.
    h.pane = IDLE_PANE
    h.sessionReady = true
    await vi.advanceTimersByTimeAsync(runner.AWAIT_READY_POLL_MS + 1)
    expect(resumes()).toHaveLength(1)
    expect(resumes()[0].text).toContain('már kapott és végzett más munkát')
    expect(runner.getHardGuardPhase(AGENT)).toBe('cooldown')
    expect(giveUps()).toHaveLength(0)
  })

  it('gives up on a working session only at the cap, and says it was working (not "never ready")', async () => {
    const { RESUME_BUSY_CAP_MS } = await import('../context-guard.js')
    await bootAndRestart()
    h.pane = BUSY_PANE
    await vi.advanceTimersByTimeAsync(RESUME_BUSY_CAP_MS - (Date.now() - restartAt) - 30_000)
    expect(giveUps()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(giveUps()).toHaveLength(1)
    const [from, to, text] = giveUps()[0]
    expect(from).toBe('system')
    expect(to).toBe('marveen')
    expect(text).toContain('mas munkan dolgozott')
    expect(text).toMatch(/es (29|30|31) percig egyszer sem volt szabad/)
    expect(text).toContain('Utolso megfigyelt pane-allapot: busy.')
    expect(text).toContain('NEM ment ki')
    expect(text).not.toContain('nem lett kesz')
    expect(resumes()).toHaveLength(0)
    expect(readPending()).toEqual({})
    expect(hold.resumeDeliveryHoldActive(AGENT)).toBe(false)
  })

  it('a session that is NOT working and never gets ready is given up at the ready deadline, with what the guard saw', async () => {
    const { READY_TIMEOUT_MS } = await import('../context-guard.js')
    await bootAndRestart()
    h.pane = DIALOG_PANE
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS - (Date.now() - restartAt) - 30_000)
    expect(giveUps()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(giveUps()).toHaveLength(1)
    const text = giveUps()[0][2]
    expect(text).toContain('nem lett kesz')
    expect(text).toMatch(/Utolso megfigyelt pane-allapot: (unknown|error)\./)
  })

  it('logs each CHANGE of what it sees, not every 10-second check', async () => {
    await bootAndRestart()
    h.pane = BUSY_PANE
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    h.pane = IDLE_PANE
    h.sessionReady = true
    await vi.advanceTimersByTimeAsync(runner.AWAIT_READY_POLL_MS + 1)
    const obs = log.info.mock.calls.filter((c) => c[1] === 'context-guard: await-ready observation').map((c) => (c[0] as { pane: string }).pane)
    expect(obs).toEqual(['busy', 'ready'])
  })

  it('a sweep and a follow-up never decide for the same agent at once', async () => {
    await bootAndRestart()
    let open: () => void = () => {}
    h.readyGate = new Promise<void>((r) => { open = r })
    h.sessionReady = true
    const first = runner.checkAgentExclusive(AGENT, Date.now())
    await expect(runner.checkAgentExclusive(AGENT, Date.now())).resolves.toBe(false)
    open()
    await expect(first).resolves.toBe(true)
    expect(resumes()).toHaveLength(1)
  })
})
