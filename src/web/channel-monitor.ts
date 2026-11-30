import { existsSync, readFileSync, statSync, writeFileSync, utimesSync } from 'node:fs'
import { provenMainSession, rememberedMainSession } from './main-session-transcript.js'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { resolveFromPath } from '../platform.js'
import { WEB_PORT } from '../config.js'
import { logger } from '../logger.js'
import { MAIN_AGENT_ID, SERVICE_ID, BOT_NAME, CHANNEL_PROVIDER, PROJECT_ROOT, RESPAWN_ENABLED } from '../config.js'
import { DISTRIBUTION_DEFAULT_AGENT_MODEL } from '../config-registry.js'
import { agentDir, listAgentNames, readAgentChannelProvider, followStartRefusal } from './agent-config.js'
import { listKanbanCards } from '../db.js'
import { buildRecoveryBrief, parseGitStatusShort, type RecoveryFacts } from './restart-recovery-brief.js'
import {
  agentHasChannel,
  agentSessionName,
  capturePane,
  captureParkedInputView,
  clearInputBuffer,
  dismissResumeSummaryModalIfPresent,
  dismissModelConsentDialogIfPresent,
  stampFableOverageConsentSharedRoots,
  isAgentRunning,
  sendPromptToSession,
  startAgentProcess,
  stopAgentProcess,
  scheduleIdentitySetup,
  ensureMainAgentIsolatedConfigDir,
  ensureSharedClaudeOnboarded,
  hasFleetOauthToken,
  FLEET_OAUTH_TOKEN_PATH,
  answerFirstRunGates,
  shSingleQuote,
} from './agent-process.js'
import { beginRestart, endRestart, isRestartInFlight } from './restart-lock.js'
import { resumeDeliveryHoldActive, RESUME_DELIVERY_HOLD_MS } from './resume-delivery-hold.js'
import { mainCustomProviderLaunchEnv, MainCustomProviderBroken } from './main-custom-provider-env.js'
import { withSessionSendLock } from './session-send-lock.js'
import { reapChannelOrphans, reapDetachedChannelClaudes, collectPollerEvidence, reapForeignMainPollers } from './channel-poller-reap.js'
import { probeTelegramConflict } from './channel-conflict-probe.js'
import { schedulePluginUnlockAfterRespawn, wasPluginConfirmedAbsent, clearPluginAbsent } from './channel-plugin-unlock.js'
import {
  detectPaneState, decidePaneErrorAlert, detectsBlockingMenu, detectsPermissionDialog, detectsFirstRunGate, detectsModelConsentDialog, type PaneErrorAlertState, type PaneState,
  stuckInputSignature, decideStuckInputRecovery, parkedChannelInput,
  parkedInputText, shouldClearTruncatedPreamble,
  parkedInputRowCount, submitLanded, decideStuckInputAction,
  parkedScheduledTaskInput, parkedMachineOriginInput, parkedMainInputHasRemedy, paneTurnInFlight,
  type StuckInputState, type StuckInputThresholds, type StuckInputAction,
  type StuckInputActionFacts,
} from '../pane-state.js'
import { MAIN_CHANNELS_SESSION, MAIN_CHANNELS_PLIST } from './main-agent.js'
import { isKnownRecentInjection, isKnownRecentScheduledTaskInjection } from './sent-text-registry.js'
import { notifyChannel } from '../notify.js'
import { escalateToOwner, clearOwnerEscalation } from './owner-escalation.js'
import { getProvider, channelStateDir, readChannelToken, type ChannelProviderType } from '../channel-provider.js'
import { attemptChannelMcpReconnect } from './channel-mcp-reconnect.js'
import { readLastIngestionTimestamp, TRANSCRIPT_DIR } from './inbound-probe.js'
import { decideDownAgentAction, AGENT_MAX_RESTART_ATTEMPTS, parseEtimeToSeconds } from './agent-restart-policy.js'
// getClaudePidForSession + hasChannelPluginAlive live in the shared liveness
// module so the standalone channel-coordinator reuses the exact same probe.
import { getClaudePidForSession, hasChannelPluginAlive, probeChannelPluginLiveness, classifyRespawnStampAdvance } from '../channel-coordinator/liveness.js'
import { getDesiredAgents } from './agent-desired-state.js'
import { exactTmuxTarget } from '../tmux-target.js'

const TMUX = resolveFromPath('tmux')
const CLAUDE = resolveFromPath('claude')

// How long the agent's claude process has been running. Returns -1 when it
// cannot be determined, which the restart policy treats as "do not restart".
function getProcessAgeMs(pid: number): number {
  try {
    const out = execFileSync('/bin/ps', ['-o', 'etime=', '-p', String(pid)], { timeout: 3000, encoding: 'utf-8' })
    const secs = parseEtimeToSeconds(out)
    return secs < 0 ? -1 : secs * 1000
  } catch {
    return -1
  }
}

function resolveAgentProvider(name: string): ChannelProviderType {
  const perAgent = readAgentChannelProvider(name)
  if (perAgent === 'slack' || perAgent === 'telegram' || perAgent === 'discord') return perAgent
  return CHANNEL_PROVIDER
}

// --- Channel Plugin Health Monitor ---
// Detect when the channel plugin grandchild dies under a Claude session
// by walking the process tree. Agents recover via stop+start; for the
// main agent's channels session we can only alert + escalate, because
// killing it would terminate the live agent.

const agentDownSince: Map<string, number> = new Map()
const agentLastRestart: Map<string, number> = new Map()

// DANICTXHUROK906 (ported from upstream Szotasz/marveen 6cc93947, 2026-09-10):
// the context-guard's own restart path (context-guard-runner.ts) stop+fresh-
// starts an agent, but that stop is INVISIBLE to this reconcile loop -- the
// guard never wrote agentLastRestart, so in the window between the guard's
// stop and its fresh start, reconcileDesiredAgents saw the agent "down" and
// re-launched it via startAgentProcess() with NO opts -> fresh=false, i.e.
// --continue for a channel-less agent. The guard's own fresh start then
// no-op'd ("already running") and the heavy prior context was resumed. The
// guard now calls markAgentRestartPending() BEFORE its stop, so this loop
// defers for the grace window and the guard's fresh start wins the race.
// Composes with restart-lock.ts's isRestartInFlight (RESTARTRACE901, already
// ported in this batch): that one covers the exact stop->start window across
// ALL supervisors, this one additionally covers the grace period right after,
// so a start that lands just after endRestart() still defers.
export function markAgentRestartPending(name: string): void {
  agentLastRestart.set(name, Date.now())
}

// The reconcile grace predicate, pulled out so it is unit-testable without
// driving the whole loop. True = a (re)start for `name` happened within the
// grace window, so reconcile must NOT launch a second (non-fresh) session.
export function isWithinRestartGrace(name: string, nowMs: number = Date.now()): boolean {
  const last = agentLastRestart.get(name)
  return last != null && nowMs - last < AGENT_RESTART_GRACE_MS
}
// Agents already warned about a missing channel token, so the per-sweep probe
// does not repeat the identical WARN every minute forever (observed 2026-07-20:
// teamer, an agent with no channel token bound, emitted the same line ~1440x/day
// and drowned the log). First detection warns; repeats drop to debug. Cleared
// when a token appears so a later un-bind is announced again.
const agentNoTokenWarned: Set<string> = new Set()
// Followers with a broken follow link already told (once per episode) that the channel-down restart skips them.
const agentFollowRefusalWarned: Set<string> = new Set()
// Sessions whose busy-deferral cap has already been reported to the operator, so
// the alert fires once per down-spell instead of every sweep. Cleared when the
// plugin recovers (or when the agent is restarted after it goes idle).
const agentBusyDeferAlerted: Set<string> = new Set()
// Consecutive watchdog restarts (keyed by agent name) that did NOT bring the
// plugin back up. Drives exponential back-off so a plugin that crashes on every
// launch (e.g. a broken third-party channel plugin) is not restarted on a fixed
// short cadence forever -- which restarts the WHOLE agent every few minutes and
// renders it unusable. Reset to 0 the moment the plugin is seen alive again.
// Persisted to disk so a dashboard process restart does not reset the counter and
// restart a channel plugin that has already been given up on (bug: dashboard PID
// bounce wiped in-memory counters, restarting agents indefinitely on every boot).
const agentRestartFailures: Map<string, number> = new Map()
let agentRestartFailuresInitialized = false

function agentFailuresPath(agentName: string): string {
  return join(PROJECT_ROOT, 'store', `.agent-failures-${agentName}`)
}

function loadPersistedAgentFailures(agentName: string): number {
  try {
    const n = parseInt(readFileSync(agentFailuresPath(agentName), 'utf-8').trim(), 10)
    return Number.isFinite(n) && n >= 0 ? n : 0
  } catch {
    return 0
  }
}

function savePersistedAgentFailures(agentName: string, count: number): void {
  try {
    writeFileSync(agentFailuresPath(agentName), String(count))
  } catch (err) {
    logger.debug({ err, agentName }, 'Failed to persist agent restart failures (non-fatal)')
  }
}

function clearPersistedAgentFailures(agentName: string): void {
  try {
    writeFileSync(agentFailuresPath(agentName), '0')
  } catch { /* best effort */ }
}

function ensureAgentRestartFailuresInitialized(): void {
  if (agentRestartFailuresInitialized) return
  agentRestartFailuresInitialized = true
  for (const a of listAgentNames()) {
    const persisted = loadPersistedAgentFailures(a)
    if (persisted > 0) {
      agentRestartFailures.set(a, persisted)
      logger.info({ agent: a, failures: persisted }, 'channel-monitor: restored persisted restart failure count from disk')
    }
  }
}
// Global stagger for channel-down restarts. On Claude Code 2.1.193 a sub-agent's
// --channels plugin only LOADS on a fresh (no --continue) launch, and several
// such cold-boots at once race on the shared plugin cache so NONE attach a
// poller. Serialise: at most one channel-down restart per this interval,
// fleet-wide, so each fresh cold-boot completes in isolation.
let lastChannelAgentRestartAt = 0
const CHANNEL_RESTART_STAGGER_MS = 90_000
const AGENT_RESTART_GRACE_MS = 90_000
// Floor frequency for the backed-off restart: even a long-down plugin is still
// retried at least this often, in case an external fix brings it back.
const AGENT_MAX_RESTART_GRACE_MS = 60 * 60 * 1000 // 1h
// A freshly started agent can take well over the first-probe window to bring
// its channel plugin up (a large-context model launched with --continue spawns
// the plugin only after a slow session load). Never restart a process younger
// than this on a "plugin down" reading, or the watchdog crash-loops it.
const AGENT_STARTUP_GRACE_MS = 180_000
// A single "down" sample is a suspicion, not a verdict: the probe walks a
// process tree and can miss a poller that is mid-respawn, and ps can time out
// on a loaded box. The sweep runs every 60s, so requiring the down-spell to
// persist this long means at least two consecutive down observations before any
// restart. Measured cost of the old single-sample rule (2026-07-14): 10 agent
// hard-restarts in one day, one of them on a plugin that reported healthy again
// a minute later without ever being restarted -- it was never down.
const AGENT_DOWN_CONFIRM_MS = 150_000
// A restart is a FRESH session: it destroys the work in flight. While the agent
// is actively generating, defer -- a down channel does not stop it working, it
// only stops it hearing. But a permanently busy agent with a dead channel is
// deaf, which is exactly what the watchdog exists to catch, so past this cap the
// watchdog stops choosing and asks the operator.
const AGENT_BUSY_DEFER_MAX_MS = 30 * 60 * 1000 // 30m
// When the unlock probe has confirmed the plugin ABSENT from /mcp (never
// loaded, not merely Failed/disabled), a fresh restart cannot bring it back --
// it comes up absent again, and each restart wipes the agent's session context
// (2026-07-01: rocket + mantis burned 5 fresh-restarts each on an absent plugin
// before the watchdog gave up). Cap the restart budget at ONE for that case so
// the watchdog escalates to the operator after a single attempt instead of the
// full AGENT_MAX_RESTART_ATTEMPTS. The absent verdict is honoured only while
// fresh (re-stamped by each post-respawn probe, cleared on recovery).
const PLUGIN_ABSENT_MAX_RESTART_ATTEMPTS = 1
const PLUGIN_ABSENT_TTL_MS = 15 * 60 * 1000
// Re-alert cadence while the main plugin is STILL down. The first alert is the
// informative one; keep repeats to a few hours (owner request 2026-07-30).
const PLUGIN_ALERT_DEDUP_MS = 3 * 60 * 60 * 1000

// Stuck channel-input recovery (MAIN session only). A channel notification
// delivered while Boss is busy can be parked as plain text at the ❯ prompt
// without being submitted ('typing' state) -- it wedges the session because
// skipIfBusy heartbeats read 'typing' as not-idle and Boss never processes
// the message. The parked text already carries the full
// <channel ... chat_id=...> block, so recovery only needs to get it SUBMITTED.
let mainStuckInput: StuckInputState = { parkedSig: null, firstSeenAt: null, lastRecoverAt: null, attempts: 0 }
// Same recovery, per sub-agent session (keyed by tmux session name). A channel
// message can be parked at a sub-agent's ❯ prompt exactly like the main one --
// the sub-agent then "doesn't respond" until manually restarted. Entries are
// dropped once the spell ends so this never grows unbounded.
const agentStuckInput: Map<string, StuckInputState> = new Map()
// Raw Enters tried before escalating to clear+re-inject. Enter is faithful
// (it submits the REAL buffer, no capture-truncation risk); re-inject is the
// fallback for a TUI that swallows the Enter in raw-mode.
const MAIN_STUCK_ENTER_ATTEMPTS = 2
const MAIN_STUCK_THRESHOLDS: StuckInputThresholds = {
  // Same text must stay parked this long before the first recovery action so a
  // turn about to submit on its own is not pre-empted (>=2 observations at the
  // 60s tick).
  confirmMs: 90_000,
  // One recovery action per ~tick.
  dedupMs: 45_000,
  // 2 Enters + up to 2 re-injects, then hold (logged).
  maxAttempts: 4,
}

// --- Stuck-input hard-restart escalation (reliable backstop) ---
// When the soft recovery above (Enter + clear+re-inject) is EXHAUSTED but the
// main channel input is STILL parked, the TUI is hard-wedged: a paste
// placeholder that Enter only expands (never submits), or a state where
// keystrokes no longer register. Soft recovery cannot win there; the only fix
// is a fresh claude process. Escalate to hardRestartMarveenChannels()
// (respawn-pane on Linux -- replaces ONLY the main pane's claude, the tmux
// server + every other agent session stay intact). Rate-limited + capped so a
// wedge a restart cannot clear never becomes a restart loop.
const STUCK_RESTART_MIN_INTERVAL_MS = 5 * 60 * 1000
const STUCK_RESTART_MAX_CONSECUTIVE = 3
let stuckRestartCount = 0
let lastStuckRestartAt = 0

// STUCKFRAGMENT915 (upstream 360e2e26, ported). A clear that FAILED leaves behind
// a fragment we KNOW is machine-origin: WE parked it and WE failed to clear it.
// But the fragment may have lost every marker parkedMachineOriginInput matches on,
// and the restart guard then reads it as "possibly a human draft" and defers.
// LOCAL: here the sent-text-registry fallback (isKnownRecentInjection, card
// d8c16050) catches such a fragment, but only within its 10-minute window; after
// that the same defer-forever shape returns. Measured here: 19 "Input buffer could
// not be emptied" errors in store/dashboard.log (2026-10-09 .. 2026-11-26), every
// one on the main session, each from clear-scheduled.
//
// A better detector cannot fix this: the cut destroyed the evidence, so the fact is
// no longer IN the bytes. It is only knowable at the moment the clear failed, so it
// is recorded there.
//
// The record is bound to the FRAGMENT, not to the session (PROGI review 6238, blocking): a session-level
// flag survived a person deleting the fragment and typing their own text between two 60 s ticks (the box
// was never SEEN empty), so the person's draft inherited "machine-origin" and ~6 minutes later the main
// pane was respawned, the draft and the agent's context gone. Now:
//   - after a clear returned false (clear-scheduled / clear-preamble) the box is captured again and the
//     SIGNATURE of what is left (stuckInputSignature of the parked view, the same value the stuck-input
//     tracker keeps as parkedSig) is recorded; no signature (empty box, failed capture) records nothing;
//   - the guard counts it only while the parked signature is EXACTLY that one; any edit (delete + type,
//     append) changes the signature and drops back to the old defer behaviour, while the unchanged
//     fragment of the 25 h wedge still escalates;
//   - the record is forgotten when the box is not parked or holds a different signature.
// Only the main session is recorded: only its restart guard reads the record (no per-sub-agent leak).
const machineFragmentLeft = new Map<string, string>()

export function noteMachineFragmentLeft(session: string, sig: string): void { machineFragmentLeft.set(session, sig) }
export function clearMachineFragmentLeft(session: string): void { machineFragmentLeft.delete(session) }
/** Is the fragment parked NOW (parkedSig) the very one a failed clear of ours left behind? */
export function hasMachineFragmentLeft(session: string, parkedSig: string | null): boolean {
  const rec = machineFragmentLeft.get(session)
  return rec !== undefined && parkedSig !== null && rec === parkedSig
}

/** What a parked-clear attempt is allowed to record. LOCAL: clearInputBuffer returns a boolean here
 *  (true = the read-back saw an empty box). Only `false` with a readable leftover is a fact about the BOX:
 *  `sigAfter` is the signature of the fragment re-captured right after the failed clear (null = nothing
 *  readable, nothing recorded). Only the main session is recorded. `true` does not erase an earlier
 *  record: forgetting has one owner (onParkedState). */
export function onClearResult(session: string, cleared: boolean, sigAfter: string | null): void {
  if (!cleared && sigAfter !== null && session === MAIN_CHANNELS_SESSION) noteMachineFragmentLeft(session, sigAfter)
}

/** Forget when the box is not parked, or when it holds anything other than the recorded fragment. */
export function onParkedState(session: string, parkedSig: string | null): void {
  const rec = machineFragmentLeft.get(session)
  if (rec === undefined) return
  if (parkedSig === null || parkedSig !== rec) clearMachineFragmentLeft(session)
}

/** PROGI 6263 / BELA 6264 (a): the restart guard judges the record by a FRESH signature of the parked box,
 *  not by the tick's state.parkedSig. When the channel-monitor tick itself runs the failing clear, the state it
 *  hands the guard carries the PRE-clear signature, which never equals the recorded leftover: the fresh record
 *  was erased in the same tick and the long-wedge case deferred forever on that path. freshSig null (the box
 *  could not be read this tick: busy, capture failed) says nothing about the box, so nothing is forgotten.
 *  Returns the signature the guard should use. */
export function guardFragmentSig(session: string, parked: boolean, freshSig: string | null, stateSig: string | null): string | null {
  if (!parked) { onParkedState(session, null); return null }
  if (freshSig !== null) onParkedState(session, freshSig)
  return freshSig ?? stateSig
}

/** The signature of what a failed clear left in the box, or null when nothing readable is parked. */
function leftoverSignature(session: string): string | null {
  const view = captureParkedInputView(session)
  return view != null ? stuckInputSignature(view) : null
}

// Pure. The capture-derived heuristics are authoritative when they FIRE; it is their SILENCE that is
// unreliable, so our own record can only ever add machine-origin, never take it away.
export function resolveMachineOrigin(heuristic: boolean, leftByUs: boolean): boolean {
  return heuristic || leftByUs
}

