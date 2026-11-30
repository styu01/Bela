import { existsSync, readFileSync, mkdirSync, writeFileSync, readdirSync, lstatSync, symlinkSync, rmSync, realpathSync, renameSync, statSync, chmodSync, mkdtempSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { OLLAMA_URL } from '../config.js'
import { makeLazyBinResolver } from '../platform.js'
import { logger } from '../logger.js'
import {
  paneLooksIdle,
  decideSubmitFollowup,
  shouldClearTruncatedPreamble,
  detectsPastePlaceholder,
  detectPaneState,
  parkedInputText,
  parkedInputRowCount,
  parkedClearSequence,
  stripGhostSuggestion,
  stripSessionTitleBanner,
  stripAllAnsi,
  paneShowsContextSaturation,
  idleConsideringDimGhost,
  detectsFirstRunGate,
  detectsModelConsentDialog,
  inputBoxText,
  stuckInputSignature,
  firstRunAcceptKeys,
  detectsResumeDialog,
  resumeDialogKeys,
  resumeDialogNeedsArrow,
  resumeDialogNudgeKeys,
  resumeDialogUnderIdleFooter,
  modelConsentKeys,
  type FirstRunGateKind,
} from '../pane-state.js'
import { beginRestart, endRestart } from './restart-lock.js'
import { protectTrailingSemicolon } from './tmux-keys.js'
import { agentDir, listAgentNames, readAgentModel, readAgentEffort, readAgentClaudeConfigDir, readAgentClaudePlan, readAgentChannelProvider, readAgentAuthMode, readAgentDisplayName, readAgentRemoteConfig, readAgentRemoteHost, readAgentMemoryIsolation, readAgentCustomProvider, followStartRefusal } from './agent-config.js'
import { noteFollowerLaunch } from './follower-launch-note.js'
import { resolveAgentConfigDir } from './claude-plans.js'
import { loadCustomProvider, type CustomProviderDef } from './custom-providers.js'
import { provisionMemoryBoundaryDir } from './memory-boundary.js'
import { renameSharedCredentialsIfSafe } from './claude-credentials-guard.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { withSessionSendLock, tryAcquireSessionSendLane, type SendLockMode } from './session-send-lock.js'
import { markIdentitySetupPending, markIdentitySetupDone } from './identity-setup-state.js'
import {
  buildTmuxInvocation,
  buildSshExec,
  buildRemoteLaunchCommand,
  buildContinueProbeCommand,
  classifyRunState,
  classifyRunStateFromExit,
  localProbeFailureProvesStopped,
  sessionInList,
  ensureControlDir,
  cleanStaleSshSockets,
  type AgentRunState,
} from './ssh-tmux.js'
import { parseTelegramToken } from './telegram.js'
import { recordSentText } from './sent-text-registry.js'
import { getProvider, getProviderType, channelStateDir, readChannelToken, type ChannelProviderType } from '../channel-provider.js'
import { CHANNEL_PROVIDER, MAIN_AGENT_ID, STORE_DIR, PROJECT_ROOT, SUBAGENT_INBOX_TEE } from '../config.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { filterInheritableMcpServers, readInheritableMcpServerNames, logNotInherited } from './mcp-inheritance.js'
import { loadProfileTemplate } from './profiles.js'
import { resolveAgentSecurityProfile } from './agent-team.js'
import { writeAgentSettingsFromProfile, ensureFleetBaseRulesSection, ensureFleetRosterSection, ensureAutonomySection, ensureSkillsPathTrapSection } from './agent-scaffold.js'
import { packageStartRefusal, reportPackageLayersAtStart, prepareFallbackClaudeMd } from './agent-package/install.js'
import { packageApprovalRefusal } from './agent-package/approval.js'
import { OWNER_DRIVE_FOLDER } from '../config.js'
import { schedulePluginUnlockAfterRespawn } from './channel-plugin-unlock.js'
import { getSecret } from './vault.js'
import { resolveOpenRouterModel } from './openrouter-models.js'
import { reapChannelOrphans, reapDetachedChannelClaudes } from './channel-poller-reap.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { notifyChannel } from '../notify.js'
import { escalateToOwner, clearOwnerEscalation } from './owner-escalation.js'

// Lazy so a transient PATH gap at import time (e.g. the 04:00 auto-update
// restart, where the finalizer omits the bin dir from PATH) cannot hard-crash
// the dashboard boot and take the scheduler down with it. Resolution happens on
// first use; see makeLazyBinResolver.
const tmuxBin = makeLazyBinResolver('tmux')
const claudeBin = makeLazyBinResolver('claude')

// Shared async pacing helper. Replaces the blocking synchronous `/bin/sleep`
// (execFileSync) pauses in the tmux-driving injection hot-path so a pacing wait
// no longer parks the libuv event loop (the dashboard-accepts-TCP-but-never-
// services-HTTP-under-load starvation). Never throws.
export function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

import { CHANNEL_PLUGIN_IDS } from './plugin-ids.js'
import { exactTmuxTarget } from '../tmux-target.js'
import { isOpenRouterOneMillionModel } from '../context-guard.js'
export { CHANNEL_PLUGIN_IDS }

// Pure: compute the enabledPlugins map for a sub-agent so that exactly its own
// channel plugin is enabled and every other channel plugin is disabled.
// Non-channel plugins in `existing` are preserved untouched.
//
// `explicitProvider` MUST be the agent's EXPLICIT per-agent channelProvider
// (readAgentChannelProvider), or null when unset -- NOT the resolved provider.
// resolveAgentProvider() defaults an agent with no channelProvider to the global
// CHANNEL_PROVIDER (telegram), and a legacy-token fallback then marks it
// hasChannel -- so EVERY channel-less sub-agent (boni/deeper/iris/zara/samu) is
// launched with --channels plugin:telegram and would keep the dup poller. Keying
// on the EXPLICIT provider means a channel-less agent (null) disables all three;
// only an agent that genuinely declares its channel (e.g. slacker=slack) keeps
// its own plugin.
export function scopeChannelPlugins(
  explicitProvider: string | null,
  existing?: Record<string, boolean>,
): Record<string, boolean> {
  const out: Record<string, boolean> = { ...(existing ?? {}) }
  const ownPlugin = explicitProvider ? CHANNEL_PLUGIN_IDS[explicitProvider as keyof typeof CHANNEL_PLUGIN_IDS] : undefined
  for (const pid of Object.values(CHANNEL_PLUGIN_IDS)) {
    out[pid] = pid === ownPlugin
  }
  return out
}

// Pure: which channel provider a sub-agent should ENABLE the plugin for at spawn.
// The enable decision MUST match the --channels launch gate, which is the
// presence of a REAL own bot token in the agent's own channel .env (hasOwnToken).
// Spawn-time scoping originally keyed enabledPlugins on the EXPLICIT channelProvider
// config field, but that field is null for every sub-agent (none set it) -- so a
// sub-agent with a genuine own token still got its plugin forced off: --channels
// loaded it, yet enabledPlugins:false made Claude Code refuse to register it (no
// MCP entry, no bun poller, no bot.pid -> dead bot after any respawn). Gating on
// the own token keeps the dup-poller intent: a channel-less agent (no own token,
// only the legacy/global-token fallback that still marks hasChannel) returns null,
// so scopeChannelPlugins(null) disables all three and it never fights the main
// agent over the shared getUpdates slot.
export function ownChannelProviderForScope(
  hasOwnToken: boolean,
  resolvedProvider: string | null,
): string | null {
  return hasOwnToken && resolvedProvider ? resolvedProvider : null
}

// The ONE designated exception to stripUnsafeStatusLine below: a fully
// dedicated, isolated usage-tracker session that (by construction, see
// docs/statusline-usage-tracker-dev-spec-20260901.md section 5 and
// docs/usage-tracking-full-operational-analysis-20260901.md section 1.4)
// nothing ever targets for prompt delivery, busy/idle-gated decisions, or
// inter-agent messages -- so the confirmed esc-to-interrupt-suppression
// regression (section 4.1 of the same dev-spec) has no automation watching
// it to misfire on.
//
// Deliberately a hardcoded, code-level allowlist here, NOT a per-agent
// config field (e.g. `allowStatusLine: true` in agent-config.json). A
// config field would let the exact protection this guard exists for be
// silently disabled by an accidental/careless config edit -- no code
// review, no test suite, no diff to catch it. Requiring a source change
// (this line, reviewed and tested like any other) to add a new exemption
// keeps the bar for "which sessions may carry statusLine" as high as the
// bar for everything else this guard protects. A Set (not a single string
// constant) so a second dedicated tracker-style agent, if one is ever
// deliberately added later, is a one-line addition here rather than a
// signature change.
export const STATUSLINE_ALLOWED_AGENTS: ReadonlySet<string> = new Set(['usage-tracker'])

// Pure: should stripUnsafeStatusLine run for this agent name at all? Kept
// separate from the strip operation itself (mirrors shouldAbandon/
// shouldEscalateStuckSession elsewhere in this file: a pure decision,
// directly unit-testable, composed with the mechanical transform at the
// call site) rather than folding the allowlist check into
// stripUnsafeStatusLine's own signature.
export function shouldStripStatusLine(name: string): boolean {
  return !STATUSLINE_ALLOWED_AGENTS.has(name)
}

// Pure: strip a `statusLine` key (and its companion `refreshInterval`, only
// meaningful alongside it) out of a fleet-managed sub-agent's settings
// object before every launch. These sessions are scheduler/router-monitored
// -- pane-state.ts's busy detection depends on the `esc to interrupt`
// footer hint, which Claude Code's statusLine feature suppresses for a
// brief window at the start of every turn (confirmed regression, see
// docs/statusline-usage-tracker-dev-spec-20260901.md section 4.1).
// statusLine is only safe on a fully dedicated, isolated "usage-tracker"
// session nothing else ever targets for prompt delivery or busy/idle-gated
// decisions -- never on a fleet-managed agent. This makes that a technical
// guarantee instead of a convention someone could forget: if `statusLine`
// ever ends up in a sub-agent's settings.json (manual edit, a stray
// copy-paste from the tracker session's own config, a future merge), it
// gets scrubbed before the session that would be put at risk ever starts.
// The main agent's own equivalent guard lives in scripts/channels.sh
// (_ensure_no_statusline) since it launches on a separate path. The ONE
// exception (the designated usage-tracker agent itself) is gated by
// shouldStripStatusLine() at the call site, not here -- this function
// always strips unconditionally when called.
export function stripUnsafeStatusLine(
  settings: Record<string, unknown>,
): { settings: Record<string, unknown>; removed: boolean } {
  if (!('statusLine' in settings)) return { settings, removed: false }
  const out = { ...settings }
  delete out.statusLine
  delete out.refreshInterval
  return { settings: out, removed: true }
}

// Wrap the telegram plugin's bun stdio server in a tee that persists each
// inbound channel notification to <stateDir>/inbox-pending.jsonl, which the
// channel-inbox-drain UserPromptSubmit hook then pulls into the next turn.
// Sub-agents load the plugin as a plain MCP server, so Claude Code drops its
// channel notifications; this tee is what makes SUBAGENT_TELEGRAM_WAKE_ENABLED
// have an inbox to wake on.
export function buildTelegramMcpServerConfig(bunBin: string, pluginDir: string, stateDir: string) {
  const wrapper = join(PROJECT_ROOT, 'scripts', 'channel-inbound-tee.mjs')
  return {
    command: 'node',
    args: [wrapper, bunBin, 'run', '--cwd', pluginDir, '--shell=bun', '--silent', 'start'],
    env: { TELEGRAM_STATE_DIR: stateDir },
  }
}

// The fleet's shared long-lived OAuth token (from `claude setup-token`), stored
// 0600 in store/. Isolated channel sub-agents authenticate via this token in the
// CLAUDE_CODE_OAUTH_TOKEN env var -- NOT via a copied/symlinked .credentials.json.
// See ensureIsolatedChannelConfigDir for why.
export const FLEET_OAUTH_TOKEN_PATH = join(STORE_DIR, '.claude-oauth-token')

/** Where a launch-time secret is parked so the launch COMMAND never carries its value. */
export const LAUNCH_SECRETS_DIR = join(STORE_DIR, '.launch-secrets')

/**
 * A konyvtar es a fajl modja EGY helyen all, mert a kettonek egyutt kell mozognia.
 *
 * ES A `chmodSync` NEM OVATOSSAG: a `mkdirSync` a modot CSAK LETREHOZASKOR allitja be, egy MAR
 * LETEZO konyvtaron nem valtoztat. Ezt a sajat mutansom mutatta meg: a mod 0700 -> 0755 rontasa
 * ZOLD maradt, mert a konyvtar a korabbi futasokbol mar letezett 0700-on. Vagyis egy lazabb modon
 * alljo konyvtar (regebbi verzio, mas umask, kezi beavatkozas) eszrevetlenul tullelne a javitast.
 */
export const LAUNCH_SECRETS_DIR_MODE = 0o700
export const LAUNCH_SECRET_FILE_MODE = 0o600

/**
 * hu: A titkot FAJLBA teszi, es a shell-kifejezest adja vissza, amit a launch-parancsba irunk.
 * Igy a parancs sztringben a HIVAS all, nem az ertek -- a helyettesites az INDITOTT shellben
 * tortenik, tehat a titok nem kerul a `ps`/argv sorba.
 * <br />
 * en: Parks the secret in a file and returns the shell expression to interpolate into the launch
 * command, so the command string carries the CALL and not the value.
 *
 * MIERT: az agens-inditas egy shell-sztring, amit a tmux `new-session -d -s <s> <cmd>` argumentumkent
 * kap. Ami abban a sztringben all, az a folyamatlistaban olvashato, amig a pane wrapper-shellje el.
 * A `$(cat '...')` alakot NEM ez a javitas talalta ki: a flotta OAuth-tokenje mar igy megy
 * (`agent-process.ts` oauthTokenEnv, `agent-worker.ts:510`, es `scripts/channels.sh` -- ott a komment
 * ki is mondja: "evaluated in the launched shell so the secret never lands in the argv/`ps` command
 * string"). A szolgaltatoi kulcsok (BYO, deepseek, minimax, openrouter) voltak az egyetlen kivetelek.
 *
 * A fajl 0600, a konyvtar 0700, es az iras atomi (a tmp-fajl sem all soha 0644-en).
 *
 * AMI EBBOL NEM KOVETKEZIK, ES EZT KI KELL MONDANI: a kitettseg NEM SZUNT MEG, hanem ATKOLTOZOTT.
 * Eddig a folyamatlistaban allt, amit a gep BARMELYIK usere olvashatott; mostantol egy 0600-as
 * fajlban all, tartosan. Ez szigorubb, de nem semmi: PER-AGENS OS-USER NALUNK MEG NINCS, tehat
 * barmelyik flotta-agens, aki shellt tud futtatni, el tudja olvasni egy MASIK agens launch-titkat.
 * Ugyanaz az osztaly, mint a flotta OAuth-token fajlja (`store/.claude-oauth-token`), es ugyanaz
 * zarja: az OS-user izolacio, nem egy ujabb export-alak. Aki ezt a fuggvenyt olvassa, ne vegye
 * megoldottnak azt, ami csak SZIGORUBB lett.
 *
 * ES EGY UJ FUGGOSEG, amit a javitas HOZOTT LETRE (Boni lelete a review-ban): ez a kod mostantol
 * TITKOT IR a repo alatti `store/` konyvtarba. Azt ma a `.gitignore` 17. sora zarja ki (pozitiv
 * kontroll: ugyanazon a soron akad fenn a `store/.dashboard-token` is). Ha az a sor egyszer
 * eltunne, a kovetkezo commit vinne a kulcsot.
 */
/**
 * hu: Egy agens launch-titkait torli a lemezrol (leallitaskor).
 * <br />
 * en: Removes an agent's launch secrets from disk (on stop).
 *
 * MIERT DONTES, ES NEM MULASZTAS (Marveen kikotese a #1478 review-jan): a takaritas hianya azt
 * jelentette volna, hogy egy vaultban ROTALT kulcs REGI erteke a lemezen marad a kovetkezo
 * inditasig, egy leallitott agens titka pedig hataridotlenul. Egy rotacio utan tovabb elo regi
 * kulcs pont az a nyom, amit egy incidensnel keresni fogunk.
 *
 * KET NEVSEMAT KELL TOROLNIE, mert ket hivasi hely van: a provider-kulcs `<agens>.<SECRET_ID>`,
 * a BYO-kulcs `agent-<agens>-api-key`. Egy takaritas, ami csak az egyik elotagra illeszt, a
 * masikat nemán ott hagyja.
 *
 * AMI EZUTAN IS IGAZ: egy OSSZEOMLAS vagy kulso `kill` nem fut ezen az uton, tehat ott a fajl
 * ott marad a kovetkezo inditasig (amikor felulirodik). Rotacio utan a HELYES LEPES az erintett
 * agens UJRAINDITASA: az irja felul a fajlt a friss ertekkel. A torolt agens maradek fajlja
 * kulon kartyan all (LAUNCHSECRETTAKARIT922).
 */
export function clearLaunchSecrets(agentName: string): number {
  if (!existsSync(LAUNCH_SECRETS_DIR)) return 0
  const provider = `${agentName}.`
  const byo = `agent-${agentName}-api-key`
  let torolve = 0
  for (const f of readdirSync(LAUNCH_SECRETS_DIR)) {
    if (f !== byo && !f.startsWith(provider)) continue
    try {
      unlinkSync(join(LAUNCH_SECRETS_DIR, f))
      torolve += 1
    } catch (err) {
      logger.warn({ err, file: f }, 'launch-secret cleanup failed')
    }
  }
  return torolve
}

export function launchSecretRef(secretName: string, value: string): string {
  // A `/` nem eli tul a szurest, tehat utvonal-bejaras nincs. A csupa-pont nev VISZONT elne
  // (`..` -> a szulo konyvtar), ezert azt kulon zarjuk: ez a sajat tesztem lelete volt.
  const szurt = secretName.replace(/[^A-Za-z0-9._-]/g, '_')
  const biztonsagosNev = /^\.+$/.test(szurt) || !szurt ? 'nevtelen' : szurt
  mkdirSync(LAUNCH_SECRETS_DIR, { recursive: true, mode: LAUNCH_SECRETS_DIR_MODE })
  chmodSync(LAUNCH_SECRETS_DIR, LAUNCH_SECRETS_DIR_MODE)
  const utvonal = join(LAUNCH_SECRETS_DIR, biztonsagosNev)
  atomicWriteFileSync(utvonal, value, { mode: LAUNCH_SECRET_FILE_MODE })
  return `"$(cat ${shSingleQuote(utvonal)})"`
}

// True when the fleet OAuth token file exists and is non-empty. Provisioning an
// isolated config dir WITHOUT auth would launch the sub-agent logged-out, so
// isolation is gated on this: no token -> keep the shared ~/.claude (degraded
// dup-poller risk, but never a broken login).
export function hasFleetOauthToken(): boolean {
  try {
    return existsSync(FLEET_OAUTH_TOKEN_PATH) && readFileSync(FLEET_OAUTH_TOKEN_PATH, 'utf-8').trim().length > 0
  } catch {
    return false
  }
}

// H1 silent-degradation hardening (2026-06-30, refined 2026-07-10).
//
// When the fleet OAuth token is absent, channel sub-agents skip isolation and
// fall back to the SHARED ~/.claude (the pre-isolation behaviour, gated in
// startAgentProcess). ONE channel sub-agent on the shared dir is harmless -- it
// owns the single plugin-install slot and poller. The collision the alert
// guards against needs TWO OR MORE agents actually contending for the SAME
// provider's plugin slot at the same time (only one registers its plugin, the
// rest go deaf -- see ensureIsolatedChannelConfigDir).
//
// 2026-07-10 refinement -- the original check over-triggered ("cried wolf"):
//   - It counted CONFIGURED channel sub-agents. An agent that is not running
//     cannot contend for anything: 6 configured / 2 running must not read as
//     a 6-way collision.
//   - It counted across providers. Plugin installs are keyed per plugin id
//     (telegram/slack/teams/... are separate slots in installed_plugins.json),
//     so a running Teams agent never collides with running Telegram agents.
//   - On macOS the collision does not manifest (verified empirically
//     2026-07-10 on the origin host: three concurrent telegram pollers --
//     main + two sub-agents, distinct own tokens, a live `bun server.ts`
//     each, all on the shared ~/.claude while the installed_plugins.json
//     telegram slot pointed at a THIRD agent's projectPath). Channel agents
//     always launch fresh with an explicit --channels plugin:<id> flag, which
//     loads the plugin regardless of the project-scoped install slot; and
//     macOS auth lives in the Keychain, so the Linux credentials-refresh
//     motive for isolation does not apply either. The guard is
//     process.platform-based -- nothing host-specific is baked into this
//     distribution artifact. On Linux/other the alert stays: the shared-config
//     multi-bot eviction remains the documented failure mode there and has
//     not been empirically cleared. If a real macOS collision is ever
//     observed again, drop the darwin early-return.
//
// The decision stays pure (token, same-provider contender count, platform) so
// it is unit-tested without I/O, mirroring shouldSendDeferAlert. Token PRESENT
// -> isolation works -> never alerts, regardless of agent count.
export function shouldAlertSharedConfigCollision(
  hasToken: boolean,
  sameProviderContenderCount: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'darwin') return false
  return !hasToken && sameProviderContenderCount > 1
}

// Pure: the largest number of channel sub-agents contending for a single
// provider's plugin slot. Only RUNNING agents with a channel of their own
// count; agents on different providers occupy different slots and never
// collide with each other.
export function maxSameProviderContenders(
  agents: Array<{ provider: string; running: boolean; hasChannel: boolean }>,
): number {
  const counts = new Map<string, number>()
  for (const a of agents) {
    if (!a.running || !a.hasChannel) continue
    counts.set(a.provider, (counts.get(a.provider) ?? 0) + 1)
  }
  return counts.size ? Math.max(...counts.values()) : 0
}

// Same-provider contender count for the fleet (main agent excluded -- it comes
// up via channels.sh and keeps the shared root by design). Uses the same
// own-token signal as the launch path. `startingName` is the agent being
// spawned right now: its tmux session does not exist yet at alert time, so it
// is treated as running -- otherwise the very launch that completes a real
// collision would never see itself in the count.
export function countSameProviderChannelContenders(startingName: string): number {
  return maxSameProviderContenders(
    listAgentNames()
      .filter((n) => n !== MAIN_AGENT_ID)
      .map((n) => ({
        provider: resolveAgentProvider(n),
        running: n === startingName || agentRunState(n) === 'running',
        hasChannel: agentHasChannel(n),
      })),
  )
}

// One operator alert per degradation episode: spamming on every spawn would
// bury the signal. Cleared the moment the token reappears (isolation restored),
// so a later token-loss re-alerts. Process-local, like defer-alert's dedup set.
let sharedConfigCollisionAlerted = false

export function resetSharedConfigCollisionAlert(): void {
  sharedConfigCollisionAlerted = false
  clearOwnerEscalation('shared-config-collision')
}

// Kanban cf12a93a (2026-09-02): this used to go straight to notifyChannel
// (direct Bot API POST), with a comment claiming an inter-agent relay
// "would itself need a healthy channel agent to deliver". That reasoning
// doesn't actually hold up under inspection: countSameProviderChannelContenders
// explicitly EXCLUDES MAIN_AGENT_ID from the contender count (see its filter
// above) -- BÉLA is never one of the colliding sub-agents, and inter-agent
// message delivery (message-router.ts's tmux-inject path) is independent of
// any channel plugin's health anyway (BÉLA's own channels session receives
// inter-agent notices via the SQLite queue + direct pane injection, not
// through the Telegram/Slack bot plugin). Flagging this explicitly since it
// silently overrides a previously-documented design decision -- if there
// was a different, still-valid reason for going direct here that this
// change missed, it should surface in review rather than be silently lost.
// No-op unless the token is absent AND >1 RUNNING same-provider channel
// sub-agent would share ~/.claude (and never on macOS -- see
// shouldAlertSharedConfigCollision).
function maybeAlertSharedConfigCollision(name: string): void {
  const count = countSameProviderChannelContenders(name)
  if (!shouldAlertSharedConfigCollision(false, count) || sharedConfigCollisionAlerted) return
  sharedConfigCollisionAlerted = true
  logger.error(
    { name, sameProviderContenders: count },
    'isolated-config: fleet OAuth token missing with multiple RUNNING same-provider channel sub-agents -- shared ~/.claude plugin-slot collision, bots may go deaf',
  )
  escalateToOwner({
    key: 'shared-config-collision',
    belaText: `[shared-config-collision] Flotta-figyelmeztetes: hianyzik a fleet OAuth token (store/.claude-oauth-token), es ${count} AZONOS csatorna-providerü sub-agent fut egyszerre -- plugin-slot utkozes veszelye. Ha tudsz, futtasd a \`claude setup-token\`-t es mentsd store/.claude-oauth-token-be, kulonben Istvan direkt Telegram-ertesitest kap ha ez tovabb tart.`,
    ownerText: `⚠️ Flotta-figyelmeztetes: hianyzik a fleet OAuth token (store/.claude-oauth-token), es ${count} AZONOS csatorna-providerü sub-agent fut egyszerre. Izolacio nelkul mind a kozos ~/.claude-ot hasznalja, igy a plugin-slot utkozhet es bot nemulhat el. BÉLA mar ertesitve volt errol. Javitas: futtasd a \`claude setup-token\`-t, mentsd a store/.claude-oauth-token fajlba, majd inditsd ujra az agenseket.`,
  })
}

