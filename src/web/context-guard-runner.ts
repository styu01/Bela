import { statSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '../logger.js'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { hardRestartMarveenChannels, lastMainRespawnAt, MARVEEN_POST_RESPAWN_GRACE_MS, markAgentRestartPending } from './channel-monitor.js'
import { shouldDeferForRecentRespawn } from './stuck-tool-call-watcher.js'
import { listAgentNames, listAllAgentNames, agentDir, readAgentModel, readAgentClaudeConfigDir, readAgentRemoteHost } from './agent-config.js'
import {
  agentRunState,
  agentSessionName,
  restartAgentProcess,
  capturePane,
  sendPromptToSession,
  isSessionReadyForPrompt,
} from './agent-process.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { detectPaneState, paneShowsContextSaturation } from '../pane-state.js'
import { readContextTokensFromProjectDir, readActiveModelFromProjectDir, readTranscriptMtimeFromProjectDir, readLastTurnActivityMs, readContextTokensFromFile, readActiveModelFromFile, lastTurnActivityFromFile } from './active-model.js'
import { mainSessionTranscriptMtime, readOwnSessionTranscript, tmuxPanePid, provenMainSession, type OwnTranscript } from './main-session-transcript.js'
import { readContextGuardConfig } from './context-guard-store.js'
import {
  readPendingResumes,
  writePendingResumes,
  restorableResumeStates,
  type PendingResume,
  type PendingResumeMap,
} from './context-guard-resume-store.js'
import { holdDeliveriesForResume, releaseResumeDeliveryHold, RESUME_DELIVERY_HOLD_MS } from './resume-delivery-hold.js'
import { identitySetupPending, IDENTITY_SETUP_MAX_MS } from './identity-setup-state.js'
import { createAgentMessage } from '../db.js'
import {
  decideGuard,
  contextLimitForModel,
  calibrateLimit,
  handoffStaleMinutes,
  IDLE_FLUSH_REASON_PREFIX,
  INITIAL_GUARD_STATE,
  READY_TIMEOUT_MS,
  RESUME_BUSY_CAP_MS,
  RESUME_DEFERRED_BUSY_REASON,
  RESUME_GIVE_UP_REASON,
  STALE_REFRESH_REASON_PREFIX,
  type GuardState,
  type HandoffStaleness,
  type GuardInputs,
} from '../context-guard.js'

// Fleet context guard (kanban #81): acts BEFORE a session drowns in its own
// context. Sweep every agent (main included) every five minutes; at actPct ask the
// agent to write HANDOFF.md, then fresh-restart it and inject a resume prompt
// pointing at the handoff. The always-on saturation net additionally rescues a
// pane already showing "100% context used" -- unreachable by prompt dispatch,
// so nothing else can recover it (samu stall, 2026-07-18). See
// src/context-guard.ts for the why and the pure state machine; this module is
// only the I/O, mirroring auto-restart-runner.
//
// Remote-host agents are skipped: their transcripts live on the remote machine,
// so the context size cannot be measured here (v1 limitation, logged once).

const INITIAL_DELAY_MS = 270_000
const INTERVAL_MS = 300_000

// agent name -> guard state. In-memory: a dashboard restart re-arms every
// agent at 'idle', which is safe -- the worst case is a repeated handoff
// request, and cooldown prevents restart loops within a run.
//
// ONE exception: 'await-ready' is NOT safe to lose. It is the
// only record that a fresh session is still owed its resume prompt, and
// nothing else will ever send it -- the agent just sits at an empty prompt.
// That obligation is mirrored to store/context-guard-pending-resume.json
// (context-guard-resume-store.ts) and re-armed by restorePendingResumes() when
// the runner starts.
const guardStates = new Map<string, GuardState>()

// Write-through mirror of the persisted resume obligations. Held in memory so
// the per-sweep "drop if present" checks cost no I/O; the file is written only
// when an entry is actually added or removed.
let pendingResumes: PendingResumeMap = {}

// What the guard saw of a fresh session while it owed the resume. Only for
// telling the supervisor the truth when the resume does not go out, and for
// wording a resume that arrives after the session already took other work.
// In-memory: a dashboard restart loses it, which only costs the detail.
interface AwaitReadyObservation {
  /** Pane classification at the last await-ready check. */
  lastPaneState: string
  /** The session was seen positively working (busy pane) at least once. */
  everBusy: boolean
  /** The past-deadline extension was logged once already. */
  extensionLogged: boolean
}
const awaitReadyObs = new Map<string, AwaitReadyObservation>()

// ---- Fast readiness follow-up ------------------------------------------------
//
// The sweep runs every INTERVAL_MS (5 min). That is fine for measuring context
// growth, and it was the whole reason the resume missed on 2026-11-30: a fresh
// session is free for seconds-to-minutes after boot, and whatever reaches it
// first owns the next 20+ minutes. So after a guard restart the agent gets its
// own short-period check until the resume is delivered or the obligation ends.
// It calls the SAME checkAgent the sweep calls (one decision path), through the
// same per-agent lock, so a sweep and a follow-up never decide for the same
// agent at once.

/** First follow-up check after a restart. The race with the identity setup
 *  (`/name`, typed ~13-17 s after the start WITHOUT the send lock -- KISPROGI
 *  7350 L2 measured 171 starts) is NOT solved by this delay any more: while
 *  identity-setup-state.ts marks the session, the check treats it as not
 *  ready, for at most IDENTITY_SETUP_MAX_MS from the restart. 15 s is just
 *  "the session has had time to boot". */
export const AWAIT_READY_FIRST_CHECK_MS = 15_000
/** Period of the follow-up checks while the resume is owed. */
export const AWAIT_READY_POLL_MS = 10_000

const followUpTimers = new Map<string, NodeJS.Timeout>()
const checksInFlight = new Set<string>()

/**
 * checkAgent under a per-agent lock. Returns false when a check for the same
 * agent is already running (the caller just tries again later). Exported for
 * the regression test.
 */
export async function checkAgentExclusive(name: string, nowMs: number): Promise<boolean> {
  if (checksInFlight.has(name)) return false
  checksInFlight.add(name)
  try {
    await checkAgent(name, nowMs)
    return true
  } finally {
    checksInFlight.delete(name)
  }
}

/**
 * Start (or keep) the fast readiness follow-up for `name`. Idempotent: an
 * existing chain is left alone. The chain stops by itself as soon as the agent
 * is no longer in 'await-ready'. Exported for the regression test.
 */
export function scheduleAwaitReadyFollowUp(name: string, firstDelayMs: number = AWAIT_READY_FIRST_CHECK_MS): void {
  if (followUpTimers.has(name)) return
  const tick = async (): Promise<void> => {
    followUpTimers.delete(name)
    if (guardStates.get(name)?.phase !== 'await-ready') return
    try {
      await checkAgentExclusive(name, Date.now())
    } catch (err) {
      logger.debug({ err, agent: name }, 'context-guard: await-ready follow-up check error')
    }
    if (guardStates.get(name)?.phase === 'await-ready') arm(AWAIT_READY_POLL_MS)
  }
  const arm = (delayMs: number): void => {
    const timer = setTimeout(() => { void tick() }, delayMs)
    timer.unref?.()
    followUpTimers.set(name, timer)
  }
  arm(firstDelayMs)
}

/** Test hook: stop every follow-up chain. */
export function _stopAwaitReadyFollowUpsForTest(): void {
  for (const t of followUpTimers.values()) clearTimeout(t)
  followUpTimers.clear()
}

function persistPendingResumes(): void {
  try { writePendingResumes(pendingResumes) }
  catch (err) { logger.warn({ err }, 'context-guard: pending-resume persist failed') }
}

function recordPendingResume(name: string, entry: PendingResume): void {
  pendingResumes = { ...pendingResumes, [name]: entry }
  persistPendingResumes()
}

function dropPendingResume(name: string, why: string): void {
  // The delivery hold ends with the obligation, whatever ended it (delivered,
  // abandoned, guard disabled): queued messages must not wait for a resume
  // that is no longer coming.
  releaseResumeDeliveryHold(name)
  awaitReadyObs.delete(name)
  if (!(name in pendingResumes)) return
  const { [name]: _dropped, ...rest } = pendingResumes
  pendingResumes = rest
  persistPendingResumes()
  logger.info({ name, why }, 'context-guard: pending resume cleared')
}

/**
 * Re-arm every resume obligation a previous dashboard process left behind.
 * Live entries (younger than PENDING_RESUME_TTL_MS) put the agent back in
 * 'await-ready', so the first sweep delivers the resume prompt exactly as the
 * old process would have; expired ones are dropped with a WARN, because a
 * resume that never arrived is a fact the operator should be able to find.
 * Returns the re-armed agent names. Exported for the regression test.
 */
export function restorePendingResumes(nowMs: number): string[] {
  pendingResumes = readPendingResumes()
  const { live, expired } = restorableResumeStates(pendingResumes, nowMs)
  for (const [name, st] of live) {
    if (!guardStates.has(name)) guardStates.set(name, st)
    // Same priority a fresh restart gets: hold deliveries for what is left of
    // the window, and check readiness at the fast cadence, not 4.5 min later.
    if (st.restartedAtMs !== null) holdDeliveriesForResume(name, st.restartedAtMs + RESUME_DELIVERY_HOLD_MS, nowMs)
    scheduleAwaitReadyFollowUp(name)
  }
  if (expired.length > 0) {
    for (const name of expired) {
      logger.warn(
        { name, restartedAtMs: pendingResumes[name]?.restartedAtMs, reason: pendingResumes[name]?.reason },
        'context-guard: pending resume EXPIRED across a dashboard restart -- the fresh session never got its resume prompt',
      )
      const { [name]: _expired, ...rest } = pendingResumes
      pendingResumes = rest
    }
    persistPendingResumes()
  }
  if (live.size > 0) {
    logger.info({ agents: [...live.keys()] }, 'context-guard: re-armed pending resume(s) from a previous dashboard run')
  }
  return [...live.keys()]
}
const remoteSkipLogged = new Set<string>()

// Per-agent observed-context high-water mark, persisted across dashboard
// restarts. calibrateLimit alone is memoryless: the moment the guard
// restarts an agent, the fresh session's observation shrinks back below the
// tier step-up point, the denominator falls back to the base guess, and a
// miscalibrated agent gets restarted at the same false "over-full" reading
// every cycle -- the evidence that would have corrected the limit is
// destroyed by the very restart it triggered. Persisting the per-(agent,
// model) maximum breaks that loop: once a session has proven the window is
// bigger, the proof survives restarts. Keyed by model so a real model
// downgrade (e.g. fable-5 -> haiku) does not inherit a 1M denominator.
const HIGHWATER_PATH = join(PROJECT_ROOT, 'store', 'context-guard-highwater.json')
type HighwaterMap = Record<string, { model: string; tokens: number }>

function readHighwater(): HighwaterMap {
  try {
    const parsed = JSON.parse(readFileSync(HIGHWATER_PATH, 'utf-8'))
    return (parsed && typeof parsed === 'object') ? parsed as HighwaterMap : {}
  } catch { return {} }
}

let highwater: HighwaterMap | null = null

function observedHighwater(name: string, model: string, observedNow: number): number {
  if (highwater === null) highwater = readHighwater()
  const entry = highwater[name]
  const prior = entry && entry.model === model ? entry.tokens : 0
  if (observedNow > prior) {
    highwater[name] = { model, tokens: observedNow }
    try { writeFileSync(HIGHWATER_PATH, JSON.stringify(highwater, null, 2)) }
    catch (err) { logger.warn({ err }, 'context-guard: highwater persist failed') }
  }
  return Math.max(observedNow, prior)
}

function sessionFor(name: string): string {
  return name === MAIN_AGENT_ID ? MAIN_CHANNELS_SESSION : agentSessionName(name)
}

function workingDirFor(name: string): string {
  return name === MAIN_AGENT_ID ? PROJECT_ROOT : agentDir(name)
}

function handoffPathFor(name: string): string {
  return join(workingDirFor(name), 'HANDOFF.md')
}

function handoffMtime(name: string): number | null {
  try { return statSync(handoffPathFor(name)).mtimeMs } catch { return null }
}

export function handoffPrompt(pctRound: number, handoffPath: string): string {
  return (
    `[CONTEXT-GUARD] A munkakontextusod ~${pctRound}%-on van -- kritikus. ` +
    `NE folytasd a feladatot. EGYETLEN dolgod ebben a körben: írj HANDOFF.md-t a /handoff skill struktúrája szerint ide: ${handoffPath} ` +
    `(purpose: a folyamatban lévő feladat folytatása friss kontextusban; Goal / Current Progress / What Worked / What Didn't Work / Next Steps szekciók, ` +
    `konkrét fájl-útvonalakkal és kanban kártya-azonosítókkal). Ha nincs aktív feladatod, írd bele hogy nincs. ` +
    `Utána ÁLLJ MEG -- a rendszer friss kontextussal újraindít és a HANDOFF.md-ből folytatod.`
  )
}

/**
 * Handoff request for the idle-flush tier.
 *
 * Separate wording from handoffPrompt on purpose. That one tells an agent its
 * context is critical and to drop what it is doing, which is true at 90% of the
 * window and false here: this tier only ever fires on a session that has been
 * quiet for the configured idle period, so there is nothing in flight to drop.
 * Reusing the alarming text would push an idle agent into treating a routine
 * housekeeping restart as an emergency.
 */
export function idleFlushHandoffPrompt(tokens: number, idleMinutes: number, handoffPath: string): string {
  return (
    `[CONTEXT-GUARD] Rutin karbantartás, nem vészhelyzet. A sessionöd kontextusa ~${Math.round(tokens / 1000)}k token, ` +
    `és ${idleMinutes} perce nincs benne aktivitás, ezért friss kontextussal indítalak újra -- így olcsóbb és gyorsabb lesz a következő kör. ` +
    `EGYETLEN dolgod: írj HANDOFF.md-t a /handoff skill struktúrája szerint ide: ${handoffPath} ` +
    `(Goal / Current Progress / What Worked / What Didn't Work / Next Steps, konkrét fájl-útvonalakkal és kanban kártya-azonosítókkal). ` +
    `Ha nincs félbehagyott feladatod, írd bele hogy nincs -- az is teljes értékű válasz. ` +
    `Utána ÁLLJ MEG; a rendszer újraindít és a HANDOFF.md-ből folytatod.`
  )
}

/**
 * Prep-nudge: the session has crossed prepPct (well below actPct) -- a
 * ONE-TIME, explicitly non-urgent reminder to start maintaining HANDOFF.md
 * WHILE STILL WORKING. Distinct wording from all three other prompts: this is
 * the only one that must NOT tell the agent to stop -- there is no phase
 * transition behind it, no deadline, nothing waiting for a reply. Telling an
 * agent to "STOP" here would be false and would provoke exactly the panicked
 * mid-task abandonment the other three prompts are careful to avoid too.
 */
export function prepHandoffNudgePrompt(pctRound: number, handoffPath: string): string {
  return (
    `[CONTEXT-GUARD] Tájékoztató, nem vészhelyzet: a munkakontextusod ~${pctRound}%-on van. ` +
    `NE állj meg, folytasd a feladatot -- de mostantól tartsd karban a HANDOFF.md-t itt: ${handoffPath} ` +
    `a /handoff skill struktúrája szerint (Goal / Current Progress / What Worked / What Didn't Work / Next Steps), ` +
    `hogy amikor a rendszer később kritikus szintnél kéri a véglegesítést, az addigi munka már benne legyen. ` +
    `Nincs más teendőd ebben a körben.`
  )
}

/**
 * A handoff refresh request: the agent DID write a handoff, then kept working,
 * so the artifact no longer covers the session. Distinct wording from both
 * other requests -- "write a handoff" would read as a bug ("I already did"),
 * and the critical-context alarm may be false here.
 */
export function staleRefreshHandoffPrompt(staleMinutes: number, handoffPath: string): string {
  return (
    `[CONTEXT-GUARD] A HANDOFF.md-d megvan, de az írása óta ~${staleMinutes} perc érdemi munka történt, ` +
    `tehát a mostani állapotot MÁR NEM fedi (döntések, verdiktek, üzenetváltások hiányoznak belőle). ` +
    `EGYETLEN dolgod ebben a körben: frissítsd a HANDOFF.md-t itt: ${handoffPath} úgy, hogy a legutóbbi munkát is tartalmazza ` +
    `(mi dőlt el, mi került leadásra, mi a következő lépés). Utána ÁLLJ MEG -- a rendszer friss kontextussal újraindít és ebből folytatod.`
  )
}

export function resumePrompt(
  name: string,
  handoffPath: string,
  hadHandoff: boolean,
  staleMinutes: HandoffStaleness = null,
  /** The fresh session was seen working on another prompt before this one
   *  could be delivered (a hand-sent continuation, a schedule, a Telegram
   *  message). The resume then must not tear it off that work. */
  tookOtherWorkFirst = false,
): string {
  const base =
    // Wording covers both tiers that lead here: "grew too large" is true at the
    // act threshold and true of an idle-flush, where the context was heavy but
    // the window was nowhere near full. "megtelt" would be false in that case.
    `[CONTEXT-GUARD] Friss kontextussal indultál, mert az előző session kontextusa túl nagyra nőtt (auto-handoff). `
  const source = !hadHandoff
    ? `HANDOFF.md nem készült el időben, ezért az élő forrásokból dolgozz. `
    : staleMinutes === 'unknown'
      // A missing measurement must not impersonate a fresh one: say that the
      // freshness was unverifiable, so the agent cross-checks instead of
      // trusting the artifact blindly.
      ? `Első lépés: olvasd be ${handoffPath} -- ez az előző session átadója, de a FRISSESSÉGÉT NEM TUDTAM MEGMÉRNI. ` +
        `Kezeld óvatosan: vesd össze a kanban-kommentekkel és az inter-agent üzenetekkel, mielőtt a Next Steps-e szerint cselekednél. `
      : typeof staleMinutes === 'number' 
      // A stale handoff presented as current re-opens already-decided
      // questions; say the gap out loud and route the agent to the live
      // sources FIRST for the uncovered window.
      ? `Első lépés: olvasd be ${handoffPath} -- ez az előző session átadója, DE ELAVULT: az utolsó ~${staleMinutes} perc munkája NINCS benne. ` +
        `A hiányzó szakaszt az élő forrásokból pótold (kanban-kommentek, inter-agent üzenetek, hot memóriák), MIELŐTT a handoff Next Steps-e szerint cselekednél. `
      : `Első lépés: olvasd be ${handoffPath} -- ez az előző session átadója. `
  const interleaved = tookOtherWorkFirst
    // Measured 2026-11-30: the supervisor's hand-sent continuation reached the
    // fresh session first and it worked on that for 20+ minutes. A resume that
    // arrives after such work must not read as "drop it and go back".
    ? `FIGYELEM: a restart óta ez a session már kapott és végzett más munkát (üzenetet vagy feladatot), mielőtt ez a jelzés eljuthatott hozzád. ` +
      `Azt NE hagyd félbe és ne csináld újra: ha az a handoff munkájának folytatása volt, a handoffot csak háttér-ellenőrzésként használd; ` +
      `ha más feladat volt, a handoff szerinti munkát annak lezárása után folytasd. `
    : ''
  return (
    base + source + interleaved +
    `Utána ellenőrizd a kanban tábládat (in_progress kártyák, assignee=${name}) és a hot memóriáidat, ` +
    `és FOLYTASD a megkezdett munkát magadtól. Ne kezdd elölről ami a handoff szerint már kész. ` +
    // RESPAWNZAJ822/PRODFAAG822: a fresh session acting on a resume goal is
    // exactly the actor that branch-switched and committed on the live prod
    // tree (2026-08-22 10:10, PR #1036 duplicate). The constraint must ride in
    // the resume prompt itself -- it is the ONLY context the fresh session has.
    `KORLÁT: a futó prod fán (a repo fő checkoutján) NE válts ágat, NE commitolj és NE nyiss belőle PR-t ` +
    `-- ha repo-munka kell, használj worktree-t (git worktree add). ` +
    // The main agent's channel is the OWNER's channel (Telegram), and session
    // meta must never go there (standing owner preference; a 3am status
    // notice measured on 2026-08-05, review msg 14197). Sub-agents' channel
    // is the inter-agent queue. Owner request 2026-10-21 (upstream 54c8ad3e):
    // sub-agents with their own bot have the owner's Telegram as channel, so NO
    // agent notifies a channel about the fresh context; only a faulty handoff
    // is reported, to the main agent via the queue. This prompt is the fresh
    // session's ONLY rule set, so the rule must live here.
    (name === MAIN_AGENT_ID
      ? `Zárásul egyetlen transzkript-sorban rögzítsd, hogy friss kontextussal folytatod -- a csatornádra (a gazda csatornájára) session-meta NEM mehet ki. ` +
        `Ha az átadás hibás volt (nincs HANDOFF, olvashatatlan, vagy elveszett egy kérés), azt is ebben a transzkript-sorban rögzítsd, a gazdának ne küldj üzenetet.`
      : `A friss kontextusról a csatornádra NE küldj üzenetet. ` +
        `Csak ha az átadás hibás volt (nincs HANDOFF, olvashatatlan, vagy elveszett egy kérés), azt jelezd inter-agent üzenetben a fő ügynöknek (${MAIN_AGENT_ID}), a gazdának ne.`)
  )
}

function configDirFor(name: string): string | undefined {
  return name === MAIN_AGENT_ID ? undefined : (readAgentClaudeConfigDir(name) ?? undefined)
}

/** What the guard saw of the fresh session before giving up (see AwaitReadyObservation). */
export interface ResumeGiveUpObservation {
  lastPaneState: string
  everBusy: boolean
  /** Minutes from the restart to the give-up, when known. */
  sinceRestartMin?: number | null
}

/**
 * Operator notice for a resume give-up. Exported so the wording is pinned by a test.
 *
 * Two different situations, two different truths (2026-11-30: a session that
 * had been WORKING for 20 minutes was reported as one that "never became
 * ready", which sent the supervisor hunting for a readiness-detection bug):
 *  - the session was seen working on another prompt the whole time -> it is up,
 *    it just never got the resume; say so, and that the handoff is unread;
 *  - otherwise (never seen working) -> the old "not ready" notice, plus the last
 *    pane state the guard saw, so the cause can be read off the notice.
 */
export function resumeGiveUpNotice(name: string, handoffPath: string, obs: ResumeGiveUpObservation | null = null): string {
  if (obs?.everBusy) {
    const span = typeof obs.sinceRestartMin === 'number' ? `${obs.sinceRestartMin} percig` : 'vegig'
    return `[CONTEXT-GUARD] A(z) "${name}" agent restartja utan a friss session elindult, de a folytatasi (resume) prompt NEM ment ki: ` +
      `a session a restart utan mas munkan dolgozott (egy masik prompt vagy uzenet ert oda elobb), es ${span} egyszer sem volt szabad. ` +
      `Utolso megfigyelt pane-allapot: ${obs.lastPaneState}. Az agent fut, de a handoffot NEM kapta meg automatikusan. ` +
      `Ha a futo munkaja nem a handoff folytatasa, add be neki kezzel: ${handoffPath}`
  }
  const seen = obs ? ` Utolso megfigyelt pane-allapot: ${obs.lastPaneState}.` : ''
  return `[CONTEXT-GUARD] A(z) "${name}" agent restartja utan a session ${READY_TIMEOUT_MS / 60_000} percen belul nem lett kesz, ` +
    'ezert a folytatasi (resume) prompt NEM ment ki. Az agent vagy nem fut, vagy nem fogad promptot, vagy a handoff nelkul indult el.' +
    `${seen} Nezd meg a pane-t; ha all, add be neki kezzel a handoffot: ${handoffPath}`
}

/**
 * The resume give-up is decided as action 'none', and the none-branch logs
 * nothing, so the restarted agent could sit without its handoff pointer while
 * nobody knew the resume path had failed. Warn, and tell the main agent.
 *
 * LOCAL ADAPTATION (upstream eb32a3d8 sends the MAIN agent's own give-up straight to the operator channel with
 * notifyChannel): Istvan's standing rule (2026-08-29, restated 2026-09-02) is that the system's internal alerts go to
 * BELA first, never straight to his Telegram. So the main agent's notice lands in its own inbox too: the router
 * delivers it once that session takes prompts, which is exactly when it can act on it. No new direct-Telegram path.
 */
export async function reportResumeGiveUp(name: string, running = true, obs: ResumeGiveUpObservation | null = null): Promise<void> {
  // PROGI msg 6136 (4), BELA msg 6137: an agent that is not running has nothing to resume into -- a stopped agent is
  // not an alarm. Log only; the pending-resume record is already dropped when the state leaves await-ready.
  if (!running) {
    logger.info({ name }, 'context-guard: resume given up for an agent that is not running -- no notice')
    return
  }
  logger.warn(
    { name, lastPaneState: obs?.lastPaneState ?? null, everBusy: obs?.everBusy ?? null },
    obs?.everBusy
      ? 'context-guard: resume give-up -- the restarted session was working on another prompt and was never free, resume prompt not sent'
      : 'context-guard: resume give-up -- the restarted session never became ready, resume prompt not sent',
  )
  const text = resumeGiveUpNotice(name, handoffPathFor(name), obs)
  try {
    // Sender 'system', like the restart gate's alert (cbef8ef4): written in the SUB-agent's name it counted as that
    // agent's own pending outbound work (getDispatchedPendingStats) and held its /clear gate shut (PROGI msg 6136 (4)).
    createAgentMessage('system', MAIN_AGENT_ID, text, 'context-guard resume give-up notice')
  } catch (err) {
    logger.error({ err, name }, 'context-guard: FAILED TO RAISE the resume give-up notice')
  }
}

// STUCKOWNSID1127 follow-up (BELA msg 6173 item 2): the main agent's context SIZE and MODEL come from
// its own transcript too. The directory read took the newest file of the shared marveen-root project
// dir, so a foreign session (the owner's CLI, an sdk-cli run) was measured as BELA: its tokens, its
// model, its window. A foreign session near ITS OWN 200k window would read as BELA at >=85-97% and
// trigger a FALSE handoff/restart -- worse than a late one. And observedHighwater() keys one model per
// agent, so a foreign reading under another model also overwrote BELA's learned window.
// Measured on the two foreign overlaps of the last 14 days: 11-24 20:27-20:28 UTC (sdk-cli,
// claude-haiku-4-5, up to 60251 tokens -> 30% of a 200k window, while BELA's own read 101718 on
// claude-sonnet-5-5, ~10% of 1M) and 11-26 08:45 UTC (sdk-cli, claude-sonnet-5-5, 84944 -> ~8.5%,
// BELA's own 112619, ~11%): neither crossed prepPct 0.85, so no false restart and no missed one in
// those windows -- but each wrote the foreign model into BELA's highwater entry. The danger case is a
// foreign 200k-window session above ~170k tokens.
// Proven own file -> both values from it, NO fallback when it has no usage yet (a fresh own session
// is unmeasurable, as before). Not provable -> the old directory reads.
export interface GuardReadDeps {
  ownPath(): string | null
  tokensFromFile(path: string): number | null
  modelFromFile(path: string): string | null
  tokensFromDir(workingDir: string, configDir?: string): number | null
  modelFromDir(workingDir: string): string | null
}
// Lazy wrappers on purpose: a test that mocks active-model.js without these exports must still load
// this module (a direct reference here would be read at import time).
const LIVE_GUARD_READ_DEPS: GuardReadDeps = {
  ownPath: () => provenMainSession(MAIN_CHANNELS_SESSION, PROJECT_ROOT).resume?.transcriptPath ?? null,
  tokensFromFile: (path) => readContextTokensFromFile(path),
  modelFromFile: (path) => readActiveModelFromFile(path),
  tokensFromDir: (workingDir, configDir) => readContextTokensFromProjectDir(workingDir, configDir),
  modelFromDir: (workingDir) => readActiveModelFromProjectDir(workingDir),
}
/** The main agent's context tokens + model, read from ONE source (own file, else the directory). */
export function readMainGuardFacts(deps: GuardReadDeps = LIVE_GUARD_READ_DEPS): { tokens: number | null; model: string | null; source: 'own' | 'dir' } {
  const own = deps.ownPath()
  if (own) return { tokens: deps.tokensFromFile(own), model: deps.modelFromFile(own), source: 'own' }
  return { tokens: deps.tokensFromDir(PROJECT_ROOT, configDirFor(MAIN_AGENT_ID)), model: deps.modelFromDir(PROJECT_ROOT), source: 'dir' }
}

// BELA msg 6197 item 4 (PROGI 6196): the hard/act restart's "is a turn still running" check reads the
// MAIN agent's own transcript too. From the shared dir's newest file, a foreign session (the owner's
// CLI, an sdk-cli run) that wrote within RESTART_TURN_QUIET_MS held BELA's restart back (a delay, not a
// miss -- the 100% net does not look at it). Proven own file -> it; not provable -> the old read;
// sub-agents unchanged.
export function guardLastTurnActivityMs(
  name: string,
  deps: { ownPath(): string | null; fromFile(p: string): number | null; fromDir(w: string, c?: string): number | null } = {
    ownPath: () => LIVE_GUARD_READ_DEPS.ownPath(),
    fromFile: (p) => lastTurnActivityFromFile(p),
    fromDir: (w, c) => readLastTurnActivityMs(w, c),
  },
): number | null {
  if (name === MAIN_AGENT_ID && workingDirFor(name) === PROJECT_ROOT) {
    const own = deps.ownPath()
    if (own) return deps.fromFile(own)
  }
  return deps.fromDir(workingDirFor(name), configDirFor(name))
}

/** Raw observed context size (tokens) for the idle-flush tier's absolute threshold. */
function measureContextTokens(name: string): number | null {
  const tokens = name === MAIN_AGENT_ID && workingDirFor(name) === PROJECT_ROOT
    ? readMainGuardFacts().tokens
    : readContextTokensFromProjectDir(workingDirFor(name), configDirFor(name))
  return tokens !== null && tokens > 0 ? tokens : null
}

// STUCKOWNSID1127 follow-up (PROGI msg 6169 item 3b): the idle-flush tier's "untouched since" for the
// MAIN agent reads its OWN transcript (sessions/<pid>.json record, the same resolver as the
// stuck-watcher's kill gate and the schedule-runner's sawTurn), not the newest file of the shared
// marveen-root project dir. The directory read was the SAFE direction (a foreign write only made BELA
// look busier and delayed the flush), but the three readers now agree on which file is the main
// session's. Unprovable -> the old directory read; sub-agents keep the directory read.
export interface GuardTranscriptDeps {
  panePid(session: string): number | null
  own(pid: number, projectRoot: string): OwnTranscript
  dir(workingDir: string, configDir?: string): number | null
}
const LIVE_GUARD_TRANSCRIPT_DEPS: GuardTranscriptDeps = {
  panePid: (session) => tmuxPanePid(session),
  own: (pid, root) => readOwnSessionTranscript(pid, root),
  dir: (workingDir, configDir) => readTranscriptMtimeFromProjectDir(workingDir, configDir),
}
export function guardTranscriptMtime(name: string, deps: GuardTranscriptDeps = LIVE_GUARD_TRANSCRIPT_DEPS): number | null {
  const workingDir = workingDirFor(name)
  const configDir = configDirFor(name)
  if (name === MAIN_AGENT_ID && workingDir === PROJECT_ROOT) {
    return mainSessionTranscriptMtime(MAIN_CHANNELS_SESSION, PROJECT_ROOT, {
      panePid: deps.panePid,
      own: deps.own,
      dir: () => deps.dir(workingDir, configDir),
    }).mtime
  }
  return deps.dir(workingDir, configDir)
}

/**
 * How long the session's transcript has been untouched (ms), or null when
 * unmeasurable. A negative reading (transcript mtime in the future, e.g. after
 * a clock change) is treated as "just now" rather than as a large idle time --
 * a wrong clock must not be able to trigger a flush.
 */
function measureIdleMs(name: string, nowMs: number): number | null {
  const mtime = guardTranscriptMtime(name)
  if (mtime === null) return null
  return Math.max(0, nowMs - mtime)
}

function measurePct(name: string, cfgLimit: number | null): number | null {
  const workingDir = workingDirFor(name)
  const configDir = configDirFor(name)
  const isMain = name === MAIN_AGENT_ID && workingDir === PROJECT_ROOT
  // The main agent: tokens and model from the SAME source (own file, else the directory) -- see
  // readMainGuardFacts. Sub-agents unchanged.
  const mainFacts = isMain ? readMainGuardFacts() : null
  const tokens = mainFacts ? mainFacts.tokens : readContextTokensFromProjectDir(workingDir, configDir)
  if (tokens === null || tokens <= 0) return null
  let limit: number
  if (cfgLimit) {
    limit = cfgLimit
  } else {
    const model = (mainFacts
      ? mainFacts.model
      : name === MAIN_AGENT_ID
        ? readActiveModelFromProjectDir(PROJECT_ROOT)
        : readAgentModel(name)) ?? ''
    // Calibrate against the persisted per-(agent, model) maximum, not just
    // the live reading: a fresh post-restart session must not un-learn a
    // window the previous session already proved (see HighwaterMap above).
    limit = calibrateLimit(observedHighwater(name, model, tokens), contextLimitForModel(model))
  }
  return tokens / limit
}

async function performRestart(name: string): Promise<void> {
  if (name === MAIN_AGENT_ID) {
    // Platform-correct main-session restart. This was a hardcoded
    // `/bin/launchctl kickstart`, which exists only on macOS: on Linux every
    // rescue died instantly with `spawnSync /bin/launchctl ENOENT`, caught by
    // checkAgent's catch and buried in a single WARN. Measured on 2026-07-26:
    // the main agent sat at 100% context from 09:47, the saturation net -- the
    // only mechanism that can rescue a pane prompt dispatch refuses -- fired
    // four times and failed every time, and main was unreachable for ~2h until
    // a hand restart.
    //
    // hardRestartMarveenChannels() is the existing helper the channel-monitor
    // down-cascade already uses: it keeps the launchd path for macOS installs
    // (and warns + falls back to a pane respawn if the plist is absent), uses
    // respawn-pane-FRESH on Linux -- fresh is exactly what the guard wants --
    // and writes the shared respawn stamp so the other respawners defer to us.
    const res = hardRestartMarveenChannels()
    if (!res.ok) throw new Error(res.error ?? 'main channels hard restart failed')
  } else {
    // DANICTXHUROK906 (ported from upstream Szotasz/marveen 6cc93947,
    // 2026-09-10): claim the reconcile grace window BEFORE the stop, so
    // reconcileDesiredAgents() does not see the agent "down" mid-restart and
    // re-launch it non-fresh (--continue), which would defeat the whole point
    // of a context-guard restart -- dropping the saturated context.
    markAgentRestartPending(name)
    // RESTARTRACE901 (ported from upstream Szotasz/marveen f78bfe63a,
    // 2026-09-10): the result was discarded here before this fix.
    // restartAgentProcess has an early "Agent is already running" return, and a
    // supervisor that started the agent inside our stop window (restart-lock.ts)
    // trips it -- so the rescue reported success while the pane still held the
    // saturated session it was supposed to drop.
    const res = await restartAgentProcess(name, { fresh: true })
    if (!res.ok) throw new Error(res.error ?? 'agent restart failed')
  }
}

/**
 * Record what an await-ready check saw, and log every CHANGE of it. The
 * 'waiting for restarted session' decision is a none and logged nothing, so on
 * 2026-11-30 the only trace of 20 minutes of checks was the final give-up --
 * which then had to be reconstructed from transcripts. One line per change
 * (not per 10 s check) keeps the log readable.
 */
function noteAwaitReadyObservation(name: string, state: GuardState, paneState: string, sessionReady: boolean, nowMs: number): void {
  const prev = awaitReadyObs.get(name)
  const seen = sessionReady ? 'ready' : paneState
  const next: AwaitReadyObservation = {
    lastPaneState: seen,
    everBusy: (prev?.everBusy ?? false) || paneState === 'busy',
    extensionLogged: prev?.extensionLogged ?? false,
  }
  awaitReadyObs.set(name, next)
  if (prev?.lastPaneState !== seen) {
    logger.info(
      { name, pane: seen, sinceRestartS: state.restartedAtMs ? Math.round((nowMs - state.restartedAtMs) / 1000) : null },
      'context-guard: await-ready observation',
    )
  }
}

/**
 * How recent a transcript turn line has to be for an idle-looking pane to
 * still count as mid-turn when a restart is about to fire (upstream 9d6b614b).
 * It only has to cover the moment the pane reads idle between two tool calls
 * of a running turn; 20 s, upstream's SWITCH_TURN_QUIET_MS figure.
 */
export const RESTART_TURN_QUIET_MS = 20_000

// Exported (mirrors context-restart-gate-runner.ts's identical rationale) so
// the prep-nudge retry-on-failed-send behavior can be proven by calling the
// SAME function the live sweep calls, not by reaching into the module-private
// guardStates map.
export async function checkAgent(name: string, nowMs: number): Promise<void> {
  const cfg = readContextGuardConfig(name)
  const state = guardStates.get(name) ?? INITIAL_GUARD_STATE

  // Fully disarmed only when BOTH the proactive tiers and the always-on
  // saturation net are off; the net alone keeps the sweep alive so a
  // 100%-context pane (which dispatch refuses to prompt) still gets rescued.
  if (!cfg.enabled && !cfg.saturationRestart && !cfg.idleFlushEnabled) {
    guardStates.delete(name)
    dropPendingResume(name, 'guard disabled')
    return
  }

  // v1: local agents only -- a remote host's transcripts are unreadable here.
  if (name !== MAIN_AGENT_ID && readAgentRemoteHost(name)) {
    if (!remoteSkipLogged.has(name)) {
      remoteSkipLogged.add(name)
      logger.info({ name }, 'context-guard: remote-host agent, skipping (transcripts not local)')
    }
    return
  }

  const session = sessionFor(name)
  const running = name === MAIN_AGENT_ID
    ? capturePane(session) !== null
    : agentRunState(name) === 'running'

  // Only pay for the tmux/transcript probes a decision can actually use.
  const needPct = state.phase === 'idle' || state.phase === 'await-handoff'
  const awaitingReady = state.phase === 'await-ready'
  // await-ready captures the pane too: what the fresh session is doing (busy
  // with another prompt vs. not up) decides between keeping the resume owed
  // and giving up, and it is what the supervisor is told when it does not go out.
  const pane = running && (needPct || awaitingReady) ? capturePane(session) : null
  // The fresh session's `/name` identity setup is still being typed (no send
  // lock): not ready, whatever the pane shows. Bounded twice -- the marker
  // expires by itself, and this wait ends IDENTITY_SETUP_MAX_MS after the
  // restart even if a marker were somehow refreshed.
  const identityWait = awaitingReady && running && state.restartedAtMs !== null &&
    nowMs - state.restartedAtMs < IDENTITY_SETUP_MAX_MS && identitySetupPending(session, nowMs)
  const sessionReady = running && awaitingReady && !identityWait
    ? await isSessionReadyForPrompt(session)
    : false
  // One classification, two distinct signals: 'idle' (safe to restart) and
  // 'busy' (positively mid-turn -- restarts defer). A pane that is neither
  // (error banner, modal, unknown surface) is treated as NOT busy, so a
  // wedged pane still gets the restart that is its only way out.
  const paneState = pane !== null ? detectPaneState(pane) : 'unknown'
  // await-ready "working" signal: a busy pane, or -- past the ready deadline,
  // where it decides between waiting and giving up -- a transcript turn line
  // younger than RESTART_TURN_QUIET_MS (the pane reads idle for a moment
  // between two tool calls of a running turn). Read only when it can matter.
  const awaitReadyWorking = awaitingReady && running && !sessionReady && (
    paneState === 'busy' ||
    (nowMs >= state.deadlineMs && ((turnAt) => turnAt !== null && nowMs - turnAt < RESTART_TURN_QUIET_MS)(guardLastTurnActivityMs(name)))
  )
  if (awaitingReady && running) noteAwaitReadyObservation(name, state, identityWait ? 'identity-setup' : paneState, sessionReady, nowMs)
  const inputs: GuardInputs = {
    nowMs,
    running,
    // The saturation net decides from the pane alone; only the proactive
    // tiers need the (transcript-reading) pct probe.
    pct: running && needPct && cfg.enabled ? measurePct(name, cfg.limitTokens) : null,
    paneIdle: paneState === 'idle',
    paneBusy: awaitingReady ? awaitReadyWorking : paneState === 'busy',
    sessionReady,
    handoffMtime: needPct ? handoffMtime(name) : null,
    paneSaturated: pane !== null ? paneShowsContextSaturation(pane) : false,
    // Context-size probe, paid for only when the idle-flush tier is armed.
    // Note the condition is cfg.idleFlushEnabled, NOT cfg.enabled: the two
    // tiers are independently switchable, so an agent running the idle tier
    // alone must still get its measurements.
    contextTokens: running && needPct && cfg.idleFlushEnabled ? measureContextTokens(name) : null,
    // idleMs is NOT gated on the idle-flush tier: the handoff-staleness check
    // (handoffStaleMinutes) needs the transcript mtime on every decision path
    // that can restart, and the probe is a single stat().
    idleMs: running && needPct ? measureIdleMs(name, nowMs) : null,
  }

  let decision = decideGuard(state, inputs, cfg)
  // Copy of the await-ready observation, taken before the state commit below
  // can clear it (dropPendingResume): the give-up notice and the resume
  // wording both need it.
  const obsBefore = awaitReadyObs.get(name) ? { ...awaitReadyObs.get(name)! } : null

  // An idle-looking pane is not a finished turn. Between two tool calls of a
  // running turn the pane can read idle (the gap the restart gate's transcript
  // quiet window and the /model switch already guard), and a restart decided
  // on that reading cuts the turn. Measured on a live install: a hard-threshold
  // restart was decided 80 ms after the session wrote two parallel tool calls;
  // their results landed 40 ms after the decision and died with the session.
  // So a restart that a not-busy reading allowed asks the transcript first: a
  // turn line younger than RESTART_TURN_QUIET_MS means the turn is still
  // running, and the decision is taken again with the pane read as busy -- the
  // same deferral a busy pane gets. The saturation net ignores the busy
  // signal, so its restart is decided the same either way. An unreadable
  // transcript (null) keeps the decision: a wedged pane must still get the
  // restart that is its only way out. One tail read per restart decision.
  if (decision.action === 'restart' && !inputs.paneBusy) {
    const turnAt = guardLastTurnActivityMs(name)
    if (turnAt !== null && nowMs - turnAt < RESTART_TURN_QUIET_MS) {
      const held = decideGuard(state, { ...inputs, paneBusy: true, paneIdle: false }, cfg)
      if (held.action !== 'restart') {
        logger.warn(
          { name, phase: state.phase, wouldHave: decision.reason, turnAgoMs: Math.max(0, nowMs - turnAt), instead: held.action, insteadReason: held.reason },
          'context-guard: pane read idle but the transcript shows a running turn -- restart held, decided again as busy',
        )
        decision = held
      }
    }
  }

  // Post-respawn grace for the main session. Making the Linux restart path work
  // (above) also makes it repeatable: measured on 2026-07-26, the saturation net
  // fresh-restarted main five times in one morning, so the agent lost its
  // conversation roughly every half hour. Two causes of a redundant restart,
  // both covered by the same stamp: a session that is still BOOTING can read as
  // saturated/idle again on the next sweep, and ANOTHER respawner (the
  // channel-monitor down-cascade, the auto-restart runner, channel-watchdog.sh)
  // may have just restarted main for its own reasons.
  //
  // Same mechanism every other respawner already shares -- lastMainRespawnAt()
  // plus MARVEEN_POST_RESPAWN_GRACE_MS -- so there is no new tunable and no new
  // number; see the identical gate in stuck-tool-call-watcher.ts. Main only: the
  // stamp describes the main channels session, and a sub-agent restart is
  // cheap and independently coordinated.
  //
  // The state must NOT advance here. decideGuard() has already produced
  // nextState = await-ready; committing that while skipping the restart would
  // leave the machine believing main was restarted, and the next sweep would
  // inject a "continue from your handoff" resume prompt into the SAME saturated
  // pane -- the guard would consume its own recovery and never retry. Keeping
  // the previous state means the next sweep re-decides, and the restart happens
  // once the grace has elapsed.
  if (decision.action === 'restart' && name === MAIN_AGENT_ID) {
    const lastRespawn = lastMainRespawnAt()
    if (shouldDeferForRecentRespawn(lastRespawn, nowMs)) {
      logger.info(
        { name, sinceRespawnMs: lastRespawn ? nowMs - lastRespawn : null, graceMs: MARVEEN_POST_RESPAWN_GRACE_MS },
        'context-guard: recent main respawn within grace, deferring restart (avoid restart loop / boot churn)',
      )
      guardStates.set(name, state)
      return
    }
  }

  guardStates.set(name, decision.nextState)
  // Leaving await-ready WITHOUT delivering (ready timeout, guard disabled
  // mid-wait) ends the obligation too; delivery clears it in inject-resume.
  if (state.phase === 'await-ready' && decision.nextState.phase !== 'await-ready' && decision.action !== 'inject-resume') {
    dropPendingResume(name, decision.reason)
  }
  if (decision.action === 'none') {
    if (decision.reason === RESUME_GIVE_UP_REASON) {
      // dropPendingResume (above) already cleared the observation; obsBefore
      // was copied before that, so the notice can still say what the guard saw.
      await reportResumeGiveUp(name, running, obsBefore && {
        ...obsBefore,
        sinceRestartMin: state.restartedAtMs ? Math.round((nowMs - state.restartedAtMs) / 60_000) : null,
      })
    }
    if (decision.reason === RESUME_DEFERRED_BUSY_REASON) {
      const o = awaitReadyObs.get(name)
      if (o && !o.extensionLogged) {
        o.extensionLogged = true
        logger.warn(
          { name, sinceRestartMin: state.restartedAtMs ? Math.round((nowMs - state.restartedAtMs) / 60_000) : null, capMin: RESUME_BUSY_CAP_MS / 60_000 },
          'context-guard: ready deadline passed but the restarted session is working on another prompt -- resume kept owed until the cap',
        )
      }
    }
    // Idle-flush non-decisions carry the measurement that blocked them
    // ("quiet for only 4m of 20m"), which is the only way to see the tier
    // failing to reach its threshold. It matters because the idle clock is the
    // transcript mtime and a SCHEDULED wake resets it: an agent whose schedule
    // period is shorter than idleMinutes can never accumulate enough quiet, and
    // without this line that reads as "the tier is fine, nothing to flush".
    if (decision.reason.startsWith(IDLE_FLUSH_REASON_PREFIX)) {
      logger.debug(
        { name, reason: decision.reason, contextTokens: inputs.contextTokens, idleMs: inputs.idleMs },
        'context-guard: idle-flush not acting',
      )
    }
    return
  }

  const pctRound = inputs.pct !== null ? Math.round(inputs.pct * 100) : null
  logger.info({ name, action: decision.action, reason: decision.reason, pct: pctRound }, 'context-guard: acting')

  try {
    switch (decision.action) {
      case 'request-handoff':
        await sendPromptToSession(
          session,
          decision.reason.startsWith(STALE_REFRESH_REASON_PREFIX)
            // The handoff exists but went stale while we waited for an idle
            // pane; ask for a refresh, not a first write.
            ? staleRefreshHandoffPrompt(((sm) => typeof sm === 'number' ? sm : 0)(handoffStaleMinutes(inputs)), handoffPathFor(name))
            : decision.reason.startsWith(IDLE_FLUSH_REASON_PREFIX)
              // pct is null whenever the idle tier runs without the proactive
              // tiers, so the alarming percentage-based prompt would read "~0%
              // -- critical". The idle tier states the token count it measured.
              ? idleFlushHandoffPrompt(inputs.contextTokens ?? 0, cfg.idleMinutes, handoffPathFor(name))
              : handoffPrompt(pctRound ?? 0, handoffPathFor(name)),
        )
        break
      case 'restart': {
        // A forced restart must never be silent: the supervisor has to know
        // that prompts delivered to the OLD session (queued steering input,
        // parked text, the handoff request itself) may have died with it
        // (2026-07-27: two dispatched instructions lost this way). Snapshot
        // the pane first for post-mortem, then restart, then report on the
        // inter-agent queue -- the channel supervisors actually read.
        let snapshotPath: string | null = null
        try {
          const finalPane = pane ?? capturePane(session)
          if (finalPane) {
            snapshotPath = join(PROJECT_ROOT, 'store', `context-guard-last-pane-${name}.txt`)
            writeFileSync(snapshotPath, finalPane)
          }
        } catch (err) {
          logger.warn({ err, name }, 'context-guard: pre-restart pane snapshot failed')
        }
        try {
          await performRestart(name)
          // Persisted only AFTER the restart succeeded, so a
          // failed rescue (rolled back below) never leaves an obligation that
          // would send "continue from your handoff" into the OLD pane.
          const restartedAtMs = Date.now()
          recordPendingResume(name, {
            restartedAtMs,
            handoffStaleMinutes: decision.nextState.handoffStaleMinutes,
            reason: decision.reason,
          })
          // The resume must be the fresh session's first prompt: hold the
          // other prompt paths for a bounded window and check readiness at the
          // fast cadence instead of on the next 5-minute sweep.
          holdDeliveriesForResume(name, restartedAtMs + RESUME_DELIVERY_HOLD_MS, restartedAtMs)
          scheduleAwaitReadyFollowUp(name)
        } catch (err) {
          // RESTARTRACE901 (ported from upstream Szotasz/marveen f78bfe63a,
          // 2026-09-10): guardStates was advanced to the post-restart phase
          // BEFORE this switch, so a failed rescue would otherwise be filed as
          // a completed one: the guard would wait for a session it never
          // started, inject a resume prompt into the old saturated pane, and
          // then sit out its cooldown. Roll the state back so the next sweep
          // re-measures and retries, and never claim the restart on the
          // message queue.
          guardStates.set(name, INITIAL_GUARD_STATE)
          logger.error({ err, name, reason: decision.reason }, 'context-guard: rescue restart FAILED -- state rolled back for retry')
          break
        }
        try {
          // Sender 'system' (KISPROGI 7350 L4), like the give-up notice and the
          // gate alert: the GUARD restarted the agent, the agent wrote nothing.
          // And the text says the resume is automatic: on 2026-11-30 "kuldd
          // ujra oket" made the supervisor hand-send a continuation that took
          // the fresh session's first free moment (the resume then never went
          // out). With the delivery hold such a message now waits for the
          // resume anyway; asking for it would only duplicate the resume.
          createAgentMessage(
            'system',
            MAIN_AGENT_ID,
            `[CONTEXT-GUARD] Ujrainditottam a(z) "${name}" agentet -- ok: ${decision.reason}` +
            (pctRound !== null ? ` (kontextus ~${pctRound}%)` : '') +
            `. A folytatasi (resume) prompt AUTOMATIKUSAN megy a friss sessionbe, elsokent (a tobbi uzenet legfeljebb ${RESUME_DELIVERY_HOLD_MS / 60_000} percig var mogotte); kezi folytatast NEM kell kuldeni. ` +
            `Csak azt kuldd ujra, amit a regi sessionbe az utolso percekben adtal: az az utasitas ELVESZHETETT.` +
            (typeof decision.nextState.handoffStaleMinutes === 'number'
              // The generic "messages may be lost" line invites the wrong
              // conclusion when the real gap is the ARTIFACT: say explicitly
              // that the handoff does not cover the tail of the session.
              ? ` FIGYELEM: a HANDOFF.md ELAVULT -- az utolso ~${decision.nextState.handoffStaleMinutes} perc munkaja nincs benne, a friss session ezt a szakaszt az elo forrasokbol kapja meg.`
              : decision.nextState.handoffStaleMinutes === 'unknown'
                // The supervisor's manual state-handoff decision runs on this
                // line (2026-08-17: a hand-measured mtime saved a payment-PR
                // verdict); a silent unknown would read as "all fine" to the
                // one reader who could compensate.
                ? ` FIGYELEM: a HANDOFF.md letezik, de a FRISSESSEGET NEM TUDTAM MERNI (transcript-ora olvashatatlan) -- ha a session-ben friss dontes szuletett, kezi allapot-ellenorzes ajanlott (mtime vs. utolso munka).`
                : '') +
            (snapshotPath ? ` Pane-snapshot a restart elotti allapotrol: ${snapshotPath}` : ''),
            'context-guard restart notice',
          )
        } catch (err) {
          logger.warn({ err, name }, 'context-guard: restart notice message failed')
        }
        break
      }
      case 'inject-resume': {
        const hadHandoff = inputs.handoffMtime !== null || handoffMtime(name) !== null
        // Staleness was measured at RESTART time and rode here in the state;
        // measuring now would be meaningless (the old session is gone).
        // LOCAL ADAPTATION (upstream 4e4dba22 uses its GUARDHITELES903 sendSystemDirective; we deliver through
        // sendPromptToSession, which returns the same 'sent' | 'aborted-busy' | 'skipped-locked' outcome).
        let outcome: Awaited<ReturnType<typeof sendPromptToSession>>
        try {
          outcome = await sendPromptToSession(
            session,
            resumePrompt(name, handoffPathFor(name), hadHandoff, state.handoffStaleMinutes, obsBefore?.everBusy === true),
          )
        } catch (err) {
          // Not retried: a throw from the tmux layer can come after part of
          // the text already landed, and a second copy is worse than none.
          dropPendingResume(name, 'resume delivery threw')
          throw err
        }
        if (outcome === 'sent') {
          dropPendingResume(name, 'resume delivered')
        } else {
          // Nothing was injected ('aborted-busy' / 'skipped-locked'): keep
          // the obligation and stay in await-ready, so the next sweep retries
          // until the phase deadline instead of silently cooling down.
          guardStates.set(name, state)
          logger.warn({ name, outcome }, 'context-guard: resume prompt NOT injected -- retrying on the next sweep')
        }
        break
      }
      case 'prep-handoff': {
        // Unlike the other three actions, prepNudgeSent is committed here in
        // the RUNNER, and ONLY on a confirmed 'sent' result -- decideGuard
        // deliberately left it false in decision.nextState (already persisted
        // by the guardStates.set() call above the switch). A silently-swallowed
        // 'aborted-busy'/'skipped-locked' must NOT read as "nudge delivered":
        // the flag stays false, and the very next sweep re-evaluates and
        // retries, exactly the way an ordinary decideGuard 'none' would.
        const result = await sendPromptToSession(session, prepHandoffNudgePrompt(pctRound ?? 0, handoffPathFor(name)))
        if (result === 'sent') {
          guardStates.set(name, { ...decision.nextState, prepNudgeSent: true })
        }
        break
      }
    }
  } catch (err) {
    logger.warn({ err, name, action: decision.action }, 'context-guard: action failed')
  }
}

/** Live status for the dashboard/API. */
export function getContextGuardStatus(): Array<{
  agent: string
  phase: string
  pct: number | null
  enabled: boolean
  saturationRestart: boolean
}> {
  const names = [MAIN_AGENT_ID, ...listAgentNames()]
  return names.map((name) => {
    const cfg = readContextGuardConfig(name)
    const remote = name !== MAIN_AGENT_ID && !!readAgentRemoteHost(name)
    return {
      agent: name,
      phase: guardStates.get(name)?.phase ?? 'idle',
      pct: cfg.enabled && !remote ? measurePct(name, cfg.limitTokens) : null,
      enabled: cfg.enabled,
      saturationRestart: cfg.saturationRestart,
    }
  })
}

/**
 * Who the saturation net sweeps: the main agent plus EVERY agent directory,
 * dashboard-hidden technical workers included.
 *
 * Deliberately listAllAgentNames(), not listAgentNames(). A hidden worker is
 * hidden from the OPERATOR, not from the fleet's life support: it runs a real
 * Claude session that can wedge at 100% context exactly like a visible agent,
 * and when it does, this sweep is the only thing that can free it. The hourly
 * heartbeat proved it on 2026-08-04 -- agents/heartbeat wedged, was invisible
 * to this sweep, and the schedule runner's (correct) "defer instead of
 * injecting into a wedged session" turned into an unbounded wait.
 *
 * Exported so the regression test can assert the SET rather than reach into a
 * timer: narrowing this back to listAgentNames() must fail a test, not a
 * production heartbeat.
 *
 * Deduplicated, main first. On an install where agents/<MAIN_AGENT_ID> exists
 * as a real directory (ours does) the main agent appears twice -- once
 * explicitly, once from the listing -- and checkAgent would run its whole
 * decision on it twice per sweep. That is exactly the agent where a doubled
 * decision is least welcome, so the canonical "who do we sweep" answer is a
 * set, not a concatenation.
 */
export function guardSweepAgentNames(): string[] {
  return [...new Set([MAIN_AGENT_ID, ...listAllAgentNames()])]
}

/**
 * Current phase of the hard context-guard for this agent. Returns 'idle' when
 * no state has been recorded. The gate runner uses this for its interlock: when
 * the hard guard is in 'await-handoff' or 'await-ready', the soft gate steps
 * aside so both mechanisms never simultaneously touch the pane.
 */
export function getHardGuardPhase(name: string): string {
  return guardStates.get(name)?.phase ?? 'idle'
}

export function startContextGuardRunner(): NodeJS.Timeout {
  // Before the first sweep can run, so an agent restarted by the
  // previous dashboard process is not re-armed at 'idle' and left without its
  // resume prompt.
  try { restorePendingResumes(Date.now()) }
  catch (err) { logger.warn({ err }, 'context-guard: pending-resume restore failed') }
  let tickRunning = false
  async function sweep() {
    // Re-entrancy guard: checkAgent's 'restart' action now awaits a real
    // restartAgentProcess (no longer a blocking execSync('sleep N')), so a
    // sweep with a restart in flight can still be running when the next
    // interval fires. Skip an overlapping tick; the next tick re-evaluates
    // every agent, so nothing is missed.
    if (tickRunning) {
      logger.debug('context-guard: previous sweep still running, skipping this tick')
      return
    }
    tickRunning = true
    try {
      const now = Date.now()
      for (const name of guardSweepAgentNames()) {
        // Through the per-agent lock: an await-ready follow-up may be deciding
        // for the same agent right now (it then simply gets this sweep's turn).
        try { await checkAgentExclusive(name, now) } catch (err) { logger.debug({ err, agent: name }, 'context-guard: agent check error') }
      }
    } finally {
      tickRunning = false
    }
  }
  setTimeout(sweep, INITIAL_DELAY_MS)
  return setInterval(sweep, INTERVAL_MS)
}