// Pure decision for the stuck-input restart escalation.
//   'restart' -> soft recovery exhausted + input still parked + rate-limit ok
//   'alert'   -> restarts are not clearing the wedge (cap reached) -> surface once
//   'skip'    -> not wedged past soft recovery, rate-limited, or already alerted
export function decideStuckInputRestart(
  parked: boolean,
  attempts: number,
  maxAttempts: number,
  now: number,
  lastRestartAt: number,
  restartCount: number,
  minIntervalMs: number,
  maxConsecutive: number,
): 'restart' | 'alert' | 'skip' {
  if (!parked || attempts < maxAttempts) return 'skip'
  if (now - lastRestartAt < minIntervalMs) return 'skip'
  if (restartCount >= maxConsecutive) return restartCount === maxConsecutive ? 'alert' : 'skip'
  return 'restart'
}

// Busy-guard over the stuck-input restart decision (false-positive fix,
// 2026-06-26). #452 hard-restarted (respawn-pane / launchctl reload) the main
// session as soon as a parked input survived ~4 soft-recovery ticks -- but a
// parked inbound message is the NORMAL transient case: the channel plugin drops
// it into the prompt box and the Claude TUI, in raw mode, frequently swallows
// the auto-submit Enter, so the same text sits 'typing' across several ticks
// until soft recovery (Enter / clear+re-inject) finally submits it. The hard
// restart pre-empted that recovery with a sledgehammer that destroyed the live
// conversation (~10 reloads in 12h, each losing context).
//
// Defer the restart whenever the pane is busy OR holds parked input it is still
// actively recovering ('typing') -- give soft recovery time to submit instead
// of nuking the session. A session that is genuinely DEAD (not even soft-
// recovering) is still caught by the keepalive-staleness watchdog (~18min), the
// pre-#452 backstop.
//
// DEADLOCK CARVE-OUT (2026-07-25 hermes incident): the blanket 'typing' defer
// muted the channel PERMANENTLY when the parked text had NO soft remedy (a
// multi-row non-<channel> block on the main session -> decideStuckInputAction
// 'hold' forever) -- the keepalive backstop defers on the same 'typing' signal,
// so nothing ever recovered. A 'typing' pane therefore no longer defers when
// BOTH hold: (1) the parked text is identifiably machine-injected (a known
// delivery wrapper prefix -- never a human draft mid-composition), and (2) the
// soft recovery has no move for it ('hold'). Everything else keeps deferring:
// genuine 'busy', a human-looking draft, and any parked text soft recovery can
// still submit/clear on its own.
export function applyStuckRestartBusyGuard(
  paneState: PaneState | null,
  decision: 'restart' | 'alert' | 'skip',
  opts?: { machineOrigin: boolean; softRemedy: boolean },
): 'restart' | 'alert' | 'skip' {
  if (paneState === 'busy') return 'skip'
  if (paneState === 'typing') {
    const unrecoverable = opts != null && opts.machineOrigin && !opts.softRemedy
    return unrecoverable ? decision : 'skip'
  }
  return decision
}

// Session-agnostic stuck-input recovery: capture the pane, and if a channel
// notification is parked at the ❯ prompt, get it SUBMITTED (Enter-first, then
// clear + verbatim re-inject of the COMPLETE block). The gate fires ONLY for a
// parked <channel> block, so a human's own draft is never touched. Returns the
// next StuckInputState. Used for the main session AND every sub-agent session.
// Recover a channel/inter-agent message stranded at the ❯ prompt by getting it
// SUBMITTED. Tracks ANY parked input (stuckInputSignature), Enter-first, then
// escalates after MAIN_STUCK_ENTER_ATTEMPTS. Escalation has three safe paths:
//   1. a COMPLETE <channel> block -> clear + verbatim re-inject (chat_id-safe);
//   2. a truncated/stale safety preamble (no real opening tag) -> clear only,
//      NEVER re-inject (re-injecting it could let a later payload inherit a
//      stale trust preamble -- see shouldClearTruncatedPreamble);
//   3. SUB-AGENTS ONLY (allowPlainReinject): any other complete parked text
//      (e.g. an inter-agent notification) -> clear + re-inject the collapsed
//      text. A sub-agent's input box never holds a human draft, so this is
//      safe; the main session stays conservative (Enter / <channel>-only).
export async function recoverStuckInputForSession(
  session: string,
  prev: StuckInputState,
  thresholds: StuckInputThresholds,
  allowPlainReinject: boolean,
): Promise<StuckInputState> {
  // Ghost-stripped capture: a dim autocomplete hint in an empty box must NOT
  // read as parked input, or the recovery below would re-type + submit it
  // (phantom prompt-injection). See captureParkedInputView / stripGhostSuggestion.
  const pane = captureParkedInputView(session)
  const sig = pane != null ? stuckInputSignature(pane) : null
  // A parked box tall enough to push the live spinner out of detectPaneState's
  // window reads 'typing' on a WORKING pane. Hold instead of typing into a live
  // turn, and spend no attempt -- see paneTurnInFlight (upstream f890dbcc).
  const turnInFlight = sig != null && pane != null && paneTurnInFlight(pane)
  const decision = decideStuckInputRecovery(sig, prev, Date.now(), thresholds, { turnInFlight })
  if (decision.recover && pane != null) {
    const attempt = decision.next.attempts
    const block = parkedChannelInput(pane)
    // Gather the parked-input facts and let the pure decision choose the move.
    // The decision NEVER bare-Enters a multi-row box (that inserts a newline
    // and corrupts the message) and prefers a chat_id-safe re-inject; the
    // truncation-guard (no verbatim re-inject of an incomplete <channel> block)
    // is preserved via blockTruncated.
    const facts: StuckInputActionFacts = {
      escalate: attempt > MAIN_STUCK_ENTER_ATTEMPTS,
      rowCount: parkedInputRowCount(pane),
      blockComplete: block != null && block.complete && block.block != null,
      blockTruncated: block != null && !block.complete,
      truncatedPreamble: shouldClearTruncatedPreamble(pane),
      allowPlainReinject,
      hasPlainText: allowPlainReinject && parkedInputText(pane) != null,
      // OR'd with the sent-text-registry fallback (Kanban c4aef78c,
      // 2026-08-26): the prefix check above only sees whatever is CURRENTLY
      // VISIBLE in the box, which can be a scrolled-into-view later fragment
      // of a long scheduled-task injection, not its true opening line. Same
      // fix shape as the machineOrigin fallback (card d8c16050/d417788).
      scheduledTaskBlock: parkedScheduledTaskInput(pane)
        || isKnownRecentScheduledTaskInjection(session, parkedInputText(pane) ?? ''),
      machineOrigin: parkedMachineOriginInput(pane),
    }
    const action = decideStuckInputAction(facts)
    await performStuckInputAction(session, action, pane, block, sig, attempt)
  }
  return decision.next
}

// Execute a stuck-input recovery action and verify it landed. The action is
// chosen by the pure decideStuckInputAction(); this does only the tmux side-
// effect plus POST-SUBMIT VERIFICATION (re-capture + submitLanded), so a move
// that did NOT clear the parked text is logged and the next tick escalates
// within the attempts budget (decideStuckInputRecovery caps it). 'hold' and
// 'clear-preamble' submit nothing, so there is nothing to verify there.
async function performStuckInputAction(
  session: string,
  action: StuckInputAction,
  paneBefore: string,
  block: ReturnType<typeof parkedChannelInput>,
  prevSig: string | null,
  attempt: number,
): Promise<void> {
  let submitted = false
  try {
    switch (action) {
      case 'reinject-block': {
        logger.warn({ session, chatId: block?.chatId, attempt }, 'Stuck channel input -- clear + verbatim re-inject')
        // DELIVLOCK805: clear+re-inject MUTATES the input box, so it must not
        // race a live delivery into this pane (it could clear a partial send or
        // submit the wrong buffer). Run the clear+re-inject as ONE recover-mode
        // critical section; if a delivery holds the lane, skip and log -- a
        // stuck box recovers on the next tick once the delivery finishes.
        // HOST-KEY CAVEAT (PANEWRITERS805): the lane key is host-scoped
        // (`local::sess` here vs `vps1::sess` for a remote delivery). This
        // recovery only ever targets LOCAL sessions today, so null is correct;
        // if stuck-input recovery is ever extended to remote agents, the real
        // host MUST be threaded here or the fail-closed guarantee silently
        // evaporates (two different keys never contend).
        const res = await withSessionSendLock(session, null, 'recover', async () => {
          await clearInputBuffer(session)
          await sendPromptToSession(session, block!.block!, null, { lockMode: 'held' })
        })
        if (!res.ran) {
          logger.info({ session, attempt }, 'Stuck-input recovery (reinject-block) skipped: a delivery is in flight into this pane (fail-closed)')
          break
        }
        submitted = true
        break
      }
      case 'reinject-plain': {
        const text = parkedInputText(paneBefore)
        if (text != null) {
          logger.warn({ session, attempt }, 'Stuck input (non-channel) -- clear + re-inject parked text')
          const res = await withSessionSendLock(session, null, 'recover', async () => {
            await clearInputBuffer(session)
            await sendPromptToSession(session, text, null, { lockMode: 'held' })
          })
          if (!res.ran) {
            logger.info({ session, attempt }, 'Stuck-input recovery (reinject-plain) skipped: a delivery is in flight into this pane (fail-closed)')
            break
          }
        } else {
          // FABLEFALL1: a bare Enter on the model consent dialog confirms its
          // DEFAULT option, which switches the model. Answer the dialog safely
          // first (no-op when absent); an Enter on the then-idle prompt is
          // harmless.
          // 'blocked' (BELA 6227 item 5): the dialog is still up with its focus on the switch row, so this
          // Enter would switch the model: none is sent, the owner was asked.
          if ((await dismissModelConsentDialogIfPresent(session)) === 'blocked') {
            logger.warn({ session, attempt }, 'Stuck input -- the model consent dialog is up and could not be answered safely; no Enter')
            break
          }
          execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
        }
        submitted = true
        break
      }
      case 'clear-preamble': {
        logger.warn({ session, attempt }, 'Stuck input -- truncated safety preamble, clearing buffer (no re-inject)')
        const cleared = await clearInputBuffer(session)
        onClearResult(session, cleared, cleared ? null : leftoverSignature(session))
        if (!cleared) logger.warn({ session, attempt }, 'Stuck input -- clear-preamble left text in the box; the leftover stays parked (recorded as machine-origin)')
        break
      }
      case 'clear-scheduled': {
        logger.warn({ session, attempt }, 'Stuck input -- parked scheduled-task tick, clearing buffer (no re-inject; next schedule fire re-delivers)')
        const cleared = await clearInputBuffer(session)
        // A half-cleared tick is the 2026-09-03 wedge: the fragment left behind
        // stops matching a delivery wrapper, so every later restart decision
        // reads it as a human draft. Say so in the log rather than reporting a
        // clean clear that did not happen.
        onClearResult(session, cleared, cleared ? null : leftoverSignature(session))
        if (!cleared) logger.warn({ session, attempt }, 'Stuck input -- clear-scheduled left a fragment in the box; recorded as machine-origin so the restart guard does not read it as a human draft')
        break
      }
      case 'enter':
        // FABLEFALL1: same guard as the reinject-plain fallback above -- a bare
        // Enter must never reach the model consent dialog (its default SWITCHES
        // the model). No-op when the dialog is absent.
        if ((await dismissModelConsentDialogIfPresent(session)) === 'blocked') {
          logger.warn({ session, attempt }, 'Stuck input -- the model consent dialog is up and could not be answered safely; no Enter')
          break
        }
        execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
        submitted = true
        break
      case 'hold':
        logger.warn({ session, attempt }, 'Stuck input -- multi-row/truncated, holding (no bare-Enter; awaiting keystroke fix)')
        break
    }
  } catch (err) {
    logger.warn({ err, session, action }, 'Stuck-input recovery action failed')
    return
  }
  if (submitted) {
    // submitLanded() handles a null capture internally (-> not landed). prevSig
    // is non-null here in practice (recover only fires on a parked signature),
    // but guard the type narrowing explicitly.
    const landed = prevSig != null ? submitLanded(prevSig, captureParkedInputView(session)) : false
    logger.warn(
      { session, action, attempt, landed },
      landed
        ? 'Stuck input -- recovery action landed'
        : 'Stuck input -- recovery action did NOT land (escalating next tick within budget)',
    )
  }
}

// Periodic detached-channel-claude reap (CB6CF755 durable fix). The pane-
// attribution reaper (reapDetachedChannelClaudes) already runs at RESPAWN time
// (resumeMarveenSession + agent (re)start), but orphans that accumulate BETWEEN
// respawns -- a --continue respawn that failed to tear down its predecessor --
// linger until the next respawn happens to fire (the "5 orphans over 13 days"
// leak). Running the same reaper on a slow cadence here closes that gap. The
// reaper is fail-safe (no live panes resolved -> reaps nothing) and pane-
// guarded, so a live agent/main session can never be hit. Throttled so the
// ps/tmux snapshot is not taken on every 60s tick.
const DETACHED_REAP_INTERVAL_MS = 10 * 60 * 1000
// Initialised to load time so the first periodic reap fires ~10min after boot,
// letting startup settle (the respawn-time reap already covers boot itself).
let lastDetachedReapAt = Date.now()

// Pure: is it time to run the periodic reap again? Exported for test.
export function shouldRunPeriodicReap(lastAt: number, now: number, intervalMs: number): boolean {
  return now - lastAt >= intervalMs
}

// Per-session tracking for the wedged thinking-block error (a Claude
// session stuck returning `400 ... thinking blocks cannot be modified`
// on every prompt). detectPaneState() classifies such a pane as
// 'error'; the monitor alerts so the operator can reset it. Alert-only
// by design -- auto-reset would destroy the agent's working memory and a
// false positive must not nuke a healthy session.
const paneErrorState: Map<string, PaneErrorAlertState> = new Map()
// Must persist for at least two monitor ticks (60s interval) before the
// first alert, so a one-tick transient never reports. 30 min dedup
// matches the channel-plugin alert cadence. clearMs (5 min) keeps a
// spell alive across brief non-error blips (null capture, mid-flight
// busy) so a flapping but genuinely wedged session still alerts.
const PANE_ERROR_CONFIRM_MS = 120_000
const PANE_ERROR_DEDUP_MS = 3 * 60 * 60 * 1000
const PANE_ERROR_CLEAR_MS = 5 * 60 * 1000

// Per-session tracking for a session parked in a blocking interactive menu
// (the /mcp manager, a model/config picker, a permission dialog). Unlike the
// thinking-block error this IS auto-recovered: a single Escape pops the modal
// without touching the conversation, so it is non-destructive. Reuses the
// decidePaneErrorAlert state machine (treat its `alert` as "recover now") so a
// one-tick transient never fires and the Escape is not re-sent every tick.
// confirmMs keeps it to ~2 ticks (~1-2 min) before recovering; dedupMs throttles
// retries if the Escape did not take; clearMs survives brief capture blips.
const paneMenuState: Map<string, PaneErrorAlertState> = new Map()
const MENU_RECOVER_CONFIRM_MS = 45_000
const MENU_RECOVER_DEDUP_MS = 5 * 60 * 1000
const MENU_RECOVER_CLEAR_MS = 2 * 60 * 1000

type MarveenRecoveryStage = 'soft' | 'save' | 'resume' | 'hard' | 'gave_up'
interface MarveenDownState {
  downSince: number
  stage: MarveenRecoveryStage
  lastAlertAt: number
  softAttempts: number
  stageStartedAt?: number
  // Set once we've issued the diagnostic getUpdates probe for this down-cycle,
  // so we don't spam the upstream API every poll while recovery is running.
  conflictProbed?: boolean
}

const SAVE_WINDOW_MS = 60_000
const MARVEEN_DOWN_CONFIRM_MS = 120_000
let marveenSuspectFirstSeen: number | null = null
let marveenDownState: MarveenDownState | null = null

function getMainAgentProvider(): ChannelProviderType {
  return CHANNEL_PROVIDER
}

function softReconnectMarveen(): boolean {
  return attemptChannelMcpReconnect(MAIN_AGENT_ID).ok
}

async function triggerMarveenMemorySave(): Promise<void> {
  const prompt = [
    '[SYSTEM: channels recovery] A csatorna plugin nem reagal, kb 60 masodperc',
    `mulva hard restart lesz a ${MAIN_CHANNELS_SESSION} session-on (a beszelgetes elveszik).`,
    `MOST mentsd el a ${BOT_NAME} memoriaba amit a kovetkezo sessionnek tudnia kell:`,
    'aktiv feladatok (category hot), friss dontesek/preferenciak (warm), tanulsagok (cold).',
    `Hasznald: curl -s -X POST http://localhost:${WEB_PORT}/api/memories ... (lasd CLAUDE.md).`,
    'Ha kesz vagy, irj egy rovid napi naplo bejegyzest is a /api/daily-log-ra. Utana eleg.',
  ].join(' ')
  try {
    await sendPromptToSession(MAIN_CHANNELS_SESSION, prompt)
    logger.info(`${BOT_NAME} memory-save prompt dispatched before hard restart`)
  } catch (err) {
    logger.warn({ err }, `Failed to dispatch ${BOT_NAME} memory-save prompt`)
  }
}

// Single `KEY=value` lookup in the install's .env, used by the readers below.
// Deliberately dumb (first matching line, trimmed): it mirrors the `grep -E
// '^KEY=' | head -1 | cut -d= -f2-` that scripts/channels.sh already does, so
// both sides read the same file the same way.
function readEnvValue(projectRoot: string, key: string): string {
  try {
    const envPath = join(projectRoot, '.env')
    if (!existsSync(envPath)) return ''
    const line = readFileSync(envPath, 'utf-8')
      .split('\n')
      .find((l) => l.startsWith(`${key}=`))
    return line ? line.slice(key.length + 1).trim() : ''
  } catch {
    return ''
  }
}

// Read the main agent's configured model so a soft resume passes --model
// explicitly, mirroring scripts/channels.sh. Without it the respawned session
// falls back to claude-code's built-in default and silently drifts off the model
// the user picked. Returns '' when unset.
//
// PRECEDENCE MUST MATCH channels.sh resolve_main_model(): .env MAIN_AGENT_MODEL
// (per-install, gitignored) wins over .claude/settings.json (tracked, shipped
// with the repo). Reading ONLY settings.json here was a silent split-brain: an
// install that sets its model the documented way -- in .env, precisely so the
// tracked file stays clean for the update preflight -- got that choice honoured
// on the LAUNCH path and ignored on the RESPAWN path. The two only agreed while
// someone kept both files in sync by hand, and nothing detected the drift.
//
// The failure is not hypothetical and not symmetric: the tracked settings.json
// ships a model of its own, so a respawn after an update (which reverts local
// edits to tracked files) can silently move the main agent to a DIFFERENT model
// than the one it launched with -- below the operator's required floor, with no
// dialog, no error and no log line. The launch path would keep saying the right
// thing, which is exactly what makes it hard to see.
//
// RESPAWNMODEL807 (2026-08-07): the parity claim above went stale the day
// MODELDRIFT807 removed the pinned model from the shipped settings.json. The
// launch path had a THIRD layer (the shipped DISTRIBUTION_DEFAULT_AGENT_MODEL,
// #918) -- this function did not, so on a clean install it started returning
// '' and every respawn call site dropped the --model flag entirely. Measured
// live on the hermes soak box: the respawned main session ran a bare `claude`
// and the transcript showed claude-sonnet-4-6 -- neither the fleet default nor
// any configured value, just the CLI's account-tier default. The fix mirrors
// the launch path's final layer from the SAME single source (a TS import of
// the constant the shell path reads out of dist/config-registry.js), so this
// resolver can no longer return empty while a distribution default exists.
export function readConfiguredMainModel(projectRoot: string = PROJECT_ROOT): string {
  const fromEnv = readEnvValue(projectRoot, 'MAIN_AGENT_MODEL')
  if (fromEnv) return fromEnv
  try {
    const settingsPath = join(projectRoot, '.claude', 'settings.json')
    if (existsSync(settingsPath)) {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf-8'))
      const model = parsed?.model
      if (typeof model === 'string' && model.trim()) return model.trim()
    }
  } catch {
    // fall through to the distribution default -- an unreadable settings file
    // must degrade the same way as a model-less one, never to a flag-less spawn
  }
  return DISTRIBUTION_DEFAULT_AGENT_MODEL
}