// Per-agent isolated CLAUDE_CONFIG_DIR provisioning (2026-06-26 fleet outage).
//
// Claude Code records a plugin's PROJECT-scoped install in a single shared file
// -- ~/.claude/plugins/installed_plugins.json -- keyed by ONE projectPath per
// plugin id. Every sub-agent ran out of the SAME ~/.claude, so each agent launch
// (claude --channels plugin:telegram@...) rewrote that single slot to its OWN
// project, evicting whichever agent registered before it. Net effect: only ONE
// agent's channel plugin could be registered (one bun getUpdates poller / one
// bot.pid) fleet-wide; every other agent saw "No MCP servers configured", spawned
// no poller, and went deaf. Sequentialising restarts did NOT help (the slot is
// shared state, not a startup race); the only structural fix is to stop the
// agents sharing one plugin-install file.
//
// This gives each channel sub-agent its own CLAUDE_CONFIG_DIR: symlink every
// top-level ~/.claude entry so project transcripts and plugin marketplaces stay
// shared, EXCEPT settings.json and plugins/ which become per-agent (so each
// agent's project-scoped install lives in its own installed_plugins.json and can
// never evict another's).
//
// AUTH (2026-06-28, addressing Szotasz's #459 review): we DELIBERATELY do NOT
// symlink or copy .credentials.json. On Linux/Windows Claude Code refreshes the
// OAuth token atomically (temp file + rename), which would replace a symlink with
// a standalone file -- the isolated agent's token then diverges from the shared
// one, and because OAuth refresh tokens are single-use, concurrent refreshes from
// multiple isolated dirs race and break the shared login (confirmed: claude-code
// issues #27933, #24317, #43392). Instead the launcher passes a long-lived
// CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`, ~1y, no refresh) via env.
// With that env var present Claude Code authenticates from it and writes NO
// .credentials.json into the config dir -- so there is nothing to diverge and no
// refresh race. .credentials.json is therefore in the skip set below.
//
// Idempotent and best-effort: returns the dir on success, or null so the caller
// falls back to the shared ~/.claude (degraded, but never a launch failure).
const ISOLATED_CONFIG_SKIP = new Set(['settings.json', 'plugins', '.credentials.json'])

export function ensureIsolatedChannelConfigDir(
  name: string,
  // null = channel-less agent: provision the isolated dir with EVERY channel
  // plugin disabled (scopeChannelPlugins(null)) instead of enabling one.
  providerType: ChannelProviderType | null,
): string | null {
  return provisionIsolatedConfigDir(join(agentDir(name), '.claude-config'), agentDir(name), providerType, name)
}

// The main channels agent (started by scripts/channels.sh, cwd = PROJECT_ROOT)
// normally keeps the shared ~/.claude by design. That means it authenticates
// from whatever on-process credential refreshes that shared root -- the
// ROTATING macOS Keychain OAuth session, or (Linux) the shared
// ~/.claude/.credentials.json, which self-refreshes on its own ~8h cycle --
// either way, a periodic-401 risk: the refresh can hit a transient error and
// never retry, and Claude Code prefers an on-disk .credentials.json over an
// otherwise-valid CLAUDE_CODE_OAUTH_TOKEN env var (claude-credentials-guard.ts),
// so a stale file wins even with a live token sitting right next to it
// (confirmed root cause of the 2026-07-23 marveen-channels silent outage,
// PLAN.md GAP 1). The isolated sub-agents, which authenticate from the
// long-lived fleet setup-token via an isolated CLAUDE_CONFIG_DIR carrying no
// .credentials.json at all, never hit this. This gives the main agent the SAME
// isolated CLAUDE_CONFIG_DIR as the sub-agents so it too authenticates from
// CLAUDE_CODE_OAUTH_TOKEN and never touches a rotating on-disk credential.
//
// Deliberately narrow and OPT-IN (default OFF), so nothing changes for existing
// installs unless the operator turns it on:
//   - any platform -- the provisioning itself (provisionIsolatedConfigDir) is
//     100% filesystem-based and already proven identical on every platform via
//     the sub-agent path; there is no macOS-specific step here. This does NOT
//     touch shouldAlertSharedConfigCollision's darwin early-return (a different,
//     genuinely macOS-specific failure mode: plugin-slot collision).
//   - gated on the MAIN_AGENT_ISOLATED_CONFIG setting via the settings-store, so
//     BOTH the dashboard toggle (config-overrides.json) AND a hand-set .env key
//     take effect (resolution: override > .env > default '0'). channels.sh no
//     longer parses the flag itself -- it always calls the helper and this
//     function is the single gate.
//   - gated on the fleet OAuth token (no token -> no isolation, since the
//     isolated dir carries no .credentials.json -- identical gate to the
//     sub-agent path in startAgentProcess);
//   - returns null (caller keeps the shared root) whenever not applicable.
export function ensureMainAgentIsolatedConfigDir(
  provider?: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  let enabled = false
  try { enabled = String(getEffectiveSettingValue('MAIN_AGENT_ISOLATED_CONFIG')) === '1' } catch { enabled = false }
  if (!enabled) return null
  if (!hasFleetOauthToken()) return null
  return provisionIsolatedConfigDir(
    join(PROJECT_ROOT, '.channels-config'),
    PROJECT_ROOT,
    getProviderType(provider),
    MAIN_AGENT_ID,
  )
}

// An EXPLICIT config dir for the main channels agent (MAIN_AGENT_CONFIG_DIR),
// for the operator who already keeps a separate Claude login for the main bot --
// e.g. a personal subscription for the bot and a different one for the fleet.
// The isolated-config path above cannot serve that case: it provisions a dir with
// NO .credentials.json and authenticates from the fleet setup-token, so the main
// agent necessarily shares the fleet's identity, and it is a hard no-op without
// that token. Pointing CLAUDE_CONFIG_DIR at an existing, separately logged-in dir
// is the only way to keep the two identities apart.
//
// Fails closed: unset -> null (shared ~/.claude, unchanged default); set but
// missing on disk -> null + a warn, because silently falling back to the shared
// root with the WRONG identity is how a bot ends up authenticated as the fleet.
// Takes precedence over MAIN_AGENT_ISOLATED_CONFIG: an explicit dir is a
// deliberate choice, and the two cannot both own CLAUDE_CONFIG_DIR.
export function resolveMainAgentConfigDir(): string | null {
  let raw = ''
  try { raw = String(getEffectiveSettingValue('MAIN_AGENT_CONFIG_DIR') ?? '').trim() } catch { return null }
  if (!raw) return null
  const dir = raw.startsWith('~') ? join(homedir(), raw.slice(1)) : raw
  if (!existsSync(dir)) {
    logger.warn({ dir }, 'main-agent config dir: MAIN_AGENT_CONFIG_DIR does not exist, keeping the shared ~/.claude')
    return null
  }
  return dir
}

// Shared provisioning core for BOTH the sub-agents (ensureIsolatedChannelConfigDir)
// and the main agent (ensureMainAgentIsolatedConfigDir) -- one code path so the
// two can never diverge. `cfg` is the isolated CLAUDE_CONFIG_DIR to create; `cwd`
// is the agent's project dir stamped into its own installed_plugins.json; `name`
// is used for logs only.
// Write JSON through a temp file + rename, so a Claude Code process reading
// the file concurrently sees either the old content or the new one, never a
// half-written one. The temp name carries the pid so two provisions racing on
// the same dir cannot truncate each other's staging file.
//
// The mode is carried over deliberately. A plain writeFileSync writes THROUGH
// the existing inode and keeps its permissions; tmp + rename replaces the file
// with a NEW inode, which would silently take the umask default and relax an
// 0600 config to 0644. That matters here: some isolated .claude.json files are
// 0600, and their mcpServers entries carry env blocks with credentials -- and
// this reconcile is exactly the path that starts rewriting the file regularly.
// Fall back to 0600 (not the umask) when the target does not exist yet, since
// the content class is the same either way.
function writeJsonAtomic(path: string, value: unknown): void {
  let mode = 0o600
  try { mode = statSync(path).mode & 0o777 } catch { /* new file -> owner-only */ }
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode })
  renameSync(tmp, path)
}

// CORTEXMCP904 (2026-09-08): the names of MCP servers the agent's OWN project
// (its cwd's .mcp.json, "project" scope) already defines. Claude Code
// resolves `local` scope (.claude.json, what this file writes) BEFORE
// `project` scope (.mcp.json) -- so a shared-config entry that happens to
// share a name with the agent's own project-scoped server would silently
// SHADOW it once copied into the isolated .claude.json, credentials and all.
// Reads the file fresh each call rather than caching: .mcp.json can change
// between provisioning runs, and this only runs at spawn/reconcile time, not
// on any hot path.
function projectScopedServerNames(cwd: string): Set<string> {
  try {
    const mcpJsonPath = join(cwd, '.mcp.json')
    if (!existsSync(mcpJsonPath)) return new Set()
    const parsed = JSON.parse(readFileSync(mcpJsonPath, 'utf-8')) as Record<string, unknown>
    if (!isPlainObject(parsed.mcpServers)) return new Set()
    return new Set(Object.keys(parsed.mcpServers))
  } catch {
    return new Set() // missing/unparseable .mcp.json must not block the normal gap-fill
  }
}

// Drop any shared-config-sourced mcpServers key from a FRESH .claude.json
// seed that collides with the agent's own project-scoped .mcp.json entry of
// the same name -- see projectScopedServerNames above. Called once, right
// after the first-provision seed copy, before it is ever written to disk.
function stripProjectScopedCollisions(seed: Record<string, unknown>, cwd: string, name: string): void {
  if (!isPlainObject(seed.mcpServers)) return
  const projectScoped = projectScopedServerNames(cwd)
  if (projectScoped.size === 0) return
  const dropped: string[] = []
  for (const key of Object.keys(seed.mcpServers)) {
    if (projectScoped.has(key)) {
      delete seed.mcpServers[key]
      dropped.push(key)
    }
  }
  if (dropped.length > 0) {
    logger.info({ name, dropped }, 'isolated-config: skipped seeding MCP server(s) already defined in this agent\'s own .mcp.json (would have shadowed project scope)')
  }
}

// Fill mcpServers gaps in an ALREADY provisioned isolated .claude.json from the
// shared ~/.claude.json.
//
// Why this exists (issue #834): the isolated .claude.json is seeded from a full
// copy of the shared one ONLY on first provision. Every later spawn just makes
// sure hasCompletedOnboarding stays set, so the server list is frozen at its
// first-seed snapshot -- an MCP server added to ~/.claude.json afterwards
// reaches brand-new agents but never an existing one, silently: the agent just
// lacks the tool, with no error anywhere. Rolling one out to a running fleet
// then needs a manual per-agent backfill, and that only fixes the current set.
//
// ADDITIVE ONLY, deliberately. This is a gap-fill, not a two-way sync:
//   - a server missing from the isolated file is copied in,
//   - an entry that already exists is NEVER overwritten -- Claude Code owns its
//     evolved state, and a per-agent scoping decision must survive,
//   - a server removed from the shared config is left in place,
//   - a non-object mcpServers on either side means we do not touch it at all,
//     because we cannot merge what we do not understand.
//   - a shared entry whose name collides with the agent's OWN project-scoped
//     .mcp.json entry (CORTEXMCP904) is skipped, not copied -- copying it
//     would shadow the project-scoped definition at Claude Code's `local`
//     scope, which resolves before `project` scope.
// Returns true if the caller should persist `cur`.
function reconcileMcpServers(
  cur: Record<string, unknown>,
  sharedDot: string,
  name: string,
  cwd: string,
): boolean {
  // An existing but non-object mcpServers is not ours to repair.
  if ('mcpServers' in cur && !isPlainObject(cur.mcpServers)) {
    logger.warn({ name }, 'isolated-config: mcpServers is not an object, skipping reconcile')
    return false
  }
  const own = isPlainObject(cur.mcpServers) ? cur.mcpServers : {}
  const projectScoped = projectScopedServerNames(cwd)
  // Sub-agents may only acquire NEW shared MCP definitions that the owner put
  // on the explicit allow-list. This remains additive: an existing isolated
  // config is never stripped, so narrowing the list cannot alter a deployed
  // agent. The main agent deliberately mirrors the operator's shared config.
  const allowed = name === MAIN_AGENT_ID ? null : readInheritableMcpServerNames()
  let changed = false

  // MIGRATION (2026-09-08 Codex review round 2): this removal-pass runs
  // BEFORE the shared-config read on purpose, and does NOT bail out early if
  // the shared file is missing/corrupt. Removing an existing shadow only
  // needs `cur` (this agent's own isolated config) and its OWN project-scoped
  // .mcp.json -- it never needed the shared config at all. The original
  // ordering had this AFTER an `if (!existsSync(sharedDot)) return false` /
  // parse-failure early-out, which meant an agent stayed shadowed forever if
  // it happened to run reconcile while ~/.claude.json was transiently
  // missing or corrupt -- exactly the moment a fix like this is most likely
  // to be needed. A run of THIS function before the shadow-guard existed (or
  // one where .mcp.json was created/edited AFTER the collision was already
  // copied in) can have left an already-shadowing entry sitting in `own`.
  // Project scope is the intended source of truth for a name it defines, so
  // remove the stale local-scope copy and let Claude Code fall through to
  // project scope, exactly as it would have if the copy had never happened.
  const removedShadow: string[] = []
  for (const key of Object.keys(own)) {
    if (projectScoped.has(key)) {
      delete own[key]
      removedShadow.push(key)
      changed = true
    }
  }
  if (removedShadow.length > 0) {
    logger.info({ name, removedShadow }, 'isolated-config: removed EXISTING MCP server(s) that shadow this agent\'s own .mcp.json (migration -- these were copied in before the shadow-guard existed)')
  }

  // Gap-fill from the shared config -- THIS part genuinely needs it, so only
  // this half is skipped (not the whole function) when it's unavailable.
  let shared: Record<string, unknown> | null = null
  if (existsSync(sharedDot)) {
    try { shared = JSON.parse(readFileSync(sharedDot, 'utf-8')) as Record<string, unknown> }
    catch { shared = null } // unparseable shared config -> just skip the gap-fill half
  }
  if (shared && isPlainObject(shared.mcpServers)) {
    const added: string[] = []
    const skippedShadow: string[] = []
    const notInherited: string[] = []
    for (const [key, def] of Object.entries(shared.mcpServers)) {
      if (key in own) continue
      if (allowed && !allowed.has(key)) {
        notInherited.push(key)
        continue
      }
      if (projectScoped.has(key)) {
        skippedShadow.push(key)
        continue
      }
      own[key] = def
      added.push(key)
      changed = true
    }
    if (skippedShadow.length > 0) {
      logger.info({ name, skippedShadow }, 'isolated-config: skipped MCP server(s) already defined in this agent\'s own .mcp.json (would have shadowed project scope)')
    }
    logNotInherited(name, 'gap-fill', notInherited)
    if (added.length > 0) {
      logger.info({ name, added }, 'isolated-config: added missing MCP servers from the shared config')
    }
  }

  if (!changed) return false
  cur.mcpServers = own
  return true
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function provisionIsolatedConfigDir(
  cfg: string,
  cwd: string,
  providerType: ChannelProviderType | null,
  name: string,
): string | null {
  try {
    const realClaude = join(homedir(), '.claude')
    if (!existsSync(realClaude)) return null
    mkdirSync(cfg, { recursive: true })

    // 1. Symlink every top-level ~/.claude entry except the ones we own or that
    //    must stay out of the isolated dir (.credentials.json -- see header). A
    //    stale non-symlink (e.g. a prior copy, or a .credentials.json left by an
    //    earlier build) is removed so it can never shadow the env-var auth.
    for (const entry of readdirSync(realClaude)) {
      if (ISOLATED_CONFIG_SKIP.has(entry)) {
        // Defensively drop a real .credentials.json that an older build may have
        // symlinked/copied here, so the env-var token is the only auth source.
        const stale = join(cfg, entry)
        if (entry === '.credentials.json') {
          try { rmSync(stale, { force: true }) } catch { /* absent */ }
        }
        continue
      }
      const link = join(cfg, entry)
      let needsLink = true
      try {
        if (lstatSync(link).isSymbolicLink()) needsLink = false
        else rmSync(link, { recursive: true, force: true })
      } catch { /* absent -> create */ }
      if (needsLink) {
        try { symlinkSync(join(realClaude, entry), link) }
        catch (err) { logger.warn({ err, entry, name }, 'isolated-config: symlink failed') }
      }
    }

    // 2. Own settings.json: copy the shared one (keeps hooks etc.) but force
    //    enabledPlugins to this agent's own provider only (all other channel
    //    plugins false), matching the spawn-time scope decision.
    const sharedSettings = join(realClaude, 'settings.json')
    let settings: Record<string, unknown> = {}
    if (existsSync(sharedSettings)) {
      try { settings = JSON.parse(readFileSync(sharedSettings, 'utf-8')) as Record<string, unknown> }
      catch { settings = {} }
    }
    const scopedPlugins = scopeChannelPlugins(
      providerType,
      settings.enabledPlugins as Record<string, boolean> | undefined,
    )
    settings.enabledPlugins = scopedPlugins
    // Keys the isolated file already carries that the shared file never
    // mentions must SURVIVE this rewrite. The rewrite runs on every main-agent
    // start, so a straight copy silently drops agent-only configuration. That
    // is how `statusLine` went missing three times (2026-07-28, 07-30, 08-03):
    // it is configured for the main agent alone, the shared file never names
    // it, and the symptom is invisible -- the agent starts fine, it just stops
    // reporting context usage, so nothing alerts.
    //
    // Shared wins on conflict: for every key the shared file DOES define it
    // stays the source of truth (that is the point of the copy). Target-only
    // keys are purely additive, so this cannot resurrect a key the shared file
    // deliberately changed.
    //
    // Scope: this is the shared provisioning core, so the change applies to
    // EVERY isolated config dir -- the main agent's and each sub-agent's alike
    // (ensureIsolatedChannelConfigDir and ensureMainAgentIsolatedConfigDir both
    // land here). There is no pre-existing merge anywhere to be consistent
    // with: before this commit every one of them was a pure copy.
    //
    // enabledPlugins is explicitly never inherited -- it is decided by the
    // scope call above and must not survive from the dir's own older copy.
    const ownSettingsPath = join(cfg, 'settings.json')
    if (existsSync(ownSettingsPath)) {
      try {
        const own = JSON.parse(readFileSync(ownSettingsPath, 'utf-8')) as unknown
        // A JSON array or `null` parses fine but is not a settings object;
        // spreading one would invent numeric keys instead of failing.
        if (isPlainObject(own)) {
          const inherited: string[] = []
          for (const [key, value] of Object.entries(own)) {
            if (key !== 'enabledPlugins' && !(key in settings)) {
              settings[key] = value
              inherited.push(key)
            }
          }
          // Additive merges must not be silent: the whole point of this block
          // is that a key nobody can see is a key nobody can debug. Key NAMES
          // only -- a settings.json may hold secrets, so values never land in
          // the log.
          if (inherited.length) {
            logger.info({ name, path: ownSettingsPath, keys: inherited }, 'isolated-config: kept target-only settings keys')
          }
        }
      } catch (err) {
        // Deliberately loud: rewriting an unparseable own-settings file from
        // the shared one is exactly the silent-loss shape this block fixes.
        logger.warn({ err, name, path: ownSettingsPath }, 'isolated-config: unparseable own settings.json, rewriting from shared')
      }
    }
    // Atomic: the file's CONTENT now depends on reading its own previous
    // content back. A torn write would fail the parse on the next start, the
    // code would fall back to the shared file, and that is precisely the
    // key-loss this commit fixes.
    writeJsonAtomic(ownSettingsPath, settings)

    // 3. Own plugins/ dir: symlink the heavy shared parts, own the install state.
    const pluginsDir = join(cfg, 'plugins')
    mkdirSync(pluginsDir, { recursive: true })
    const sharedPlugins = join(realClaude, 'plugins')
    for (const sub of ['cache', 'marketplaces', 'data']) {
      const link = join(pluginsDir, sub)
      const target = join(sharedPlugins, sub)
      if (!existsSync(target)) continue
      let needsLink = true
      try {
        if (lstatSync(link).isSymbolicLink()) needsLink = false
        else rmSync(link, { recursive: true, force: true })
      } catch { /* absent -> create */ }
      if (needsLink) {
        try { symlinkSync(target, link) }
        catch (err) { logger.warn({ err, sub, name }, 'isolated-config: plugin symlink failed') }
      }
    }
    const sharedKnown = join(sharedPlugins, 'known_marketplaces.json')
    if (existsSync(sharedKnown)) {
      writeFileSync(join(pluginsDir, 'known_marketplaces.json'), readFileSync(sharedKnown, 'utf-8'))
    }
    // Seed installed_plugins.json with every project-scoped install re-pointed at
    // THIS agent's cwd, so the channel plugin is registered for this project from
    // first launch (Claude Code keeps maintaining it thereafter).
    const sharedInstalled = join(sharedPlugins, 'installed_plugins.json')
    if (existsSync(sharedInstalled)) {
      try {
        const inst = JSON.parse(readFileSync(sharedInstalled, 'utf-8')) as {
          plugins?: Record<string, Array<{ scope?: string; projectPath?: string }>>
        }
        for (const entries of Object.values(inst.plugins ?? {})) {
          for (const e of entries) {
            if (e.scope === 'project') e.projectPath = cwd
          }
        }
        writeFileSync(join(pluginsDir, 'installed_plugins.json'), JSON.stringify(inst, null, 2) + '\n')
      } catch (err) {
        logger.warn({ err, name }, 'isolated-config: failed to seed installed_plugins.json')
      }
    }

    // 4. Seed onboarding/consent state so the FIRST interactive launch of this
    //    fresh CLAUDE_CONFIG_DIR does not drop into Claude Code's first-run
    //    dialogs. A brand-new config dir triggers a CHAIN of interactive prompts
    //    -- "Select login method" (gated on hasCompletedOnboarding) and the
    //    per-project "allow external imports" trust dialog (gated on
    //    projects[cwd].hasTrustDialogAccepted) -- each of which blocks the
    //    channels TUI before it ever authenticates from CLAUDE_CODE_OAUTH_TOKEN
    //    (the env token works headlessly but the interactive pickers bypass it).
    //    Rather than enumerate every flag (the set grows across Claude Code
    //    versions; confirmed on 2.1.195, 2026-06-29 fleet rollout), seed the
    //    isolated .claude.json from a COPY of the already-consented shared
    //    ~/.claude.json on first provision, so every consent flag is inherited.
    //    Only seed when absent -- once Claude Code owns the file we leave its
    //    evolved state alone, just guaranteeing hasCompletedOnboarding stays set.
    try {
      const dotClaude = join(cfg, '.claude.json')
      const sharedDot = join(homedir(), '.claude.json')
      if (!existsSync(dotClaude)) {
        let seed: Record<string, unknown> = { hasCompletedOnboarding: true }
        if (existsSync(sharedDot)) {
          try { seed = JSON.parse(readFileSync(sharedDot, 'utf-8')) as Record<string, unknown> } catch { /* keep minimal */ }
        }
        seed.hasCompletedOnboarding = true
        // The shared file is copied for consent state, not as a connector
        // grant. New sub-agents retain only explicitly allow-listed servers;
        // the main agent remains the operator-config mirror.
        if (name !== MAIN_AGENT_ID && isPlainObject(seed.mcpServers)) {
          const { kept, dropped } = filterInheritableMcpServers(
            seed.mcpServers,
            readInheritableMcpServerNames(),
          )
          seed.mcpServers = kept
          logNotInherited(name, 'seed', dropped)
        }
        stripProjectScopedCollisions(seed, cwd, name)
        writeJsonAtomic(dotClaude, seed)
      } else {
        try {
          const cur = JSON.parse(readFileSync(dotClaude, 'utf-8')) as Record<string, unknown>
          let dirty = false
          if (cur.hasCompletedOnboarding !== true) {
            cur.hasCompletedOnboarding = true
            dirty = true
          }
          if (reconcileMcpServers(cur, sharedDot, name, cwd)) dirty = true
          if (dirty) writeJsonAtomic(dotClaude, cur)
        } catch { /* unparseable -> leave for Claude Code to recreate */ }
      }
    } catch (err) {
      logger.warn({ err, name }, 'isolated-config: failed to seed onboarding state')
    }

    return cfg
  } catch (err) {
    logger.warn({ err, name }, 'isolated-config: provisioning failed, falling back to shared ~/.claude')
    return null
  }
}

// Guarantee hasCompletedOnboarding in the SHARED ~/.claude.json.
//
// 2026-07-15 bootcamp field incident (root-caused live on the reference VPS):
// the key vanished from ~/.claude.json within ~1h of install despite
// install-linux.sh seeding it, so EVERY fresh (re)spawn of an agent on the
// shared config root parked on Claude Code's first-run "Select login method"
// picker -- looking exactly like a mass /login ejection -- while the on-disk
// credential was valid the whole time (the picker is gated ONLY on this flag;
// even a valid CLAUDE_CODE_OAUTH_TOKEN env does not bypass it, see the
// provisionIsolatedConfigDir comment above). Isolated config dirs already get
// this guarantee at provision time; this closes the same gap for the shared
// root. Called before every main-session respawn and sub-agent launch.
//
// The write is ATOMIC (tmp + rename): a non-atomic rewrite racing a live
// Claude Code process is the leading suspect for how the key got clobbered in
// the first place. An unparseable file is left alone -- Claude Code owns its
// recovery, and overwriting would destroy MCP/project state.
export function ensureSharedClaudeOnboarded(dotClaudePath: string = join(homedir(), '.claude.json')): boolean {
  try {
    if (!existsSync(dotClaudePath)) {
      atomicWriteFileSync(dotClaudePath, JSON.stringify({ hasCompletedOnboarding: true }, null, 2) + '\n', { mode: 0o600 })
      logger.info({ dotClaudePath }, 'shared-config: created ~/.claude.json with hasCompletedOnboarding')
      return true
    }
    const cur = JSON.parse(readFileSync(dotClaudePath, 'utf-8')) as Record<string, unknown>
    if (cur.hasCompletedOnboarding === true) return false
    cur.hasCompletedOnboarding = true
    atomicWriteFileSync(dotClaudePath, JSON.stringify(cur, null, 2) + '\n', { mode: 0o600 })
    logger.warn({ dotClaudePath }, 'shared-config: re-seeded missing hasCompletedOnboarding (prevents the first-run "Select login method" picker)')
    return true
  } catch (err) {
    logger.warn({ err, dotClaudePath }, 'shared-config: could not guarantee hasCompletedOnboarding (unparseable or unwritable ~/.claude.json)')
    return false
  }
}

// Pre-accept the PER-PROJECT first-run consent for an agent's working dir in
// the config root the session will boot from. Claude Code keys the "Do you
// trust the files in this folder?" dialog on projects[<cwd>].hasTrustDialogAccepted
// in <config root>/.claude.json -- a GLOBAL hasCompletedOnboarding does not
// cover it. The main session gets this via the channels.sh startup guard and
// the generation workers stamp it themselves (agent-worker.ts), but a normal
// sub-agent launch never did: on the ORIGIN fleet every agents/<name> dir was
// trusted interactively long ago, so the gap only bites on a FRESH install,
// where every newly created agent parks on the trust dialog forever and its
// scheduled tasks pile up as pending retries (Oligo2000 VPS, 2026-07-22).
//
// Stamps both the given dir and its realpath (macOS /var vs /private/var,
// symlinked homes) since Claude Code keys trust by the resolved path. Write is
// atomic and only performed on actual change, so a live Claude Code process
// racing us never sees a torn file and an already-stamped launch is a no-op.
export function stampProjectTrustForDir(dotClaudePath: string, projectDir: string): boolean {
  try {
    let data: Record<string, unknown> = {}
    if (existsSync(dotClaudePath)) {
      data = JSON.parse(readFileSync(dotClaudePath, 'utf-8')) as Record<string, unknown>
    }
    const dirs = new Set<string>([projectDir])
    try { dirs.add(realpathSync(projectDir)) } catch { /* dir may not resolve yet */ }
    const projects: Record<string, unknown> =
      (data.projects && typeof data.projects === 'object' && !Array.isArray(data.projects))
        ? data.projects as Record<string, unknown>
        : {}
    let changed = false
    if (data.hasCompletedOnboarding !== true) {
      data.hasCompletedOnboarding = true
      changed = true
    }
    for (const dir of dirs) {
      const base = (projects[dir] && typeof projects[dir] === 'object')
        ? projects[dir] as Record<string, unknown>
        : {}
      if (base.hasTrustDialogAccepted === true && base.hasCompletedProjectOnboarding === true) continue
      projects[dir] = {
        ...base,
        hasTrustDialogAccepted: true,
        hasCompletedProjectOnboarding: true,
        projectOnboardingSeenCount: Math.max(1, Number(base.projectOnboardingSeenCount) || 0),
      }
      changed = true
    }
    if (!changed) return false
    data.projects = projects
    atomicWriteFileSync(dotClaudePath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
    logger.info({ dotClaudePath, projectDir }, 'project-trust: stamped folder-trust consent for agent dir')
    return true
  } catch (err) {
    // Unparseable/unwritable file: leave it to Claude Code (same policy as
    // ensureSharedClaudeOnboarded). The scheduler's first-run gate + the
    // channel-monitor's dialog answering remain the runtime backstop.
    logger.warn({ err, dotClaudePath, projectDir }, 'project-trust: could not stamp trust flags (agent may park on the folder-trust dialog)')
    return false
  }
}

// Pre-approve a custom ANTHROPIC_API_KEY in a config root's .claude.json so
// Claude Code's "Detected a custom API key" TUI prompt never renders in
// --channels (non-interactive) mode.
//
// Root cause: when a custom provider uses authHeader=x-api-key, agent-process
// exports ANTHROPIC_API_KEY. The Claude Code TUI treats ANTHROPIC_API_KEY as
// an approval-required key (it shows "Detected a custom API key in your
// environment / Do you want to use this API key?"). In --channels mode this
// dialog cannot be answered interactively, so the agent parks on "Not logged
// in". The ANTHROPIC_AUTH_TOKEN (Bearer) path has no such gate.
//
// Fix: mirror the CLI's own approval storage. The CLI stores the key as
//   customApiKeyResponses.approved: [key.trim().slice(-20)]
// (empirically verified from the 2.1.222 binary: `function Jne(e){return
//  e.trim().slice(-20)}`). Pre-seeding this entry before spawn makes the CLI
// treat the key as already approved. Idempotent; atomic 0600 write.
export function stampCustomApiKeyApproval(dotClaudePath: string, apiKey: string): boolean {
  const suffix = apiKey.trim().slice(-20)
  if (!suffix) return false
  try {
    let data: Record<string, unknown> = {}
    if (existsSync(dotClaudePath)) {
      try { data = JSON.parse(readFileSync(dotClaudePath, 'utf-8')) as Record<string, unknown> }
      catch { /* unreadable / empty -- start fresh */ }
    }
    const existing = (data.customApiKeyResponses && typeof data.customApiKeyResponses === 'object' && !Array.isArray(data.customApiKeyResponses))
      ? data.customApiKeyResponses as Record<string, unknown>
      : {}
    const approved = Array.isArray(existing.approved) ? existing.approved as string[] : []
    if (approved.includes(suffix)) return false
    data.customApiKeyResponses = { ...existing, approved: [...approved, suffix] }
    atomicWriteFileSync(dotClaudePath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
    logger.info({ dotClaudePath }, 'custom-api-key: pre-stamped customApiKeyResponses.approved (prevents interactive approval prompt in --channels TUI)')
    return true
  } catch (err) {
    logger.warn({ err, dotClaudePath }, 'custom-api-key: could not stamp approval (agent may park on API key prompt if running non-interactively)')
    return false
  }
}

// Build the shell env-export prefix for an agent's custom provider, ready to
// prepend to a tmux launch command. Returns null when the agent has no custom
// provider configured. Throws when the provider definition is missing or the
// vault key is absent (mirrors the abort logic in startAgentProcess).
//
// The returned envPrefix ends with "&&" so it can be concatenated directly
// before "cd <dir> && claude ...". The customApiKeyForApproval field carries
// the raw key when authHeader=x-api-key, so the caller can pre-stamp
// .claude.json via stampCustomApiKeyApproval (prevents the interactive
// "Detected a custom API key" modal in non-channels TUI sessions).
export interface CustomProviderLaunchEnv {
  envPrefix: string
  customApiKeyForApproval: string | null
  model: string
}

export function buildCustomProviderLaunchEnv(agentName: string): CustomProviderLaunchEnv | null {
  const customProviderId = readAgentCustomProvider(agentName)
  if (!customProviderId) return null

  const customProviderDef = loadCustomProvider(customProviderId)
  if (!customProviderDef) {
    throw new Error(`Custom provider "${customProviderId}" not found, or its stored definition is invalid. Add or fix it in Settings > Providers.`)
  }

  const model = readAgentModel(agentName)
  let headerExport: string
  let customApiKeyForApproval: string | null = null

  if (customProviderDef.authHeader === 'none') {
    headerExport = `export ANTHROPIC_AUTH_TOKEN=ollama && `
  } else {
    const key = getSecret(customProviderDef.vaultKey ?? '') ?? ''
    if (!key) {
      throw new Error(`Custom provider vault key "${customProviderDef.vaultKey}" not found. Add it in the Vault tab.`)
    }
    // A BAZIS ALATTUNK MEGVALTOZOTT (LATENSKULCSARGV920, #1478): a kulcs nem a launch-parancsban
    // utazik, hanem 0600-as fajlbol olvassa a BEINDITOTT shell. A szerzo logikaja valtozatlan.
    //
    // A `customApiKeyForApproval` viszont SZANDEKOSAN a nyers kulcs marad: azt a hivo NEM a
    // parancsba teszi, hanem a `.claude.json`-be stampeli (a CLI az utolso 20 karaktert tarolja),
    // tehat az nem argv-kitettseg. Ket kulonbozo ut, ket kulonbozo szabaly.
    const keyRef = launchSecretRef(`${agentName}.${customProviderDef.vaultKey}`, key)
    if (customProviderDef.authHeader === 'x-api-key') {
      headerExport = `export ANTHROPIC_API_KEY=${keyRef} && `
      customApiKeyForApproval = key
    } else {
      headerExport = `export ANTHROPIC_AUTH_TOKEN=${keyRef} && `
    }
  }

  const envPrefix = `export ANTHROPIC_BASE_URL=${shSingleQuote(customProviderDef.baseUrl)} && ${headerExport}export ANTHROPIC_MODEL=${shSingleQuote(model)} && `
  return { envPrefix, customApiKeyForApproval, model }
}

// Pre-stamp the Fable overage-consent acknowledgment in a config root's
// .claude.json so the "Fable 5 now uses usage credits" dialog never renders.
//
// Root cause chain (2026-07-23, card b71fc541): a config root without
// fableOverageConsentV2[<orgUuid>] parks the first Fable 5 turn on a TUI
// dialog whose DEFAULT option is "Switch to Sonnet 5 and continue". The
// fleet's own blind Enters (identity /name, sendPromptToSession retry-Enter)
// accept that default, silently switching the session to Sonnet while
// agent-config still says claude-fable-5 -- the long-unexplained
// model/activeModel drift. Fleet policy (owner decision 2026-07-23): the
// fleet stays on Fable 5, so the consent is pre-acknowledged the same way
// onboarding/trust flags already are (see stampProjectTrustForDir above).
//
// Claude Code keys the consent on oauthAccount.organizationUuid (or
// "acct:<accountUuid>" for org-less accounts) in the SAME .claude.json. A
// file without an oauthAccount (brand-new config root that has never
// authenticated) is left alone -- there is nothing to key the consent on;
// the runtime dialog-answer backstop (dismissModelConsentDialogIfPresent)
// covers that first session and this stamp catches up on the next launch.
// Write is atomic and change-only, mirroring ensureSharedClaudeOnboarded.
export function stampFableOverageConsent(dotClaudePath: string): boolean {
  try {
    if (!existsSync(dotClaudePath)) return false
    const data = JSON.parse(readFileSync(dotClaudePath, 'utf-8')) as Record<string, unknown>
    const oauth = (data.oauthAccount && typeof data.oauthAccount === 'object' && !Array.isArray(data.oauthAccount))
      ? data.oauthAccount as Record<string, unknown>
      : null
    const orgUuid = typeof oauth?.organizationUuid === 'string' && oauth.organizationUuid ? oauth.organizationUuid : null
    const acctUuid = typeof oauth?.accountUuid === 'string' && oauth.accountUuid ? oauth.accountUuid : null
    const key = orgUuid ?? (acctUuid ? `acct:${acctUuid}` : null)
    if (!key) return false
    const consent = (data.fableOverageConsentV2 && typeof data.fableOverageConsentV2 === 'object' && !Array.isArray(data.fableOverageConsentV2))
      ? data.fableOverageConsentV2 as Record<string, unknown>
      : {}
    if (consent[key] === true) return false
    data.fableOverageConsentV2 = { ...consent, [key]: true }
    atomicWriteFileSync(dotClaudePath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
    logger.info({ dotClaudePath }, 'fable-consent: pre-stamped fableOverageConsentV2 (prevents the usage-credit model-switch dialog)')
    return true
  } catch (err) {
    logger.warn({ err, dotClaudePath }, 'fable-consent: could not stamp consent (runtime dialog-answer backstop remains)')
    return false
  }
}

// FABLEFALL1: the per-agent stamp above only runs on the startAgentProcess
// spawn path. The MAIN channels session (spawned by channels.sh / launchd)
// and the interactive workers' shared roots never pass through it, so those
// roots never self-heal -- and the main session is exactly the long-running
// process the menu-recovery keystrokes hit (silent Fable->Sonnet drift,
// measured on 2026-07-28: 5 events, 514 post-fallback Sonnet turns here, 12
// events at a customer). Called at dashboard boot and before every hard
// restart of the channels session. Worker dir resolution mirrors
// agent-worker.ts (env override + fixed default); change-only writes.
export function stampFableOverageConsentSharedRoots(): void {
  const mainDir = ensureMainAgentIsolatedConfigDir()
  const candidates = [
    mainDir ? join(mainDir, '.claude.json') : null,
    join(homedir(), '.claude.json'),
    join(process.env.MARVEEN_WORKER_DIR || join(homedir(), '.marveen-worker'), '.claude-config', '.claude.json'),
    join(process.env.MARVEEN_WORKER_DIR_FAST || join(homedir(), '.marveen-worker-fast'), '.claude-config', '.claude.json'),
  ]
  for (const p of candidates) {
    if (p && existsSync(p)) stampFableOverageConsent(p)
  }
}

function resolveAgentProvider(name: string): ChannelProviderType {
  const perAgent = readAgentChannelProvider(name)
  if (perAgent === 'slack' || perAgent === 'telegram' || perAgent === 'discord' || perAgent === 'googlechat' || perAgent === 'teams') return perAgent
  return CHANNEL_PROVIDER
}

export function agentSessionName(name: string): string {
  return `agent-${name}`
}

/**
 * POSIX single-quote a value for safe interpolation into a shell command STRING (card b7fa5281).
 *
 * The agent launch is a shell string tmux runs (`new-session -d -s <s> <cmd>`), and the model id --
 * which the operator controls via the dashboard -- was interpolated as `'${model}'`. Single-quoting
 * made a `:` safe but not a `'`: `x'; curl ... | sh; echo '` closed the quote and injected a command.
 * Wrapping in single quotes with each embedded `'` rewritten as `'\''` makes ANY value a single inert
 * shell word. This is defence #2 at the sink; the model-id allowlist (model-id.ts) is defence #1.
 */
export function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * hu: A modell-azonosító alapján eldönti, melyik providerhez tartozik, és felépíti a shell
 * export-láncot, ami a Claude Code CLI-t az adott provider Anthropic-kompatibilis végpontjára
 * téríti. Tiszta függvény (nincs I/O).
 * <br />
 * en: Resolves which provider a model id belongs to and builds the shell export chain that
 * redirects the Claude Code CLI to that provider's Anthropic-compatible endpoint. Pure function.
 *
 * A HIVO NEM A TITKOT ADJA AT, HANEM EGY SHELL-HIVATKOZAST RA (LATENSKULCSARGV920).
 *
 * Korabban a parameter a kulcs ERTEKET adta vissza, es az ide interpolalodott: `export
 * ANTHROPIC_AUTH_TOKEN="<ertek>"`. Ez a sztring a tmux `new-session` argumentuma, tehat a kulcs a
 * folyamatlistaban olvashato volt, amig a pane wrapper-shellje elt. A flotta OAuth-tokenje mar
 * korabban is `$(cat fajl)` alakban ment; a szolgaltatoi kulcsok voltak az egyetlen kivetelek.
 *
 * A JAVITAS SZERKEZETI, NEM CSAK SZOVEGES: ez a fuggveny MEG SEM KAPJA a titkot, tehat nem is tudja
 * kiszivarogtatni. Ami itt athalad, az egy mar shell-be irhato hivatkozas (`"$(cat '/ut/...')"`),
 * amit a hivo a `launchSecretRef`-fel allit elo. Egy jovobeli ag, ami megint az erteket akarna
 * beirni, eloszor a PARAMETER TIPUSAT kellene visszaallitsa -- az pedig latszik a review-ban.
 */
export type ProviderKind = 'claude' | 'deepseek' | 'minimax' | 'openrouter' | 'ollama' | 'custom'

export function resolveProviderEnv(
  model: string,
  /** A titok SHELL-HIVATKOZASA (pl. `"$(cat '/ut')"`), NEM az erteke. Lasd `launchSecretRef`. */
  secretShellRef: (id: string) => string | null,
  customProviderDef?: CustomProviderDef | null,
): { provider: ProviderKind; exportsStr: string } {
  // Generic custom-provider env: built from the provider definition stored in
  // store/custom-providers.json. Only Anthropic-Messages-compatible endpoints
  // are supported (/v1/messages); pure OpenAI endpoints require a proxy. Early
  // return, ahead of every string-pattern discriminator below, so a custom
  // provider's model id (which can look like anything) never accidentally
  // matches the claude-/deepseek-/ollama branches.
  if (customProviderDef) {
    let headerExport: string
    if (customProviderDef.authHeader === 'none') {
      headerExport = `export ANTHROPIC_AUTH_TOKEN=ollama && `
    } else {
      // A BAZIS ALATTUNK MEGVALTOZOTT (LATENSKULCSARGV920, #1478): ez a parameter mar nem a kulcs
      // ERTEKET adja vissza, hanem egy shell-HIVATKOZAST ra (`"$(cat '/ut')"`), amit a hivo a
      // `launchSecretRef`-fel allit elo. A szerzo szandeka valtozatlan -- hianyzo vault-kulcsnal az
      // inditas MEGALL, nem esik vissza csendben a rossz backendre --, csak a titok mar nem a
      // launch-parancsban utazik. A `null` itt pontosan azt jelenti, amit nala az ures ertek.
      const keyRef = secretShellRef(customProviderDef.vaultKey ?? '')
      if (!keyRef) {
        throw new Error(`Custom provider vault key "${customProviderDef.vaultKey}" not found. Add it in the Vault tab.`)
      }
      headerExport = customProviderDef.authHeader === 'x-api-key'
        ? `export ANTHROPIC_API_KEY=${keyRef} && `
        : `export ANTHROPIC_AUTH_TOKEN=${keyRef} && `
    }
    return {
      provider: 'custom',
      exportsStr: `export ANTHROPIC_BASE_URL=${shSingleQuote(customProviderDef.baseUrl)} && ${headerExport}export ANTHROPIC_MODEL=${shSingleQuote(model)} && `,
    }
  }
  const isClaude = model.startsWith('claude-')
  const isDeepseek = model.startsWith('deepseek-')
  const isMinimax = model.startsWith('minimax-')
  // OpenRouter model ids are `provider/model` (contain '/'); Ollama tags use
  // ':' and no '/'. This discriminator keeps OpenRouter ids off the Ollama path.
  const isOpenRouter = !isClaude && !isDeepseek && !isMinimax && model.includes('/')
  const isOllama = !isClaude && !isDeepseek && !isMinimax && !isOpenRouter

  if (isDeepseek) {
    const keyRef = secretShellRef('DEEPSEEK_API_KEY') ?? '""'
    return {
      provider: 'deepseek',
      exportsStr: `export ANTHROPIC_AUTH_TOKEN=${keyRef} && export ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic && export ANTHROPIC_MODEL=${shSingleQuote(model)} && `,
    }
  }
  if (isMinimax) {
    const keyRef = secretShellRef('MINIMAX_API_KEY') ?? '""'
    // MiniMax's own /anthropic compat layer misreports a 200K context window in
    // its model metadata instead of M3's real 1M (MiniMax-AI/MiniMax-M2.7#46,
    // confirmed live 2026-08-19: two independently running fleet agents on
    // minimax-m3 converged on a measured ~200-203k ceiling). Claude Code trusts
    // that metadata and auto-compacts at ~167k as a result. This env var is the
    // vendor-documented workaround -- it tells the CLI the real number instead
    // of the compat layer's wrong one.
    return {
      provider: 'minimax',
      exportsStr: `export ANTHROPIC_AUTH_TOKEN=${keyRef} && export ANTHROPIC_BASE_URL=https://api.minimax.io/anthropic && export ANTHROPIC_MODEL=${shSingleQuote(model)} && export CLAUDE_CODE_MAX_CONTEXT_TOKENS=1000000 && `,
    }
  }
  if (isOpenRouter) {
    // Anthropic-compatible endpoint at https://openrouter.ai/api (the SDK appends /v1/messages).
    const keyRef = secretShellRef('openrouter-fleet-key') ?? '""'
    return {
      provider: 'openrouter',
      // A 1M OpenRouter model needs the CLI told the real window (it caps unknown
      // ids at 200k); context-guard.ts reads the same predicate, the two are a pair.
      exportsStr: `export ANTHROPIC_AUTH_TOKEN=${keyRef} && export ANTHROPIC_BASE_URL=https://openrouter.ai/api && export ANTHROPIC_MODEL=${shSingleQuote(model)} && ${isOpenRouterOneMillionModel(model) ? 'export CLAUDE_CODE_MAX_CONTEXT_TOKENS=1000000 && ' : ''}`,
    }
  }
  if (isOllama) {
    return {
      provider: 'ollama',
      exportsStr: `export ANTHROPIC_AUTH_TOKEN=ollama && export ANTHROPIC_BASE_URL=${OLLAMA_URL} && export ANTHROPIC_MODEL=${shSingleQuote(model)} && `,
    }
  }
  return { provider: 'claude', exportsStr: '' }
}

// All tmux operations route through these two wrappers so the local-vs-remote
// (ssh) decision and the quoting live in ONE place (ssh-tmux.ts). host=null is
// byte-identical to the prior direct local tmux call. Remote calls get a larger
// default timeout because an ssh round-trip (handshake + remote exec) is slower
// than a local fork; ServerAlive/ConnectTimeout in SSH_OPTS bound a dead host.
function runTmux(host: string | null, tmuxArgs: string[], opts: { timeout?: number } = {}): void {
  // Ensure the private ControlMaster socket dir exists before ANY remote ssh
  // call (idempotent, ~free). Without this a watcher-first remote call after a
  // marveen restart would lose connection multiplexing and re-handshake each tick.
  if (host) ensureControlDir()
  const inv = buildTmuxInvocation(host, tmuxBin(), tmuxArgs)
  // stdio: capture the child's stderr into the thrown error instead of letting
  // execFileSync's default inherit it to the parent stderr. A restarting agent
  // makes tmux emit `can't find session: agent-X` / `no server running`; without
  // this those leaked as ~450 bare (non-pino) lines into store/dashboard.log.
  // Callers that care read err.stderr via logger.warn({ err }).
  execFileSync(inv.file, inv.args, { timeout: opts.timeout ?? (host ? 8000 : 3000), stdio: ['ignore', 'ignore', 'pipe'] })
}

function captureTmux(host: string | null, tmuxArgs: string[], opts: { timeout?: number } = {}): string {
  if (host) ensureControlDir()
  const inv = buildTmuxInvocation(host, tmuxBin(), tmuxArgs)
  // stdout piped (we return it); stderr piped too so tmux's `can't find session`
  // noise lands in err.stderr on failure rather than the parent stderr / dashboard.log.
  return execFileSync(inv.file, inv.args, { timeout: opts.timeout ?? (host ? 8000 : 3000), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
}

// Tri-state run state. For a remote agent a failed list-sessions query is
// 'unreachable' (the session is almost certainly still alive on the laptop --
// an SSH drop must never read as 'stopped', which would trigger a wrong
// auto-restart or a duplicate start). See classifyRunState.
export function agentRunState(name: string): AgentRunState {
  const host = readAgentRemoteHost(name)
  try {
    const out = captureTmux(host, ['list-sessions', '-F', '#{session_name}'])
    return classifyRunState(out, agentSessionName(name), host != null)
  } catch (err) {
    // tmux list-sessions exits non-zero ("no server running") when there are
    // zero sessions -- on a REACHABLE remote that means 'stopped', not
    // 'unreachable'. Only a true ssh transport failure (exit 255 / killed)
    // is unreachable. The exit status carries that distinction.
    const status = (err && typeof err === 'object' && 'status' in err)
      ? (err as { status?: number | null }).status
      : undefined
    return classifyRunStateFromExit(status, host != null)
  }
}

export function isAgentRunning(name: string): boolean {
  return agentRunState(name) === 'running'
}

/**
 * KISPROGI 6584 K2: true only when a LOCAL agent is positively not running: `tmux list-sessions` succeeded without its
 * session, or tmux exited with a numeric status AND its own "no server" message on stderr ("no server running on ..."
 * or "error connecting to ... (No such file or directory)"; KISPROGI 6611 L, see localProbeFailureProvesStopped): any
 * other non-zero exit is not proof. agentRunState() reads every local probe failure as
 * 'stopped', a 3 s timeout too; a caller that drops state for a stopped agent (the context-restart gate) must not do
 * so for an agent that is merely behind a stuck tmux. A remote agent is never "positively stopped" here.
 */
export function agentPositivelyStopped(name: string): boolean {
  if (readAgentRemoteHost(name)) return false
  try {
    const out = captureTmux(null, ['list-sessions', '-F', '#{session_name}'])
    return classifyRunState(out, agentSessionName(name), false) === 'stopped'
  } catch (err) {
    return localProbeFailureProvesStopped(err)
  }
}

// Host-aware "does this tmux session exist" check, shared by the message router
// and schedule runner. For a remote agent the list-sessions query runs on the
// laptop over ssh; an ssh failure returns false (the loop retries next tick),
// matching the local "session not found" semantics.
export function sessionExistsOnHost(host: string | null, session: string): boolean {
  try {
    return sessionInList(captureTmux(host, ['list-sessions', '-F', '#{session_name}']), session)
  } catch {
    return false
  }
}

// MSGWARN908 (ported from upstream Szotasz/marveen 1ace193, 2026-09-10): the
// main agent's tmux session is MAIN_CHANNELS_SESSION (`${MAIN_AGENT_ID}-channels`),
// not agentSessionName(name) (`agent-<name>`) -- callers that already resolved
// the right session name (getAgentSummary for the main agent) need to pass it
// through instead of having this re-derive the wrong one.
export function getAgentRunningSince(name: string, session: string = agentSessionName(name)): number | null {
  try {
    const host = readAgentRemoteHost(name)
    const out = captureTmux(host, ['display-message', '-p', '-t', exactTmuxTarget(session), '#{session_created}']).trim()
    const ts = parseInt(out, 10)
    return Number.isFinite(ts) ? ts : null
  } catch {
    return null
  }
}


export function agentHasChannel(name: string): boolean {
  const agentProvider = resolveAgentProvider(name)
  const dir = agentDir(name)
  const agentChannelDir = channelStateDir(agentProvider, dir)
  const token = readChannelToken(agentProvider, join(agentChannelDir, '.env'))
  if (token) return true
  if (agentProvider === 'telegram') return !!parseTelegramToken(name)
  return false
}

// Remote agent launch (ssh). Starts a DETACHED tmux session on the laptop so
// the claude process is a child of the laptop's tmux server -- NOT of sshd --
// and therefore survives any ssh disconnect; an outage only pauses the orchestrator's
// ability to message/observe it. Launch-only + channel-less: the laptop's own
// ~/.claude login and the remote workdir's CLAUDE.md drive behaviour, so none of
// the local channel/token/vault/settings scaffolding applies. Has its own
// tri-state start guard: it refuses on 'unreachable' so a brief outage never
// spawns a duplicate session.
function startRemoteAgentProcess(
  name: string,
  host: string,
  workdir: string,
  opts: { fresh?: boolean },
): { ok: boolean; error?: string } {
  const state = agentRunState(name)
  if (state === 'running') return { ok: false, error: 'Agent is already running' }
  if (state === 'unreachable') {
    return { ok: false, error: `Remote host '${host}' unreachable -- refusing to start (cannot confirm state)` }
  }
  noteFollowerLaunch(name, { hasOwnApiKey: (n) => !!getSecret(`agent-${n}-api-key`) })

  ensureControlDir()
  cleanStaleSshSockets(host)

  const session = agentSessionName(name)

  // Pre-flight: claude must be on PATH on the laptop, else the session starts
  // and instantly dies with a silent "command not found".
  try {
    const probe = buildSshExec(host, 'which claude')
    execFileSync(probe.file, probe.args, { timeout: 8000, stdio: 'ignore' })
  } catch {
    return { ok: false, error: `claude not found on PATH on '${host}' (or host unreachable)` }
  }

  // --continue only when the remote session dir already exists. workdir is an
  // absolute path (validated), so the `/`->`-` encoding matches Claude Code's
  // own leading-'-' scheme. A probe failure defaults to a fresh launch (safe).
  let hasPriorSession = false
  if (!opts.fresh) {
    try {
      const probe = buildSshExec(host, buildContinueProbeCommand(workdir))
      execFileSync(probe.file, probe.args, { timeout: 8000, stdio: 'ignore' })
      hasPriorSession = true
    } catch {
      hasPriorSession = false
    }
  }

  const model = readAgentModel(name)
  const effort = readAgentEffort(name)
  const cmd = buildRemoteLaunchCommand({ workdir, model, effort, continue: hasPriorSession })

  try {
    runTmux(host, ['new-session', '-d', '-s', session, cmd], { timeout: 10000 })
    logger.info({ name, session, host, workdir }, 'Remote agent tmux session started')
    // Fire-and-forget: scheduleIdentitySetup only schedules delayed timers and
    // resolves immediately; startRemoteAgentProcess stays synchronous (out of scope).
    void scheduleIdentitySetup(session, readAgentDisplayName(name), host)
    return { ok: true }
  } catch (err) {
    logger.error({ err, name, host }, 'Failed to start remote agent tmux session')
    return { ok: false, error: 'Failed to start remote tmux session' }
  }
}

/** The package start guard: upstream's install/files/shell refusals and this fork's update trace (install.ts), then
 *  the owner approval (approval.ts). null when the agent may start. The top of startAgentProcess writes the same two
 *  calls inline (upstream's source pins read that line); the re-checks at the spawns use this. */
function packageGuardRefusal(name: string, dir: string): string | null {
  return packageStartRefusal(name, dir) ?? packageApprovalRefusal(name)
}

export async function startAgentProcess(name: string, opts: { fresh?: boolean } = {}): Promise<{ ok: boolean; pid?: number; error?: string }> {
  const dir = agentDir(name)
  if (!existsSync(dir)) return { ok: false, error: 'Agent not found' }
  // Agent packages (upstream 9301a1dd, plan 7.4): an unfinished install, missing package files, or a broken shell.
  // Then this fork's owner approval (approval.ts): a package agent starts only when an approval names exactly the
  // package that stands in its folder. Both before anything else, the remote path included.
  const packageRefusal = packageStartRefusal(name, dir) ?? packageApprovalRefusal(name)
  if (packageRefusal !== null) {
    logger.warn({ name, refusal: packageRefusal }, 'agent start refused by the package guard')
    return { ok: false, error: packageRefusal }
  }
  // BELA 6891: a follower whose follow link is broken (leader missing,
  // unreadable, or a follower itself) must not launch on whatever is left --
  // that would be a stale or default model nobody chose. Before the remote
  // branch too: the link decides model and login there as well.
  const followRefusal = followStartRefusal(name)
  if (followRefusal !== null) {
    logger.error({ name, refusal: followRefusal }, 'agent start refused: its config follow link is broken')
    return { ok: false, error: followRefusal }
  }
  // Upstream 7eaef333 (PRI3HARDEN1118 point 2): PACKAGE.md + LOCAL.md scanned in report mode on every start, as the
  // EPERM fallback does; nothing is blocked here.
  reportPackageLayersAtStart(name, dir)

  // Remote agents are handled entirely by the ssh path above (with its own
  // start guard), before any local already-running check / scaffolding.
  const remote = readAgentRemoteConfig(name)
  if (remote.host && remote.workdir) {
    return startRemoteAgentProcess(name, remote.host, remote.workdir, opts)
  }

  // Opt-in per-agent auto-memory isolation (local agents only; a remote
  // workdir cannot be provisioned from here). Default OFF: without the
  // memoryIsolation flag this is a no-op and the shared-memory behavior of
  // existing installs is byte-identical.
  if (readAgentMemoryIsolation(name)) provisionMemoryBoundaryDir(dir)

  // Linux shared-credentials race guard (opt-in, default OFF; no-op on macOS
  // and without the flag). Runs before launch so a valid setup-token retires
  // the rotating ~/.claude/.credentials.json; idempotent, so calling it per
  // start also self-heals if Claude Code recreates the file on a refresh.
  renameSharedCredentialsIfSafe(claudeBin())

  // Shared-root agents park on the first-run "Select login method" picker when
  // ~/.claude.json lost hasCompletedOnboarding (2026-07-15 bootcamp incident);
  // idempotent re-seed before every launch.
  ensureSharedClaudeOnboarded()


  if (isAgentRunning(name)) return { ok: false, error: 'Agent is already running' }

  // A follower's followed values for this launch, logged (and diffed against
  // its previous launch). No-op for an agent that follows nobody.
  noteFollowerLaunch(name, { hasOwnApiKey: (n) => !!getSecret(`agent-${n}-api-key`) })

  const agentProvider = resolveAgentProvider(name)
  const provider = getProvider(agentProvider)
  const agentChannelDir = channelStateDir(agentProvider, dir)
  const token = readChannelToken(agentProvider, join(agentChannelDir, '.env'))
  // Backward compat: try legacy Telegram token if provider-aware lookup misses
  let hasChannel = !!token
  if (!token && agentProvider === 'telegram') {
    const legacyToken = parseTelegramToken(name)
    hasChannel = !!legacyToken
    // Channel-less agents (inter-agent only, no direct Telegram/Slack) are allowed to start
  }

  // Teams name-sync (companion to make-teams-manifest.sh): keep
  // TEAMS_BOT_DISPLAY_NAME in the agent's teams .env equal to the agent's
  // displayName, so the generated Teams manifest names the bot after the agent
  // (not the generic fallback). Idempotent; writes only on drift, non-fatal.
  if (agentProvider === 'teams' && hasChannel) {
    try {
      const envPath = join(agentChannelDir, '.env')
      const displayName = readAgentDisplayName(name)
      const raw = existsSync(envPath) ? readFileSync(envPath, 'utf-8') : ''
      const current = raw.match(/^TEAMS_BOT_DISPLAY_NAME=(.*)$/m)?.[1]?.trim()
      if (displayName && current !== displayName) {
        const line = `TEAMS_BOT_DISPLAY_NAME=${displayName}`
        const next = current !== undefined
          ? raw.replace(/^TEAMS_BOT_DISPLAY_NAME=.*$/m, line)
          : (raw === '' || raw.endsWith('\n') ? raw + line + '\n' : raw + '\n' + line + '\n')
        writeFileSync(envPath, next)
      }
    } catch { /* best-effort name-sync; never block launch */ }
  }

  const session = agentSessionName(name)

  try {
    try {
      runTmux(null, ['kill-session', '-t', exactTmuxTarget(session)])
      await delay(3000)
    } catch { /* ok */ }

    // Reap any orphan poller (bun/node) left over from a previous run BEFORE
    // we spawn the new tmux session. The plugin process is a grandchild of
    // the tmux server, so a tmux kill-session does not always tear it down -
    // it can be orphaned and keep polling getUpdates with the agent's bot
    // token, racing the freshly-spawned poller and producing 409 Conflict on
    // a roughly hourly cadence. See channel-poller-reap.ts.
    try {
      const agentProvider = resolveAgentProvider(name)
      const dir = agentDir(name)
      reapChannelOrphans(agentProvider, dir, { tmuxPath: tmuxBin() })
    } catch (err) {
      logger.warn({ err, name }, 'pre-launch channel-poller reap failed (continuing)')
    }

    // Also reap DETACHED channel claudes (the parent-process leak): a prior
    // --continue session that survived kill-session keeps a poller 409-racing
    // this agent's bot token, which the health monitor reads as "down" and
    // restarts -- a self-feeding thrash loop (zara, 2026-06-03). We just killed
    // this agent's tmux session above, so its leftover claude is now detached;
    // pane attribution spares every live sibling and the main session.
    try {
      reapDetachedChannelClaudes({ tmuxPath: tmuxBin() })
    } catch (err) {
      logger.warn({ err, name }, 'pre-launch detached-claude reap failed (continuing)')
    }

    // Custom provider check runs FIRST and BEFORE resolveOpenRouterModel, so
    // an explicit customProvider field in agent-config.json takes priority over
    // all string-pattern discriminators. This prevents model ids like `mistral:7b`
    // from accidentally matching the Ollama branch when the operator intends a
    // custom Anthropic-compatible endpoint.
    const rawModel = readAgentModel(name)
    const customProviderId = readAgentCustomProvider(name)
    // isCustom is true whenever an id is set -- even if the definition is missing.
    // The guard below catches the missing-definition case and aborts before any
    // string-pattern discriminator runs, so a deleted provider never silently
    // falls through to the Ollama branch.
    const isCustom = customProviderId !== null
    const customProviderDef = customProviderId ? loadCustomProvider(customProviderId) : null

    if (isCustom && !customProviderDef) {
      // Provider id is set in agent-config but not found in custom-providers.json
      // (deleted via DELETE /api/custom-providers/:id or corrupt store).
      // Abort launch with a clear error rather than silently falling through to Ollama.
      logger.error({ name, customProviderId }, 'Custom provider not found in store, or its stored definition is invalid -- agent launch aborted. Add or fix it in Settings > Providers.')
      throw new Error(`Custom provider "${customProviderId}" not found, or its stored definition is invalid. Add or fix it in Settings > Providers.`)
    }

    // `openrouter-auto:<tier>` resolves to the tier's current recommended model
    // (weekly-refreshed); a concrete OpenRouter id (contains '/') passes through.
    // Skip this resolution entirely for custom providers -- their model ids go
    // verbatim to the custom endpoint and have no openrouter-auto semantics.
    const model = isCustom ? rawModel : resolveOpenRouterModel(rawModel)
    // EFFORT806-B (2026-09-03): '' when the agent has no effortLevel set --
    // see readAgentEffort()'s comment for why there is no invented default.
    const effort = readAgentEffort(name)
    const authMode = readAgentAuthMode(name)
    const isClaude = !isCustom && model.startsWith('claude-')
    // When authHeader=x-api-key, the CLI's ANTHROPIC_API_KEY approval prompt
    // cannot be answered in --channels mode. Pre-seed the approval into
    // .claude.json (see stampCustomApiKeyApproval) after claudeConfigDir is
    // resolved below. Store the key here so the stamp call has it; Bearer/none
    // providers leave this null (they have no such gate).
    const customApiKeyForApproval: string | null =
      isCustom && customProviderDef?.authHeader === 'x-api-key'
        ? getSecret(customProviderDef.vaultKey ?? '') ?? null
        : null
    // ANTHROPIC_MODEL is REQUIRED for non-Claude models: the interactive TUI
    // validates the `--model` flag against known Anthropic models and silently
    // falls back to the built-in default (claude-opus-...) for an unrecognized
    // value like `qwen3.6:27b` or `deepseek-v4-pro` -- which then errors against
    // the custom ANTHROPIC_BASE_URL ("model does not exist"). The env var is
    // authoritative and bypasses that validation. (`--print` honors --model, but
    // the agents run the TUI.) Single-quoted so a `:` in the tag is shell-safe.
    // Provider discriminator + env-export chain live in resolveProviderEnv (pure,
    // unit-tested in agent-provider-env.test.ts) so a new provider is one branch there.
    // A titok FAJLBA megy, es a launch-parancsba csak a HIVATKOZAS kerul (LATENSKULCSARGV920).
    // A hiba-ag a SZERZOE (a hianyzo vault-kulcs megallitja az inditast, nem esik vissza csendben
    // a rossz backendre); a titok-atadas alakja a MIENK. A ketto nem zarja ki egymast.
    let providerEnv: string
    try {
      providerEnv = resolveProviderEnv(model, (id) => {
        const ertek = (getSecret(id) ?? '').trim()
        return ertek ? launchSecretRef(`${name}.${id}`, ertek) : null
      }, customProviderDef).exportsStr
    } catch (err) {
      // Custom-provider vault key missing (deleted from the vault after the
      // provider was configured). Abort launch with a clear error rather than
      // silently falling through to the wrong backend.
      logger.error({ name, customProviderId, err }, 'Custom provider vault key missing -- agent launch aborted. Add it in the Vault tab.')
      throw err
    }
    // When authMode is 'api', the agent uses its own ANTHROPIC_API_KEY from
    // the vault instead of the host's OAuth. The vault entry ID follows the
    // convention `agent-{name}-api-key`. We inject it as an env var so Claude
    // Code picks it up without needing OAuth credentials at all.
    let apiKeyEnv = ''
    if (isClaude && authMode === 'api') {
      const agentApiKey = getSecret(`agent-${name}-api-key`) ?? ''
      if (agentApiKey) {
        // Ugyanaz a szabaly, mint a provider-againal: a kulcs FAJLBOL olvasva kerul be, hogy a
        // launch-parancs (es vele a `ps` sora) ne hordozza az erteket (LATENSKULCSARGV920).
        apiKeyEnv = `export ANTHROPIC_API_KEY=${launchSecretRef(`agent-${name}-api-key`, agentApiKey)} && `
      }
    }
    // Apply security profile: write allow/deny list into settings.json, and
    // skip the dangerously-skip-permissions flag for strict profiles so
    // Claude Code enforces the list rather than bypassing it.
    // Role-derived applier-pool: an explicit non-default profile wins, else a
    // `leader` (tech-lead) -> 'applier' (Supabase retained), everyone else ->
    // 'default' (deny-by-default). Keeps a fresh install's tech-lead an applier
    // without hardcoding agent names.
    const profile = loadProfileTemplate(resolveAgentSecurityProfile(name))
    writeAgentSettingsFromProfile(name, profile)
    // A package agent's fleet base rules block (upstream 9301a1dd, plan 4.3): only where its markers stand or on an
    // agent with a package manifest; a hand-made agent's CLAUDE.md is not touched.
    ensureFleetBaseRulesSection(name, OWNER_DRIVE_FOLDER)
    ensureFleetRosterSection(name)
    ensureAutonomySection(name)
    ensureSkillsPathTrapSection(name)
    // A sub-agent must load ONLY its own channel plugin. The user-scope
    // enabledPlugins would otherwise make EVERY sub-agent spawn a telegram
    // (and slack/discord) poller that falls back to the main agent's bot
    // token and fights it over the same getUpdates slot (409 Conflict /
    // orphan-poller churn / recurring MCP disconnects). Scope the agent's
    // settings.json so exactly its configured provider stays enabled and the
    // other channel plugins are forced off; a channel-less agent disables all
    // three. Applies to channel-HAVING sub-agents too (e.g. a slack agent must
    // not also run a telegram poller). Re-applied on EVERY spawn because
    // writeAgentSettingsFromProfile() above regenerates settings.json from the
    // profile template -- so this survives respawns, unlike a one-off manual
    // per-agent override (which a respawn silently wiped). The main agent runs
    // via channels.sh, not this path, so it remains the sole telegram poller.
    //
    // CATASTROPHE GUARD: never scope the MAIN agent's plugins here. marveen is
    // not in agents/ (so listAgentNames never spawns it through this path) and
    // its channel comes up via channels.sh -- but if a future caller ever passed
    // MAIN_AGENT_ID in, scopeChannelPlugins(null) would DISABLE the owner's
    // telegram channel (Szabi's primary line). Refuse outright.
    //
    // Telegram agents use a per-agent .mcp.json to spawn their own bun process
    // instead of the shared --channels flag path. The --channels path goes
    // through the plugin's .in_use/<pid> lock: if one process already holds the
    // lock, every other agent that starts with --channels gets "already in use"
    // and ends up with No MCP servers configured -- no bun, no bot.pid, deaf to
    // inbound Telegram. The mcp.json path bypasses the lock: Claude Code spawns a
    // fresh bun stdio server per agent, each with its own TELEGRAM_STATE_DIR. The
    // stdio tee wrapper restores inbound delivery by persisting notifications to a
    // local inbox that the UserPromptSubmit drain hook pulls into context.
    //
    // OPT-IN / DEFAULT OFF (SUBAGENT_INBOX_TEE). This mcp.json+tee swap is a
    // delivery-path change: it writes inbound message content to a local inbox
    // file for the drain hook to pull. With the flag off, telegram sub-agents
    // keep the upstream `--channels` path unchanged and nothing is written to
    // disk. Only opt in together with the channel-inbox-drain hook + (optionally)
    // SUBAGENT_TELEGRAM_WAKE_ENABLED.
    let useMcpJsonForChannel = false
    if (SUBAGENT_INBOX_TEE && hasChannel && agentProvider === 'telegram' && name !== MAIN_AGENT_ID) {
      try {
        const pluginCacheDir = join(homedir(), '.claude', 'plugins', 'cache', 'claude-plugins-official', 'telegram')
        const versions = existsSync(pluginCacheDir)
          ? readdirSync(pluginCacheDir).filter(v => /^\d+\.\d+\.\d+$/.test(v)).sort().reverse()
          : []
        const pluginVersion = versions[0] ?? '0.0.6'
        const pluginDir = join(pluginCacheDir, pluginVersion)
        const bunBin = join(homedir(), '.bun', 'bin', 'bun')
        // The agent working-dir .mcp.json (NOT .claude/mcp.json) is what Claude Code
        // loads as project-scope MCP config. An empty .mcp.json already present would
        // override .claude/mcp.json, so write to the same file Claude Code reads.
        const mcpJsonPath = join(agentDir(name), '.mcp.json')
        const mcpConfig = {
          mcpServers: {
            'plugin:telegram:telegram': buildTelegramMcpServerConfig(bunBin, pluginDir, agentChannelDir),
          },
        }
        writeFileSync(mcpJsonPath, JSON.stringify(mcpConfig, null, 2))
        useMcpJsonForChannel = true
        logger.info({ name, pluginVersion, pluginDir }, 'Wrote per-agent mcp.json for telegram plugin')
      } catch (err) {
        logger.warn({ err, name }, 'Could not write mcp.json for telegram agent; falling back to --channels flag')
      }
    }

    if (name !== MAIN_AGENT_ID) {
      const settingsPath = join(agentDir(name), '.claude', 'settings.json')
      try {
        const s = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>
        // When mcp.json is used for the telegram plugin, force enabledPlugins.telegram
        // to false so Claude Code does not ALSO load the plugin via the marketplace
        // enabledPlugins path -- that would spawn a second bun process and produce
        // 409 Conflict / poller races. When --channels is still used (non-telegram
        // providers or mcp.json write failure), keep the original token-gated logic.
        const scopeProvider = useMcpJsonForChannel
          ? null
          : ownChannelProviderForScope(!!token, agentProvider)
        s.enabledPlugins = scopeChannelPlugins(
          scopeProvider,
          s.enabledPlugins as Record<string, boolean> | undefined,
        )
        let sClean = s
        if (shouldStripStatusLine(name)) {
          const stripped = stripUnsafeStatusLine(s)
          sClean = stripped.settings
          if (stripped.removed) {
            logger.warn({ name }, 'agent-process: removed statusLine from sub-agent settings.json before launch -- this session must never carry it (see statusline-usage-tracker-dev-spec)')
          }
        } else if ('statusLine' in s) {
          logger.info({ name }, 'agent-process: statusLine left intact for the designated usage-tracker agent (STATUSLINE_ALLOWED_AGENTS exemption)')
        }
        writeFileSync(settingsPath, JSON.stringify(sClean, null, 2))
      } catch (err) {
        logger.warn({ err, name }, 'Could not scope channel plugins for sub-agent')
      }
    }
    const skipFlag = profile.permissionMode === 'strict' ? '' : '--dangerously-skip-permissions '
    // Optional per-agent CLAUDE_CONFIG_DIR (alternate Claude Code config dir,
    // e.g. for routing this agent to a separate Anthropic login). When the
    // agent-config field is missing or blank, claudeConfigDir is null and we
    // emit no export, preserving the default Claude Code behavior.
    // An explicit per-agent config dir wins. Otherwise, a channel sub-agent gets
    // an auto-provisioned isolated config dir so its plugin install cannot collide
    // with the rest of the fleet in the shared ~/.claude (see
    // ensureIsolatedChannelConfigDir). The main agent comes up via channels.sh and
    // keeps the shared root. Isolation is GATED on the fleet OAuth token: the
    // isolated dir carries no .credentials.json, so without CLAUDE_CODE_OAUTH_TOKEN
    // the sub-agent would launch logged-out -- so when the token is absent we skip
    // isolation and keep the shared ~/.claude (the pre-isolation, still-stable
    // behaviour) rather than break auth.
    // Named plan wins over the raw per-agent claudeConfigDir; both are opt-in,
    // so with neither set this is exactly the prior behaviour. The plan's
    // configDir is already launcher-validated (claude-plans.ts reuses
    // expandAndValidateConfigDir). NOTE: this covers regular agents only; the
    // main agent still launches via channels.sh (separate, gated follow-up).
    const planResolution = resolveAgentConfigDir(name)
    if (planResolution.planUnresolved) {
      // The agent has a claudePlan set but it no longer resolves (registry
      // entry removed/renamed). Do NOT silently boot on the host login --
      // surface it. The channelsAllowed enforcement guardrail is a separate
      // gated follow-up; this is just the visibility floor.
      logger.warn(
        { name, plan: readAgentClaudePlan(name) },
        'claude-plan: configured plan id does not resolve in store/claude-plans.json; falling back to raw config-dir / default login',
      )
    }
    let claudeConfigDir = planResolution.configDir
    let oauthTokenEnv = ''
    // Only Claude-OAuth agents need the fleet token. BYO/custom-endpoint agents (Ollama, DeepSeek, OpenRouter,
    // MiniMax, a generic custom provider) authenticate with their own ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN;
    // exporting CLAUDE_CODE_OAUTH_TOKEN for them makes the CLI send it to the third-party endpoint -> 401
    // (upstream 51b18820). (Upstream's own_team auth mode is not in this fork.)
    const needsFleetOauth = isClaude && authMode !== 'api'
    // Shared-home agents (no isolated config dir) authenticate from the rotating
    // ~/.claude/.credentials.json by default. If the operator has a long-lived
    // fleet setup-token, export it so EVERY locally launched agent uses the
    // stable token instead -- this is what makes the Linux credentials-guard
    // rename safe (a shared sub-agent with no env token would otherwise be
    // locked out once credentials.json is moved aside). No-op without a token.
    if (!claudeConfigDir && hasFleetOauthToken() && needsFleetOauth) {
      oauthTokenEnv = `export CLAUDE_CODE_OAUTH_TOKEN="$(cat '${FLEET_OAUTH_TOKEN_PATH}')" && `
    }
    // Isolation must also cover CHANNEL-LESS Claude-OAuth agents, not just
    // channel ones. A shared-root agent authenticates from the ROTATING shared
    // credential (macOS Keychain entry / .credentials.json), which Claude Code
    // prefers over an otherwise-valid CLAUDE_CODE_OAUTH_TOKEN env var (see the
    // ensureMainAgentIsolatedConfigDir header) -- so when that credential
    // rotates or expires, the agent parks on a 401 even though the fleet token
    // exported right next to it is fine (dani/geri recurring outage,
    // 2026-07-25). Only agents that never touch Anthropic OAuth stay on the
    // shared root: local/BYO-endpoint models (Ollama/DeepSeek/OpenRouter) and
    // per-agent API-key (authMode 'api') agents.
    if (!claudeConfigDir && (hasChannel || needsFleetOauth) && name !== MAIN_AGENT_ID) {
      if (hasFleetOauthToken()) {
        // Token present -> isolation works; any earlier degradation is resolved,
        // so re-arm the one-shot alert for a future token loss.
        resetSharedConfigCollisionAlert()
        // A channel-less agent provisions with a null provider so its isolated
        // settings.json disables EVERY channel plugin -- it has no bot token,
        // so a loaded plugin could only fight the fleet over poller slots.
        const isolated = ensureIsolatedChannelConfigDir(name, hasChannel ? agentProvider : null)
        if (isolated) {
          claudeConfigDir = isolated
          // Read the token at launch via $(cat) so the literal secret never
          // appears in the JS-built command string or in `ps`. The file is 0600
          // and the value lands only in this process's own environment.
          // BYO/custom-endpoint agents: no OAuth export, only config-dir isolation.
          if (needsFleetOauth) {
            oauthTokenEnv = `export CLAUDE_CODE_OAUTH_TOKEN="$(cat '${FLEET_OAUTH_TOKEN_PATH}')" && `
          }
        }
      } else {
        logger.warn({ name }, 'isolated-config: no fleet OAuth token (store/.claude-oauth-token); keeping shared ~/.claude. Run `claude setup-token` and store it to enable per-agent isolation.')
        // H1: the WARN above is silent. With >1 channel sub-agent sharing
        // ~/.claude this is an active plugin-slot collision -> raise a loud
        // alert. Channel-less agents cannot contend for a plugin slot, so they
        // only get the WARN.
        if (hasChannel) maybeAlertSharedConfigCollision(name)
      }
    }
    // Per-project trust pre-seed in the config root this session will ACTUALLY
    // use (isolated CLAUDE_CONFIG_DIR when set, shared ~/.claude.json
    // otherwise). Without it a fresh install's first launch of each agent
    // parks on the "Do you trust the files in this folder?" dialog -- see
    // stampProjectTrustForDir.
    stampProjectTrustForDir(
      claudeConfigDir ? join(claudeConfigDir, '.claude.json') : join(homedir(), '.claude.json'),
      dir,
    )
    // Same target file: pre-acknowledge the Fable usage-credit consent so the
    // model-switch dialog (default: Sonnet) never renders -- see
    // stampFableOverageConsent for the drift root-cause chain.
    stampFableOverageConsent(
      claudeConfigDir ? join(claudeConfigDir, '.claude.json') : join(homedir(), '.claude.json'),
    )
    // Pre-approve ANTHROPIC_API_KEY for x-api-key custom providers so the
    // "Detected a custom API key" TUI prompt never blocks a --channels agent.
    if (customApiKeyForApproval) {
      stampCustomApiKeyApproval(
        claudeConfigDir ? join(claudeConfigDir, '.claude.json') : join(homedir(), '.claude.json'),
        customApiKeyForApproval,
      )
    }
    const claudeConfigEnv = claudeConfigDir ? `export CLAUDE_CONFIG_DIR="${claudeConfigDir}" && ` : ''
    // `--continue` requires an existing session; on a brand-new agent the
    // Claude Code projects directory does not yet exist and `claude` exits
    // immediately with an obscure "No deferred tool marker found" error
    // that is silent inside tmux. Detect first launch by probing for the
    // encoded project dir and skip `--continue` only then. The encoding
    // mirrors Claude Code's own scheme: replace every `/` with `-`.
    const projectsRoot = claudeConfigDir
      ? join(claudeConfigDir, 'projects')
      : join(homedir(), '.claude', 'projects')
    const encodedProject = dir.replace(/\//g, '-')
    const hasPriorSession = existsSync(join(projectsRoot, encodedProject))
    // opts.fresh forces a brand-new conversation (auto-restart 'fresh' mode):
    // omit --continue so the heavy accumulated context is dropped. Without it
    // we resume the prior session (the 'continue' mode / normal restart).
    //
    // CC 2.1.193 REGRESSION: a `--continue` resume does NOT re-initialise the
    // `--channels` plugin MCP server -- the agent comes up with the plugin
    // absent from /mcp, no bun poller, no bot.pid -> permanently deaf on its
    // channel. A FRESH launch loads the plugin correctly. So channel-having
    // agents are ALWAYS launched fresh: the lost conversation context is the
    // price of a reachable bot (file/db memory persists either way). Channel-
    // less agents keep --continue to preserve their accumulated context.
    const continueFlag = (hasPriorSession && !opts.fresh && !hasChannel) ? '--continue ' : ''
    const stateEnvVar = agentProvider === 'slack' ? 'SLACK_STATE_DIR' : agentProvider === 'discord' ? 'DISCORD_STATE_DIR' : agentProvider === 'googlechat' ? 'GOOGLECHAT_STATE_DIR' : agentProvider === 'teams' ? 'TEAMS_STATE_DIR' : 'TELEGRAM_STATE_DIR'
    const unsetTokens = 'unset TELEGRAM_BOT_TOKEN SLACK_BOT_TOKEN SLACK_APP_TOKEN DISCORD_BOT_TOKEN'
    // BYO/custom-endpoint agents must have CLAUDE_CODE_OAUTH_TOKEN removed from
    // their environment, not just omitted from the launch export. The parent tmux
    // server carries the fleet OAuth token in its own env, and
    // every new pane inherits it. The Claude CLI prefers CLAUDE_CODE_OAUTH_TOKEN
    // over ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN, so the inherited token would
    // reach the custom endpoint -> 401, even after the explicit export was removed.
    // An active `unset` at launch strips the inherited value before exec.
    // Claude-OAuth agents (needsFleetOauth=true) must keep the token intact.
    const byoUnsetEnv = !needsFleetOauth ? 'unset CLAUDE_CODE_OAUTH_TOKEN && ' : ''
    // Slack plugin is third-party; its "not on approved allowlist" check is
    // bypassed via `allowedChannelPlugins` in /Library/Application Support/ClaudeCode/managed-settings.json.
    const auditLogEnv = agentProvider === 'slack' ? ` && export SLACK_AUDIT_LOG="${agentChannelDir}/audit.jsonl"` : ''
    const channelSetup = hasChannel
      ? `export ${stateEnvVar}="${agentChannelDir}"${auditLogEnv} && `
      : ''
    // When the per-agent mcp.json+tee path is active (SUBAGENT_INBOX_TEE), the
    // plugin is already loaded as a plain MCP server, so ALSO passing --channels
    // would register the plugin a SECOND way -- a duplicate poller racing the tee
    // process over the same getUpdates slot. Suppress --channels in that case and
    // rely solely on mcp.json (enabledPlugins is already forced false above for
    // the same reason). Every other agent (non-telegram, main, or flag off) keeps
    // the --channels launch path unchanged.
    const channelFlag = hasChannel && !useMcpJsonForChannel ? `--channels plugin:${provider.pluginId}` : ''
    // Channel-plugin MCP-registration guard (2026-06-23): the telegram/slack/etc.
    // channel plugin registers as a stdio MCP server loaded via --channels. Claude
    // Code connects stdio MCP servers in batches of MCP_SERVER_CONNECTION_BATCH_SIZE
    // (default 3); when an agent ALSO runs a slow local .mcp.json stdio server
    // (e.g. google-workspace/workspace-mcp, which spends seconds on OAuth + Google
    // API init) plus many claude.ai connectors, the channel plugin gets starved
    // out of the startup batch / hits MCP_TIMEOUT and never registers -- no /mcp
    // entry, no bun poller, dead bot (observed: balazsmarveenja with workspace-mcp
    // had NO telegram; removing workspace-mcp restored it). Raise the stdio batch
    // size and per-server timeout, and force non-blocking startup, so a slow local
    // MCP can never crowd the channel plugin out of registration. Only set for
    // channel-having agents (channel-less agents have no plugin to protect).
    const mcpEnv = hasChannel
      ? 'export MCP_SERVER_CONNECTION_BATCH_SIZE=10 && export MCP_CONNECTION_NONBLOCKING=1 && export MCP_TIMEOUT=60000 && '
      : ''
    // Disable Claude Code's history-based prompt suggestions -- the DIM (ANSI
    // SGR-2 faint) ghost-text of a previous prompt that Claude shows in an empty
    // input box. The stuck-input recovery scrapes the pane with `capture-pane -p`
    // (no colour), so it cannot tell a dim ghost suggestion apart from REAL
    // parked input and re-submits the suggestion as a command. That is the root
    // of the 2026-06-26 phantom-injection incident: a stale "Sztornózd" ghost was
    // re-submitted and cancelled a live invoice; an earlier ghost emailed a family
    // member. Killing the suggestion at the source removes the ghost the recovery
    // misreads. Env var verified present in claude.exe (CLAUDE_CODE_ENABLE_*).
    // Same class, second source (upstream a8477d1f): the optional session-feedback survey ("How is Claude doing
    // this session?  1: Bad  2: Fine  3: Good  0: Dismiss") waits on a keypress, and in an unattended agent nobody
    // presses one, so the session takes no further turn while every external indicator stays green (upstream
    // measured four agents frozen at once, one for 23 hours). Verified on Claude Code 2.1.326 (2026-11-26): the
    // survey gate reads `if (env.CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY) return false`, so any non-empty value
    // suppresses it.
    const promptSuggestionEnv =
      'export CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1 && '
    // Disable Claude Code's in-place auto-updater for every spawned agent. A
    // running agent whose updater fires does an in-place global reinstall into the
    // shared package prefix; a half-completed update can leave a broken stub and
    // drop the bin symlink, corrupting the one install every agent resolves
    // through. Agents launch from a deliberately pinned install, so the updater
    // must never move it out from under a live process.
    const autoUpdaterEnv = 'export DISABLE_AUTOUPDATER=1 && '
    // shSingleQuote(model) (card b7fa5281): the model is POSIX single-quote ESCAPED, which both keeps
    // values like `claude-opus-4-8[1m]` (1M-context suffix) from being glob-expanded AND makes a `'`
    // in the value inert rather than a quote-break -> command injection. Same escape at the three
    // ANTHROPIC_MODEL env sites above.
    // EFFORT806-B: same escaping rationale, same "empty means omit" contract as
    // readAgentEffort() -- see that function for why this was missing entirely
    // until now (2026-09-02 audit finding B, effortLevel was dead config data).
    const effortFlag = effort ? `--effort ${shSingleQuote(effort)} ` : ''
    // Only the launch CWD changes for the EPERM fallback below. The generated
    // environment remains bound to the real agent directories.
    const buildLaunchCmd = (launchCwd: string) => `export PATH="/opt/homebrew/bin:$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin:$PATH" && ${unsetTokens} && ${autoUpdaterEnv}${byoUnsetEnv}${promptSuggestionEnv}${mcpEnv}${channelSetup}${apiKeyEnv}${claudeConfigEnv}${oauthTokenEnv}${providerEnv}cd "${launchCwd}" && ${claudeBin()} ${continueFlag}${skipFlag}--model ${shSingleQuote(model)} ${effortFlag}${channelFlag}`.trimEnd()
    // This fork (KISPROGI 6464 H1): the package guard once more, right before the spawn. The awaits above (3 s after
    // the kill) leave room for a package update to be applied in between; nothing is awaited from this check to the
    // spawn, and every in-process starter and the apply run in this one process, so the two cannot interleave. (The
    // watchdog, a separate process, re-checks after its spawn and withdraws a raced session.)
    const lateRefusal = packageGuardRefusal(name, dir)
    if (lateRefusal !== null) {
      logger.warn({ name, refusal: lateRefusal }, 'agent start refused by the package guard right before the spawn')
      return { ok: false, error: lateRefusal }
    }
    runTmux(null, ['new-session', '-d', '-s', session, buildLaunchCmd(dir)], { timeout: 10000 })

    logger.info({ name, session, channelDir: agentChannelDir }, 'Agent tmux session started')

    // A Claude Code regression can reject a trusted agent worktree with EPERM
    // before the channel plugin starts. Relaunch once from a fresh /tmp cwd;
    // only that newly-created directory may receive first-run dialog answers.
    if (hasChannel && name !== MAIN_AGENT_ID) {
      const epermDeadline = Date.now() + 14_000
      let epermRestarted = false
      let answering = false
      let blockedLogged = false
      const checkEperm = () => {
        if (Date.now() > epermDeadline) return
        let pane = ''
        try { pane = capturePane(session) ?? '' } catch { /* transient capture miss */ }
        if (!epermRestarted && /EPERM|[Oo]peration not permitted/.test(pane)) {
          epermRestarted = true
          try { runTmux(null, ['kill-session', '-t', exactTmuxTarget(session)], { timeout: 5000 }) } catch { /* already gone */ }
          try {
            // H1: up to 14 s after the start, so the whole guard again (the approval too: an update applied meanwhile
            // leaves a record the approval no longer names).
            const fallbackRefusal = packageGuardRefusal(name, dir)
            if (fallbackRefusal !== null) {
              logger.warn({ name, refusal: fallbackRefusal }, 'EPERM fallback relaunch refused by the package guard')
              return
            }
            const fallbackCwd = mkdtempSync(join(tmpdir(), `marveen-agent-${name}-`))
            // Upstream 9301a1dd (plan 4.4): a package agent's shell is EXPANDED into a real file (its imports would not
            // load from /tmp); any other agent gets the link as before. 'refused': the package files are missing or the
            // shell is broken; no context-less start, the owner gets a notice.
            if (prepareFallbackClaudeMd(name, dir, fallbackCwd) === 'refused') return
            runTmux(null, ['new-session', '-d', '-s', session, buildLaunchCmd(fallbackCwd)], { timeout: 10000 })
            logger.warn({ name, session, fallbackCwd }, 'Agent --channels EPERM in trusted dir; relaunched from /tmp fallback')
          } catch (err) {
            logger.error({ err, name, session }, 'EPERM /tmp fallback relaunch failed')
          }
          setTimeout(checkEperm, 1000)
          return
        }
        if (epermRestarted && !answering) {
          // TRUSTGATE901 (LOCAL, same rule as answerFirstRunGates): the fresh /tmp
          // cwd is exactly where the trust dialog appears, and on 2.1.326 the old
          // "1"/"2" + Enter here chose "No, exit" (measured). The accepting row is
          // read from the pane and re-verified after the move; an unknown shape
          // sends nothing (the channel-monitor alerts on the parked pane).
          // The welcome branch goes through detectsFirstRunGate too, so a pane
          // whose input box is already drawn (❯ prompt) gets no stray Enter.
          const gate = detectsFirstRunGate(pane)
          if (gate === 'trust' || gate === 'bypass-permissions') {
            answering = true
            void answerAcceptDialog(session, null, pane)
              .then((res) => {
                if (res === 'blocked' && !blockedLogged) {
                  blockedLogged = true
                  logger.warn({ name, session, gate }, 'EPERM fallback: first-run dialog without an unambiguous accept row under the cursor -- NO Enter sent')
                }
              })
              .catch((err) => { logger.warn({ err, name, session, gate }, 'EPERM fallback: first-run dialog answer failed') })
              .finally(() => { answering = false; setTimeout(checkEperm, 1000) })
            return
          } else if (gate === 'welcome') {
            try { runTmux(null, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 4000 }) } catch { /* ignore */ }
          }
        }
        // 2.1.296 renamed the banner to "Listening for messages from <x>" (upstream 21fc3eac).
        if (/Listening for (?:channel )?messages from/.test(pane)) return
        setTimeout(checkEperm, 1000)
      }
      setTimeout(checkEperm, 1500)
    }

    // After a restart with --continue, a session that's been idle for >24h
    // shows the "Resume from summary" modal before the prompt input is ready
    // (113.6k tokens at 2d age in observed cases). Until the operator either
    // sends a new prompt or dismisses the modal, every scheduled task and
    // every inter-agent message stalls because isSessionReadyForPrompt sees
    // a non-idle pane state. The pre-flight dismiss baked into
    // sendPromptToSession only fires on outgoing traffic -- so on a fresh
    // restart with no inbound, the modal can sit indefinitely.
    //
    // Fire a delayed dismiss after Claude Code has had time to render the
    // modal. 8 seconds is a comfortable margin in observed restarts (modal
    // typically appears within 4-6s). Survey-rating modals from prior
    // sessions can also be present, so dismiss both. Errors are swallowed
    // -- the outbound pre-flight remains the safety net if this misses.
    // Fire-and-forget: scheduleIdentitySetup only schedules delayed timers;
    // startAgentProcess stays synchronous (out of scope, per the conversion rules).
    void scheduleIdentitySetup(session, readAgentDisplayName(name))

    // Colleague auto-unlock (2026-06-22): mirror the main session's
    // post-respawn unlock probe for channel-having sub-agents. After a restart
    // the bun channel poller sometimes never attaches during the cold-start
    // window (observed fleet-wide after a managed restart: the TUI comes up but
    // bot.pid stays empty, so the agent goes deaf to inbound). The main session
    // self-heals because channel-monitor schedules schedulePluginUnlockAfterRespawn;
    // sub-agents had no such probe and stayed stuck until a manual /mcp kick.
    // Schedule the same probe here. It is gated on bun-absence (a healthy poller
    // is left untouched) and on an idle pane, so it never disturbs a colleague
    // mid-turn. Channel-less agents (hasChannel false) get no probe; MAIN never
    // takes this path (it comes up via channels.sh) but guard defensively.
    if (hasChannel && name !== MAIN_AGENT_ID) {
      schedulePluginUnlockAfterRespawn(session, provider.type)
    }

    return { ok: true }
  } catch (err) {
    logger.error({ err, name }, 'Failed to start agent tmux session')
    return { ok: false, error: 'Failed to start tmux session' }
  }
}

export async function stopAgentProcess(name: string): Promise<{ ok: boolean; error?: string }> {
  const session = agentSessionName(name)
  if (!isAgentRunning(name)) return { ok: false, error: 'Agent is not running' }

  const host = readAgentRemoteHost(name)

  try {
    runTmux(host, ['kill-session', '-t', exactTmuxTarget(session)], { timeout: 5000 })
    // LATENSKULCSARGV920 (upstream d2a380bf): the launch secrets do not outlive the stop. Without this a rotated key's
    // OLD value would stay on disk until the next start, for a stopped agent indefinitely.
    clearLaunchSecrets(name)
    await delay(2000)
    // Reap any orphaned plugin grandchild that tmux did not tear down. This is
    // a LOCAL pkill against this host's process table, so it only makes sense
    // for local agents; a remote agent is channel-less and its processes live
    // on the laptop, so skip it.
    if (!host) {
      try {
        const agentProvider = resolveAgentProvider(name)
        const dir = agentDir(name)
        reapChannelOrphans(agentProvider, dir, { tmuxPath: tmuxBin() })
      } catch (err) {
        logger.warn({ err, name }, 'post-stop channel-poller reap failed')
      }
    }
    logger.info({ name, session, host }, 'Agent tmux session stopped')
    return { ok: true }
  } catch (err) {
    logger.error({ err, name, session, host }, 'Failed to stop agent tmux session')
    return { ok: false, error: 'Failed to stop tmux session' }
  }
}

export function getAgentProcessInfo(name: string): { running: boolean; session?: string } {
  const running = isAgentRunning(name)
  if (!running) return { running: false }
  return {
    running: true,
    session: agentSessionName(name),
  }
}

// Cross-process respawn-coordination stamp (2026-08-06 audit). Both the dashboard
// (restartAgentProcess) and the external watchdog.sh can restart a sub-agent.
// Without a shared signal, watchdog can `tmux new-session` the same session during
// the dashboard's stop->start window -- a duplicate-session race. Mirrors the
// channel-respawn stamp (store/.channel-last-respawn). Best-effort: coordination is
// an optimisation, so a failed stamp write never fails the restart itself.
function stampAgentRespawn(name: string): void {
  try {
    writeFileSync(join(STORE_DIR, `.agent-${name}-last-respawn`), String(Math.floor(Date.now() / 1000)))
  } catch {
    /* ignore -- see comment above */
  }
}

export async function restartAgentProcess(name: string, opts: { fresh?: boolean } = {}): Promise<{ ok: boolean; pid?: number; error?: string }> {
  // Stamp BEFORE stopping so a concurrent watchdog.sh sees a fresh timestamp for
  // the whole stop->start window and defers instead of racing us to spawn the
  // same session (watchdog.sh checks store/.agent-<name>-last-respawn).
  stampAgentRespawn(name)
  // RESTARTRACE901 (ported from upstream Szotasz/marveen f78bfe63a, 2026-09-10):
  // hold the restart slot across BOTH halves. stopAgentProcess waits ~2s for
  // tmux to tear the session down, and for that window isAgentRunning() already
  // says false -- every liveness-driven supervisor (channel-monitor reconcile,
  // schedule-runner auto-start, reauth-healer) would otherwise start the agent
  // with ITS options and win the race. The respawn stamp above only covers
  // watchdog.sh; this covers the in-process supervisors. See restart-lock.ts.
  if (!beginRestart(name)) {
    return { ok: false, error: 'A restart is already in flight for this agent' }
  }
  try {
    // BELA 6891: startAgentProcess would refuse a follower with a broken link,
    // AFTER this function had already stopped it. Refuse before the stop, so a
    // restart (context guard, model fallback, dashboard) never turns a running
    // follower into a stopped one it cannot bring back.
    const followRefusal = followStartRefusal(name)
    if (followRefusal !== null) {
      logger.error({ name, refusal: followRefusal }, 'agent restart refused before stopping: its config follow link is broken')
      return { ok: false, error: followRefusal }
    }
    if (isAgentRunning(name)) {
      const stopResult = await stopAgentProcess(name)
      if (!stopResult.ok) return { ok: false, error: stopResult.error || 'Failed to stop running agent before restart' }
    }
    const started = await startAgentProcess(name, opts)
    // Losing the start race must NEVER read as success: the session that is up
    // is somebody else's, launched with somebody else's options, and a caller
    // that treats this as done (the context guard does) goes on to inject a
    // resume prompt into a session it did not create. Loud, and !ok.
    if (!started.ok && /already running/i.test(started.error ?? '')) {
      logger.error(
        { name, opts, error: started.error },
        'Restart lost the start race -- another supervisor started this agent inside the stop window',
      )
    }
    return started
  } finally {
    endRestart(name)
  }
}

// Claude Code occasionally pops a "How is Claude doing this session? (optional)"
// rating modal above the prompt input. The footer line still reads
// "bypass permissions on (shift+tab to cycle)" so detectPaneState() classifies
// the pane as idle, but the modal swallows the next keystroke and pinches off
// every scheduled prompt + agent message until a human dismisses it. We strip
// it pre-flight by sending "0" (Dismiss) when the marker is visible, so any
// caller writing a prompt has a clear input field.
const SURVEY_MODAL_RX = /How is Claude doing this session/

async function dismissSurveyModalIfPresent(session: string, host: string | null = null): Promise<void> {
  try {
    const pane = captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-p'])
    if (!SURVEY_MODAL_RX.test(pane)) return
    runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), '0'], { timeout: 5000 })
    // Modal close is one frame; settle window so the next send-keys lands in
    // the prompt input, not the now-stale modal handler.
    await delay(300)
    logger.info({ session }, 'Dismissed Claude Code session-rating modal before sending prompt')
  } catch (err) {
    logger.warn({ err, session }, 'Failed to probe/dismiss session-rating modal')
  }
}

// Resume dialogs (BELA 6227 item 4, PROGI 6226 (3b)). Until a resume dialog is answered, detectPaneState
// reads 'unknown' and every scheduled task / inter-agent message piles up behind it, so it is answered before
// a prompt is sent and after a (re)start. Claude Code 2.1.326 shows "Resume this conversation?" (Resume /
// Start a new conversation / Resume from summary); on the idle trigger the options have NO numbers and the
// focus can sit on "Start a new conversation", so the old "1" + Enter could start a NEW conversation: the main
// agent would lose its context. The old numbered "This session is <age> old" dialog still exists on another
// path. The old trigger was any "Resume from summary" text anywhere on screen, quoted text included.
// Now (pane-state detectsResumeDialog / resumeDialogKeys): only a dialog in the live region, answered from the
// pane: "Resume from summary" when offered, otherwise "Resume", never "Start a new conversation", re-checked
// after the move before Enter (answerDialogFromPane). An uncertain shape gets NO key and is escalated (BELA
// first, the owner if it stays).
const resumeDialogBlocked = new Set<string>()
const resumeDialogFooterAlerted = new Set<string>()
// PROGI 6252 (C): "Resume from summary" is refused within 1000 ms of the dialog appearing; wait a bit more
// before any key, and as long again before judging the result (A).
export const RESUME_DIALOG_SETTLE_MS = 1200

export type ResumeDialogOutcome = 'absent' | 'answered' | 'dismissed' | 'blocked' | 'alerted'

// PROGI 6273 (a): one handler run per session at a time. sendPromptToSession calls it under the pane's send
// lane, but scheduleIdentitySetup (+8 s) and the channel-monitor resume path (+2 s) call it without that lock;
// two interleaved runs could slip one's move (or nudge) between the other's re-check and Enter, and on the
// resume trigger the Enter could then land on "Start a new conversation".
// A second caller WAITS for the running handler and gets its outcome, sending no key itself (PROGI 6284): an
// immediate 'skipped' was taken as "handled" by sendPromptToSession, and a forceSend scheduled task
// (waitForIdle false) then typed its prompt + Enter while the first run was still in its settle or its move,
// so that Enter landed on whatever row had the focus, possibly "Start a new conversation".
// BELA 6297 / PROGI 6294 (A): the model-consent handler runs under the SAME per-session lock. Two different
// dialog handlers interleaved on one pane are as unsafe as two runs of one: the consent handler's Down could
// land while the resume handler sits between its re-check and its Enter (or the other way round), so that
// Enter would confirm a row nobody chose. The rule per session:
//   - the same kind is running: wait for it and take its outcome, sending no key (the PROGI 6284 contract);
//   - the other kind is running: wait for it to finish, then run (its own fresh capture decides);
//   - nothing running: run.
// Every handler run is bounded (each step has a timeout, every exception is swallowed inside the handler) and
// the entry is removed in a finally, so a waiter cannot hang on it.
type DialogHandlerKind = 'resume' | 'model-consent'
const dialogHandlerInFlight = new Map<string, { kind: DialogHandlerKind; run: Promise<unknown> }>()

async function runDialogHandlerExclusive<T>(
  session: string,
  host: string | null,
  kind: DialogHandlerKind,
  handler: () => Promise<T>,
): Promise<T> {
  const lockKey = `${host ?? ''}\u0000${session}`
  for (;;) {
    const running = dialogHandlerInFlight.get(lockKey)
    if (!running) break
    if (running.kind === kind) {
      logger.info({ session, kind }, 'Dialog handler of this kind already running for this session: waiting for its outcome (no keys)')
      return running.run as Promise<T>
    }
    logger.info({ session, kind, running: running.kind }, 'Another dialog handler is running for this session: waiting for it before probing')
    await running.run.catch(() => undefined)
  }
  const run: Promise<T> = handler().finally(() => {
    if (dialogHandlerInFlight.get(lockKey)?.run === run) dialogHandlerInFlight.delete(lockKey)
  })
  dialogHandlerInFlight.set(lockKey, { kind, run })
  return run
}

export async function dismissResumeSummaryModalIfPresent(
  session: string,
  host: string | null = null,
  io: FirstRunPaneIo = TMUX_FIRST_RUN_IO,
): Promise<ResumeDialogOutcome> {
  return runDialogHandlerExclusive(session, host, 'resume', () => dismissResumeDialogLocked(session, host, io))
}

async function dismissResumeDialogLocked(
  session: string,
  host: string | null,
  io: FirstRunPaneIo,
): Promise<ResumeDialogOutcome> {
  const escKey = `resume-dialog-blocked:${session}`
  let unseenAfterEnter = false
  try {
    let pane = io.capture(session, host)
    let kind = pane != null ? detectsResumeDialog(pane) : null
    if (kind == null) {
      // (E) the dialog under a visible idle footer: an alert, never a key.
      if (pane != null && resumeDialogUnderIdleFooter(pane)) {
        if (!resumeDialogFooterAlerted.has(session)) {
          resumeDialogFooterAlerted.add(session)
          const text = `A(z) ${session} session kepernyojen egy "Resume this conversation?" dialogus latszik, de alatta az ures beviteli sor is: ezt az alakot nem valaszolom meg automatikusan. Nezd meg: tmux attach -t ${session}; ha tenyleg fent van, a nyilakkal a "Resume from summary" (vagy a "Resume") sor, majd Enter, vagy Esc (folytatja, uj beszelgetest nem indit).`
          escalateToOwner({ key: `resume-dialog-footer:${session}`, belaText: `[resume-dialog] ${text}`, ownerText: `⚠️ ${text} BÉLA mar ertesitve volt errol, de nem oldodott meg.` })
        }
        return 'alerted'
      }
      if (pane != null) {
        if (resumeDialogBlocked.delete(session)) clearOwnerEscalation(escKey)
        if (resumeDialogFooterAlerted.delete(session)) clearOwnerEscalation(`resume-dialog-footer:${session}`)
      }
      return 'absent'
    }
    // (C) no key before the dialog has been up for more than a second.
    await io.wait(RESUME_DIALOG_SETTLE_MS)
    pane = io.capture(session, host)
    kind = pane != null ? detectsResumeDialog(pane) : null
    if (kind == null) return 'absent'
    let res = await (async (): Promise<'answered' | 'blocked'> => {
      const keys = resumeDialogKeys(pane as string)
      if (keys == null) return 'blocked'
      // (B) the cursor already on the target but the footer asks for an arrow first: an Enter would be
      // swallowed. Nudge (Up on the first row is a no-op; otherwise Up then Down), re-check, then Enter.
      if (keys.length === 1 && resumeDialogNeedsArrow(pane as string)) {
        const nudge = resumeDialogNudgeKeys(pane as string)
        if (nudge == null) return 'blocked'
        for (const k of nudge) { io.send(session, host, k); await io.wait(ACCEPT_DIALOG_KEY_GAP_MS) }
        await io.wait(ACCEPT_DIALOG_VERIFY_MS)
        const again = io.capture(session, host)
        if (again == null || resumeDialogNeedsArrow(again)) return 'blocked'
        const k2 = resumeDialogKeys(again)
        if (k2 == null || k2.length !== 1) return 'blocked'
        io.send(session, host, 'Enter')
        return 'answered'
      }
      return answerDialogFromPane(session, host, pane as string, resumeDialogKeys, io)
    })()
    if (res === 'answered') {
      // (A) judge the result: an Enter can be swallowed or refused silently; a dialog still up is 'blocked'.
      await io.wait(RESUME_DIALOG_SETTLE_MS)
      const after = io.capture(session, host)
      if (after != null && detectsResumeDialog(after) == null) {
        logger.info({ session, kind }, 'Answered the Claude Code resume dialog from the pane (summary when offered, else resume; never a new conversation)')
        if (resumeDialogBlocked.delete(session)) clearOwnerEscalation(escKey)
        return 'answered'
      }
      res = 'blocked'
      // PROGI 6273 (c): an unreadable pane after the Enter is not evidence the Enter failed; if it did take
      // (e.g. the summary /compact is running), an Esc would interrupt it. No Esc then, only the escalation.
      unseenAfterEnter = after == null
      logger.warn({ session, kind, unseenAfterEnter }, 'Resume dialog still up (or unreadable) after the Enter')
    }
    // (D) uncertain shape, a move that did not land, or an Enter that did not take: Esc first (on the
    // "Resume this conversation?" dialog Esc is dismiss / resume, never a new conversation), then look again.
    // The old numbered dialog gets no Esc (its Esc is not read from the source): straight to escalation.
    if (kind === 'resume-conversation' && !unseenAfterEnter) {
      io.send(session, host, 'Escape')
      await io.wait(RESUME_DIALOG_SETTLE_MS)
      const afterEsc = io.capture(session, host)
      if (afterEsc != null && detectsResumeDialog(afterEsc) == null) {
        logger.warn({ session }, 'Resume dialog not answerable from the pane: dismissed with Esc (resumes, no new conversation)')
        if (resumeDialogBlocked.delete(session)) clearOwnerEscalation(escKey)
        return 'dismissed'
      }
    }
    logger.warn({ session, kind }, 'Resume dialog in a shape not understood, the Enter did not take and Esc did not close it: escalating')
    if (!resumeDialogBlocked.has(session)) {
      resumeDialogBlocked.add(session)
      const text = `A(z) ${session} session egy "Resume this conversation?" (folytatas) dialoguson all, es automatikusan nem tudtam lezarni (az alakot nem ismertem fel biztosan, vagy az Enter / Esc nem hatott). Valaszd ki kezzel: tmux attach -t ${session}, a nyilakkal a "Resume from summary" (vagy ha nincs, a "Resume") sort, majd Enter, vagy Esc (folytatja, uj beszelgetest nem indit). Addig a session nem kap uzenetet.`
      escalateToOwner({
        key: escKey,
        belaText: `[resume-dialog] ${text}`,
        ownerText: `⚠️ ${text} BÉLA mar ertesitve volt errol, de nem oldodott meg.`,
      })
    }
    return 'blocked'
  } catch (err) {
    logger.warn({ err, session }, 'Failed to probe/answer the resume dialog')
    return 'blocked'
  }
}

// Runtime backstop for the model overage-consent dialog ("Fable 5 now uses
// usage credits" -- see detectsModelConsentDialog in pane-state.ts for the
// full anatomy and the drift root cause). The stampFableOverageConsent
// pre-seed normally prevents the dialog entirely; this handler covers the
// windows the seed cannot reach (a config root that had no oauthAccount yet,
// a future consent-key version bump). Unlike the generic dismissals above it
// must NOT send a bare Enter: the dialog's default option SWITCHES the model
// to Sonnet. It actively selects option 1 ("Continue with <configured
// model>") -- number first, then confirm, mirroring answerFirstRunGates. The
// keystrokes only ever fire when the specific dialog is visibly on screen
// (pure detector, quoted-text-proof), so this adds no blind-injection surface.
// BELA 6227 item 5 / PROGI 6226 (3a): the answer is read from the pane (modelConsentKeys): only a single
// "Continue with ..." row is ever chosen, re-checked after the move (answerDialogFromPane); never a buy /
// turn on / re-enable / admin-request / upgrade row, and never the switch row. When no such row exists the
// dialog is left as it is, NO key is sent, and the owner is asked (BELA first). The result tells the caller
// whether a bare Enter that follows would land on the dialog: on 'blocked' it must not be sent (the default
// focus is the switch row, so that Enter would switch the model).
// BELA 6297 / PROGI 6294 (A), PoC 6287: the binary refuses an Enter that comes too soon after the dialog
// mounts and remounts it with the focus back on the switch row. The old handler reported 'answered' 300 ms
// after its Enter without looking, so the channel-monitor stuck path then sent its bare Enter onto "Switch to
// ... and continue": a model switch. Now: no key before the dialog has been up for MODEL_CONSENT_SETTLE_MS,
// and after the Enter the pane is captured again; a dialog still up (or a pane that cannot be read) is
// 'blocked' (the callers send no Enter) and escalated. No retry and no Escape: Escape on this dialog is
// recorded as a refusal and the CLI continues on the fallback model (FABLEFALL1).
// The handler runs under the shared per-session dialog lock (runDialogHandlerExclusive).
export const MODEL_CONSENT_SETTLE_MS = RESUME_DIALOG_SETTLE_MS
const modelConsentBlocked = new Set<string>()

export async function dismissModelConsentDialogIfPresent(
  session: string,
  host: string | null = null,
  io: FirstRunPaneIo = TMUX_FIRST_RUN_IO,
): Promise<'absent' | 'answered' | 'blocked'> {
  return runDialogHandlerExclusive(session, host, 'model-consent', () => dismissModelConsentDialogLocked(session, host, io))
}

async function dismissModelConsentDialogLocked(
  session: string,
  host: string | null,
  io: FirstRunPaneIo,
): Promise<'absent' | 'answered' | 'blocked'> {
  const escKey = `model-consent-blocked:${session}`
  const clearBlocked = () => { if (modelConsentBlocked.delete(session)) clearOwnerEscalation(escKey) }
  try {
    let pane = io.capture(session, host)
    if (pane == null || !detectsModelConsentDialog(pane)) {
      if (pane != null) clearBlocked()
      return 'absent'
    }
    // (A1) no key while the dialog may still refuse it.
    await io.wait(MODEL_CONSENT_SETTLE_MS)
    pane = io.capture(session, host)
    if (pane == null) {
      // Seen a moment ago, unreadable now: no key on a pane that cannot be read, and no alarm for a capture
      // hiccup; 'blocked' keeps the caller's Enter back, the next probe looks again.
      logger.warn({ session }, 'Model consent dialog seen, then the pane could not be read: no key this round')
      return 'blocked'
    }
    if (!detectsModelConsentDialog(pane)) { clearBlocked(); return 'absent' }
    let reason: 'no-row' | 'move-missed' | 'refused' | 'unseen' = 'no-row'
    // BELA 6313: the escalation says exactly what was sent. A planned move (Down / Up) goes out before the
    // re-check, so a move that did not land is not "nothing pressed".
    const planned = modelConsentKeys(pane)
    const res = await answerDialogFromPane(session, host, pane, modelConsentKeys, io)
    if (res === 'answered') {
      // (A2) judge the result: a refused Enter leaves the dialog up with the focus on the switch row.
      await io.wait(MODEL_CONSENT_SETTLE_MS)
      const after = io.capture(session, host)
      if (after != null && !detectsModelConsentDialog(after)) {
        logger.info({ session }, 'Answered the model usage-credit consent dialog: "Continue with" (the configured model kept), never a purchase or the switch row')
        clearBlocked()
        return 'answered'
      }
      reason = after == null ? 'unseen' : 'refused'
      logger.warn({ session, reason }, 'Model consent dialog still up (or unreadable) after the Enter on "Continue with": no further key, escalating')
    } else {
      if (planned != null && planned.length > 1) reason = 'move-missed'
      logger.warn({ session, reason }, 'Model usage-credit consent dialog without a single "Continue with" row (or the move did not land): no Enter sent, escalating')
    }
    if (!modelConsentBlocked.has(session)) {
      modelConsentBlocked.add(session)
      const what = reason === 'no-row'
        ? 'nincs rajta biztonsagosan valaszthato "Continue with" sor (vasarlas / bekapcsolas / admin-kerelem vagy modellvaltas lenne), ezert egyetlen billentyut sem nyomtam'
        : reason === 'move-missed'
          ? 'a "Continue with" sor fele egy nyilat kuldtem, de a kurzor nem ert oda (vagy a dialogus kozben megvaltozott), ezert Entert NEM nyomtam'
          : reason === 'refused'
            ? 'a "Continue with" sorra Entert kuldtem, de a dialogus fent maradt (a Claude Code elutasitotta, a fokusz a modellvalto soron lehet)'
            : 'a "Continue with" sorra Entert kuldtem, de utana a kepernyot nem tudtam kiolvasni, ezert nem tudom, hogy hatott-e'
      const text = `A(z) ${session} session a modell-hasznalati (usage credits) dialoguson all, es ${what}. Ebben a korben tobb billentyut nem kuldok; a kovetkezo kezbesitesi probak (pl. az utemezo percenkenti ujraprobalasa) ugyanigy, csak a "Continue with" sort celozva, ellenorzott mozgassal ujra megprobalhatjak. Ha nem oldodik meg: tmux attach -t ${session}, a nyilakkal valassz, majd Enter. Addig a session nem kap uzenetet.`
      escalateToOwner({
        key: escKey,
        belaText: `[model-consent] ${text}`,
        ownerText: `⚠️ ${text} BÉLA mar ertesitve volt errol, de nem oldodott meg.`,
      })
    }
    return 'blocked'
  } catch (err) {
    logger.warn({ err, session }, 'Failed to probe/answer model usage-credit consent dialog')
    return 'blocked'
  }
}

// Walk a session out of the Claude Code FIRST-RUN dialog chain (folder-trust,
// bypass-permissions acceptance, theme picker, welcome screen), answering each
// dialog the way scripts/channels.sh's startup guard does for the main
// session: trust / bypass -> the accepting row read from the pane
// (answerAcceptDialog, TRUSTGATE901: never by number), theme/welcome -> Enter
// (accept default / continue). The login picker is NEVER answered -- nobody
// can authenticate on the operator's behalf -- so it is returned for the
// caller to alert on, and an unrecognised trust / bypass shape is returned as
// 'blocked' (nothing sent) for the caller to alert on.
//
// Escape is deliberately NOT used anywhere here: on the trust/bypass dialogs
// Escape selects "No, exit" and quits the TUI, which is exactly the
// respawn-loop failure the channel-monitor's generic menu recovery would cause
// on these panes (hence the detectsFirstRunGate carve-out at its call site).
//
// Bounded walk: the chain is at most a handful of dialogs; each answered
// dialog gets a settle delay before the re-capture. Returns 'cleared' when at
// least one dialog was answered and none remains, 'login' when the login
// picker is (or becomes) the blocker, 'unchanged' when no gate was present.
const FIRST_RUN_ANSWER_MAX_STEPS = 6
const FIRST_RUN_ANSWER_SETTLE_MS = 1500
const ACCEPT_DIALOG_KEY_GAP_MS = 150
const ACCEPT_DIALOG_VERIFY_MS = 700

// TRUSTGATE901 (upstream ef83f266, ported, with the re-check the main session's
// guard in scripts/channels.sh does): answer a folder-trust or bypass-permissions
// dialog from the pane it is showing. Measured on Claude Code 2.1.326: both
// dialogs open on a highlighted, unnumbered "No, exit"; Enter, "1"+Enter and
// "2"+Enter all EXIT the session, Down+Enter accepts. So:
//   - the keys come from firstRunAcceptKeys(pane); null -> 'blocked', NOTHING sent;
//   - when the selection has to move, the moves are sent, the pane is captured
//     again, and Enter goes ONLY if the cursor now sits on the accepting row
//     (firstRunAcceptKeys(again) is exactly ['Enter']). A move that did not land
//     (lag, a redraw, a different layout) ends in 'blocked' with the dialog
//     still open, never in a confirmed "No, exit".
// Exported for unit tests (the tmux layer is injectable).
export interface FirstRunPaneIo {
  capture: (session: string, host: string | null) => string | null
  send: (session: string, host: string | null, key: string) => void
  wait: (ms: number) => Promise<void>
}
const TMUX_FIRST_RUN_IO: FirstRunPaneIo = {
  capture: (s, h) => capturePane(s, h),
  send: (s, h, key) => { runTmux(h, ['send-keys', '-t', exactTmuxTarget(s), key], { timeout: 5000 }) },
  wait: delay,
}

export async function answerAcceptDialog(
  session: string,
  host: string | null,
  pane: string,
  io: FirstRunPaneIo = TMUX_FIRST_RUN_IO,
): Promise<'answered' | 'blocked'> {
  return answerDialogFromPane(session, host, pane, firstRunAcceptKeys, io)
}

// The general form (BELA 6227 item 4): the keys come from `keysFor(pane)`, and after any move the pane is
// captured again and Enter goes only if `keysFor(again)` is exactly ['Enter'] (the cursor sits on the target).
export async function answerDialogFromPane(
  session: string,
  host: string | null,
  pane: string,
  keysFor: (pane: string) => string[] | null,
  io: FirstRunPaneIo = TMUX_FIRST_RUN_IO,
): Promise<'answered' | 'blocked'> {
  const keys = keysFor(pane)
  if (keys == null) return 'blocked'
  const moves = keys.slice(0, -1)
  if (moves.length > 0) {
    for (const k of moves) {
      io.send(session, host, k)
      await io.wait(ACCEPT_DIALOG_KEY_GAP_MS)
    }
    await io.wait(ACCEPT_DIALOG_VERIFY_MS)
    const again = io.capture(session, host)
    const next = again != null ? keysFor(again) : null
    if (next == null || next.length !== 1 || next[0] !== 'Enter') return 'blocked'
  }
  io.send(session, host, 'Enter')
  return 'answered'
}

export async function answerFirstRunGates(
  session: string,
  host: string | null = null,
  io: FirstRunPaneIo = TMUX_FIRST_RUN_IO,
): Promise<'cleared' | 'login' | 'unchanged' | 'blocked'> {
  let acted = false
  for (let i = 0; i < FIRST_RUN_ANSWER_MAX_STEPS; i++) {
    const pane = io.capture(session, host)
    const gate: FirstRunGateKind | null = pane != null ? detectsFirstRunGate(pane) : null
    if (gate == null) return acted ? 'cleared' : 'unchanged'
    if (gate === 'login') return 'login'
    try {
      if (gate === 'trust' || gate === 'bypass-permissions') {
        // TRUSTGATE901: never by number, never by default (see answerAcceptDialog).
        // `pane` is non-null here (gate came from it).
        const res = await answerAcceptDialog(session, host, pane as string, io)
        if (res === 'blocked') {
          // Unrecognised layout, or the move did not land on the accepting row.
          // Enter confirms whatever is highlighted and Escape is "No, exit", so
          // there is no safe key to send: park and let the caller alert a human.
          logger.warn({ session, gate },
            'first-run dialog: no unambiguous accept option under the cursor -- parking, NO Enter sent')
          return 'blocked'
        }
      } else {
        // theme / welcome: Enter accepts the highlighted default and moves on.
        io.send(session, host, 'Enter')
      }
    } catch (err) {
      logger.warn({ err, session, gate }, 'first-run gate: answer keystroke failed')
      return acted ? 'cleared' : 'unchanged'
    }
    acted = true
    logger.info({ session, gate, step: i }, 'first-run gate: answered dialog')
    await io.wait(FIRST_RUN_ANSWER_SETTLE_MS)
  }
  return acted ? 'cleared' : 'unchanged'
}

// Post-(re)start identity setup. Every freshly spawned Claude Code session is
// given `/name` so it is identifiable. (`/remote-control` was dropped: the
// operator no longer uses Remote Control, and the agent's inference-only OAuth
// token can't satisfy it anyway.) Pure helper for the exact slash commands so
// they are unit-tested; scheduleIdentitySetup wires them to tmux after a wait.
export function identitySlashCommands(displayName: string): string[] {
  return [`/name ${displayName}`]
}

// Delays mirror the observed Claude Code first-render timing: the first-run /
// resume modals appear within ~4-6s, so dismiss at 8s; the prompt input is
// reliably ready ~5s after that.
const MODAL_DISMISS_DELAY_MS = 8000
const IDENTITY_SEND_DELAY_MS = 5000

// Schedule the identity setup for a freshly (re)spawned session: once it has
// had time to render, dismiss any first-run/resume modals, then send `/name`.
// Shared by startAgentProcess and the channel-monitor recovery respawns
// (resumeMarveenSession / respawnMarveenSessionFresh), which previously left the
// main session without its identity after auto-recovery. Fire-and-forget; all
// errors are swallowed/logged so a missed setup never tears down the caller.
export async function scheduleIdentitySetup(session: string, displayName: string, host: string | null = null): Promise<void> {
  // Deterministic "setup in flight" signal for whoever must not type into the
  // pane at the same moment (the context guard's first resume -- KISPROGI 7350
  // L2). Cleared in the inner finally; bounded by IDENTITY_SETUP_MAX_MS anyway.
  const identityToken = markIdentitySetupPending(session)
  setTimeout(() => {
    void (async () => {
      try {
        await dismissSurveyModalIfPresent(session, host)
        await dismissResumeSummaryModalIfPresent(session, host)
        await dismissModelConsentDialogIfPresent(session, host)
      } catch (err) {
        logger.warn({ err, session }, 'Post-restart modal dismiss failed')
      }
      setTimeout(() => {
        void (async () => {
          try {
            for (const cmd of identitySlashCommands(displayName)) {
              runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), cmd, 'Enter'], { timeout: 5000 })
              await delay(1000)
            }
            logger.info({ session, displayName }, 'Set session /name')
          } catch (err) {
            logger.warn({ err, session, displayName }, 'Failed to set session /name')
          } finally {
            markIdentitySetupDone(session, identityToken)
          }
        })()
      }, IDENTITY_SEND_DELAY_MS)
    })()
  }, MODAL_DISMISS_DELAY_MS)
}