// Read the main agent's configured reasoning effort so a soft resume/recovery
// respawn passes --effort explicitly, mirroring resolve_main_effort() in
// scripts/channels.sh -- same PRECEDENCE (.env MAIN_AGENT_EFFORT wins over
// .claude/settings.json's "effort" key) and same "no invented default"
// contract as readConfiguredMainModel() above, minus the distribution-default
// fallback (effort has none; an unset value legitimately means omit the flag,
// letting the CLI use its own default, same reasoning as channels.sh).
//
// EFFORT806-B (2026-09-03): da4c801 wired --effort into channels.sh's TWO
// cold-boot launch lines but never into this RESPAWN path -- the exact same
// split that RESPAWNMODEL807 fixed for --model (a launch-path fix that never
// reached the separate recovery-respawn code, so a session respawned by
// channel-monitor.ts after boot silently lost the setting). Found during
// KISPROGI's 2026-09-02 audit and confirmed live: the running bela-channels
// session's actual process (a respawn, not the post-commit service restart)
// had --model but no --effort in its real /proc/<pid>/cmdline despite
// settings.json's "effort": "high".
export function readConfiguredMainEffort(projectRoot: string = PROJECT_ROOT): string {
  const fromEnv = readEnvValue(projectRoot, 'MAIN_AGENT_EFFORT')
  if (fromEnv) return fromEnv
  try {
    const settingsPath = join(projectRoot, '.claude', 'settings.json')
    if (existsSync(settingsPath)) {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf-8'))
      const effort = parsed?.effort
      if (typeof effort === 'string' && effort.trim()) return effort.trim()
    }
  } catch {
    // fall through -- unlike model, there is no distribution-default fallback
    // for effort; an unreadable/missing settings file just means omit the flag
  }
  return ''
}

// Secondary channel plugins the main session co-listens on, read from .env
// CHANNEL_PLUGINS_EXTRA (space-separated plugin ids) exactly as scripts/channels.sh
// derives its EXTRA_CHANNELS. Kept OUT of buildMainSessionRespawnCmd so that stays
// pure for the contract test; every respawn call site must pass the result through.
//
// Why this exists: a respawn that omits the extras comes up on the PRIMARY provider
// only, which is a HALF-mute -- outbound still works (the plugin's MCP reply tool is
// loaded) while inbound on every secondary provider is silently dropped ("server not
// in --channels list"). Liveness probes watch the primary, so nothing looks wrong.
// Observed in practice: a context-saturation hard restart dropped the secondary
// inbound for ~20 minutes while the primary channel kept working normally.
export function readExtraChannelPluginIds(projectRoot: string = PROJECT_ROOT): string[] {
  return readEnvValue(projectRoot, 'CHANNEL_PLUGINS_EXTRA').split(/\s+/).filter(Boolean)
}

// Build the claude command used to (re)spawn the main channels session via
// `tmux respawn-pane`. Pure + exported so the contract test can LOCK the
// presence of the `$HOME/.bun/bin` PATH export (without it the respawned bun
// telegram bridge can't be found and the session comes up channel-less). The
// PATH and flags mirror scripts/channels.sh. `continueSession` resumes the
// prior conversation (stage-3 recovery) vs a clean start (hard restart).
//
// NOTE: inbound from `--channels` also goes through the allowlist at
// /etc/claude-code/managed-settings.json (allowedChannelPlugins); a plugin not
// listed there has its MCP notifications silently dropped. See channels.sh.
// PURE: --resume <sid> or --continue for the main-session respawn (STUCKOWNSID1127 follow-up).
// resume = the proven own session; exists = a file-existence probe (existsSync in production). The
// re-check matters: --resume on a sid without a transcript makes claude exit 1, a dead pane.
export function chooseMainRespawnResume(
  resume: { sessionId: string; transcriptPath: string } | null,
  exists: (path: string) => boolean,
  unprovenReason?: string | null,
): { resumeSessionId: string | undefined; respawnMode: 'resume' | 'continue'; continueReason: string | null } {
  if (!resume) return { resumeSessionId: undefined, respawnMode: 'continue', continueReason: unprovenReason || 'no-proven-session' }
  if (!SESSION_UUID_RX.test(resume.sessionId)) return { resumeSessionId: undefined, respawnMode: 'continue', continueReason: 'bad-session-id' }
  if (!exists(resume.transcriptPath)) return { resumeSessionId: undefined, respawnMode: 'continue', continueReason: 'transcript-missing-at-respawn' }
  return { resumeSessionId: resume.sessionId, respawnMode: 'resume', continueReason: null }
}

// A Claude Code session id: exactly a UUID, so the value can go into the respawn shell command as one
// inert word (no quoting needed, nothing to inject) and names exactly one transcript file.
const SESSION_UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function buildMainSessionRespawnCmd(opts: {
  claudePath: string
  pluginId: string
  model: string
  /**
   * Reasoning effort (low/medium/high/xhigh/max, per `claude --help`), from
   * readConfiguredMainEffort(). '' omits the flag -- see that function's
   * comment for why there is no fallback default here, unlike model.
   */
  effort?: string
  continueSession: boolean
  /**
   * STUCKOWNSID1127 follow-up (PROGI review msg 6169): resume THIS session id with
   * `--resume <sid>` instead of `--continue`. Only meaningful with continueSession.
   * `--continue` opens the NEWEST interactive session of the project dir -- measured on
   * CC 2.1.326 it takes a LIVE foreign interactive session too (a second process on the
   * owner's own transcript) -- so a caller that has proven the main session's own sid
   * passes it here. Must be a UUID; anything else is ignored (falls back to --continue).
   */
  resumeSessionId?: string
  /**
   * When set (macOS main-agent isolation on), the respawn exports this isolated
   * CLAUDE_CONFIG_DIR plus the fleet setup-token -- parity with channels.sh CFG_ENV.
   * Without it the RECOVERY respawn brings the main agent up on the shared
   * ~/.claude, which on macOS authenticates from the rotating Keychain OAuth
   * session and periodically 401s ("Please run /login"). null/undefined => keep
   * the shared root (unchanged behaviour for installs with isolation off).
   */
  isolatedConfigDir?: string | null
  /**
   * When true (fleet setup-token file present) and there is NO isolated config
   * dir, the respawn still exports CLAUDE_CODE_OAUTH_TOKEN from the fleet token
   * file. On Linux the isolatedConfigDir is always null (macOS-only), so before
   * this leg a wizard-entered token never reached a respawned main session at
   * all -- it fell back to ~/.claude/.credentials.json (2026-07-15 bootcamp,
   * bug 2 latent path). Keeps main + sub-agents on the SAME auth source.
   */
  fleetToken?: boolean
  /**
   * Secondary plugin ids to co-listen on alongside `pluginId`, from
   * readExtraChannelPluginIds(). Omitting them is what silently half-mutes every
   * non-primary channel after a recovery respawn -- see that helper's comment.
   */
  extraPluginIds?: string[]
  /**
   * HOSTINGERRETEST1125 (upstream 4a777cc9, ported): the main agent's custom provider env
   * (mainCustomProviderLaunchEnv), '' or absent when it has none. Set: it goes after the config/token exports, as
   * channels.sh's CUSTOM_PROVIDER_ENV does, and the --model flag is dropped (the provider's model rides
   * ANTHROPIC_MODEL; a flag would override it). Absent or '': the command is byte-for-byte the one before the port.
   */
  customProviderEnv?: string
}): string {
  return [
    'export PATH="/opt/homebrew/bin:$HOME/.bun/bin:/home/linuxbrew/.linuxbrew/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
    // MCP startup-batch tuning (parity with channels.sh + startAgentProcess):
    // the --channels plugin is a stdio MCP server; the main session runs the
    // most MCP servers (filesystem/playwright/chrome + claude.ai connectors +
    // the plugin), so without these the channel plugin can be starved out of
    // the default 3-wide blocking startup batch and never register a poller.
    // This respawn-pane path is the RECOVERY launcher -- it must tune the same
    // env as the channels.sh boot path, else a recovery respawn comes up
    // un-tuned and can re-starve under load.
    '&& export MCP_SERVER_CONNECTION_BATCH_SIZE=10 MCP_CONNECTION_NONBLOCKING=1 MCP_TIMEOUT=60000',
    // macOS main-agent config isolation -- parity with channels.sh CFG_ENV. The
    // token is read at launch via $(cat) so the secret never lands in argv/`ps`.
    ...(opts.isolatedConfigDir
      ? [`&& export CLAUDE_CONFIG_DIR='${opts.isolatedConfigDir}' && export CLAUDE_CODE_OAUTH_TOKEN="$(cat '${FLEET_OAUTH_TOKEN_PATH}')"`]
      : opts.fleetToken
        ? [`&& export CLAUDE_CODE_OAUTH_TOKEN="$(cat '${FLEET_OAUTH_TOKEN_PATH}')"`]
        : []),
    // HOSTINGERRETEST1125: the custom provider after the config/token exports, as channels.sh's CUSTOM_PROVIDER_ENV
    // (its prefix starts with `unset CLAUDE_CODE_OAUTH_TOKEN`, so the fleet token exported above does not reach it).
    ...(opts.customProviderEnv ? [`&& ${opts.customProviderEnv}`] : []),
    '&&', opts.claudePath,
    ...(opts.continueSession
      ? (opts.resumeSessionId && SESSION_UUID_RX.test(opts.resumeSessionId)
          ? ['--resume', opts.resumeSessionId]
          : ['--continue'])
      : []),
    '--dangerously-skip-permissions',
    // Escape the model id so a value like `claude-opus-4-8[1m]` is not
    // glob-expanded -- and so a hostile value cannot break out of the quote and
    // inject a command into the string the tmux respawn-pane shell runs. This is
    // the 5th launch sink; it must use the same escaper as the other four (the
    // allowlist is the belt, this is the braces). shSingleQuote makes the value
    // one inert shell word. See model-id-injection.test.ts.
    ...(opts.model && !opts.customProviderEnv ? ['--model', shSingleQuote(opts.model)] : []),
    // EFFORT806-B: same escaping rationale as --model just above -- see
    // readConfiguredMainEffort() for why this can legitimately be empty.
    ...(opts.effort ? ['--effort', shSingleQuote(opts.effort)] : []),
    [`--channels plugin:${opts.pluginId}`, ...(opts.extraPluginIds ?? []).map((p) => `plugin:${p}`)].join(' '),
  ].join(' ')
}

// FRESH respawn of the main channels session, for hosts with no launchd.
//
// Exported for the scheduled auto-restart (auto-restart-runner.ts), whose macOS
// leg is `launchctl kickstart`. On Linux that binary does not exist, so before
// this the main agent's nightly restart threw ENOENT on every due tick and had
// NEVER run -- silently, because the only symptom was a log line.
//
// Deliberately NOT resumeMarveenSession() with a flag: that path is built around
// --continue (resume-summary modal dismissal, post-resume plugin guard) and none
// of it applies to a fresh start. What IS shared -- the two reaps, the onboarding
// re-seed, the respawn command builder, the identity + plugin-unlock follow-ups --
// is called here too, so the two paths cannot drift on the parts that matter.
export function respawnMainSessionFresh(): void {
  const provider = getProvider(getMainAgentProvider())
  // HOSTINGERRETEST1125 (upstream 4a777cc9 + Samu's review, ported): the custom provider env is decided FIRST,
  // before the reaps below can kill the pane's claude. A provider that cannot be served throws here, and the running
  // main agent is left as it is, instead of being stopped with nothing started in its place. No provider: '' and
  // nothing else runs (the config dir is passed lazily).
  const customProviderEnv = mainCustomProviderLaunchEnv(() => ensureMainAgentIsolatedConfigDir())
  // Same rationale as the resume path: respawn-pane -k kills the parent claude
  // but leaves grandchild pollers alive, and two pollers on one bot token race
  // for getUpdates (409). Reap BEFORE respawning, never after.
  try {
    reapChannelOrphans(provider.type, PROJECT_ROOT, { tmuxPath: TMUX })
  } catch (err) {
    logger.warn({ err }, 'respawnMainSessionFresh: pre-respawn reap failed (continuing)')
  }
  try {
    reapDetachedChannelClaudes({ tmuxPath: TMUX })
  } catch (err) {
    logger.warn({ err }, 'respawnMainSessionFresh: detached-claude reap failed (continuing)')
  }
  ensureSharedClaudeOnboarded()

  const claudeCmd = buildMainSessionRespawnCmd({
    claudePath: CLAUDE,
    pluginId: provider.pluginId,
    extraPluginIds: readExtraChannelPluginIds(),
    model: readConfiguredMainModel(),
    effort: readConfiguredMainEffort(),
    // The main session always starts a new conversation -- this is the whole
    // point of the nightly restart (drop the accumulated context).
    continueSession: false,
    isolatedConfigDir: ensureMainAgentIsolatedConfigDir(),
    fleetToken: hasFleetOauthToken(),
    customProviderEnv,
  })
  execFileSync(TMUX, ['respawn-pane', '-k', '-t', exactTmuxTarget(MAIN_CHANNELS_SESSION), claudeCmd], { timeout: 15000 })
  // Stamp IMMEDIATELY after the respawn, before the scheduling follow-ups.
  // The stamp is a coordination contract, not bookkeeping: five watchers read
  // lastMainRespawnAt() / store/.channel-last-respawn and suppress themselves
  // during the grace window -- including the systemd-timer channel-watchdog,
  // a separate process that can ONLY see the file. Without it, the ~35-90s
  // cold-boot window while plugins unlock looks to them like a dead session,
  // and they can respawn on top of one that is still coming up.
  writeRespawnStamp()

  logger.warn({ provider: provider.type }, 'Main session respawned FRESH (scheduled auto-restart)')
  // The respawned claude is a brand-new process: it has neither the /name
  // identity nor a guaranteed-loaded channel plugin. Both follow-ups mirror the
  // resume path; skipping them is how a restarted session comes back nameless
  // or with the plugin stuck in `◯ disabled`.
  void scheduleIdentitySetup(MAIN_CHANNELS_SESSION, BOT_NAME)
  schedulePluginUnlockAfterRespawn(MAIN_CHANNELS_SESSION, provider.type)
}

// Exported so the stuck-tool-call-watcher recovers a wedged main session via
// this respawn-pane path (reap + `tmux respawn-pane -k --continue`) INSTEAD of
// the launchctl hard-restart. respawn-pane replaces only the claude process in
// the pane: it does NOT `tmux kill-session`, so an attached client is never
// kicked ([exited]) -- the #248 user-visible crash. It also runs the
// pane-attribution detached-claude reap first, breaking the orphan->409->freeze
// doom-loop that the launchctl path (channels.sh env-grep reap) never cleaned.
//
// STUCKOWNSID1127 follow-up (PROGI review msg 6169): `opts.resume` = the main session's OWN session
// id and transcript path, as proven by readOwnSessionTranscript() BEFORE the kill. When it is given
// and the transcript still exists at respawn time, the respawn uses `--resume <sid>`; otherwise
// `--continue`, as before. Why: `--continue` opens the project dir's newest INTERACTIVE session,
// and measured on CC 2.1.326 (isolated scratch config, 2026-11-27) it took a LIVE foreign
// interactive session -- two processes then write the owner's transcript. `--resume <sid>` was
// measured to behave like `--continue` everywhere this path relies on: the --channels plugin
// loads (bun server.ts under the claude, the "Channels (experimental)" banner), the record names
// the given sid, the conversation and the session name come back, and a 21 MB session shows no
// resume-from-summary modal with either flag (the dismiss below stays a harmless no-op). The one
// difference: a sid with no transcript makes claude exit 1 ("No conversation found"), hence the
// existsSync re-check right before the respawn. The other callers pass nothing: --continue.
export async function resumeMarveenSession(
  opts: { resume?: { sessionId: string; transcriptPath: string } | null; unprovenReason?: string | null } = {},
): Promise<boolean> {
  const provider = getProvider(getMainAgentProvider())
  try {
    // HOSTINGERRETEST1125 (upstream 4a777cc9 + Samu's review, ported): the custom provider env is decided FIRST,
    // before the reaps below can kill the pane's claude. A provider that cannot be served throws here, and the running
    // main agent is left as it is, instead of being stopped with nothing started in its place. No provider: '' and
    // nothing else runs (the config dir is passed lazily).
    const customProviderEnv = mainCustomProviderLaunchEnv(() => ensureMainAgentIsolatedConfigDir())
    // Reap any orphan bun/node poller BEFORE we respawn. tmux respawn-pane -k
    // kills the parent claude process but leaves grandchild pollers running -
    // see channel-poller-reap.ts. Without this, the freshly-respawned
    // --continue session would race a still-alive poller for the same bot
    // token (409 Conflict on getUpdates).
    try {
      reapChannelOrphans(provider.type, PROJECT_ROOT, { tmuxPath: TMUX })
    } catch (err) {
      logger.warn({ err }, 'resumeMarveenSession: pre-respawn reap failed (continuing)')
    }

    // Also reap DETACHED main-session claudes. reapChannelOrphans (env-scan)
    // cannot see the main session: channels.sh launches it without a
    // *_STATE_DIR export, so neither the claude nor its bun poller match the
    // env needle, and bot.pid is never written. A --continue respawn that did
    // not tear down the prior claude leaves it detached (reparented to the tmux
    // server) with a live poller hammering the shared token. Pane attribution
    // spares the live session (this pane) and kills only the leftovers.
    // See project_channels_continue_respawn_leak.
    try {
      reapDetachedChannelClaudes({ tmuxPath: TMUX })
    } catch (err) {
      logger.warn({ err }, 'resumeMarveenSession: detached-claude reap failed (continuing)')
    }

    // A respawn onto the shared ~/.claude parks on the first-run "Select login
    // method" picker when ~/.claude.json lost hasCompletedOnboarding (2026-07-15
    // bootcamp mass-"/login"); idempotent re-seed before every respawn.
    ensureSharedClaudeOnboarded()

    // Not provable now (e.g. the claude process already died): the last session proven moments
    // before, if fresh enough and its transcript still exists (BELA msg 6197 item 6).
    const remembered = opts.resume ? null : rememberedMainSession(PROJECT_ROOT)
    const { resumeSessionId, respawnMode, continueReason } = chooseMainRespawnResume(opts.resume ?? remembered, existsSync, opts.unprovenReason)
    const resumeSource = opts.resume ? 'proven' : remembered ? 'remembered' : null

    const claudeCmd = buildMainSessionRespawnCmd({
      claudePath: CLAUDE,
      pluginId: provider.pluginId,
      extraPluginIds: readExtraChannelPluginIds(),
      model: readConfiguredMainModel(),
      effort: readConfiguredMainEffort(),
      continueSession: true,
      resumeSessionId,
      // Parity with channels.sh: a recovery respawn must also land on the
      // isolated CLAUDE_CONFIG_DIR (macOS), else it re-authenticates from the
      // rotating Keychain and 401s. Returns null when isolation is off/no token,
      // preserving the prior shared-root behaviour.
      isolatedConfigDir: ensureMainAgentIsolatedConfigDir(),
      fleetToken: hasFleetOauthToken(),
      customProviderEnv,
    })
    execFileSync(TMUX, ['respawn-pane', '-k', '-t', exactTmuxTarget(MAIN_CHANNELS_SESSION), claudeCmd], { timeout: 15000 })

    // --continue replays the last conversation. When the prior session is large
    // (>200k tokens) Claude Code opens with a "Resume from summary" modal that
    // parks the prompt - the plugin never reaches inbound-ready and stage 3
    // silently times out into stage 4. The agent-process startup path already
    // dismisses this modal; we mirror it here for the resume path.
    try {
      await delay(2000)
      await dismissResumeSummaryModalIfPresent(MAIN_CHANNELS_SESSION)
    } catch (err) {
      logger.warn({ err }, 'resumeMarveenSession: post-respawn modal dismiss failed (continuing)')
    }

    // --continue replays the last conversation. When the prior session is
    // large (>200k tokens) Claude Code opens with a "Resume from summary"
    // modal that parks the prompt - the plugin never reaches the inbound-
    // ready state, detectPaneState stays 'unknown', and stage 3 silently
    // times out into stage 4. The agent-process startup path already dismisses
    // this modal; we do the same here so the resume path matches.
    try {
      await delay(2000)
      await dismissResumeSummaryModalIfPresent(MAIN_CHANNELS_SESSION)
    } catch (err) {
      logger.warn({ err }, 'resumeMarveenSession: post-respawn modal dismiss failed (continuing)')
    }

    if (respawnMode === 'resume') {
      logger.warn({ provider: provider.type, respawnMode, sessionId: resumeSessionId, resumeSource, unprovenReason: opts.unprovenReason ?? null }, 'Marveen session respawned with --resume <own session id>')
    } else {
      logger.warn({ provider: provider.type, respawnMode, continueReason }, 'Marveen session respawned with --continue')
    }
    // Re-establish /name on the brand-new claude process (the prior session's
    // identity is gone after respawn-pane; channels.sh sets it on a normal
    // start). /remote-control was dropped (the operator no longer uses it).
    // scheduleIdentitySetup only SCHEDULES delayed timers and returns immediately;
    // fire-and-forget (void) is correct here -- there is nothing to await.
    void scheduleIdentitySetup(MAIN_CHANNELS_SESSION, BOT_NAME)
    // channels.sh runs an /mcp+Up+Enter+Enter unlock probe after launching
    // the main session to revive a Failed/disabled channel plugin (#231/#232),
    // but THIS code path skips channels.sh entirely - tmux respawn-pane is
    // direct. Schedule the same probe in-process so the plugin doesn't get
    // stuck in `◯ disabled` after an in-process respawn (2026-06-01 18:55).
    schedulePluginUnlockAfterRespawn(MAIN_CHANNELS_SESSION, provider.type)
    // Post-resume guard (CC 2.1.193 regression). A --continue resume can come up
    // WITHOUT the --channels plugin (absent from /mcp, no poller -> deaf main
    // channel). The unlock probe above only revives a Failed/disabled plugin --
    // it cannot help when the plugin never loaded at all. Schedule a liveness
    // probe; if the plugin is still missing after the settle, escalate straight
    // to a FRESH respawn instead of burning the full RESUME_GRACE_MS cascade.
    // Context is dropped only in the bad case; a clean --continue keeps it.
    schedulePostResumePluginGuard(provider.type)
    // Stamp the shared respawn timestamp so lastMainRespawnAt() sees this
    // respawn from any caller (down-cascade stage 3, stuck-tool-call-watcher,
    // external systemd-timer watchdog). Without it the watcher cannot defer
    // its own self-respawn-and-recheck within the post-respawn grace, which
    // produced the 2026-06-08 false-positive loop (13 respawns in 8h on
    // residual 3-4s counters left over from the prior respawn's TUI redraw).
    writeRespawnStamp()
    return true
  } catch (err) {
    logger.error({ err }, 'Marveen session respawn failed')
    return false
  }
}