// How many follow-up actions (retry-Enter OR clear-and-resend)
// sendPromptToSession() is willing to fire when the post-send capture says
// the prompt is still parked in the input box. The verbatim path lands on the
// first or second extra Enter; the placeholder clear-and-resend path needs a
// little more headroom because a resend can itself occasionally park (the
// observed convergence was placeholder -> resend -> verbatim/placeholder ->
// resend -> submitted, i.e. up to ~3 cycles). Four bounds the loop well past
// the empirical worst case (which converged within 5 in a 12/12 proof) while
// still giving a logged give-up so a pathologically stuck pane does not spin
// indefinitely.
const SUBMIT_RETRY_MAX_ATTEMPTS = 4
// Wait between sending an Enter and re-capturing the pane. Long enough
// for tmux to flush the keystroke into the Claude Code TUI and for
// the TUI to either transition to busy (turn started) or stay idle
// with the parked text (still stuck). Empirically 300ms is past the
// frame-render gap detectPaneState already guards against.
const SUBMIT_RETRY_POLL_MS = 300

// Pre-flight wait-until-idle gate (root-cause fix for the busy-stuck class).
// Before streaming chunks we poll the pane and wait for it to return to the
// 'idle' state. Sending while the target is mid-turn (footer `esc to
// interrupt`) is the condition the stuck-input incidents correlated with: the
// typed text + trailing Enter can be parked in the input box (verbatim or as a
// `[Pasted text #N]` stub) and only "land" much later, so a delegated prompt
// sits unsubmitted until a human presses Enter. Waiting for idle removes that
// condition for EVERY caller of sendPromptToSession (router, scheduler,
// channel-monitor, /login, worker) rather than relying on each caller to gate
// itself -- and it closes the check->send TOCTOU gap where a caller's own
// readiness check passed but the agent started a turn before the bytes landed.
//
// Budget: poll every PANE_IDLE_POLL_MS up to PANE_IDLE_WAIT_TIMEOUT_MS total.
// The timeout is generous on purpose -- it must NOT truncate a legitimately
// long turn into a premature "give up and send anyway". 12s comfortably spans
// the inter-turn gaps and short tool-calls we observe between a turn's visible
// completion and the input box settling, while still bounding the wait so a
// genuinely long-running turn does not block the 5s router / 60s scheduler tick
// indefinitely. On timeout we proceed best-effort: the existing post-send
// retry loop (decideSubmitFollowup) remains the backstop, and a hard-busy
// session that never idles must still receive its prompt eventually.
const PANE_IDLE_WAIT_TIMEOUT_MS = 12_000
const PANE_IDLE_POLL_MS = 300

// Block until the session's pane looks idle, or the budget elapses. Returns
// true if idle was observed, false on timeout-still-busy (caller proceeds
// best-effort). Reuses the shared paneLooksIdle predicate -- the SAME rule the
// readiness check and the auto-restart idle-guard use -- so the busy regex is
// never re-inlined here. A capture failure is treated as "not yet idle" and we
// keep polling within the budget (a transient tmux hiccup should not be read as
// idle and let us blast a prompt into a busy pane).
export async function waitForPaneIdle(
  session: string,
  host: string | null = null,
  timeoutMs: number = PANE_IDLE_WAIT_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const pane = capturePane(session, host)
    if (pane != null && paneLooksIdle(pane)) return true
    if (Date.now() >= deadline) return false
    await delay(PANE_IDLE_POLL_MS)
  }
}

// Pre-flight buffer clear, used when shouldClearTruncatedPreamble flags a stale
// preamble. This used to send a single Ctrl-U, which is a no-op whenever the
// cursor sits at offset 0 of the buffer -- the normal state for text that
// arrived via send-keys (see parkedClearSequence). A failed pre-flight clear is
// worse than none: the prompt about to be typed is APPENDED to the stale text
// instead of replacing it, which is how a box accumulates tick after tick until
// nothing can be submitted at all. Keys are sent by name (no `-l` literal flag)
// so tmux interprets them as control sequences.
// How many times the clear is attempted before we accept that the box will not
// empty. Each pass re-reads the row count, so a partially-cleared multi-row
// buffer gets a correctly-sized second sequence.
const CLEAR_INPUT_MAX_ATTEMPTS = 3