// Grace history: 90s -> 150s -> 240s.
// 2026-06-01 16:31 incident: with the reap+modal-dismiss path landed,
// resumeMarveenSession respawned cleanly, but a >200k-token --continue
// session-load + plugin re-handshake exceeded the 150s window and stage 4
// fired anyway (context lost). Bumped to 240s so the slowest realistic
// large-context resume completes inside the window. The monitor polls every
// 60s, so the effective resolution rounds up to the next poll - 240s gives
// 3-4 polls' worth of slack before the hard restart escalates.
const RESUME_GRACE_MS = 240_000
let marveenLastHardRestart = 0
// Post-respawn cold-start grace. After ANY main-session respawn (keepalive
// fresh-respawn, stage-3 resume, or stage-4 hard restart) the new claude needs
// minutes to load its large context and complete the channel-plugin handshake.
// The 2026-06-01 480s outage was self-inflicted churn: a keepalive fresh-respawn
// at 17:59:20 was followed by a down-detect at 18:03 because this grace was only
// 120s -- it expired mid cold-start, so soft->save->resume->hard piled THREE
// restarts onto a session that was merely still booting. 6 min comfortably
// covers the slowest realistic cold start while staying under the 18-min
// keepalive-staleness net, so a session that is genuinely dead after a respawn
// is still caught by another path. Exported so the stuck-tool-call-watcher
// shares the same post-respawn grace (single source of truth).
export const MARVEEN_POST_RESPAWN_GRACE_MS = 360_000

/**
 * B2 fix: shared cross-path grace accessor.
 * Returns the wall-clock time (ms since epoch) of the most recent main-session
 * respawn, regardless of which path triggered it (keepalive or inbound-probe).
 * Both paths check this before firing so they cannot double-respawn within
 * KEEPALIVE_RESPAWN_GRACE_MS of each other.
 */
export function lastMainRespawnAt(): number {
  return Math.max(marveenLastKeepaliveRespawn, marveenLastHardRestart, fileRespawnStampMs())
}

// Cross-LAYER coordination with the independent systemd-timer watchdog
// (scripts/channel-watchdog.sh). That timer writes RESPAWN_STAMP_FILE (epoch
// SECONDS) when IT respawns; reading it here means an out-of-process respawn
// also suppresses this in-process watchdog for the grace window. Symmetrically,
// hardRestartMarveenChannels writes the same file so the timer defers to us.
// Best-effort: 0 if absent/garbage.
const RESPAWN_STAMP_FILE = join(PROJECT_ROOT, 'store', '.channel-last-respawn')
function fileRespawnStampMs(): number {
  try {
    const s = parseInt(readFileSync(RESPAWN_STAMP_FILE, 'utf-8').trim(), 10)
    return Number.isFinite(s) && s > 0 ? s * 1000 : 0
  } catch {
    return 0
  }
}
function writeRespawnStamp(): void {
  try {
    writeFileSync(RESPAWN_STAMP_FILE, String(Math.floor(Date.now() / 1000)))
    // Attribution input for the external-respawn detector below: a stamp we
    // wrote ourselves must never be reported as an external actor.
    lastSelfStampWriteMs = Date.now()
  } catch { /* best effort */ }
}

// --- external-respawn detector (SOAKRESPAWN819) ---
//
// The stamp is consumed by five watchers purely to SUPPRESS themselves, so a
// respawn performed by anyone but this process (channels.sh relaunched by the
// service manager after a watchdog exit, the systemd-timer channel-watchdog,
// a manual operator launch) leaves no dashboard.log trace at all -- the
// evidence quiets the watchers instead of surfacing. Measured live
// (hermes soak box, 2026-08-19): 210 service-manager restarts at a ~40min
// cadence, zero dashboard.log lines. This detector closes that: every stamp
// advance not attributable to a dashboard-initiated respawn is logged loudly.
// WHY the respawn happened lives in store/channels-respawn.log (producer-side
// mirror written by channels.sh); this line says THAT it happened.
let lastSelfStampWriteMs = 0
let lastSeenRespawnStampMs = -1
function checkExternalMainRespawn(): void {
  const stampMs = fileRespawnStampMs()
  if (lastSeenRespawnStampMs < 0) {
    // Boot baseline: whatever the stamp said before this dashboard started is
    // history, not this boot's news -- without this, every dashboard restart
    // after any respawn would fire a spurious external-actor warning.
    lastSeenRespawnStampMs = stampMs
    return
  }
  const verdict = classifyRespawnStampAdvance({
    stampMs,
    lastSeenStampMs: lastSeenRespawnStampMs,
    lastSelfRespawnMs: Math.max(marveenLastHardRestart, marveenLastKeepaliveRespawn, marveenLastSessionCreate, lastSelfStampWriteMs),
    graceMs: MARVEEN_POST_RESPAWN_GRACE_MS,
  })
  if (verdict === 'none') return
  lastSeenRespawnStampMs = stampMs
  if (verdict === 'external') {
    logger.warn(
      { stampAt: new Date(stampMs).toISOString() },
      'Main-session respawn stamp advanced by an EXTERNAL actor (service-manager relaunch of channels.sh, channel-watchdog timer, or manual launch) -- the main session was recreated outside the dashboard; reason breadcrumb: store/channels-respawn.log (SOAKRESPAWN819)'
    )
  }
}

// --- Vanished-session recovery (self-healing main session) ---
//
// The down-cascade (handleMarveenDown) recovers a main session whose claude
// process is alive but whose channel plugin died, by replacing the claude
// process in the EXISTING pane via `tmux respawn-pane`. respawn-pane needs a
// live pane: it cannot bring back a session that has disappeared entirely
// (crash, self-update mid-restart, OOM kill, host reboot). On a deployment
// where nothing supervises the session -- marveen-channels.service disabled,
// or any pure-tmux install -- a vanished session stays gone, and because the
// scheduler skips every task whose target tmux session is missing
// (schedule-runner !sessionExists branch), ALL main-agent scheduled jobs
// (morning briefing, daily-log, dream-engine, audits, heartbeats) silently
// stop firing with no error surfaced anywhere. This closes that gap by
// recreating the session from scratch via the canonical scripts/channels.sh --
// the same path the service uses -- so recovery is channel-independent and
// works even with the service disabled.
const CHANNELS_SCRIPT = join(PROJECT_ROOT, 'scripts', 'channels.sh')
// channels.sh creates the session, runs the first-run dialog auto-accept, sets
// /name, and brings up the channel plugin -- a cold start that takes minutes.
// Throttle relaunches so a session that is still booting is not torn down and
// recreated on the next 60s poll.
const MAIN_SESSION_CREATE_GRACE_MS = 360_000
let marveenLastSessionCreate = 0

export function mainChannelsSessionExists(): boolean {
  try {
    execFileSync(TMUX, ['has-session', '-t', exactTmuxTarget(MAIN_CHANNELS_SESSION)], { timeout: 3000 })
    return true
  } catch {
    return false
  }
}

// Discriminated result instead of a boolean: 'grace' (already kicked, session
// is booting -- benign) and 'script-missing'/'spawn-failed' (the install is
// broken) must NOT look alike to callers. The onboarding launch endpoint
// reports the former as "starting" and the latter as a hard error; a boolean
// collapsed both into a silent false success (PR #779 review).
export type MainSessionCreateResult = 'started' | 'grace' | 'script-missing' | 'spawn-failed'

export function createMainChannelsSession(): MainSessionCreateResult {
  const now = Date.now()
  if (marveenLastSessionCreate && now - marveenLastSessionCreate < MAIN_SESSION_CREATE_GRACE_MS) {
    return 'grace'
  }
  if (!existsSync(CHANNELS_SCRIPT)) {
    logger.error({ script: CHANNELS_SCRIPT }, 'Cannot recreate main channels session: channels.sh missing')
    return 'script-missing'
  }
  try {
    // Detached + unref'd: channels.sh is a long-lived supervisor (it tails the
    // session in a wait loop), so it must outlive this check() tick without
    // keeping the dashboard event loop alive. stdio ignored -- channels.sh does
    // its own logging to store/channels-failures.log.
    const child = spawn('/bin/bash', [CHANNELS_SCRIPT], {
      detached: true,
      stdio: 'ignore',
      cwd: PROJECT_ROOT,
    })
    child.unref()
    marveenLastSessionCreate = now
    // Fold into the shared cold-start grace so the down-cascade defers to this
    // boot instead of stacking a respawn on a session that is still coming up.
    writeRespawnStamp()
    logger.warn({ session: MAIN_CHANNELS_SESSION }, 'Main channels session absent -- recreating via channels.sh')
    sendAlert(`♻️ A ${MAIN_CHANNELS_SESSION} session eltunt -- ujrainditom (channels.sh). Enelkul minden utemezett feladat csendben kimaradna.`)
    return 'started'
  } catch (err) {
    logger.error({ err }, 'Failed to recreate main channels session via channels.sh')
    return 'spawn-failed'
  }
}

// Hard-restart fallback when there is no systemd unit to bounce: respawn the
// tmux pane with a FRESH claude (no --continue). Mirrors resumeMarveenSession
// but starts a clean session -- exactly what scripts/channels.sh does -- so a
// wedged plugin gets a brand-new process even on pure-tmux installs. Distinct
// from the stage-3 resume (which keeps --continue) by clearing session state.
function respawnMarveenSessionFresh(): { ok: boolean; error?: string } {
  const provider = getProvider(getMainAgentProvider())
  try {
    // HOSTINGERRETEST1125 (upstream 4a777cc9 + Samu's review, ported): the custom provider env is decided FIRST,
    // before the reaps below can kill the pane's claude. A provider that cannot be served throws here, and the running
    // main agent is left as it is, instead of being stopped with nothing started in its place. No provider: '' and
    // nothing else runs (the config dir is passed lazily).
    const customProviderEnv = mainCustomProviderLaunchEnv(() => ensureMainAgentIsolatedConfigDir())
    // Same first-run-picker guard as resumeMarveenSession.
    ensureSharedClaudeOnboarded()
    const claudeCmd = buildMainSessionRespawnCmd({
      claudePath: CLAUDE,
      pluginId: provider.pluginId,
      extraPluginIds: readExtraChannelPluginIds(),
      model: readConfiguredMainModel(),
      effort: readConfiguredMainEffort(),
      continueSession: false,
      // Same channels.sh-bypass concern as resumeMarveenSession: this fresh
      // respawn also skips channels.sh, so it must carry the isolated config
      // itself or it 401s on the rotating macOS Keychain. null when off/no token.
      isolatedConfigDir: ensureMainAgentIsolatedConfigDir(),
      fleetToken: hasFleetOauthToken(),
      customProviderEnv,
    })
    execFileSync(TMUX, ['respawn-pane', '-k', '-t', exactTmuxTarget(MAIN_CHANNELS_SESSION), claudeCmd], { timeout: 15000 })
    logger.warn({ provider: provider.type }, 'Hard restart: marveen session respawned fresh (no --continue)')
    // Re-establish /name on the fresh process (see note in resumeMarveenSession).
    // scheduleIdentitySetup only schedules delayed timers -> fire-and-forget.
    void scheduleIdentitySetup(MAIN_CHANNELS_SESSION, BOT_NAME)
    // Same channels.sh-bypass concern as in resumeMarveenSession: this respawn
    // path does NOT invoke channels.sh, so the post-init plugin unlock probe
    // (#231/#232) never runs. Wire it in-process so the keep-alive-watchdog
    // fresh-respawn path also revives a Failed/disabled plugin instead of
    // leaving the channel offline until manual intervention.
    schedulePluginUnlockAfterRespawn(MAIN_CHANNELS_SESSION, provider.type)
    writeRespawnStamp() // coordinate with the systemd-timer watchdog (covers the keepalive path too)
    return { ok: true }
  } catch (err) {
    // When the pane/session is entirely GONE (not just the claude process
    // wedged), respawn-pane fails with 'can't find pane' and there is nothing to
    // respawn INTO -- the hard-restart escalation then dead-ends and the main
    // channel stays down until some external actor happens to recreate it. Fall
    // back to the canonical session-recreate path (channels.sh via
    // createMainChannelsSession), which builds a brand-new session with full init
    // AND shares the cold-start grace + respawn stamp, so it does not stack with
    // the other recovery actors. Root-caused 2026-08-06: respawn-pane looped on
    // 'can't find pane' for hours while the session was absent.
    const msg = err instanceof Error ? err.message : String(err)
    if (/can't find pane|can't find session|no server running|session not found/i.test(msg)) {
      logger.warn(
        { session: MAIN_CHANNELS_SESSION },
        'Fresh respawn: pane gone -- falling back to full session recreate (channels.sh)',
      )
      const result = createMainChannelsSession()
      return { ok: result === 'started' || result === 'grace' }
    }
    // RESPAWNREASON1125 (upstream 55169d53, ported): a custom provider that cannot be used stopped the respawn before
    // anything was killed; the caller (the dashboard restart) names that, instead of a generic respawn-pane failure.
    // The message names the provider and the missing piece (a vault key's id, never its value).
    if (err instanceof MainCustomProviderBroken) {
      logger.error({ err: err.message }, 'Fresh session respawn refused: the main agent custom provider cannot be used')
      return { ok: false, error: `restart refused, the main agent's running session is kept: ${err.message}` }
    }
    logger.error({ err }, 'Fresh session respawn failed')
    return { ok: false }
  }
}

// Post-resume guard delay. Must clear the unlock-probe budget (first probe at
// ~35s, retries every 15s up to 2x => ~65s worst case) so a plugin that merely
// loaded `disabled` gets revived BEFORE we declare the resume deaf, yet stay
// well under RESUME_GRACE_MS (240s) so a genuinely-absent plugin escalates
// ~150s sooner than the cascade would. 90s leaves a healthy --continue ample
// time to attach its poller; only a pathologically large (>200k-token) context
// resume risks a false escalation, which still self-heals (fresh respawn).
export const POST_RESUME_GUARD_DELAY_MS = 90_000

// PURE decision for the post-resume guard: after a --continue resume, do we have
// to escalate to a fresh respawn? Yes iff the resumed session is NOT serving the
// channel plugin -- either the claude pid is gone, or the pid is alive but the
// plugin never attached (the CC 2.1.193 regression). A live pid WITH the plugin
// means --continue succeeded and the conversation context is preserved.
export function shouldEscalateAfterResume(f: { claudePid: number | null; pluginAlive: boolean }): boolean {
  if (f.claudePid == null) return true
  return !f.pluginAlive
}

// Scheduled (non-blocking) check fired after a --continue resume. If the
// channels plugin attached, the resume succeeded and the conversation context
// is preserved -- nothing to do. If it did not (CC 2.1.193: --continue does not
// re-init the plugin MCP server), escalate to a FRESH respawn so the main
// channel becomes reachable again. respawnMarveenSessionFresh() writes the
// respawn stamp, so lastMainRespawnAt() suppresses the down-cascade's redundant
// stage-4 hard restart during the ensuing cold boot.
function schedulePostResumePluginGuard(provider: ChannelProviderType): void {
  setTimeout(() => {
    try {
      const claudePid = getClaudePidForSession(MAIN_CHANNELS_SESSION)
      const pluginAlive = claudePid != null && hasChannelPluginAlive(claudePid, provider)
      if (!shouldEscalateAfterResume({ claudePid, pluginAlive })) {
        logger.info({ provider }, 'Post-resume guard: channel plugin attached after --continue -- context preserved, no escalation')
        return
      }
      logger.warn({ provider }, 'Post-resume guard: --continue resume came up WITHOUT the channels plugin (CC 2.1.193) -- escalating to fresh respawn (context dropped, memory persists)')
      sendAlert(`⚠️ A --continue resume suketen jott fel (nincs channel plugin). Fresh respawn most a ${MAIN_CHANNELS_SESSION} session-on (a beszelgetes elveszik, memoria marad).`)
      respawnMarveenSessionFresh()
    } catch (err) {
      logger.warn({ err }, 'Post-resume guard probe failed (leaving recovery to the down-cascade)')
    }
  }, POST_RESUME_GUARD_DELAY_MS)
  logger.info({ delayMs: POST_RESUME_GUARD_DELAY_MS }, 'Post-resume plugin guard scheduled after --continue resume')
}