export async function clearInputBuffer(session: string, host: string | null = null): Promise<boolean> {
  for (let attempt = 1; attempt <= CLEAR_INPUT_MAX_ATTEMPTS; attempt++) {
    try {
      const pane = capturePane(session, host)
      for (const key of parkedClearSequence(pane != null ? parkedInputRowCount(pane) : 0)) {
        runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), key], { timeout: 5000 })
      }
      // Settle briefly so the next send-keys lands in the freshly cleared
      // buffer rather than racing the clear.
      await delay(100)
      // VERIFY (2026-09-04 incident): the clear used to be fire-and-forget. On
      // 09-03 the clear-scheduled path fired, left a truncated fragment of the
      // parked tick behind, and that leftover no longer matched any delivery
      // wrapper -- so every later restart decision read machineOrigin=false and
      // deferred. The session sat wedged 25.4h. An unverified clear is the actual
      // root cause; the restart hard cap only bounds the damage.
      //
      // A `null` capture (2026-09-08 Codex review: the original upstream fix
      // treated this as success) means the pane could not be READ, not that it
      // is empty -- claiming success here would be exactly the same kind of
      // unverified "cleared" report the 09-03 wedge was caused by. Fall through
      // to the retry/failure path instead; only an ACTUAL empty read counts.
      const after = capturePane(session, host)
      if (after != null && stuckInputSignature(after) == null) return true
    } catch (err) {
      logger.warn({ err, session, attempt }, 'Failed to clear pane input buffer before send')
      return false
    }
    logger.warn(
      { session, attempt, max: CLEAR_INPUT_MAX_ATTEMPTS },
      'Input buffer still not empty after clear (or could not be read back) -- retrying',
    )
  }
  logger.error(
    { session },
    'Input buffer could not be emptied -- a leftover fragment stays parked (escalation will have to restart the pane)',
  )
  return false
}