export function hardRestartMarveenChannels(): { ok: boolean; error?: string } {
  // FABLEFALL1: the restarted session boots from the main/worker shared config
  // roots, which the per-agent spawn-time stamp never covers -- stamp them now
  // so the model consent dialog cannot render on the fresh boot (change-only,
  // no-op when already stamped).
  try { stampFableOverageConsentSharedRoots() } catch { /* backstop handlers remain */ }
  // macOS: bounce the launchd job when the plist exists. If the channels session
  // is NOT managed by launchd on this install (plist absent -- only
  // com.jarvis.dashboard exists), fall through to the respawn-pane path below.
  // The previous unconditional launchctl call was a silent no-op: launchctl
  // accepts a non-existent plist with exit 0, leaving the session untouched.
  if (process.platform !== 'linux' && existsSync(MAIN_CHANNELS_PLIST)) {
    try {
      execFileSync('/bin/launchctl', ['unload', MAIN_CHANNELS_PLIST], { timeout: 5000 })
      execFileSync('/bin/sleep', ['2'], { timeout: 4000 })
      execFileSync('/bin/launchctl', ['load', MAIN_CHANNELS_PLIST], { timeout: 5000 })
      logger.warn(`Hard restart: launchctl reload of com.${SERVICE_ID}.channels`)
      marveenLastHardRestart = Date.now()
      writeRespawnStamp() // coordinate with the systemd-timer watchdog
      return { ok: true }
    } catch (err) {
      logger.error({ err }, 'Hard restart failed (launchctl)')
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  if (process.platform !== 'linux') {
    logger.warn({ plist: MAIN_CHANNELS_PLIST }, 'Hard restart: launchd channels plist absent -- falling back to respawn-pane')
  }

  // Linux: respawn-pane ONLY -- NEVER `systemctl --user restart`. The channels
  // unit (e.g. marveen-channels.service) runs with KillMode=control-group and
  // the shared tmux SERVER lives in its cgroup, so restarting the unit kills the
  // tmux server and with it EVERY agent session, not just the main one.
  // respawn-pane replaces only the claude process in the main channels pane,
  // leaving the server and all other sessions intact.
  const fresh = respawnMarveenSessionFresh()
  if (fresh.ok) {
    marveenLastHardRestart = Date.now()
    return { ok: true }
  }
  return { ok: false, error: fresh.error ?? 'hard restart failed: tmux respawn-pane failed' }
}

// Escalate a main channel input that survived the full soft recovery to a hard
// restart (respawn-pane). Driven by the pure decideStuckInputRestart; this
// wrapper owns the I/O + counters. Called once per monitor tick right after the
// main stuck-input recovery.
function maybeRestartWedgedMainChannel(state: StuckInputState): void {
  const parked = state.parkedSig !== null
  // A cleared input box ends the spell -> reset the escalation counter so the
  // next genuine wedge starts fresh (and a successful restart is not penalised).
  // STUCKFRAGMENT915: the empty box is reported BEFORE the early return, so it is
  // seen on every tick (the record's only forget point).
  if (!parked) guardFragmentSig(MAIN_CHANNELS_SESSION, false, null, null)
  if (state.parkedSig === null) mainBusyCapAlertedSig = null
  if (!parked) { stuckRestartCount = 0; return }
  // Busy-guard: never hard-restart while the main pane is actively generating --
  // a parked <channel> block then is a busy session, not a wedge. See
  // applyStuckRestartBusyGuard. detectPaneState reads 'unknown' for an
  // unreadable pane and the guard fails-open on that, so a broken capture never
  // blocks a genuine recovery.
  const paneContent = capturePane(MAIN_CHANNELS_SESSION)
  // PROGI 6238 (2a): the busy verdict is box-height-proof here too (paneTurnInFlight, as in the
  // stuck-input watcher): a tall parked box pushes the spinner out of detectPaneState's window, and with
  // the attempts already spent in an earlier idle stretch a WORKING main pane would read 'typing' and be
  // respawned.
  const turnInFlight = paneContent != null && paneTurnInFlight(paneContent)
  const paneState: PaneState | null = paneContent == null ? null : turnInFlight ? 'busy' : detectPaneState(paneContent)
  // PROGI 6238 (2): the main session's upper bound. While a turn is in flight the stuck-input recovery
  // spends no attempt, so neither the hard restart nor its alert is ever reached; a frozen TUI with a
  // drawn spinner would hold the parked text forever. Same 30 minutes as the sub-agent overdue cap, one
  // alert per parked text.
  if (shouldAlertMainBusyCap(state, turnInFlight, Date.now(), mainBusyCapAlertedSig)) {
    mainBusyCapAlertedSig = state.parkedSig
    const minutes = Math.round((Date.now() - (state.firstSeenAt ?? Date.now())) / 60_000)
    logger.error({ session: MAIN_CHANNELS_SESSION, minutes }, 'Main input parked behind a live turn past the busy cap -- alerting (no restart)')
    sendAlert(`⚠️ A fő ágens (${MAIN_CHANNELS_SESSION}) bemenetén kb. ${minutes} perce vár egy be nem küldött üzenet, miközben a pane dolgozónak látszik. Lehet egy nagyon hosszú feladat, egy megakadt eszközhívás vagy egy lefagyott kijelzés. Nézd meg: tmux attach -t ${MAIN_CHANNELS_SESSION} (kilépés: Ctrl-b d). Ha a spinner ideje nő, dolgozik, hagyd; ha áll, a ${SERVICE_ID}-channels szolgáltatás újraindítása a kíméletes út.`)
  }
  // Deadlock carve-out facts: read from the ghost-stripped parked view (same
  // view the soft recovery uses) so a dim autocomplete hint never counts.
  const parkedView = paneState === 'typing' ? captureParkedInputView(MAIN_CHANNELS_SESSION) : null
  const fragmentSig = guardFragmentSig(MAIN_CHANNELS_SESSION, true, parkedView != null ? stuckInputSignature(parkedView) : null, state.parkedSig)
  const machineOriginByPrefix = parkedView != null && parkedMachineOriginInput(parkedView)
  // Fallback (card d8c16050, measured 2026-08-19): the prefix-anchored check
  // above only sees whatever is currently visible in the TUI's own bounded
  // input-box view, which can be a LATER fragment of a long injected line,
  // not its true opening. A live A/B capture-pane test (plain vs. -S -200
  // scrollback) on a genuine stuck state confirmed the missing opening text
  // is never recoverable from more scrollback -- it was never painted to a
  // terminal row that persists. sent-text-registry.ts tracks what
  // sendPromptToSession() actually typed into each session; if the visible
  // fragment is a substring of a recent (< 10 min) known send, it is
  // machine-origin too, even though it didn't start with a known prefix.
  // Only consulted when the fast prefix check already missed.
  const parkedFragment = parkedView != null ? parkedInputText(parkedView) : null
  const machineOriginByRegistry = !machineOriginByPrefix && parkedFragment != null
    && isKnownRecentInjection(MAIN_CHANNELS_SESSION, parkedFragment)
  const machineOrigin = resolveMachineOrigin(
    machineOriginByPrefix || machineOriginByRegistry,
    hasMachineFragmentLeft(MAIN_CHANNELS_SESSION, fragmentSig),
  )
  // Same registry fallback as machineOriginByRegistry above, applied to the
  // scheduledTaskBlock fact inside parkedMainInputHasRemedy (Kanban c4aef78c,
  // 2026-08-26) -- otherwise a scrolled scheduled-task fragment reads as
  // machineOrigin=true (registry catches it) but softRemedy=false (the
  // prefix-only scheduledTaskBlock check does not), and the busy-guard below
  // treats that combination as "unrecoverable", hard-restarting a session
  // that had a perfectly safe clear-only remedy available.
  const scheduledTaskByRegistry = parkedFragment != null
    && isKnownRecentScheduledTaskInjection(MAIN_CHANNELS_SESSION, parkedFragment)
  const softRemedy = parkedView != null && parkedMainInputHasRemedy(parkedView, scheduledTaskByRegistry)
  const action = applyStuckRestartBusyGuard(paneState, decideStuckInputRestart(
    parked, state.attempts, MAIN_STUCK_THRESHOLDS.maxAttempts,
    Date.now(), lastStuckRestartAt, stuckRestartCount,
    STUCK_RESTART_MIN_INTERVAL_MS, STUCK_RESTART_MAX_CONSECUTIVE,
  ), { machineOrigin, softRemedy })
  if (action === 'skip' && shouldDeferKeepaliveRespawn(paneState)) {
    logger.info(
      { paneState, attempts: state.attempts, machineOrigin, fragmentLeftByUs: hasMachineFragmentLeft(MAIN_CHANNELS_SESSION, fragmentSig), softRemedy, scheduledTaskByRegistry },
      paneState === 'busy'
        ? 'Stuck-input restart deferred -- main pane is busy (working, not wedged)'
        : 'Stuck-input restart deferred -- parked input still recoverable or possibly a human draft',
    )
  }
  if (action === 'skip') return
  if (action === 'alert') {
    logger.error({ session: MAIN_CHANNELS_SESSION }, 'Stuck main channel input survived max restart escalations -- manual intervention needed')
    sendAlert(`⛔ A ${MAIN_CHANNELS_SESSION} bemenete beragadt es ${STUCK_RESTART_MAX_CONSECUTIVE} automatikus respawn-pane sem szabaditotta ki. Kezi beavatkozas kell: inditsd ujra a ${SERVICE_ID}-channels szolgaltatast.`)
    stuckRestartCount++ // tick past the cap so the alert fires only once
    return
  }
  logger.warn({ session: MAIN_CHANNELS_SESSION, attempts: state.attempts, restart: stuckRestartCount + 1 }, 'Stuck main channel input survived soft recovery -- escalating to hard restart (respawn-pane)')
  const r = hardRestartMarveenChannels()
  lastStuckRestartAt = Date.now()
  if (r.ok) {
    stuckRestartCount++
    // Reset the tracker so the fresh post-restart pane is re-evaluated cleanly.
    mainStuckInput = { parkedSig: null, firstSeenAt: null, lastRecoverAt: null, attempts: 0 }
  } else {
    logger.error({ session: MAIN_CHANNELS_SESSION, err: r.error }, 'Stuck-input hard restart failed')
  }
}

// --- Sub-agent overdue-guard (card d8c16050 "B tétel", ALERT-ONLY level) ---
//
// The main channel gets a hard-restart backstop above (maybeRestartWedgedMainChannel)
// once its soft recovery is exhausted. A sub-agent's soft recovery
// (recoverStuckInputForSession, same MAIN_STUCK_THRESHOLDS, runs a few lines
// above this for every session in `targets`) has NO further escalation today:
// if it exhausts and the input is still parked, the session sits silently
// wedged until Istvan or a heartbeat happens to notice. This closes that gap
// with an ALERT ONLY -- deliberately NOT an automatic respawn-pane, per
// Istvan's approved spec: a sub-agent restart has no session-resume/history
// path back to its in-progress delegated task the way the main channel's
// conversational UI does, so an unattended auto-restart there risks quietly
// discarding real work. The alert gives a human (or a future, explicitly
// approved level-2 change) the chance to decide per incident.
export const SUBAGENT_OVERDUE_ALERT_MIN_INTERVAL_MS = 15 * 60 * 1000
// Parked text waiting behind a live turn is not alerted, until the wait passes
// this cap (upstream f890dbcc): the same 30 minutes the message router gives a
// busy target before it escalates. No stuck-tool-call watcher covers a frozen
// tool call on a sub-agent, so a wait that long deserves eyes.
export const SUBAGENT_OVERDUE_BUSY_CAP_MS = 30 * 60 * 1000

// PROGI 6238 (2): the main session's busy cap (see maybeRestartWedgedMainChannel). Pure.
let mainBusyCapAlertedSig: string | null = null
export function shouldAlertMainBusyCap(
  state: StuckInputState, turnInFlight: boolean, nowMs: number, alertedSig: string | null,
  capMs = SUBAGENT_OVERDUE_BUSY_CAP_MS,
): boolean {
  if (!turnInFlight || state.parkedSig === null || state.firstSeenAt === null) return false
  if (alertedSig === state.parkedSig) return false
  return nowMs - state.firstSeenAt >= capMs
}
const subAgentOverdueAlertedAt: Map<string, number> = new Map()

/**
 * Pure decision: should a sub-agent's exhausted-soft-recovery wedge fire a
 * fresh overdue-guard alert right now? Exported for unit testing (mirrors
 * the pane-state.ts decideStuckInputRestart split: a pure decision function
 * plus a thin impure wrapper below that owns the Map + sendAlert I/O).
 *
 * @param state       Current StuckInputState for the session.
 * @param maxAttempts Soft-recovery attempt cap (MAIN_STUCK_THRESHOLDS.maxAttempts).
 * @param lastAlertedAt Epoch ms of the last alert for this session, or 0 if never.
 * @param nowMs       Current time (injected so tests don't depend on the clock).
 * @param minIntervalMs Minimum gap between alerts for the same session.
 * @param turnInFlight  The pane is working (paneTurnInFlight): suppress unless the wait passed busyCapMs.
 * @param busyCapMs     How long parked text may wait behind a live turn before it is alerted anyway.
 */
export function shouldAlertStuckSubAgent(
  state: StuckInputState, maxAttempts: number, lastAlertedAt: number, nowMs: number, minIntervalMs: number,
  turnInFlight = false, busyCapMs = SUBAGENT_OVERDUE_BUSY_CAP_MS,
): boolean {
  if (state.parkedSig === null) return false
  if (nowMs - lastAlertedAt < minIntervalMs) return false
  // Parked behind a live turn: waiting, not wedged (decideStuckInputRecovery
  // holds, the budget is not even being spent). Only a wait past the cap is
  // worth a human's attention.
  if (turnInFlight) return state.firstSeenAt !== null && nowMs - state.firstSeenAt >= busyCapMs
  return state.attempts >= maxAttempts
}

/**
 * The overdue-guard alert base text (upstream f890dbcc, ported). Pure, exported for unit testing.
 *
 * It states what is known (how long the text has been parked, and whether the agent is working), not a
 * count of "automatic attempts": a spell whose every tick was a 'hold' spends its budget without a single
 * keystroke. It sends the reader to LOOK first, and names the managed restart rather than
 * `tmux respawn-pane -k`, which discards the delegated task in progress.
 * LOCAL: the text goes through escalateToOwner (BELA first, the owner only if unresolved).
 */
export function subAgentOverdueAlertText(o: {
  label: string; session: string; agentName: string | null; parkedMs: number; turnInFlight: boolean
}): string {
  const minutes = Math.max(1, Math.round(o.parkedMs / 60_000))
  const look = `\`tmux attach -t ${o.session}\` (kilépés: Ctrl-b d)`
  const restart = o.agentName != null
    ? `a dashboardos újraindítás (\`POST /api/agents/${o.agentName}/restart\`)`
    : 'a dashboardos újraindítás'
  if (o.turnInFlight) {
    return `A(z) ${o.label} bemenetén kb. ${minutes} perce vár egy üzenet, miközben az ügynök egyfolytában dolgozik: lehet egy nagyon hosszú feladat, vagy egy megakadt eszközhívás. Nézd meg: ${look}. Ha a spinner ideje nő, dolgozik, hagyd; ha áll, ${restart} a kíméletes út.`
  }
  return `A(z) ${o.label} bemenetén kb. ${minutes} perce parkol egy be nem küldött üzenet, és az automatikus helyreállítás nem tudta beküldeni. Előbb nézd meg, dolgozik-e az ügynök: ${look}. Ha dolgozik, várj; ha tényleg áll, ${restart} a kíméletes út. A \`tmux respawn-pane -k\` kerülendő: eldobja a folyamatban lévő delegált feladatot.`
}

// Stable escalation identity for this alert, namespaced from stuck-input-
// watcher.ts's own ("stuck-input:") so the two independent overdue-guard
// mechanisms (this one and stuck-input-watcher.ts's) never share a stage
// timer even if they somehow overlap on the same session.
function stuckSubAgentEscalationKey(session: string): string {
  return `stuck-subagent-overdue:${session}`
}

// Two DISTINCT keys, not one shared "channel-down" key: the busy-defer alert
// and the give-up-after-max-restarts alert are different severities that can
// fire in sequence for the same down-spell (busy-defer first, then give-up
// once the deferral cap is also exhausted). Sharing one key would let the
// more severe give-up alert get silently swallowed by escalateToOwner's
// per-key idempotency if the earlier, less severe alert had already
// completed its own stage-1/stage-2 cycle on that key.
function channelDownBusyEscalationKey(session: string): string {
  return `channel-down-busy:${session}`
}
function channelDownMaxRestartsEscalationKey(session: string): string {
  return `channel-down-max-restarts:${session}`
}

// PERMDENY905 (2026-09-08 Codex review): alertOwnerOrBela derives its
// escalation key as `${escalationType}:${session}`, so the type string used
// on the alert call and the key used to clear it must be the EXACT same
// literal. A shared constant/helper (rather than two independent string
// literals) is what keeps them from drifting apart.
const PERMISSION_DIALOG_ESCALATION_TYPE = 'permission-dialog-wait'
function permissionDialogEscalationKey(session: string): string {
  return `${PERMISSION_DIALOG_ESCALATION_TYPE}:${session}`
}

function maybeAlertStuckSubAgent(session: string, agentName: string | null, state: StuckInputState): void {
  const last = subAgentOverdueAlertedAt.get(session) ?? 0
  const now = Date.now()
  // Cheap checks first: an unparked or rate-limited session costs no capture.
  if (state.parkedSig === null || now - last < SUBAGENT_OVERDUE_ALERT_MIN_INTERVAL_MS) return
  // Read fresh at alert time, with the box-height-proof busy check (a tall
  // parked box hides the spinner from detectPaneState, see paneTurnInFlight).
  const pane = capturePane(session)
  const turnInFlight = pane != null && paneTurnInFlight(pane)
  if (!shouldAlertStuckSubAgent(state, MAIN_STUCK_THRESHOLDS.maxAttempts, last, now, SUBAGENT_OVERDUE_ALERT_MIN_INTERVAL_MS, turnInFlight)) return
  subAgentOverdueAlertedAt.set(session, now)
  const label = agentName ?? session
  const parkedMs = state.firstSeenAt !== null ? now - state.firstSeenAt : 0
  logger.error(
    { session, agentName, attempts: state.attempts, turnInFlight, parkedMs },
    turnInFlight
      ? 'Sub-agent input parked behind a live turn past the busy cap -- overdue-guard escalation (no auto-restart)'
      : 'Sub-agent stuck input survived soft recovery -- overdue-guard escalation (no auto-restart)',
  )
  const base = subAgentOverdueAlertText({ label, session, agentName, parkedMs, turnInFlight })
  // Kanban cf12a93a (2026-09-02): BÉLA first, Istvan only if unresolved.
  // This check re-runs every SUBAGENT_OVERDUE_ALERT_MIN_INTERVAL_MS (15 min)
  // while the wedge persists; escalateToOwner's own per-key state makes that
  // safe -- the BÉLA notice fires once, the direct owner alert fires once
  // (if BÉLA hasn't resolved it by then), and further 15-min re-checks on an
  // already-escalated spell are no-ops, matching schedule-runner's own
  // one-shot-per-incident owner alert rather than repeat-paging Istvan every
  // 15 minutes for a problem BÉLA already knows about.
  escalateToOwner({
    key: stuckSubAgentEscalationKey(session),
    belaText: `[stuck-input] ${base} Ha tudsz, nezd meg, kulonben Istvan direkt Telegram-ertesitest kap ha ez tovabb tart.`,
    ownerText: `⚠️ ${base} BÉLA mar ertesitve volt errol, de nem oldodott meg.`,
  })
}

// --- Keep-alive staleness watchdog (deafness safety net, decision #3) ---
//
// The keep-alive (a scheduled edit_message round-trip from the channels
// session) touches store/.channel-keepalive on every success. If that file
// goes stale while the session is otherwise process-alive, the MCP stdio pipe
// is likely wedged -> respawn the pane.
//
// LIMITATION (documented on purpose): this staleness net does NOT catch a clean
// inbound-ONLY deafness, where outbound edit_message still succeeds and keeps the
// file fresh while server->claude notifications are dropped. The keep-alive
// PREVENTS that case (warm pipe); the ACTIVE detector for it now ships as
// src/web/inbound-probe.ts (2026-06-01) -- a userbot sends a marker the watchdog
// verifies in the transcript. This staleness path remains the coarse backstop.
const KEEPALIVE_FILE = join(PROJECT_ROOT, 'store', '.channel-keepalive')
const KEEPALIVE_STALE_MS = 18 * 60 * 1000 // ~3 missed 6-min cycles
const KEEPALIVE_RESPAWN_GRACE_MS = 15 * 60 * 1000 // let a respawned session re-establish the file
let marveenLastKeepaliveRespawn = 0

/**
 * Pure decision: should the keepalive respawn be deferred because the
 * main session pane is actively busy?
 *
 * Returns true (defer) for 'busy' | 'typing'.
 * Returns false (proceed) for 'idle' | 'unknown' | 'error' | null.
 *
 * Fail-OPEN on unknown/error/null: a wedged or unreadable pane must still
 * be recoverable. Never block a respawn because we couldn't read the pane.
 */
export function shouldDeferKeepaliveRespawn(
  paneState: PaneState | null
): boolean {
  return paneState === 'busy' || paneState === 'typing'
}

// Pure decision: respawn only when the file EXISTS but has gone stale (a file
// that was once fresh and stopped updating). A missing file means the keep-
// alive hasn't established a baseline yet (fresh boot) -- never respawn on
// absence, or we'd loop before the first keep-alive runs.
export function shouldRespawnForStaleKeepalive(opts: {
  keepaliveAgeMs: number | null
  stalenessThresholdMs: number
  msSinceLastRespawn: number | null
  respawnGraceMs: number
}): boolean {
  if (opts.keepaliveAgeMs == null) return false
  if (opts.msSinceLastRespawn != null && opts.msSinceLastRespawn < opts.respawnGraceMs) return false
  return opts.keepaliveAgeMs > opts.stalenessThresholdMs
}

// SOURCE FIX (2026-06-01): the staleness watchdog's only health signal was the
// scheduled edit_message round-trip, injected into the SAME busy channels
// session. When the session is busy carrying a real conversation, that prompt
// is skipped/stuck, so the keepalive file ages WHILE THE CHANNEL IS PERFECTLY
// ALIVE -- and the watchdog respawned the live conversation in an idle gap.
//
// Real inbound traffic is direct proof the server->claude pipe is alive (it is
// exactly that pipe which dies in a deafness). So the dashboard advances the
// keepalive file's mtime to the timestamp of the last ingested `<channel
// source=` block. Now an active conversation keeps the file warm -- precisely
// when it used to go stale -- while a genuinely silent/deaf session still ages
// out. Both watchdogs (this one + the systemd timer) key off the file mtime, so
// both benefit. The scheduled edit_message round-trip stays as the IDLE-path
// keep-alive (no organic traffic); its busy-skip no longer causes false
// staleness because organic inbound covers the busy case.

// Pure decision: should the keepalive file be advanced to the last-inbound
// timestamp? Only when there IS a last inbound and it is newer than the file
// (never move the mtime backward; the scheduled keepalive may be more recent).
export function shouldRefreshKeepaliveFromInbound(
  lastInboundTs: number | null,
  keepaliveMtimeMs: number,
): boolean {
  return lastInboundTs != null && lastInboundTs > keepaliveMtimeMs
}

// Side-effecting: advance store/.channel-keepalive's mtime to the last ingested
// inbound message time, so live conversation proves the pipe healthy. Best
// effort; never throws into the monitor tick.
function refreshKeepaliveFromInbound(): void {
  try {
    const lastInboundTs = readLastIngestionTimestamp(TRANSCRIPT_DIR)
    let mtimeMs = 0
    try { mtimeMs = statSync(KEEPALIVE_FILE).mtimeMs } catch { /* missing -> 0 */ }
    if (!shouldRefreshKeepaliveFromInbound(lastInboundTs, mtimeMs)) return
    if (!existsSync(KEEPALIVE_FILE)) {
      writeFileSync(KEEPALIVE_FILE, String(Math.floor((lastInboundTs as number) / 1000)))
    }
    const when = new Date(lastInboundTs as number)
    utimesSync(KEEPALIVE_FILE, when, when)
  } catch (err) {
    logger.debug({ err }, 'refreshKeepaliveFromInbound failed (non-fatal)')
  }
}

function checkMainKeepaliveStaleness(): void {
  // SAFETY NET first: let any fresh inbound traffic warm the file before we
  // judge staleness, so a busy-but-alive session is never seen as stale-deaf.
  refreshKeepaliveFromInbound()

  // GROUND-TRUTH SHORTCUT (2026-06-01 21:18 incident): if the channel
  // plugin's bun poller is ALIVE under Marveen's claude pid, the channel
  // is healthy by definition -- Telegram traffic CAN reach us. A stale
  // keepalive file with a live poller is just a quiet conversation, NOT
  // deafness. Respawning here would kill the session for nothing (Szabi
  // got "channel keep-alive 18 perce nem frissült" alerts every 30 min
  // during idle periods, each one losing the running --continue context).
  // The bun-child check is the same liveness signal channel-plugin-unlock
  // already uses; reuse it here so the two paths agree on "alive".
  try {
    const claudePid = getClaudePidForSession(MAIN_CHANNELS_SESSION)
    if (claudePid != null) {
      const provider = getProvider(getMainAgentProvider())
      if (hasChannelPluginAlive(claudePid, provider.type)) {
        logger.debug({ claudePid, provider: provider.type }, 'Keepalive stale but channel plugin is alive -- skipping respawn')
        return
      }
    }
  } catch (err) {
    // Fail-open: if we couldn't probe liveness, fall through to the
    // existing staleness path so a genuinely dead session still recovers.
    logger.debug({ err }, 'Keepalive liveness shortcut probe failed, falling through')
  }

  let ageMs: number | null = null
  try {
    ageMs = Date.now() - statSync(KEEPALIVE_FILE).mtimeMs
  } catch {
    ageMs = null // file missing -> keep-alive not yet established
  }
  const now = Date.now()
  // B2 fix: cross-path grace — use the later of the two respawn timestamps so
  // an inbound-probe respawn also suppresses the keepalive path for the grace window.
  const msSinceLastRespawn = lastMainRespawnAt() ? now - lastMainRespawnAt() : null
  const respawn = shouldRespawnForStaleKeepalive({
    keepaliveAgeMs: ageMs,
    stalenessThresholdMs: KEEPALIVE_STALE_MS,
    msSinceLastRespawn,
    respawnGraceMs: KEEPALIVE_RESPAWN_GRACE_MS,
  })
  if (!respawn) return
  // Busy-guard: do not respawn a pane that is actively processing a turn.
  // capturePane returns null if the pane can't be read; detectPaneState
  // returns 'unknown' for null input — shouldDeferKeepaliveRespawn is
  // fail-open on unknown, so a broken capture never blocks recovery.
  const paneContent = capturePane(MAIN_CHANNELS_SESSION)
  const paneState = paneContent != null ? detectPaneState(paneContent) : null
  if (shouldDeferKeepaliveRespawn(paneState)) {
    logger.info({ paneState }, 'Keepalive stale but pane is busy -- deferring respawn')
    return
  }
  const ageMin = Math.round((ageMs ?? 0) / 60000)
  logger.warn({ ageMs, paneState }, 'Channel keep-alive stale -- main session likely wedged/deaf, respawning via respawn-pane')
  sendAlert(`⚠️ A fő channel keep-alive ${ageMin} perce nem frissült -- respawn-pane a ${MAIN_CHANNELS_SESSION} session-on (a beszelgetes elveszik, memoria marad).`)
  if (respawnMarveenSessionFresh().ok) {
    marveenLastKeepaliveRespawn = now
    // Suppress the process-down handler during the respawn window (reuses the
    // existing hard-restart grace) so the two recovery paths don't collide.
    marveenLastHardRestart = now
  }
}

export function sendAlert(text: string): void {
  notifyChannel(text).catch(() => {})
}

// Shared helper for the per-target (main + sub-agent) monitoring loops
// below. BÉLA's own session (t.isMarveen) still goes straight to sendAlert
// -- paging BÉLA about BÉLA's own session breaking doesn't make sense, BÉLA
// IS the thing that would need to react, and an inter-agent notice queued to
// a wedged main session could strand behind the very problem it reports
// (same reasoning as agent-process.ts's MAIN_CHANNELS_SESSION escalation).
// Everyone else routes through the two-stage escalateToOwner gate (kanban
// cf12a93a, Istvan's standing rule restated 2026-09-02: system alerts go to
// BÉLA first, Istvan only if unresolved). `escalationType` namespaces the
// key so unrelated alert kinds on the same session never share a stage
// timer. Derives both stage texts from one base message rather than
// requiring every call site to author two near-duplicate strings.
function alertOwnerOrBela(
  t: { isMarveen: boolean; session: string },
  escalationType: string,
  ownerText: string,
): void {
  if (t.isMarveen) {
    sendAlert(ownerText)
    return
  }
  escalateToOwner({
    key: `${escalationType}:${t.session}`,
    belaText: `[${escalationType}] ${ownerText}\n\nHa tudsz, oldd fel, kulonben Istvan direkt Telegram-ertesitest kap ha ez tovabb tart.`,
    ownerText: `${ownerText}\n\n(BÉLA mar ertesitve volt errol, de nem oldodott meg.)`,
  })
}

async function handleMarveenDown(): Promise<void> {
  const now = Date.now()
  const providerLabel = getMainAgentProvider()
  // Cold-start guard: defer the ENTIRE down cascade while a recent respawn
  // (from any recovery path -- keepalive fresh-respawn, stage-3 resume, stage-4
  // hard restart, or the external watchdog's file stamp) is still inside its
  // boot window. lastMainRespawnAt() folds all three timestamps together, so a
  // keepalive respawn that did NOT touch marveenLastHardRestart still suppresses
  // escalation. This is what stops the restart-on-restart stacking that caused
  // the 2026-06-01 480s outage (see MARVEEN_POST_RESPAWN_GRACE_MS).
  const lastRespawn = lastMainRespawnAt()
  if (lastRespawn && now - lastRespawn < MARVEEN_POST_RESPAWN_GRACE_MS) {
    return
  }
  if (!marveenDownState) {
    marveenDownState = { downSince: now, stage: 'soft', lastAlertAt: now, softAttempts: 0 }
    logger.warn({ provider: providerLabel }, 'Marveen channel plugin down -- stage 1 (soft /mcp reconnect, silent)')
    // Diagnostic 409 probe (Telegram only). Fire-and-forget so the sync
    // check-loop is not blocked on a network call. Logs explicitly when the
    // upstream returns the orphan-poller's "terminated by other getUpdates
    // request" message, so dashboard.log carries hard evidence of the real
    // cause instead of leaving the operator to infer it from a pane scan.
    if (providerLabel === 'telegram' && !marveenDownState.conflictProbed) {
      marveenDownState.conflictProbed = true
      const tokenPath = join(channelStateDir(providerLabel), '.env')
      const tok = readChannelToken(providerLabel, tokenPath)
      if (tok) {
        probeTelegramConflict(tok)
          .then(r => {
            if (r.conflicted) {
              logger.warn(
                { status: r.status, description: r.description },
                'Telegram getUpdates 409 Conflict confirmed -- orphan poller is contending for the bot token. Recovery will reap and respawn.',
              )
            } else if (r.status > 0) {
              logger.info(
                { status: r.status, description: r.description },
                'Telegram getUpdates returned non-409 status on diagnostic probe -- the down state has a different cause than orphan poller contention',
              )
            }
          })
          .catch(err => {
            logger.warn({ err }, 'Telegram conflict probe failed to complete')
          })
      }
    }
    // Remove a local-agent-mode poller that stole the default main token before
    // escalating the victim session. The reaper identifies the main pane by
    // exact owning-Claude equality and does nothing if tmux/process evidence is
    // incomplete.
    if (providerLabel === 'telegram') {
      try {
        const killed = reapForeignMainPollers({ provider: 'telegram', mainSession: MAIN_CHANNELS_SESSION, tmuxPath: TMUX })
        if (killed.length > 0) {
          logger.warn({ killed }, 'Marveen down: reaped foreign main-token poller(s) -- live poller should recover without respawn')
        }
      } catch (err) {
        logger.warn({ err }, 'foreign-main poller reap failed (continuing to soft reconnect)')
      }
    }
    if (softReconnectMarveen()) marveenDownState.softAttempts += 1
    return
  }
  if (marveenDownState.stage === 'soft') {
    if (marveenDownState.softAttempts < 3 && softReconnectMarveen()) {
      marveenDownState.softAttempts += 1
      marveenDownState.lastAlertAt = now
      return
    }
    marveenDownState.stage = 'save'
    marveenDownState.stageStartedAt = now
    marveenDownState.lastAlertAt = now
    logger.warn({ provider: providerLabel }, 'Marveen channel plugin still down -- stage 2 (memory save)')
    await triggerMarveenMemorySave()
    return
  }
  if (marveenDownState.stage === 'save') {
    const saveStartedAt = marveenDownState.stageStartedAt ?? marveenDownState.downSince
    if (now - saveStartedAt < SAVE_WINDOW_MS) return
    marveenDownState.stage = 'resume'
    marveenDownState.stageStartedAt = now
    marveenDownState.lastAlertAt = now
    logger.warn({ provider: providerLabel }, 'Marveen channel plugin still down -- stage 3 (session resume)')
    // BELA msg 6173: same rule as the stuck-watcher -- resume the PROVEN own session by id. A plain
    // --continue opens the dir's newest interactive session, measured to include a live foreign one
    // (73a4bb70). Not provable -> --continue, with the reason in the respawn log line.
    const proven = provenMainSession(MAIN_CHANNELS_SESSION, PROJECT_ROOT)
    await resumeMarveenSession({ resume: proven.resume, unprovenReason: proven.reason })
    return
  }
  if (marveenDownState.stage === 'resume') {
    const resumeStartedAt = marveenDownState.stageStartedAt ?? marveenDownState.downSince
    if (now - resumeStartedAt < RESUME_GRACE_MS) return
    marveenDownState.stage = 'hard'
    marveenDownState.stageStartedAt = now
    marveenDownState.lastAlertAt = now
    logger.warn({ provider: providerLabel }, 'Marveen channel plugin still down -- stage 4 (hard restart)')
    const svcName = process.platform === 'linux' ? 'systemctl' : 'launchctl'
    sendAlert(`⚠️ Session resume nem segitett. Hard restart (${svcName}) most a ${MAIN_CHANNELS_SESSION} session-on...`)
    hardRestartMarveenChannels()
    return
  }
  if (marveenDownState.stage === 'hard') {
    marveenDownState.stage = 'gave_up'
    marveenDownState.lastAlertAt = now
    logger.error({ provider: providerLabel }, 'Marveen channel plugin still down after hard restart -- giving up auto-recovery')
    const serviceCmd = process.platform === 'linux'
      ? `\`systemctl --user status ${SERVICE_ID}-channels\``
      : `\`launchctl list | grep ${SERVICE_ID}\``
    // Issue #189: a plain `tmux attach -t ...` may itself fail with "Permission
    // denied" when the operator is running it from another tmux session. Prefix
    // with `unset TMUX` so the hint works in both nested and non-nested cases.
    sendAlert(`🚨 Hard restart SEM segitett. Kezzel kell megnezni: \`unset TMUX && tmux attach -t ${MAIN_CHANNELS_SESSION}\` es ${serviceCmd}.`)
    return
  }
  if (now - marveenDownState.lastAlertAt > PLUGIN_ALERT_DEDUP_MS) {
    marveenDownState.lastAlertAt = now
    sendAlert(`🚨 ${BOT_NAME} ${providerLabel} plugin meg mindig halott. Nezd meg kezzel.`)
  }
}

function handleMarveenUp(): void {
  marveenSuspectFirstSeen = null
  if (marveenDownState) {
    const downedFor = Math.round((Date.now() - marveenDownState.downSince) / 1000)
    const stage = marveenDownState.stage
    const providerLabel = getMainAgentProvider()
    logger.info({ stage, downedFor, provider: providerLabel }, 'Marveen channel plugin recovered')
    // Owner transparency (2026-07-30, "reggeli leallas"): a resume-stage
    // recovery means the main session was actually respawned -- the owner's
    // in-flight messages may have been dropped, so it must not be silent. Short
    // soft/save blips stay quiet, but a LONG outage is reported even when the
    // fix itself was soft: messages sent into that window went unanswered.
    const disruptive = stage !== 'soft' && stage !== 'save'
    if (disruptive || downedFor >= 180) {
      sendAlert(
        `✅ ${BOT_NAME} ${providerLabel} kapcsolat helyreallt (${downedFor}s kieses, ${stage} szint). ` +
        `Ha a kieses alatt irtal es nem jott valasz, mindjart potolom.`,
      )
    }
    marveenDownState = null
  }
}

function shouldEscalateMarveenDown(): boolean {
  const now = Date.now()
  if (marveenSuspectFirstSeen === null) {
    marveenSuspectFirstSeen = now
    return false
  }
  return now - marveenSuspectFirstSeen >= MARVEEN_DOWN_CONFIRM_MS
}

// ---- recovery brief after a fresh restart (ported from upstream Szotasz/
// marveen bdecaccc, 2026-09-10; card 3a64403b) --------------------------------
// A watchdog restart brings the agent back on a FRESH session: the plugin
// reloads, the conversation does not. The agent then sits at an empty prompt
// while its uncommitted branch and its in_progress card wait for it. These
// three pieces close that gap; the decision of WHETHER to speak lives in the
// pure buildRecoveryBrief (no facts -> no message, so an idle agent restarted
// for plugin reasons is never interrupted).

// How many changed files the brief lists before it says "and more". A restart
// after a long spell can leave dozens; the brief is a pointer, not a diff.
const RECOVERY_BRIEF_MAX_FILES = 12
// Wait before typing the brief into the fresh session. The restart path
// already schedules modal dismissal and the plugin-unlock probe; this sits
// after both so the brief does not race a dialog or the probe's keystrokes.
// sendPromptToSession still waits for idle on its own -- this delay is about
// ORDER, not about hoping the session happens to be ready.
export const RECOVERY_BRIEF_DELAY_MS = 90_000

// Collect what the fleet knew about an agent at restart time. Every failure is
// swallowed into a null/empty field: a brief is a convenience, and a monitor
// sweep must never fall over because a directory is missing or git is unhappy.
function gatherRecoveryFacts(agent: string): RecoveryFacts {
  let branch: string | null = null
  let dirty: RecoveryFacts['dirty'] = []
  let dirtyTruncated = false
  try {
    const dir = agentDir(agent)
    if (existsSync(join(dir, '.git'))) {
      try {
        branch = execFileSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 5000 }).toString().trim() || null
      } catch { /* detached HEAD or no repo -- the brief works without a branch */ }
      const out = execFileSync('git', ['-C', dir, 'status', '--short'], { timeout: 5000 }).toString()
      const parsed = parseGitStatusShort(out, RECOVERY_BRIEF_MAX_FILES)
      dirty = parsed.dirty
      dirtyTruncated = parsed.truncated
    }
  } catch (err) {
    logger.debug({ err, agent }, 'recovery-brief: git facts unavailable')
  }

  let inProgress: RecoveryFacts['inProgress'] = []
  try {
    // listKanbanCards() already excludes archived cards (archived_at IS NULL
    // in its own query), so no separate check is needed here. Since cca1e519
    // it is a pure read: this brief no longer archives cards as a side effect.
    inProgress = listKanbanCards()
      .filter((c) => c.assignee === agent && c.status === 'in_progress')
      .map((c) => ({ id: c.id, title: c.title }))
  } catch (err) {
    logger.debug({ err, agent }, 'recovery-brief: kanban facts unavailable')
  }

  return { agent, branch, dirty, dirtyTruncated, inProgress }
}

// After a fresh restart, tell the new session what it was in the middle of.
// Fire-and-forget: scheduled, never awaited by the sweep.
/** Re-check period while a guard resume holds the brief back (KISPROGI 7350 L3). */
export const RECOVERY_BRIEF_HOLD_RETRY_MS = 15_000

export function scheduleRecoveryBrief(
  agent: string,
  session: string,
  delayMs: number = RECOVERY_BRIEF_DELAY_MS,
  deferredMs: number = 0,
): void {
  setTimeout(() => {
    // KISPROGI 7350 L3 / BELA 7351: if the context guard restarted this agent
    // in the meantime, its resume must be the fresh session's first prompt.
    // Wait for the hold to end (resume delivered, or the hold's own expiry),
    // re-checking every RECOVERY_BRIEF_HOLD_RETRY_MS. Bounded independently
    // too: past RESUME_DELIVERY_HOLD_MS of deferral the brief goes out anyway,
    // exactly as every held path does once a hold has run its course.
    if (deferredMs < RESUME_DELIVERY_HOLD_MS && resumeDeliveryHoldActive(agent)) {
      logger.info({ agent, session, deferredMs }, 'recovery-brief: deferred behind the context-guard resume hold')
      scheduleRecoveryBrief(agent, session, RECOVERY_BRIEF_HOLD_RETRY_MS, deferredMs + RECOVERY_BRIEF_HOLD_RETRY_MS)
      return
    }
    void (async () => {
      try {
        const facts = gatherRecoveryFacts(agent)
        const brief = buildRecoveryBrief(facts)
        if (!brief) {
          logger.info({ agent, session }, 'recovery-brief: nothing in flight, staying quiet')
          return
        }
        const res = await sendPromptToSession(session, brief, null, { lockMode: 'deliver' })
        logger.info({ agent, session, res, cards: facts.inProgress.length, dirty: facts.dirty.length }, 'recovery-brief sent after restart')
      } catch (err) {
        logger.warn({ err, agent, session }, 'recovery-brief could not be delivered')
      }
    })()
  }, delayMs)
}