// How many Ctrl-C presses the placeholder-discard will attempt before giving
// up. Empirically a single Ctrl-C discards a `[Pasted text #N]` stub (and
// expanded verbatim text) and returns to the empty prompt; the extra presses
// cover a frame race where the first one was eaten mid-render.
const PLACEHOLDER_DISCARD_MAX = 3
// Settle window after a Ctrl-C so the next capture reflects the cleared box.
const PLACEHOLDER_DISCARD_SETTLE_MS = 450
// How long a press waits for the input box to be REDRAWN before the clear stops
// pressing (upstream fc014409, ported). Upstream measured on a loaded host that
// the box still showed the stub 450 ms after each press, so presses 2 and 3 went
// onto a box the TUI had already emptied, and Ctrl-C on an empty box QUITS the
// session. A frame identical to the pressed one proves nothing.
const PLACEHOLDER_REDRAW_WAIT_MS = 3000
// LOCAL: the wait is counted in settle polls (7 x 450 ms = 3.15 s) rather than
// against the wall clock, so it is the same bound and deterministic under test.
const PLACEHOLDER_REDRAW_POLLS = Math.ceil(PLACEHOLDER_REDRAW_WAIT_MS / PLACEHOLDER_DISCARD_SETTLE_MS)

// The tmux seam of discardPlaceholderBuffer (injectable for unit tests).
export interface PlaceholderDiscardIo {
  capture: (session: string, host: string | null) => string | null
  send: (session: string, host: string | null, key: string) => void
  wait: (ms: number) => Promise<void>
}
const TMUX_PLACEHOLDER_IO: PlaceholderDiscardIo = {
  capture: (s, h) => capturePane(s, h),
  send: (s, h, key) => { runTmux(h, ['send-keys', '-t', exactTmuxTarget(s), key], { timeout: 5000 }) },
  wait: delay,
}

// Discard a `[Pasted text #N]` placeholder (or the verbatim text it expands
// into) from the input box with Ctrl-C, then confirm the box no longer holds
// the placeholder. Ctrl-U is deliberately NOT used: it is proven NOT to clear
// a paste placeholder, and on a multi-row verbatim buffer it only clears the
// row the cursor sits on. Ctrl-C is the only key that reliably empties the box.
//
// SAFETY: Ctrl-C on an EMPTY Claude Code box quits the TUI, and on a BUSY pane
// it interrupts the live turn. This helper must therefore only ever be called
// when a placeholder is CONFIRMED present (box non-empty, not busy) -- which
// detectsPastePlaceholder guarantees at the call site. Before each press the
// pane is re-checked, and (fc014409) after each press the box must be seen
// REDRAWN (its text differs from the pressed frame) before another press is
// even considered; a box that is not redrawn within PLACEHOLDER_REDRAW_WAIT_MS
// ends the clear with false and no further Ctrl-C. LOCAL: a failed capture also
// stops the clear (no blind press on an unseen box). Returns true if the
// placeholder was cleared. Exported for unit tests.
export async function discardPlaceholderBuffer(
  session: string,
  host: string | null = null,
  io: PlaceholderDiscardIo = TMUX_PLACEHOLDER_IO,
): Promise<boolean> {
  let pane = io.capture(session, host)
  for (let i = 0; i < PLACEHOLDER_DISCARD_MAX; i++) {
    if (pane == null) {
      logger.warn({ session, presses: i }, 'discardPlaceholderBuffer: pane capture failed; stopping (no blind Ctrl-C)')
      return false
    }
    // Stop pressing once the stub is gone -- a further Ctrl-C on an empty box
    // would quit the TUI.
    if (!detectsPastePlaceholder(pane)) return true
    try {
      io.send(session, host, 'C-c')
    } catch (err) {
      logger.warn({ err, session }, 'discardPlaceholderBuffer: Ctrl-C send failed')
      return false
    }
    // Another press only on a box redrawn SINCE this press that still holds the
    // stub (checked at the loop top).
    const pressedBox = inputBoxText(pane)
    let polls = 0
    do {
      await io.wait(PLACEHOLDER_DISCARD_SETTLE_MS)
      pane = io.capture(session, host)
      polls++
    } while (pane != null && inputBoxText(pane) === pressedBox && polls < PLACEHOLDER_REDRAW_POLLS)
    if (pane != null && inputBoxText(pane) === pressedBox) {
      logger.warn({ session, presses: i + 1, waitedMs: polls * PLACEHOLDER_DISCARD_SETTLE_MS }, 'discardPlaceholderBuffer: input box not redrawn since the press; no further Ctrl-C')
      return false
    }
  }
  return pane != null && !detectsPastePlaceholder(pane)
}

// Cap on how many extra characters a single chunk boundary may absorb while
// sliding past a leading '-'. Keeps a long run of dashes from inflating one
// chunk past the paste-detector threshold.
export const TMUX_CHUNK_MAX_SLIDE = 8

// One `send-keys -l` chunk (and the index it ends at) for streaming `oneLine`
// into a pane from `start`. Exported so the two tmux CLI-argument quirks it
// handles can be tested without a live pane:
//   - a chunk that STARTS with '-' parses as a flag ("unknown flag -s" on
//     Hungarian suffixes like -szal/-vel/-ban). The boundary slides up to
//     `maxSlide` chars past a '-' that would start the next chunk; if the cap is
//     reached, a space is prepended (unchanged behaviour).
//   - a chunk that ENDS with ';' loses that ';' (BORITEKVESZ927, upstream
//     32ee1eea; reproduced here on tmux 3.6). Upstream slides the boundary and,
//     when it cannot (a prompt-final ';', or a run of more than 8 ';'), appends
//     a space -- which changes the text. Local adaptation: the chunk goes
//     through protectTrailingSemicolon instead (a trailing ';' becomes '\;',
//     tmux consumes the backslash), so the typed text is byte-for-byte the
//     prompt, wherever the boundary falls.
export function computeTmuxChunk(
  oneLine: string,
  start: number,
  chunkSize: number,
  maxSlide: number = TMUX_CHUNK_MAX_SLIDE,
): { chunk: string; end: number } {
  let end = Math.min(start + chunkSize, oneLine.length)
  let slide = 0
  while (end < oneLine.length && oneLine[end] === '-' && slide < maxSlide) {
    end++; slide++
  }
  let chunk = oneLine.slice(start, end)
  if (chunk.startsWith('-')) chunk = ' ' + chunk
  return { chunk: protectTrailingSemicolon(chunk), end }
}

// Send text to a tmux session as if typed at the prompt.
// Uses execFileSync so callers can pass raw text -- tmux send-keys -l treats
// the argument as literal characters, bypassing shell quoting entirely.
//
// Pre-flight: if the live input box already shows a stale preamble from
// a previous wrapped message that never fully landed (shouldClearTrun-
// catedPreamble), Ctrl-U the buffer first so a fresh prompt is not
// concatenated onto the stale trust-marker. Skipping this guard would
// let an UNTRUSTED payload sit behind a stale TEAM MEMBER NOTICE
// preamble and read as if it came from a trusted peer.
//
// Post-flight: bracketed-paste detection and frame-level races in the
// Claude Code TUI occasionally swallow the trailing Enter, leaving the
// fully written prompt parked in the input box (either as a [Pasted
// text #N] placeholder or as verbatim text under an idle footer). We
// re-sample the pane after the initial Enter and, if shouldRetrySubmit
// still reports stuck, send up to SUBMIT_RETRY_MAX_ATTEMPTS extra
// Enters. The retry budget bounds the loop so a pathologically stuck
// pane gives up rather than spinning.
export async function sendPromptToSession(
  session: string,
  text: string,
  host: string | null = null,
  opts: { waitForIdle?: boolean; onBusyTimeout?: 'send' | 'abort'; idleTimeoutMs?: number; lockMode?: SendLockMode; onDialogBlocked?: 'send' | 'abort' | 'abort-blocked'; stillWanted?: () => boolean } = {},
): Promise<'sent' | 'aborted-busy' | 'skipped-locked' | 'aborted-dialog' | 'aborted-stale'> {
  const lockMode: SendLockMode = opts.lockMode ?? 'deliver'
  // PROGI 6026 / BELA 6054 (router re-read AFTER the wait): opts.stillWanted is asked once, as late as
  // possible: after the modal dismissals, the wait-until-idle budget (up to 12 s) and the per-pane lock wait,
  // immediately before the first keystroke, inside the lock. false: nothing is typed and 'aborted-stale' is
  // returned. The message router passes a re-read of the row's status, so a row closed during those waits
  // (a PUT /api/messages/:id, an operator fix) is not typed. It is not asked again before the submit-retry
  // Enters: by then the text is in the box. A throw counts as true (the caller's own read decides nothing).
  // Only a caller that passes it can get 'aborted-stale'.
  // BELA 6297 (B): opts.onDialogBlocked 'abort' (the scheduler's callers): when the resume or the model-consent
  // handler leaves its dialog up ('blocked' / 'alerted'; it escalated), nothing is typed and 'aborted-dialog'
  // is returned, so the caller can queue a retry. The default 'send' keeps the historical must-deliver path.
  // BELA 6313 E1 / PROGI 6312: 'abort-blocked' (the message router) stops only on the HARD case, a handler
  // that ended 'blocked' (the dialog is up and could not be answered: the Enter would land on its focused
  // row, the model switch or a new conversation). The resume 'alerted' shape (dialog text above a visible
  // input box, not measured live) does not stop it: a false 'alerted' would hold every message of that
  // agent, and on the real shape the typed Enter is swallowed (a parked line, not a new conversation).
  let dialogBlocked = false
  let dialogAlerted = false
  const runDialogDismissals = async (): Promise<void> => {
    await dismissSurveyModalIfPresent(session, host)
    const resume = await dismissResumeSummaryModalIfPresent(session, host)
    const consent = await dismissModelConsentDialogIfPresent(session, host)
    dialogBlocked = resume === 'blocked' || consent === 'blocked'
    dialogAlerted = resume === 'alerted'
  }
  // PANEWRITERS805: the three modal dismissals are probe+act keystroke writers
  // that ran BEFORE the lane lock -- so they could press Escape/Enter into a
  // pane mid-delivery (an Enter on the model-consent dialog confirms its
  // DEFAULT, the FABLEFALL1 model switch). They must stay BEFORE the idle gate
  // (a modal keeps the pane non-idle, so dismiss-after-wait would always time
  // out), so they get their own fail-closed acquire instead of moving into the
  // emit span. Skipping on a busy lane is safe: if a modal is really up, the
  // idle gate below times out and the emit still queues behind the holder.
  // 'held' callers already own the lane -- acquiring again would deadlock.
  if (lockMode === 'held') {
    await runDialogDismissals()
  } else {
    const releaseDismissLane = tryAcquireSessionSendLane(session, host)
    if (releaseDismissLane) {
      try {
        await runDialogDismissals()
      } finally {
        releaseDismissLane()
      }
    } else {
      logger.info({ session }, 'sendPromptToSession: modal dismissals skipped -- a delivery holds this pane send lane (fail-closed); emit will queue behind it')
    }
  }
  const abortOnDialog = (opts.onDialogBlocked === 'abort' && (dialogBlocked || dialogAlerted))
    || (opts.onDialogBlocked === 'abort-blocked' && dialogBlocked)
  if (abortOnDialog) {
    logger.warn({ session }, 'sendPromptToSession: a resume / model-consent dialog is still up after its handler (escalated): nothing typed, per caller policy')
    return 'aborted-dialog'
  }

  // Pre-flight wait-until-idle (root-cause gate). Placed here -- inside
  // sendPromptToSession, AFTER the modal dismissals (a modal keeps the pane
  // non-idle, so we must clear it first or the wait would always time out) and
  // BEFORE the truncated-preamble check + chunk-send -- so EVERY caller is
  // protected by default and the live input box we inspect/clear below reflects
  // a settled, idle pane. On timeout we fall through and send anyway: a session
  // that never idles must still receive its prompt, and the post-send retry
  // loop is the backstop. host is threaded so a remote agent's pane is polled
  // over ssh.
  //
  // opts.waitForIdle defaults to true (the gate is ON for every caller). The
  // forceSend scheduled-task path opts OUT (waitForIdle:false): forceSend is
  // documented to skip the busy-state check so a task does NOT pile up retries
  // against a session that stays busy for hours (the overnight 275-retry loop).
  // Eating the 12s idle wait here would defeat that contract -- the whole point
  // of forceSend is to inject regardless and let Claude Code queue it.
  // opts.onBusyTimeout selects what a timed-out idle wait means. The default
  // 'send' keeps the historical contract (a session that never idles must
  // still receive its prompt eventually -- router/scheduler messages MUST
  // deliver). 'abort' is for OPTIONAL prompts (the inbox-nudge watcher): a
  // nudge typed into a busy pane would park in the input box, and a parked
  // multi-row line on the MAIN channels session has no automatic recovery --
  // better to send nothing and let the caller retry on its own cadence.
  // opts.idleTimeoutMs lets such callers use a short budget instead of the
  // default 12s (they already confirmed idleness moments ago).
  const waitForIdle = opts.waitForIdle !== false
  if (waitForIdle && !(await waitForPaneIdle(session, host, opts.idleTimeoutMs))) {
    if (opts.onBusyTimeout === 'abort') {
      logger.info({ session }, 'sendPromptToSession: pane busy past idle budget; aborting per caller policy (no keystrokes sent)')
      return 'aborted-busy'
    }
    logger.warn({ session }, 'sendPromptToSession: pane still busy after wait-until-idle budget; sending best-effort')
  }

  // DELIVLOCK805: everything from here to `return 'sent'` EMITS keystrokes into
  // the pane (preamble-clear, chunk stream, submit-retry loop). Two writers
  // interleaving this span splice foreign text into one framed message, so it
  // is the per-session critical section. Held under a per-pane in-process mutex
  // (session-send-lock): normal delivery is fail-open (a stuck holder must not
  // silence the fleet); a `recover` caller skips instead of racing a live send.
  const emitToPane = async (): Promise<'sent' | 'aborted-stale'> => {
  if (opts.stillWanted) {
    let wanted = true
    try { wanted = opts.stillWanted() } catch (err) { logger.warn({ err, session }, 'sendPromptToSession: stillWanted threw; sending') }
    if (!wanted) {
      logger.info({ session }, 'sendPromptToSession: the caller no longer wants this prompt (checked after the waits, before typing); nothing typed')
      return 'aborted-stale'
    }
  }
  // Pre-flight buffer-clear when a stale preamble is detected. Reading
  // the pane is best-effort: a capture failure here means we cannot
  // prove the buffer is clean, but proceeding without the clear is no
  // worse than the pre-fix status quo.
  try {
    const preCapture = captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-p'])
    if (shouldClearTruncatedPreamble(preCapture)) {
      logger.info({ session }, 'Cleared stale preamble from input buffer before sending prompt')
      await clearInputBuffer(session, host)
    }
  } catch (err) {
    logger.warn({ err, session }, 'Pre-send capture-pane failed; skipping truncated-preamble check')
  }

  const oneLine = text.replace(/\r?\n/g, ' ')
  // Record what we're about to type, for the machine-origin fallback check
  // (channel-monitor.ts / sent-text-registry.ts) -- see that module's header
  // comment for why this exists: the TUI's own input box can auto-scroll a
  // long line out of view, and no amount of extra capture-pane scrollback
  // recovers it (measured 2026-08-19), so the classifier needs to know what
  // was ACTUALLY sent, not only what is currently visible.
  recordSentText(session, oneLine)
  const CHUNK = 80
  // Stream oneLine into the pane as CHUNK-sized literal send-keys writes,
  // followed by a submitting Enter. Extracted as a closure so the
  // clear-and-resend recovery path below can replay the EXACT same byte
  // stream after a Ctrl-C (see computeTmuxChunk for the two chunk-boundary
  // quirks it handles).
  const sendChunks = async (): Promise<void> => {
    let i = 0
    while (i < oneLine.length) {
      const { chunk, end } = computeTmuxChunk(oneLine, i, CHUNK)
      runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), '-l', chunk], { timeout: 5000 })
      i = end
      if (i < oneLine.length) await delay(30)
    }
    runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
  }
  await sendChunks()

  // Post-send retry loop. The payload hint is the first chunk of oneLine
  // (truncated to a safe length) so the verbatim-stuck path has something
  // recognisable to substring-match against without leaking the whole
  // prompt body into log lines should the give-up branch fire.
  //
  // Two stuck modes, two recoveries (see decideSubmitFollowup):
  //   - VERBATIM text parked under an idle footer -> a plain Enter submits it
  //     ('retry-enter').
  //   - A `[Pasted text #N]` placeholder -> a plain Enter does NOT submit it
  //     (proven: Enter only expands the stub to still-parked verbatim text,
  //     and once the text spans multiple visual rows a plain Enter inserts a
  //     newline rather than submitting). The placeholder forms when several
  //     chunks coalesce into one >~700-char PTY read under tmux-server
  //     contention, tripping the TUI's bracketed-paste detector. The only
  //     reliable fix is to Ctrl-C the buffer empty and re-send the chunks
  //     ('clear-and-resend'). The same Ctrl-C path also clears an expanded
  //     multi-row verbatim buffer that a plain Enter cannot submit, so a
  //     resend that itself parks is re-cleared and retried until it lands.
  const payloadHint = oneLine.slice(0, Math.min(oneLine.length, 96))
  for (let attempt = 0; ; attempt++) {
    await delay(SUBMIT_RETRY_POLL_MS)
    const pane = capturePane(session, host)
    const action = decideSubmitFollowup(pane, payloadHint, attempt, SUBMIT_RETRY_MAX_ATTEMPTS)
    if (action === 'done') break
    if (action === 'give-up') {
      logger.warn({ session, attempt }, 'sendPromptToSession: prompt still parked after retries')
      break
    }
    if (action === 'clear-and-resend') {
      // Placeholder confirmed in the pane (box non-empty, not busy), so the
      // Ctrl-C in discardPlaceholderBuffer is safe. Clear it, then replay the
      // chunk stream. The loop re-samples on the next iteration and will keep
      // recovering (or give up at the budget) if the resend itself parks.
      logger.info({ session, attempt }, 'sendPromptToSession: paste placeholder detected; clearing and re-sending')
      if (!(await discardPlaceholderBuffer(session, host))) {
        logger.warn({ session, attempt }, 'sendPromptToSession: failed to clear paste placeholder before resend')
      }
      try {
        await sendChunks()
      } catch (err) {
        logger.warn({ err, session, attempt }, 'Clear-and-resend chunk replay failed')
        break
      }
      continue
    }
    // action === 'retry-enter'
    try {
      runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
    } catch (err) {
      logger.warn({ err, session, attempt }, 'Retry-Enter send failed')
      break
    }
  }
    return 'sent'
  }

  // 'held': the caller already owns this pane's lane (e.g. the stuck-input
  // recovery clears + re-injects as ONE recover-mode critical section). Re-
  // acquiring the same lane here would deadlock against ourselves, so emit
  // directly.
  if (lockMode === 'held') {
    return emitToPane()
  }

  const lockResult = await withSessionSendLock(session, host, lockMode, emitToPane)
  if (!lockResult.ran) {
    // recover mode + lane busy: a delivery is mid-flight into this pane. Do NOT
    // race it (we would clear or submit the wrong buffer). Skip this round and
    // say so out loud -- a skip nobody logs is not a skip.
    logger.info({ session }, 'sendPromptToSession: pane delivery in progress; recover-mode send skipped this round')
    return 'skipped-locked'
  }
  const outcome = lockResult.value ?? 'sent'
  if (lockResult.failedOpen) {
    // Fail-open: the wait budget elapsed against a stuck holder and we went on
    // without the lock. Log loudly so a wedged holder is visible rather than
    // silently degrading into re-interleaving. PROGI 6362 / BELA 6367: say what
    // actually happened -- with 'aborted-stale' nothing was typed, and "sent
    // WITHOUT the per-pane lock" would send whoever reads the log after a
    // keystroke that never existed.
    if (outcome === 'aborted-stale') {
      logger.warn({ session }, 'sendPromptToSession: delivery lock wait budget elapsed (fail-open), but the caller no longer wanted the prompt: nothing typed -- a holder may be wedged')
    } else {
      logger.warn({ session }, 'sendPromptToSession: delivery lock wait budget elapsed; sent WITHOUT the per-pane lock (fail-open) -- a holder may be wedged')
    }
  }
  return outcome
}