export function startChannelPluginMonitor(): NodeJS.Timeout | null {
  // Respawn/keep-alive is production-only. On any non-production host (e.g. a
  // local dev checkout) we never respawn the main agent or auto-restart
  // sub-agents -- otherwise two machines would fight over the same bot tokens.
  // Applies to ALL agents because the whole monitor loop is skipped here.
  if (!RESPAWN_ENABLED) {
    logger.info({ host: hostname() }, 'Channel plugin monitor disabled (respawn is production-only)')
    return null
  }
  // FABLEFALL1 boot pass: stamp the main/worker shared config roots that the
  // per-agent spawn path never reaches, so an already-running unstamped install
  // heals on the next dashboard boot instead of never.
  try { stampFableOverageConsentSharedRoots() } catch { /* backstop handlers remain */ }

  const mainProvider = getMainAgentProvider()

  let checkRunning = false
  async function check() {
    // Re-entrancy guard: check() now awaits the tmux-driving sends (async), and
    // setInterval fires on a fixed cadence regardless of whether the prior tick
    // resolved. Skip a tick that lands while the previous one is still in flight
    // so two overlapping sweeps never double-act on the same session (e.g. two
    // stacked restarts / duplicate re-injects). State advances each tick, so a
    // skipped tick is picked up by the next one.
    if (checkRunning) {
      logger.debug('channel-monitor: previous check still running, skipping this tick')
      return
    }
    checkRunning = true
    try {
    // Restore persisted failure counts on first tick so a dashboard restart
    // does not reset the cap and restart agents that have already been given up on.
    ensureAgentRestartFailuresInitialized()

    // Surface main-session respawns performed by anyone but this process
    // (SOAKRESPAWN819) -- must run every sweep, not only when the plugin
    // probe reaches the main target, so an external churn is visible even
    // while the plugin is structurally down.
    checkExternalMainRespawn()

    type Target = { session: string; isMarveen: boolean; agentName?: string; provider: ChannelProviderType }
    const targets: Target[] = [{ session: MAIN_CHANNELS_SESSION, isMarveen: true, provider: mainProvider }]
    for (const a of listAgentNames()) {
      if (isAgentRunning(a) && agentHasChannel(a)) {
        targets.push({
          session: agentSessionName(a),
          isMarveen: false,
          agentName: a,
          provider: resolveAgentProvider(a),
        })
      }
    }

    // Pane-level thinking-block error detection. Independent of channel
    // plugin liveness: a session can keep a live plugin yet be wedged on
    // the API error, every injected prompt yielding another 400. Detect
    // it via the pane state and alert (never auto-reset).
    for (const t of targets) {
      const pane = capturePane(t.session)
      const isError = pane != null && detectPaneState(pane) === 'error'
      const prev = paneErrorState.get(t.session) ?? { firstSeenAt: null, lastAlertAt: null, lastErrorAt: null }
      const decision = decidePaneErrorAlert(isError, prev, Date.now(), {
        confirmMs: PANE_ERROR_CONFIRM_MS,
        dedupMs: PANE_ERROR_DEDUP_MS,
        clearMs: PANE_ERROR_CLEAR_MS,
      })
      if (decision.next.firstSeenAt === null) {
        paneErrorState.delete(t.session)
      } else {
        paneErrorState.set(t.session, decision.next)
      }
      if (decision.alert) {
        const label = t.isMarveen ? BOT_NAME : (t.agentName ?? t.session)
        logger.error({ session: t.session, agent: label }, 'Agent wedged on thinking-block API error -- manual reset needed')
        alertOwnerOrBela(t, 'thinking-block-error', `🚨 A(z) ${label} agens elakadt egy thinking-block API hibaban (a session-history korrupt, minden uj prompt ugyanazt a 400-at adja). Kezi reset kell: allitsd le es inditsd ujra, friss session indul. Reszletek: tmux attach -t ${t.session}`)
      }
    }

    // Blocking-menu recovery (main + sub-agents). A session parked in an
    // interactive modal (/mcp manager, model/config picker, permission dialog)
    // is neither busy nor idle, so detectPaneState reads 'unknown' and the
    // scheduler/router silently skip it -- the session goes deaf with nothing
    // alerting (observed: main session sat in /mcp ~6h). A single Escape pops
    // the modal back to the prompt without touching the conversation, so unlike
    // the thinking-block error this is safe to auto-recover. Same debounce
    // machine as the error pass (alert == "recover now") so a one-tick frame
    // never fires and the Escape is not re-sent every tick.
    for (const t of targets) {
      const pane = capturePane(t.session)
      // First-run gates (fresh-install folder-trust / bypass acceptance /
      // login picker) are detected SEPARATELY from generic blocking menus,
      // because the recovery differs: Escape on the trust/bypass dialogs
      // selects "No, exit" and QUITS the TUI -- the session respawns straight
      // back into the same dialog (respawn loop), which is the fresh-install
      // "scheduled tasks pile up" incident (Oligo2000 VPS, 2026-07-22). These
      // panes get the channels.sh-style dialog answers instead; only the
      // login picker is alert-only (nobody can log in on the operator's behalf).
      const firstRunGate = pane != null ? detectsFirstRunGate(pane) : null
      // PERMDENY905: detectsPermissionDialog is checked directly here too, not
      // left to ride on the fact that its current UI shape also happens to
      // satisfy detectsBlockingMenu's footer pattern -- that overlap is an
      // implementation detail of both regexes today, not a guarantee. The
      // boolean is kept (not just folded into inMenu) because the alert
      // branch below re-reads the pane a second time -- if THAT read fails,
      // this first, decision-driving read is what stops it from falling
      // through to a blind Escape (see the race-condition note below).
      const permissionDialogOnFirstRead = pane != null && detectsPermissionDialog(pane)
      const inMenu = firstRunGate != null || (pane != null && (detectsBlockingMenu(pane) || permissionDialogOnFirstRead))
      const prev = paneMenuState.get(t.session) ?? { firstSeenAt: null, lastAlertAt: null, lastErrorAt: null }
      const decision = decidePaneErrorAlert(inMenu, prev, Date.now(), {
        confirmMs: MENU_RECOVER_CONFIRM_MS,
        dedupMs: MENU_RECOVER_DEDUP_MS,
        clearMs: MENU_RECOVER_CLEAR_MS,
      })
      if (decision.next.firstSeenAt === null) {
        paneMenuState.delete(t.session)
        // PERMDENY905: the pane-menu state clearing above is NOT the same as
        // the owner-escalation timer clearing here -- escalateToOwner runs its
        // own self-driving stage-1/stage-2 timer keyed on this string, and it
        // only stops when explicitly told to. Without this, a permission
        // dialog the human already answered could still trigger a stage-2
        // Istvan alert minutes later, AND a later, genuinely new dialog on the
        // same session wouldn't start a fresh escalation cycle (the old key's
        // state would still be "already alerted").
        //
        // 2026-09-08 Codex review: firstSeenAt can also go back to null from a
        // TRANSIENT capturePane() failure this tick (pane == null forces
        // inMenu = false regardless of what's actually on screen) -- that is
        // NOT proof the human resolved anything. Only clear the escalation on
        // a CONFIRMED normal read: the pane was actually captured this tick,
        // and that capture did not itself show a permission dialog.
        if (pane != null && !permissionDialogOnFirstRead) {
          clearOwnerEscalation(permissionDialogEscalationKey(t.session))
        }
      } else {
        paneMenuState.set(t.session, decision.next)
      }
      if (decision.alert) {
        const label = t.isMarveen ? BOT_NAME : (t.agentName ?? t.session)
        if (firstRunGate === 'login') {
          logger.warn({ session: t.session, agent: label }, 'Session parked on the Claude Code login picker -- operator login needed, alerting (no keystrokes sent)')
          alertOwnerOrBela(t, 'login-needed', `🔑 A(z) ${label} agentnek Claude-belépés kell (első indítás, "Select login method" képernyő). Lépj be: tmux attach -t ${t.session}, majd válaszd ki a belépési módot. Addig az ütemezett feladatai és üzenetei várakoznak, belépés után maguktól kézbesítődnek.`)
        } else if (firstRunGate) {
          logger.warn({ session: t.session, agent: label, gate: firstRunGate }, 'Session parked on a Claude Code first-run dialog -- answering the dialog chain')
          const res = await answerFirstRunGates(t.session)
          if (res === 'login') {
            alertOwnerOrBela(t, 'login-needed', `🔑 A(z) ${label} agent első-indítási dialogjait továbbléptettem, de Claude-belépés kell ("Select login method"). Lépj be: tmux attach -t ${t.session}. Utána minden várakozó feladat magától kézbesítődik.`)
          } else if (res === 'blocked') {
            // TRUSTGATE901 (upstream ef83f266): the trust / bypass dialog is in a
            // shape we do not model, or the cursor did not land on the accepting
            // row, so NO Enter was sent, deliberately. Neither Enter nor Escape is
            // neutral there (Escape is "No, exit"; Enter confirms whatever is
            // highlighted, which on 2.1.326 is the exit). A human picks.
            logger.warn({ session: t.session, agent: label, gate: firstRunGate }, 'first-run dialog in an unrecognised shape -- parked, NO Enter sent')
            alertOwnerOrBela(t, 'first-run-blocked', `🛑 A(z) ${label} session egy indítási dialóguson (${firstRunGate}) parkol, de a panel alakját nem ismerem fel biztosan, ezért NEM nyomtam Entert. Se az Enter, se az Escape nem semleges rajta (az Escape a "No, exit"). Válassz kézzel: tmux attach -t ${t.session}, a nyilakkal jelöld ki a "Yes" sort, majd Enter.`)
          } else {
            alertOwnerOrBela(t, 'first-run-advanced', `🧭 A(z) ${label} session a Claude Code első-indítási képernyőjén parkolt (${firstRunGate}); automatikusan továbbléptettem. A várakozó ütemezett feladatok a következő körben kézbesítődnek.`)
          }
        } else {
          // FABLEFALL1: the model usage-credit consent dialog is indistinguishable
          // from a stuck menu out here -- its footer says "Esc to cancel", so
          // detectsBlockingMenu matches it. But Escape on that dialog is recorded
          // as choice:"cancelled" and the CLI still continues on the FALLBACK
          // model (measured: 59 ms Escape->fallback-record at a customer; 5 events
          // and 514 silent Sonnet turns on this install). Probe for the dialog
          // first and answer it safely (option 1, keep the configured model);
          // only a genuine menu gets the blind Escape.
          const paneNow = capturePane(t.session)
          if (paneNow != null && detectsModelConsentDialog(paneNow)) {
            logger.warn({ session: t.session, agent: label }, 'Blocking "menu" is the model usage-credit consent dialog -- answering it safely instead of Escape')
            const consent = await dismissModelConsentDialogIfPresent(t.session)
            if (consent === 'answered') {
              alertOwnerOrBela(t, 'model-consent-dialog', `🎛️ A(z) ${label} session a modell-hozzájárulás dialóguson parkolt; a "Continue with" sorral (a beállított modell megtartása) továbbléptettem. Modellváltás és vásárlás NEM történt.`)
            }
            // 'blocked': dismissModelConsentDialogIfPresent already escalated (no key sent); 'absent': gone meanwhile.
          } else if (permissionDialogOnFirstRead || (paneNow != null && detectsPermissionDialog(paneNow))) {
            // PERMDENY905: a tool-permission prompt also says "Esc to cancel",
            // so detectsBlockingMenu matches it -- but Escape there is NO, not a
            // dismiss. This monitor was therefore DENYING the agent's own
            // requests ~45s after they appeared, while the operator believed
            // they had approved them. Same rule as the model-consent dialog
            // above: no keystroke is neutral, so send none and say so, loudly.
            //
            // 2026-09-08 Codex review (race condition): this branch used to
            // trust ONLY the second read (paneNow). If that second capturePane()
            // failed (transient tmux hiccup) right after the FIRST read had
            // already identified a genuine permission dialog (the read that
            // set inMenu=true and got us into this alert branch at all), the
            // code fell through to the blind-Escape else below -- reintroducing
            // PERMDENY905 through the verification step's own failure mode.
            // permissionDialogOnFirstRead keeps that first, decision-driving
            // classification alive so a second-read failure can never downgrade
            // a real permission dialog into an Escaped "stuck menu".
            logger.warn({ session: t.session, agent: label }, 'Blocking "menu" is a tool-permission prompt -- a human decides, NO keystrokes sent')
            alertOwnerOrBela(t, PERMISSION_DIALOG_ESCALATION_TYPE, `🔐 A(z) ${label} session egy engedélykérésen vár, és NEM nyomtam meg semmit: ott az Escape NEM-et jelentene. Döntsd el te: tmux attach -t ${t.session}`)
          } else {
            logger.warn({ session: t.session, agent: label }, 'Session parked in a blocking interactive menu -- sending Escape to recover')
            try {
              execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(t.session), 'Escape'], { timeout: 5000 })
            } catch (err) {
              logger.warn({ err, session: t.session }, 'Menu-recovery Escape failed')
            }
            alertOwnerOrBela(t, 'blocking-menu-escape', `⌨️ A(z) ${label} session beragadt egy interaktiv menube (pl. /mcp) es nem dolgozott fel uzeneteket. Kikuldtem egy Escape-et, visszateritettem a prompthoz. Ha ismetlodik: tmux attach -t ${t.session}`)
          }
        }
      }
    }

    // Stuck channel-input recovery (main + sub-agents). Recover a channel
    // notification stranded at the ❯ prompt by getting it SUBMITTED. The gate
    // (parkedChannelInput != null) fires ONLY for a parked <channel> block, so
    // a human's own hand-typed draft is never touched. Enter-first (faithful);
    // escalate to clear+re-inject only after MAIN_STUCK_ENTER_ATTEMPTS, and
    // only when the captured block looks COMPLETE -- a truncated capture stays
    // on Enter rather than risk a partial re-inject to the wrong chat_id.
    mainStuckInput = await recoverStuckInputForSession(MAIN_CHANNELS_SESSION, mainStuckInput, MAIN_STUCK_THRESHOLDS, false)
    // Reliable backstop: if the soft recovery is exhausted and the input is
    // STILL parked, the TUI is hard-wedged -- escalate to a respawn-pane (the
    // automated form of the manual `systemctl restart channels`). Rate-limited.
    maybeRestartWedgedMainChannel(mainStuckInput)
    // Same recovery for every running sub-agent session: a parked channel
    // message wedges a sub-agent ("nem válaszol") exactly as it would the main
    // session. Per-session state lives in agentStuckInput; drop it once the
    // spell ends so the map never grows unbounded.
    for (const t of targets) {
      if (t.isMarveen) continue
      const prev = agentStuckInput.get(t.session) ?? { parkedSig: null, firstSeenAt: null, lastRecoverAt: null, attempts: 0 }
      const next = await recoverStuckInputForSession(t.session, prev, MAIN_STUCK_THRESHOLDS, true)
      if (next.parkedSig === null) {
        agentStuckInput.delete(t.session)
        subAgentOverdueAlertedAt.delete(t.session) // spell ended -> next wedge starts a fresh alert window
        clearOwnerEscalation(stuckSubAgentEscalationKey(t.session))
      } else {
        agentStuckInput.set(t.session, next)
        maybeAlertStuckSubAgent(t.session, t.agentName ?? null, next)
      }
    }

    for (const t of targets) {
      const claudePid = getClaudePidForSession(t.session)
      if (!claudePid) {
        if (!t.isMarveen && t.agentName) {
          const lastRestart = agentLastRestart.get(t.agentName)
          if (lastRestart && Date.now() - lastRestart < AGENT_RESTART_GRACE_MS) continue
        }
        if (t.isMarveen) {
          // The claude pid is gone. WHY decides recovery: a session that no
          // longer exists at all must be recreated from scratch (respawn-pane,
          // the only tool the down-cascade has on Linux, cannot resurrect a
          // vanished session); a session that still exists with a dead/wedged
          // claude is the down-cascade's job. Without this split a crashed,
          // self-updated or rebooted main session never returns on installs
          // with no supervising service, and every scheduled main-agent task
          // silently skips (scheduler !sessionExists branch).
          if (!mainChannelsSessionExists()) {
            if (shouldEscalateMarveenDown() && createMainChannelsSession() === 'started') {
              marveenDownState = null
              marveenSuspectFirstSeen = null
            }
          } else if (shouldEscalateMarveenDown()) {
            await handleMarveenDown()
          }
        }
        continue
      }
      const liveness = probeChannelPluginLiveness(claudePid, t.provider, t.agentName)
      if (liveness === 'unknown') {
        // The PROBE failed (ps timed out, state dir unreadable) -- that is not
        // evidence about the plugin. Leave every counter untouched (down-since,
        // failure budget, main escalation) and re-probe on the next sweep, so a
        // hiccup in our own monitoring can never hard-restart a healthy agent.
        logger.debug({ session: t.session, provider: t.provider }, 'Channel-plugin liveness unknown (probe failed) -- no action this sweep')
        continue
      }
      if (liveness === 'alive') {
        if (t.isMarveen) {
          handleMarveenUp()
          // Process-alive does NOT prove the inbound MCP pipe is healthy (the
          // deafness blind spot). Cross-check the keep-alive freshness.
          checkMainKeepaliveStaleness()
        } else {
          if (agentDownSince.has(t.session)) {
            logger.info({ session: t.session, provider: t.provider }, 'Agent channel plugin recovered')
            agentDownSince.delete(t.session)
          }
          // Healthy observation clears the exponential back-off so the next
          // down-spell starts again at the base grace.
          agentRestartFailures.delete(t.agentName!)
          clearPersistedAgentFailures(t.agentName!)
          agentBusyDeferAlerted.delete(t.session)
          clearOwnerEscalation(channelDownBusyEscalationKey(t.session))
          clearOwnerEscalation(channelDownMaxRestartsEscalationKey(t.session))
          // Retire any stale absent verdict too, so a future down-spell starts
          // with the full restart budget rather than the absent-capped one.
          clearPluginAbsent(t.session)
        }
        continue
      }
      if (t.isMarveen) {
        if (shouldEscalateMarveenDown()) await handleMarveenDown()
      } else {
        if (!agentDownSince.has(t.session)) {
          agentDownSince.set(t.session, Date.now())
          // First down observation of this spell: capture WHY before anything is
          // torn down. Without this the restart destroys the evidence and the
          // log can only say "down" -- which is exactly why the 10x/day churn
          // went undiagnosed. Once per spell, not per sweep.
          try {
            const evidence = collectPollerEvidence(t.provider, agentDir(t.agentName!), claudePid)
            logger.warn({ agent: t.agentName, provider: t.provider, claudePid, ...evidence },
              evidence.interpretation === 'in-tree'
                ? 'Plugin-down FORENSICS: a live poller IS in the claude tree -- the liveness probe is wrong, not the plugin'
                : evidence.interpretation === 'orphaned'
                  ? 'Plugin-down FORENSICS: a live poller exists but is OUTSIDE the claude tree (reparented / left over from a previous claude)'
                  : 'Plugin-down FORENSICS: no poller process alive for this channel dir -- the plugin really did exit')
          } catch (err) {
            logger.warn({ err, agent: t.agentName }, 'Plugin-down forensics failed (continuing)')
          }
        }
        const lastRestart = agentLastRestart.get(t.agentName!)
        const failures = agentRestartFailures.get(t.agentName!) ?? 0
        // If the unlock probe confirmed the plugin ABSENT from /mcp (never
        // loaded), fresh-restarting cannot fix it -- cap the budget at one
        // attempt so we escalate to the operator instead of nuking the agent's
        // context 5x. A merely Failed/disabled plugin (still in the list) keeps
        // the full budget: a restart genuinely helps that case.
        const absentConfirmed = wasPluginConfirmedAbsent(t.session, PLUGIN_ABSENT_TTL_MS)
        const maxRestartAttempts = absentConfirmed
          ? PLUGIN_ABSENT_MAX_RESTART_ATTEMPTS
          : AGENT_MAX_RESTART_ATTEMPTS
        const msDown = Date.now() - (agentDownSince.get(t.session) ?? Date.now())
        // Busy-guard input: a pane that is generating must not be hard-restarted
        // out from under its own work. An unreadable pane reads 'unknown', which
        // is NOT busy -- we only defer on positive evidence of work in flight.
        const agentPane = capturePane(t.session)
        const agentPaneState = agentPane != null ? detectPaneState(agentPane) : null
        const agentBusy = shouldDeferKeepaliveRespawn(agentPaneState)
        const action = decideDownAgentAction({
          processAgeMs: getProcessAgeMs(claudePid),
          msSinceLastRestart: lastRestart != null ? Date.now() - lastRestart : null,
          startupGraceMs: AGENT_STARTUP_GRACE_MS,
          restartGraceMs: AGENT_RESTART_GRACE_MS,
          consecutiveFailures: failures,
          maxRestartGraceMs: AGENT_MAX_RESTART_GRACE_MS,
          msDown,
          downConfirmMs: AGENT_DOWN_CONFIRM_MS,
          agentBusy,
          busyDeferMaxMs: AGENT_BUSY_DEFER_MAX_MS,
        }, maxRestartAttempts)
        if (action === 'alert-busy') {
          // The channel has been down past the deferral cap while the agent kept
          // working. Killing it would destroy live work; deferring further would
          // leave it deaf. Ask the operator once, then keep deferring.
          if (!agentBusyDeferAlerted.has(t.session)) {
            logger.error({ agent: t.agentName, provider: t.provider, msDown }, 'Agent channel plugin down past busy-defer cap -- agent still working, escalating instead of killing it')
            escalateToOwner({
              key: channelDownBusyEscalationKey(t.session),
              belaText: `[channel-down-busy] A(z) ${t.agentName} agens ${t.provider} csatornaja ${Math.round(msDown / 60000)} perce halott, de az agens KOZBEN DOLGOZIK -- nem inditom ujra (elveszne a folyamatban levo munkaja). Ha tudsz, dontsd el varjunk-e vagy allitsd meg kezzel, kulonben Istvan direkt Telegram-ertesitest kap ha ez tovabb tart.`,
              ownerText: `⚠️ A(z) ${t.agentName} agens ${t.provider} csatornaja ${Math.round(msDown / 60000)} perce halott, de az agens KOZBEN DOLGOZIK. Nem inditom ujra (a restart FRISS session -- elveszne a folyamatban levo munkaja). BÉLA mar ertesitve volt errol. Dontsd el: varjuk meg amig vegez (akkor magatol ujraindul), vagy kezzel allitsd meg. Session: ${t.session}.`,
            })
            agentBusyDeferAlerted.add(t.session)
          }
          continue
        }
        if (action === 'skip') {
          logger.debug({ agent: t.agentName, provider: t.provider, failures, msDown, agentBusy, paneState: agentPaneState },
            agentBusy
              ? 'Channel plugin down but agent is BUSY -- deferring restart until it goes idle (never kill work in flight)'
              : msDown < AGENT_DOWN_CONFIRM_MS
                ? 'Channel plugin reported down once -- awaiting confirmation on the next sweep before restarting'
                : 'Channel plugin probe reports down but agent is within startup/restart back-off -- deferring')
          continue
        }
        if (action === 'alert') {
          // The cap is reached: restarting is not bringing the plugin back, and
          // each restart costs the agent its whole session context. Stop the
          // loop and hand it to a human. Tick the counter past the cap so this
          // fires exactly once; a later healthy sweep resets it (re-arming the
          // alert for a future down-spell).
          logger.error({ agent: t.agentName, provider: t.provider, failures, absentConfirmed }, 'Agent channel plugin down after max restart attempts -- giving up, escalating')
          {
            const ownerText = absentConfirmed
              ? `⛔ A(z) ${t.agentName} agens ${t.provider} plugin-je BE SEM TOLTODOTT (absent a /mcp listabol), a fresh-restart ezt nem javitja -- tovabb nem probalom (minden restart elveszi a session kontextusat). BÉLA mar ertesitve volt errol. Kezi TISZTA ujrainditas kell (uresen, mas agens indulasaval nem atlapolva): ${t.session}.`
              : `⛔ A(z) ${t.agentName} agens ${t.provider} csatornaja ${AGENT_MAX_RESTART_ATTEMPTS} automatikus ujrainditas utan sem allt helyre. Tovabb nem indinitom ujra (minden restart elveszi a session kontextusat). BÉLA mar ertesitve volt errol. Kezi beavatkozas kell: nezd meg a ${t.session} session-t es a ${SERVICE_ID} csatorna-plugint.`
            const belaText = absentConfirmed
              ? `[channel-down-max-restarts] A(z) ${t.agentName} agens ${t.provider} plugin-je BE SEM TOLTODOTT (absent a /mcp listabol), a fresh-restart ezt nem javitja -- tovabb nem probalom. Ha tudsz, nezd meg (${t.session}), kulonben Istvan direkt Telegram-ertesitest kap ha ez tovabb tart.`
              : `[channel-down-max-restarts] A(z) ${t.agentName} agens ${t.provider} csatornaja ${AGENT_MAX_RESTART_ATTEMPTS} automatikus ujrainditas utan sem allt helyre. Ha tudsz, nezd meg (${t.session}), kulonben Istvan direkt Telegram-ertesitest kap ha ez tovabb tart.`
            escalateToOwner({ key: channelDownMaxRestartsEscalationKey(t.session), belaText, ownerText })
          }
          agentRestartFailures.set(t.agentName!, failures + 1)
          savePersistedAgentFailures(t.agentName!, failures + 1)
          agentDownSince.delete(t.session)
          agentBusyDeferAlerted.delete(t.session)
          continue
        }
        const agentProvider = resolveAgentProvider(t.agentName!)
        const stateDir = channelStateDir(agentProvider, agentDir(t.agentName!))
        const agentToken = readChannelToken(agentProvider, join(stateDir, '.env'))
        if (!agentToken) {
          // A token-less agent (never paired a channel) trips the down-probe on
          // every sweep; the condition is permanent until an operator binds a
          // token, so warn once and drop the repeats to debug.
          if (!agentNoTokenWarned.has(t.agentName!)) {
            agentNoTokenWarned.add(t.agentName!)
            logger.warn({ agent: t.agentName, provider: agentProvider }, 'Agent has no channel token in state dir -- skipping restart to avoid token conflict (further occurrences logged at debug)')
          } else {
            logger.debug({ agent: t.agentName, provider: agentProvider }, 'Agent has no channel token in state dir -- skipping restart to avoid token conflict')
          }
          continue
        }
        agentNoTokenWarned.delete(t.agentName!)
        // Stagger: only one channel-down restart per CHANNEL_RESTART_STAGGER_MS
        // fleet-wide, so fresh sub-agent cold-boots serialise instead of racing.
        if (Date.now() - lastChannelAgentRestartAt < CHANNEL_RESTART_STAGGER_MS) {
          logger.debug({ agent: t.agentName }, 'Channel-down restart staggered -- deferring to avoid simultaneous cold-boot race')
          continue
        }
        // PROGI 6909 K2: a follower whose follow link is broken would be stopped
        // below and then refused by startAgentProcess -- left down for good. Do
        // not stop it; say why once per episode (this sweep repeats).
        const followRefusal = followStartRefusal(t.agentName!)
        if (followRefusal) {
          if (!agentFollowRefusalWarned.has(t.agentName!)) {
            agentFollowRefusalWarned.add(t.agentName!)
            logger.error({ agent: t.agentName, refusal: followRefusal }, 'Agent channel plugin down, but its config follow link is broken -- not restarting (it would not start again)')
          }
          continue
        }
        agentFollowRefusalWarned.delete(t.agentName!)
        logger.warn({ agent: t.agentName, provider: t.provider, failures }, 'Agent channel plugin down -- auto-restarting')
        // Codex review follow-up (2026-09-10): this cascade does its own
        // stop+delay(8s)+start instead of going through restartAgentProcess,
        // so it never claimed the restart-lock slot -- a ~10s window where
        // isRestartInFlight(name) read false while a managed restart was
        // genuinely under way, wide open to the exact race RESTARTRACE901
        // exists to close (reconcile/schedule-runner could win the start race
        // with THEIR default options). Claim it for the whole stop->start span.
        if (!beginRestart(t.agentName!)) {
          logger.info({ agent: t.agentName }, 'Channel-down restart: another managed restart already in flight -- deferring')
          continue
        }
        try {
          try {
            await stopAgentProcess(t.agentName!)
            // Settle before the fresh start. stopAgentProcess already reaps this
            // agent's channel orphans + waits 2s; add more so the shared plugin
            // cache (bun run --cwd <plugin>, .in_use markers) fully releases from
            // the torn-down claude before the new one loads the plugin. A too-short
            // gap is the suspected trigger for the plugin coming up ABSENT on a
            // rapid restart (2026-07-01 rocket/mantis loop). Fleet-wide staggering
            // (CHANNEL_RESTART_STAGGER_MS) means this extra block runs at most once
            // per 90s, so it does not stall the monitor's per-agent sweep.
            // Non-blocking (off the event loop); duration preserved exactly (#481
            // plugin-cache-release wait, added 2026-07-01 -- MUST stay 8s, never 2s).
            await delay(8000)
            lastChannelAgentRestartAt = Date.now()
            // FRESH (no --continue): on CC 2.1.193 a --continue resume does NOT load
            // the --channels plugin MCP server, so the agent comes up with no plugin
            // and no poller (verified: continue -> "Plugin not found" in /mcp; fresh
            // -> plugin loads + poller attaches). Context is dropped, memory persists.
            const started = await startAgentProcess(t.agentName!, { fresh: true })
            if (started.ok) {
              // The fresh session has no memory of what it was doing. If work
              // was in flight, tell it -- once, after the modal/probe traffic
              // settles, and only when there is something concrete to say.
              // Gated on a genuine start: a failed startAgentProcess means
              // there is no fresh session to inject into (Codex review,
              // 2026-09-10).
              scheduleRecoveryBrief(t.agentName!, t.session)
            } else {
              logger.error({ agent: t.agentName, error: started.error }, 'Channel-down restart: fresh start failed -- no session to send a recovery brief to')
            }
            agentLastRestart.set(t.agentName!, Date.now())
            agentDownSince.delete(t.session)
            agentBusyDeferAlerted.delete(t.session)
            // Count this restart as failed until a later sweep sees the plugin
            // alive (which resets the counter). Repeated failures back off the
            // next restart exponentially instead of churning every base-grace.
            // Persisted to disk so a dashboard restart does not reset the counter.
            agentRestartFailures.set(t.agentName!, failures + 1)
            savePersistedAgentFailures(t.agentName!, failures + 1)
          } finally {
            endRestart(t.agentName!)
          }
        } catch (err) {
          logger.error({ err, agent: t.agentName }, 'Failed to auto-restart agent after channel plugin down')
        }
      }
    }

    // Desired-state reconciliation: bring back agents the operator wants
    // running but whose tmux session vanished entirely (shared tmux server
    // killed by a channels-unit restart, or a machine reboot). The per-target
    // loop above only handles sessions that still exist with a dead plugin.
    // Staggered to avoid the simultaneous-start race that kills agents.
    void reconcileDesiredAgents()

    // Periodic detached-channel-claude reap (CB6CF755). Throttled; reuses the
    // respawn-time reaper so orphans accumulating between respawns are cleaned
    // up on a slow cadence too. Fail-safe + pane-guarded inside the reaper.
    if (shouldRunPeriodicReap(lastDetachedReapAt, Date.now(), DETACHED_REAP_INTERVAL_MS)) {
      lastDetachedReapAt = Date.now()
      try {
        const reaped = reapDetachedChannelClaudes({ tmuxPath: TMUX })
        if (reaped.length > 0) {
          logger.warn({ reaped }, 'channel-monitor: periodic reap removed detached channel-claude orphans')
        }
      } catch (err) {
        logger.warn({ err }, 'channel-monitor: periodic detached-claude reap failed')
      }
      if (getMainAgentProvider() === 'telegram') {
        try {
          const killed = reapForeignMainPollers({ provider: 'telegram', mainSession: MAIN_CHANNELS_SESSION, tmuxPath: TMUX })
          if (killed.length > 0) {
            logger.warn({ killed }, 'channel-monitor: periodic reap removed foreign main-token poller(s)')
          }
        } catch (err) {
          logger.warn({ err }, 'channel-monitor: periodic foreign-main poller reap failed')
        }
      }
    }
    } finally {
      checkRunning = false
    }
  }
  setTimeout(() => { void check() }, 30000)
  return setInterval(() => { void check() }, 60000)
}

// Start desired-but-missing agents one at a time (~15s apart). The stagger is
// mandatory: starting several channel agents at once makes them all die in the
// resume-from-summary modal race. A single in-flight burst at a time.
let reconcileBurstInProgress = false
const AGENT_RECONCILE_STAGGER_MS = 15000
function delay(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)) }

// --- Commit 3 v1: fleet memory gate (safe-mode) ---
// Before starting a desired-but-down agent, ask scripts/fleet-memory-gate.sh
// whether the current MemAvailable + running-agent count allow it. The reconcile
// storm (every agent respawning at once after a user-manager re-init) drove the
// 7.4 GiB WSL VM to a 6.9G peak and an OOM poweroff (2026-07-09); this defers
// non-core starts under memory pressure. The gate exits 0 = allow, 10 = block
// (safe-mode band / hard pause / cap); it NEVER kills or restarts anything.
// FAIL-OPEN: any error/timeout allows the start, so a broken gate can never
// freeze the fleet (worst case = pre-Commit-3 behaviour). The kill-switch
// MARVEEN_MEM_GATE_DISABLE=1 is honoured inside the script.
const MEM_GATE_SCRIPT = join(PROJECT_ROOT, 'scripts', 'fleet-memory-gate.sh')
function memGateAllowsStart(agentName: string): boolean {
  try {
    execFileSync('/bin/bash', [MEM_GATE_SCRIPT, '--check', agentName], { timeout: 5000, stdio: 'ignore' })
    return true // exit 0 -> allow
  } catch (err: unknown) {
    const status = (err as { status?: number } | null)?.status
    if (status === 10) {
      logger.warn({ agent: agentName }, 'Memory gate blocked agent start (safe-mode / hard pause / cap) -- deferring')
      return false
    }
    logger.debug({ err, agent: agentName }, 'Memory gate check errored -- failing open (allow)')
    return true
  }
}

async function reconcileDesiredAgents(): Promise<void> {
  if (reconcileBurstInProgress) return
  const desired = getDesiredAgents()
  if (desired.size === 0) return
  const down = [...desired].filter((name) => !isAgentRunning(name))
  if (down.length === 0) return
  reconcileBurstInProgress = true
  try {
    for (const name of down) {
      if (isAgentRunning(name)) continue
      // RESTARTRACE901 (ported from upstream Szotasz/marveen f78bfe63a,
      // 2026-09-10): a managed restart (context guard, auto-restart, model
      // fallback, the dashboard button) is stop+start, and isAgentRunning()
      // reports false for the ~2s the stop spends waiting on tmux. Starting the
      // agent in that window does not heal a crash -- it overtakes the
      // restarter and boots the agent with OUR options instead of theirs
      // (default = --continue, which is exactly what a saturation rescue is
      // trying to drop). See restart-lock.ts.
      if (isRestartInFlight(name)) {
        logger.info({ agent: name }, 'Reconcile: managed restart in flight -- leaving the start to it')
        continue
      }
      if (isWithinRestartGrace(name)) continue
      if (!memGateAllowsStart(name)) continue   // Commit 3 v1: safe-mode / memory gate
      logger.warn({ agent: name }, 'Desired agent not running -- auto-starting (reconcile)')
      try {
        const r = await startAgentProcess(name)
        agentLastRestart.set(name, Date.now())
        if (!r.ok && r.error !== 'Agent is already running') {
          logger.error({ agent: name, error: r.error }, 'Reconcile start failed')
        }
      } catch (err) {
        logger.error({ err, agent: name }, 'Reconcile start threw')
      }
      await delay(AGENT_RECONCILE_STAGGER_MS)
    }
  } finally {
    reconcileBurstInProgress = false
  }
}

// Backward-compatible alias
export const startTelegramPluginMonitor = startChannelPluginMonitor