// How long to wait between the two capture samples when the first one
// looks idle. The Claude Code UI renders the "idle footer without `esc
// to interrupt`" line for ~1 frame after a turn submits before the
// spinner lands; a quarter-second settle window is well past that.
const PANE_READY_CONFIRM_DELAY_MS = 250

// Send a bare Enter to a session. Used by the stuck-input watcher to
// re-submit a prompt whose trailing Enter was swallowed on the channel-
// notification path (where the plugin, not sendPromptToSession, delivered
// the text, so the post-send retry budget never ran). Best-effort: a
// tmux failure is logged and swallowed so the watcher loop keeps going.
export function sendEnterToSession(session: string, host: string | null = null): boolean {
  try {
    runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
    return true
  } catch (err) {
    logger.warn({ err, session }, 'sendEnterToSession: failed to send recovery Enter')
    return false
  }
}

// Capture a pane snapshot with an execSync timeout. Null on any error so
// the caller can treat "capture failed" as "not ready".
export function capturePane(session: string, host: string | null = null): string | null {
  try {
    // Capture WITH colour, strip a trailing /rename session-title banner, then
    // remove all remaining ANSI. For a pane without a banner this is byte-for-byte
    // the old `capture-pane -p` output; when a pathological rename-banner is pinned
    // to the bottom it is removed so the live footer/spinner classifies normally
    // (a banner otherwise pins detectPaneState 'unknown', blocking scheduler +
    // inter-agent delivery). See stripSessionTitleBanner.
    return stripAllAnsi(stripSessionTitleBanner(captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-e', '-p'])))
  } catch {
    return null
  }
}

// Capture a pane for STUCK-INPUT detection, with the editor's dim "ghost
// suggestion" autocomplete removed. Captures WITH colour (`-e`) and strips the
// SGR-2 (dim) ghost + all ANSI, so a hint shown in an empty input box is never
// mistaken for a genuinely parked input. Every auto-submitting recovery path
// (channel-monitor recoverStuckInputForSession, stuck-input-watcher
// bareEnterRecovery) MUST read the pane through THIS, not plain capturePane --
// otherwise the dim ghost reads as real text and gets re-typed + Enter-
// submitted (phantom prompt-injection, 2026-06-26). Returns null on capture
// failure (treated as "nothing parked"), matching capturePane's contract.
export function captureParkedInputView(session: string, host: string | null = null): string | null {
  try {
    return stripGhostSuggestion(captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-e', '-p']))
  } catch {
    return null
  }
}

// Check if a Claude Code tmux session is ready to accept a new prompt.
//
// The detection has two layers, both needed to close the frame-level
// false-positive that let PR1+PR2's smoke test fire a prompt into a pane
// that was actually mid-thinking:
//
//   1. detectPaneState() looks for a set of turn-scoped busy signals
//      (spinner glyph labels paired with the runtime tail, token-count
//      pattern, and the footer's `esc to interrupt` marker) so even the
//      single frame where the footer lacks `· esc to interrupt` is
//      classified busy by the spinner that is already rendered above
//      the input box.
//
//   2. Double-sample confirmation: if the first capture looks idle, we
//      sleep 250ms and re-capture. Only agreement from both samples
//      returns true. Cost on the ready path: ~250ms sleep plus a second
//      tmux capture-pane round-trip (typically tens of ms). Busy pass
//      through layer 1 and return immediately without the delay.
//
// A saturated pane ("100% context used") is refused up front: it can present
// as perfectly idle, so without this a new prompt would be dispatched into a
// session that cannot act on it. We only log/audit the refusal here; recovery
// is the context-guard runner's saturation net (fresh restart -- see
// src/web/context-guard-runner.ts), so this predicate stays a pure,
// dependency-free readiness check. NOTE the refusal is part of a deadlock by
// design: Claude Code's auto-compact only runs when a new turn starts, and
// this refusal is exactly what prevents a new turn -- so a saturated session
// never self-heals and MUST be restarted from outside.
export async function isSessionReadyForPrompt(session: string, host: string | null = null): Promise<boolean> {
  // Dim-ghost tolerant idle read: CC >=2.1.202 paints a dim placeholder into
  // the empty input box, which a plain capture reads as parked text. Only when
  // the plain view says 'typing' do we pay for the second (-e, dim-stripped)
  // capture to decide whether anything REAL is parked (see
  // idleConsideringDimGhost / captureParkedInputView).
  const idleOrGhost = (plain: string): boolean =>
    idleConsideringDimGhost(plain, detectPaneState(plain) === 'typing' ? captureParkedInputView(session, host) : null)
  const first = capturePane(session, host)
  if (first == null) return false
  if (paneShowsContextSaturation(first)) {
    logger.warn({ session }, 'dispatch: refusing prompt — session shows context saturation (100% context)')
    return false
  }
  if (!idleOrGhost(first)) return false

  await delay(PANE_READY_CONFIRM_DELAY_MS)

  const second = capturePane(session, host)
  if (second == null) return false
  if (paneShowsContextSaturation(second)) {
    logger.warn({ session }, 'dispatch: refusing prompt — session shows context saturation (100% context)')
    return false
  }
  return idleOrGhost(second)
}

// How long to wait between the two parked-input captures when deciding whether
// the input box is STUCK (stale) vs being actively typed. Identical parked text
// across this gap means nobody is typing -> it is a stranded artifact.
const PARKED_STABLE_CONFIRM_MS = 2000
// Settle after a batch of clearing keystrokes so the next capture reflects the
// emptied box.
const PARKED_CLEAR_SETTLE_MS = 300
// How often to re-capture while working through parkedClearSequence(): often
// enough that a box which empties early stops right away, rarely enough that the
// settle delay is not paid per keystroke.
const PARKED_CLEAR_RECHECK_EVERY = 8
// A parked input that resists clearing must NOT be retried on every router tick:
// each attempt awaits ~PARKED_STABLE_CONFIRM_MS on the settle
// delay, so a permanently-stuck box would otherwise starve the loop, stall the HTTP server
// (health probes read 000) and drive the watchdog into a dashboard restart loop.
// Retry the SAME stuck text at most once per this window, per session.
const UNWEDGE_COOLDOWN_MS = 30_000
// Escalate to the operator (NOTIFY only -- a Telegram message, never a
// keystroke) once per stuck episode after this many consecutive confirmed-stuck
// detections (~one per UNWEDGE_COOLDOWN_MS). The main agent escalates sooner
// because its box is NEVER auto-cleared (the parked line may be a real reply),
// so escalation is the only recovery; a sub-agent escalates only after the
// auto-clear has genuinely failed several times.
const SUBAGENT_PARKED_ESCALATE_AFTER = 6  // ~3min for a sub-agent whose auto-clear keeps failing

function subagentParkedInputEscalationKey(session: string): string {
  return `subagent-parked-input:${session}`
}
// MAINBOXPARK816: two-stage escalation for the (never-cleared) main box. Each
// fails increment costs one UNWEDGE_COOLDOWN_MS round, so 6 = ~3 min visible to
// the heartbeat, 12 = ~6 min -> the owner's phone as the FINAL stage (double
// the first threshold, per the spec).
export const MAIN_PARKED_HEARTBEAT_AFTER = 6
export const MAIN_PARKED_OWNER_AFTER = 12

// Pure decision, exported for tests: which escalation stage applies. 'owner'
// fires once per episode (ownerNotified latches via the record's escalated
// flag); afterwards the state stays 'heartbeat'-visible until the box clears.
export function decideMainParkedEscalation(
  fails: number,
  ownerNotified: boolean,
): 'none' | 'heartbeat' | 'owner' {
  if (fails >= MAIN_PARKED_OWNER_AFTER && !ownerNotified) return 'owner'
  if (fails >= MAIN_PARKED_HEARTBEAT_AFTER) return 'heartbeat'
  return 'none'
}

// MAINBOXPARK816 stage-1 surface: the heartbeat round (same process) reads this
// and puts the fact into its prompt -- deliberately NOT the inter-agent queue,
// because a message queued to the main agent would strand behind the very
// parked text it reports. Returns null when there is no FRESH parked episode
// (last attempt older than two cooldown windows = the box cleared or the
// router stopped observing it).
export function getMainParkedState(nowMs: number = Date.now()):
  | { preview: string; fails: number; approxMinutes: number }
  | null {
  const rec = unwedgeAttempts.get('local:' + MAIN_CHANNELS_SESSION)
  if (!rec || rec.fails < MAIN_PARKED_HEARTBEAT_AFTER) return null
  if (nowMs - rec.last > 2 * UNWEDGE_COOLDOWN_MS + PARKED_STABLE_CONFIRM_MS) return null
  return {
    preview: rec.sig.slice(0, 80),
    fails: rec.fails,
    approxMinutes: Math.round((rec.fails * UNWEDGE_COOLDOWN_MS) / 60000),
  }
}
// Per-session record of the last un-wedge attempt: when, on what text, how many
// consecutive attempts failed to empty the box, and whether we already notified
// the operator for this exact stuck text (one-shot; resets when sig/clears).
const unwedgeAttempts = new Map<string, { last: number; sig: string; fails: number; escalated: boolean }>()

// Un-wedge a session whose input box holds STALE parked text: a non-submitted
// line (e.g. a weak local model that typed its heartbeat reply into the box
// instead of ending the turn). Parked text makes isSessionReadyForPrompt()
// false forever, so every inbound message strands as pending and the channel
// goes silent with no recovery. Acts ONLY when the pane is 'typing' (idle WITH
// parked text -- never 'busy'/processing) AND the text is unchanged across a
// short settle, so input a human or agent is actively typing is never clobbered.
// Returns true if it cleared something (caller should retry delivery next tick).
export async function clearStaleParkedInput(session: string, host: string | null = null): Promise<boolean> {
  const a = capturePane(session, host)
  if (a == null || detectPaneState(a) !== 'typing') return false
  // DIM-GUARD (2026-06-30, Szabi insight): extract the parked TEXT from the
  // dim-stripped (-e) view. Ghost/phantom frames -- stale captures, placeholder
  // hints, a persona fragment left by a send-keys delivery (the "Koszi a halakat."
  // false-positive) -- render DIM (SGR-2 faint) and are stripped by
  // captureParkedInputView, so they read as NO parked text and are never treated
  // as a wedge (no clear, no escalate). Only a REAL typed line (normal intensity)
  // survives the strip. Falls back to the plain capture only if the -e capture
  // fails (rare), preserving prior behaviour in that edge case.
  const parked = parkedInputText(captureParkedInputView(session, host) ?? a)
  if (!parked) return false

  // Cooldown guard FIRST, before any blocking sleep: if the same parked text was
  // attempted within the cooldown window, bail in microseconds. This is what
  // keeps a stubborn box from starving the event loop on every router tick --
  // the root cause of the dashboard crash-loop (constant ~2s blocking sleeps ->
  // HTTP 000 -> watchdog restart -> re-wedge on the same persisted input).
  const key = (host ?? 'local') + ':' + session
  const nowMs = Date.now()
  const prev = unwedgeAttempts.get(key)
  if (prev && prev.sig === parked && nowMs - prev.last < UNWEDGE_COOLDOWN_MS) return false

  await delay(PARKED_STABLE_CONFIRM_MS)
  const b = capturePane(session, host)
  // Changed (someone is typing) or already cleared -> leave it alone, and do not
  // record an attempt (this was never a stuck box). Compare on the SAME dim-
  // stripped view as the initial extraction so a dim ghost can't flip the result.
  if (b == null || detectPaneState(b) !== 'typing' || parkedInputText(captureParkedInputView(session, host) ?? b) !== parked) return false

  // The main agent's input box is NEVER auto-cleared (a parked line could be a
  // real reply -- the 2026-06-30 "Balogh" near-miss). That stays absolute.
  //
  // MAINBOXPARK816 (2026-08-16): the total MUTE is gone, because its premise
  // aged out. The 2026-06-30 mute existed for dim ghost-frame noise -- but the
  // dim-guard above now strips ghosts BEFORE this branch, so a line that gets
  // here is normal-intensity, 2s-stable, REAL text. And a parked main box is
  // exactly the state that silences the channel UNSUPERVISED: every sub-agent
  // gets an auto-heal for this, only the main agent got silence. Two-stage
  // escalation, never a keystroke:
  //   stage 1 (fails >= MAIN_PARKED_HEARTBEAT_AFTER, ~3 min): WARN log + the
  //     state is exposed via getMainParkedState() so the heartbeat round's
  //     prompt carries it (same process; NOT the inter-agent queue -- an alert
  //     queued to the main agent would strand BEHIND the very text it reports).
  //   stage 2 (fails >= MAIN_PARKED_OWNER_AFTER, ~6 min, one-shot/episode):
  //     notifyChannel direct to the owner (pure HTTP, does not touch the box)
  //     with the CONCRETE manual fix -- a message actionable in seconds, not
  //     "something is wrong".
  if (session === MAIN_CHANNELS_SESSION) {
    const fails = (prev && prev.sig === parked ? prev.fails : 0) + 1
    let escalated = !!(prev && prev.sig === parked && prev.escalated)
    const stage = decideMainParkedEscalation(fails, escalated)
    if (stage === 'owner') {
      const preview = parked.slice(0, 80).replace(/[<>&]/g, ' ')
      notifyChannel(
        `🚨 A fo agens (${session}) input-mezojeben ~${Math.round((fails * UNWEDGE_COOLDOWN_MS) / 60000)} perce all egy parkolt sor, ` +
        `es emiatt a csatorna nem dolgoz fel bejovo uzenetet. KEZI FELOLDAS (par masodperc): ` +
        `tmux attach -t ${session}, majd Ctrl-C es utana Ctrl-U (a sor torlese), vegul kilepes: Ctrl-B d. ` +
        `A parkolt sor eleje: "${preview}"`,
      ).catch(() => { /* notify is best-effort */ })
      escalated = true
      logger.warn({ session, parked: parked.slice(0, 60), fails }, 'message-router: main-agent parked input -- owner notified with manual fix (box untouched)')
    } else if (stage === 'heartbeat') {
      logger.warn({ session, parked: parked.slice(0, 60), fails }, 'message-router: main-agent parked input -- persisting; visible to the heartbeat round (box untouched)')
    } else {
      logger.debug({ session, parked: parked.slice(0, 60), fails }, 'message-router: main-agent parked input -- left untouched')
    }
    unwedgeAttempts.set(key, { last: nowMs, sig: parked, fails, escalated })
    return false
  }

  // Forward deletion, budgeted by the visible row count -- see the rationale and
  // the 2026-08-01 measurement above parkedClearSequence(). The cursor sits at
  // offset 0 of the buffer, so the previous Ctrl-U rounds were no-ops and the
  // single C-a + C-k escalation could only ever strip ONE line off a multi-line
  // box. Re-check every few keystrokes so a box that empties early stops
  // immediately instead of spending the whole budget.
  const sequence = parkedClearSequence(parkedInputRowCount(a))
  for (let i = 0; i < sequence.length; i++) {
    runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), sequence[i]], { timeout: 5000 })
    if (i % PARKED_CLEAR_RECHECK_EVERY === PARKED_CLEAR_RECHECK_EVERY - 1) {
      await delay(PARKED_CLEAR_SETTLE_MS)
      const after = capturePane(session, host)
      if (after == null || detectPaneState(after) !== 'typing') break
    }
  }
  await delay(PARKED_CLEAR_SETTLE_MS)

  // Verify the box is ACTUALLY empty before claiming success: only then is the
  // pending message safe to deliver next tick. Otherwise record the failure so
  // the cooldown guard above backs us off instead of hammering every tick.
  const final = capturePane(session, host)
  const stillStuck = final != null && detectPaneState(final) === 'typing' && parkedInputText(final) === parked
  if (stillStuck) {
    const fails = (prev && prev.sig === parked ? prev.fails : 0) + 1
    let escalated = !!(prev && prev.sig === parked && prev.escalated)
    // A sub-agent box that resists the Ctrl-U clear this many times is genuinely
    // wedged (not the usual junk heartbeat line the auto-clear handles) -- surface
    // it to the operator ONCE so it cannot stall silently like the 1h main-agent
    // incident did behind a lone WARN.
    if (fails >= SUBAGENT_PARKED_ESCALATE_AFTER) {
      const preview = parked.slice(0, 80).replace(/[<>&]/g, ' ')
      if (!escalated) {
        logger.warn({ session, parked: parked.slice(0, 60), fails }, 'message-router: sub-agent parked input resisted clearing -- escalating')
      }
      // Kanban cf12a93a (2026-09-02): BÉLA first, Istvan only if unresolved.
      // `escalated` used to gate this call itself (fire-once); it now only
      // gates the WARN log above -- escalateToOwner is called on every
      // qualifying tick and its own per-key state handles the one-shot
      // stage-1/stage-2 timing, so a later tick past stage2ExtraMs can still
      // reach Istvan even though `escalated` was already true from stage 1.
      escalateToOwner({
        key: subagentParkedInputEscalationKey(session),
        belaText: `[subagent-parked-input] Egy sub-agent (${session}) input-mezojebe beragadt egy parkolt sor, az auto-tisztitas ${fails}x sikertelen. Ha tudsz, oldd fel, kulonben Istvan direkt Telegram-ertesitest kap ha ez tovabb tart. Reszlet: "${preview}"`,
        ownerText: `⚠️ Egy sub-agent (${session}) input-mezojebe beragadt egy parkolt sor, az auto-tisztitas ${fails}x sikertelen -- lehet kezi beavatkozas kell. BÉLA mar ertesitve volt errol. Reszlet: "${preview}"`,
      })
      escalated = true
    }
    unwedgeAttempts.set(key, { last: nowMs, sig: parked, fails, escalated })
    logger.warn({ session, parked: parked.slice(0, 60), fails }, 'message-router: parked input resisted clearing, backing off')
    return false
  }
  clearOwnerEscalation(subagentParkedInputEscalationKey(session))
  unwedgeAttempts.set(key, { last: nowMs, sig: parked, fails: 0, escalated: false })
  logger.warn({ session, parked: parked.slice(0, 60) }, 'message-router: cleared stale parked input (channel un-wedge)')
  return true
}
