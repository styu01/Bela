import { existsSync, readFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync, copyFileSync, renameSync } from 'node:fs'
import { join, extname, dirname } from 'node:path'
import { homedir, platform, tmpdir } from 'node:os'
import { execSync } from 'node:child_process'
import { logger } from '../../logger.js'
import { isModelProfileId, MODEL_PROFILE_IDS } from '../../model-profiles.js'
import { MAIN_AGENT_ID, currentBotName, PROJECT_ROOT } from '../../config.js'
import { createAgentMessage, listPendingChannelRequests, updateChannelRequestStatus, getDb, claimPendingForAgent, markMessageFailed } from '../../db.js'
import { classifyAgentMessage, wrapAgentMessageForDelivery } from '../agent-message-wrap.js'
import { ensureFederationClaudeMdSection } from '../federation/onboarding.js'
import { atomicWriteFileSync } from '../atomic-write.js'
import { measureClaudeCliVersion } from '../claude-cli-version.js'
import { CLAUDE_MODEL_MIN_CLI, claudeSupportForCli, isModelUnsupportedByCli } from '../../claude-cli-support.js'
import { readUpdatingTrace } from '../agent-package/update.js'
import { CHANNEL_PLUGIN_IDS } from '../plugin-ids.js'
import { getSecret, setSecret, deleteSecret, listSecrets } from '../vault.js'
import { loadOpenRouterCatalog, fetchAllOpenRouterModels, loadCuratedManual, addCuratedManual, removeCuratedManual } from '../openrouter-models.js'
import { listCustomProviders, loadCustomProvider } from '../custom-providers.js'
import { isValidModelId, InvalidModelIdError } from '../../model-id.js'
import { checkAgentCreatable, writeAgentBase, refuseIfCliCannotLaunch } from '../agent-create.js'
import {
  agentDir,
  agentConfigRoot,
  DEFAULT_MODEL,
  readFileOr,
  extractDescriptionFromClaudeMd,
  findAvatarForAgent,
  resolveModelId,
  readAgentModel,
  resolveAgentModelDetailed,
  readModelProfileMap,
  writeAgentModelProfile,
  writeAgentModel,
  readAgentDisplayName,
  writeAgentDisplayName,
  readAgentSecurityProfile,
  writeAgentSecurityProfile,
  listAgentNames,
  isKnownAgent,
  readAgentChannelProvider,
  writeAgentChannelProvider,
  readAgentAuthMode,
  writeAgentAuthMode,
  readAgentClaudePlan,
  writeAgentClaudePlan,
  readAgentMemoryIsolation,
  writeAgentMemoryIsolation,
  readAgentClaudeConfigDir,
  readAgentRemoteConfig,
  readAgentRemoteHost,
  writeAgentRemoteConfig,
  readAgentVoiceConfig,
  writeAgentVoiceConfig,
  KNOWN_VOICE_MODELS,
  readAgentCustomProvider,
  writeAgentCustomProvider,
  resolveAgentConfig,
  readAgentFollowTarget,
  writeAgentFollowConfig,
  describeFollowProblem,
  checkAgentFollowTarget,
  followStartRefusal,
  listFollowersOf,
  FollowTargetError,
  FollowerConfigError,
  type AuthMode,
} from '../agent-config.js'
import { readClaudePlans, resolveAgentConfigDir } from '../claude-plans.js'
import {
  readAgentTeam,
  writeAgentTeam,
  sanitizeTeamConfig,
  cleanupTeamReferences,
  reportsToCreatesCycle,
  type TeamConfig,
} from '../agent-team.js'
import {
  readAgentTelegramConfig,
  readAgentDiscordConfig,
  readAgentSlackConfig,
  readAgentGooglechatConfig,
  readAgentTeamsConfig,
  readMarveenTelegramConfig,
  sendAvatarChangeMessage,
  sendWelcomeMessage,
  validateTelegramToken,
  parseTelegramToken,
} from '../telegram.js'
import {
  createInvite,
  listInvites,
  revokeInvite,
  agentChannelDir,
} from '../channel-invites.js'
import { hardRestartMarveenChannels } from '../channel-monitor.js'
import { isMainChannelsAgent, MAIN_CHANNELS_SESSION, withoutMainAgent } from '../main-agent.js'
import {
  getProvider,
  channelStateDir,
  readChannelToken,
  checkTelegramTokenBusy,
  generateSlackAppManifest,
  getSlackAppSetupInstructions,
  type ChannelProviderType,
} from '../../channel-provider.js'
import {
  writeAgentSettingsFromProfile,
  scaffoldAgentDir,
  generateClaudeMd,
  generateSoulMd,
  ensureFleetRosterSection,
} from '../agent-scaffold.js'
import {
  isAgentRunning,
  agentRunState,
  startAgentProcess,
  stopAgentProcess,
  restartAgentProcess,
  getAgentRunningSince,
  getAgentProcessInfo,
  agentSessionName,
  sendPromptToSession,
  capturePane,
  delay,
} from '../agent-process.js'
import { addDesiredAgent, removeDesiredAgent } from '../agent-desired-state.js'
import { RemoteStatusCache } from '../remote-status-cache.js'
import type { AgentRunState } from '../ssh-tmux.js'
import { readActiveModelFromProjectDir, readContextTokensFromProjectDir } from '../active-model.js'
import { detectPaneState, detectPermissionMode } from '../../pane-state.js'
import { checkAgentPutFields, checkConfigPutFields, AGENT_PUT_WRITABLE_FIELDS, agentPutOwnerFields, agentPutFollowedFields } from '../agent-put-fields.js'
import { detectReauthNeeded } from '../reauth-detect.js'
import { readAutoRestartConfig, writeAutoRestartConfig } from '../auto-restart-store.js'
import { readContextGuardConfig, mergeContextGuardConfig } from '../context-guard-store.js'
import { getContextGuardStatus } from '../context-guard-runner.js'
import { readGateConfig, mergeGateConfig } from '../context-restart-gate-store.js'
import type { AutoRestartConfig } from '../../auto-restart.js'
import type { ContextGuardConfig } from '../../context-guard.js'
// Derived from the DEFAULT config objects, not hand-listed: a field added to
// the interface is added to its default too, so the accepted-key set cannot
// drift away from what normalize*Config() actually reads.
import { DEFAULT_AUTO_RESTART } from '../../auto-restart.js'
import { DEFAULT_CONTEXT_GUARD } from '../../context-guard.js'
import { DEFAULT_GATE_CONFIG } from '../../context-restart-gate.js'
import { setStoreWriteActor } from '../../store-watcher.js'
import { attemptChannelMcpReconnect } from '../channel-mcp-reconnect.js'
import { getChannelHealth } from '../channel-health-monitor.js'
import {
  loadProfileTemplate,
  resolveProfilePlaceholders,
} from '../profiles.js'
import { sanitizeAgentName, safeJoin } from '../sanitize.js'
import { parseMultipart } from '../multipart.js'
import { readBody, json, jsonMaybeGzip, serveFile } from '../http-helpers.js'
import {
  exportAgentBundle,
  importAgentBundle,
  exportAllAgentsBundle,
  importAllAgentsBundle,
  peekBundleKind,
  bundleFilename,
  fleetBundleFilename,
  PackageAgentExportError,
} from '../agent-bundle.js'
import { hasLaunchTrace, hasPackageManifestFile, startsWithPackageShell } from '../agent-package/marker.js'
import { packageDescription, packageSummaryField } from '../agent-package/install.js'
import { forgetDeletedPackageAgent, packageApprovalState } from '../agent-package/approval.js'
import type { RouteContext } from './types.js'
import { suggestForAgent, type AgentSignals } from '../model-suggest.js'
import { getTokenSummary } from '../token-usage.js'
import { listScheduledTasks } from '../scheduled-tasks-io.js'
import { mayActAsOwner, OWNER_SESSION_REQUIRED } from './auth.js'

const VALID_PROVIDERS = new Set<ChannelProviderType>(['telegram', 'slack', 'discord', 'googlechat', 'teams'])

// Dropped into the agent dir when personality generation failed and the agent was
// kept on a template instead of being deleted. Its presence means "this agent
// works, but its CLAUDE.md/SOUL.md are placeholders".
//
// It does NOT mean the agent is waiting for anything. NOTHING reads this file:
// there is no regeneration job, no queue, no retry. It is a marker for an
// operator (and for whoever builds regeneration later), and the way out today is
// editing, via PUT /api/agents/:name. Do not reword this into a promise -- three
// separate copies of "awaiting regeneration" had to be removed once already.
export const PERSONALITY_PENDING_SENTINEL = '.personality-pending'

// Minimal placeholders used when generateClaudeMd/generateSoulMd fail. Hungarian
// with accents, because that is what they stand in for: the generators produce
// Hungarian agent personalities (see agent-scaffold.ts, whose SOUL prompt states
// "Write ALL Hungarian text with proper accents"). Deliberately NOT an imitation
// of a generated personality -- the first line says it is a template, so a
// stand-in never silently becomes the agent's identity.
//
// Two things this text must keep. It says "ugynok", not "agens": this lands in
// the wizard's editor directly under the notice banner and under a modal titled
// "Uj ugynok letrehozasa", and two words for one thing on one screen reads as
// carelessness. And it does NOT promise regeneration -- an earlier wording said
// "Ujrageneralasig ez marad ervenyben", but nothing reads
// PERSONALITY_PENDING_SENTINEL, so there is no regeneration to wait for. It
// points at editing, which is what actually exists.
function fallbackClaudeMd(name: string, description: string, model: string): string {
  return `# ${name}

> **FIGYELEM: ez egy SABLON.** Az ügynök személyiségének generálása nem sikerült a
> létrehozáskor, ezért ez a fájl helyőrző. Az ügynök használható, de a saját
> CLAUDE.md-je még nem készült el. Írd át itt, vagy az ügynök beállításainál.

## Szerepkör

${description}

## Alapelvek

- Végrehajtás. Ne magyarázd el, mit fogsz csinálni, csak csináld.
- Tömör válaszok, lényegre törően.
- Ha nem tudsz valamit, mondd meg egyszerűen.
- Kód, kommentek, technikai dokumentáció angolul; a felhasználóval magyarul.

## Modell

${model}
`
}

function fallbackSoulMd(name: string, description: string): string {
  return `# ${name} - SOUL

> **FIGYELEM: ez egy SABLON.** A generálás nem sikerült, ez helyőrző szöveg.

${description}

Alapértelmezett hangnem: tömör, pontos, túlzás nélkül. A részletes személyiséget
itt írhatod meg.
`
}

// Short-TTL caches so the synchronous, frequently-polled status endpoints
// (`/api/agents` on load, `/api/agents/activity` every 3s) don't issue a fresh
// blocking ssh call per remote agent per request. Only remote agents are cached;
// local agents fetch fresh (sub-ms tmux). See remote-status-cache.ts.
const remoteRunStateCache = new RemoteStatusCache<AgentRunState>(5000)
const remotePaneCache = new RemoteStatusCache<string | null>(3000)

// Resolve an agent's run state, cached for remote agents to avoid blocking on
// ssh. `isRemote` is passed by the caller (it already read the remote config).
function agentRunStateCached(name: string, isRemote: boolean): AgentRunState {
  if (!isRemote) return agentRunState(name)
  return remoteRunStateCache.getOrRefresh(name, Date.now(), () => agentRunState(name), 'unreachable')
}

// Discord channel ids are snowflakes — base-10 numeric ids, 17 to 20 digits
// long in practice (current Discord scheme is 64-bit, with the leading bit
// always 0). Rejects empty, whitespace-only, non-numeric, or wrong-length
// values before any state write so a typo in the dashboard cannot bounce the
// live Marveen session through hardRestartMarveenChannels().
export function validateDiscordChannelId(cid: string | undefined): { ok: boolean; error?: string } {
  const trimmed = cid?.trim()
  if (!trimmed || !/^[0-9]{17,20}$/.test(trimmed)) {
    return { ok: false, error: 'Discord channelId is required and must be a numeric snowflake (17-20 digits).' }
  }
  return { ok: true }
}

function parseChannelProvider(raw: string): ChannelProviderType | null {
  if (VALID_PROVIDERS.has(raw as ChannelProviderType)) return raw as ChannelProviderType
  return null
}

// Match both new /channels/:provider/ and legacy /telegram/ URL patterns.
// Returns [agentName, provider] or null. Legacy routes always resolve to 'telegram'.
function matchChannelRoute(path: string, suffix: string): [string, ChannelProviderType] | null {
  const newPattern = new RegExp(`^/api/agents/([^/]+)/channels/(telegram|slack|discord|googlechat|teams)${suffix}$`)
  const newMatch = path.match(newPattern)
  if (newMatch) {
    const provider = parseChannelProvider(newMatch[2])
    if (provider) return [decodeURIComponent(newMatch[1]), provider]
  }
  const legacyPattern = new RegExp(`^/api/agents/([^/]+)/telegram${suffix}$`)
  const legacyMatch = path.match(legacyPattern)
  if (legacyMatch) return [decodeURIComponent(legacyMatch[1]), 'telegram']
  return null
}

function managedSettingsPath(): string {
  switch (platform()) {
    case 'darwin':
      return '/Library/Application Support/ClaudeCode/managed-settings.json'
    case 'win32':
      return join(process.env.ProgramData || 'C:\\ProgramData', 'ClaudeCode', 'managed-settings.json')
    default:
      return '/etc/claude-code/managed-settings.json'
  }
}
const MANAGED_SETTINGS_PATH = managedSettingsPath()
const SLACK_ALLOWLIST_ENTRY = { plugin: 'slack-channel', marketplace: 'marveen-marketplace' }

export function isManagedSettingsReady(): boolean {
  if (!existsSync(MANAGED_SETTINGS_PATH)) return false
  try {
    const data = JSON.parse(readFileSync(MANAGED_SETTINGS_PATH, 'utf-8')) as {
      channelsEnabled?: boolean
      allowedChannelPlugins?: Array<{ plugin: string; marketplace: string }>
    }
    if (!data.channelsEnabled) return false
    const plugins = data.allowedChannelPlugins ?? []
    return plugins.some(
      p => p.plugin === SLACK_ALLOWLIST_ENTRY.plugin && p.marketplace === SLACK_ALLOWLIST_ENTRY.marketplace
    )
  } catch {
    return false
  }
}

export function getManagedSettingsSudoCommand(): string {
  const mergeScript = [
    'import json, sys',
    'new_data = json.loads(sys.stdin.read())',
    'try:\n  with open(' + JSON.stringify(MANAGED_SETTINGS_PATH) + ') as f: data = json.load(f)',
    'except:\n  data = {}',
    'data["channelsEnabled"] = True',
    'existing = data.get("allowedChannelPlugins", [])',
    'for e in new_data["allowedChannelPlugins"]:\n  if not any(p.get("plugin")==e["plugin"] and p.get("marketplace")==e["marketplace"] for p in existing):\n    existing.append(e)',
    'data["allowedChannelPlugins"] = existing',
    'print(json.dumps(data, indent=2))',
  ].join('\n')
  const payload = JSON.stringify({
    allowedChannelPlugins: [
      SLACK_ALLOWLIST_ENTRY,
      { plugin: 'telegram', marketplace: 'claude-plugins-official' },
    ],
  })
  if (platform() === 'win32') {
    const dir = dirname(MANAGED_SETTINGS_PATH)
    return `New-Item -ItemType Directory -Force -Path '${dir}' | Out-Null; '${payload}' | python -c '${mergeScript}' | Set-Content -LiteralPath '${MANAGED_SETTINGS_PATH}' -Encoding utf8`
  }
  const escapedScript = mergeScript.replace(/'/g, "'\\''")
  return `echo '${payload}' | sudo python3 -c '${escapedScript}' | sudo tee "${MANAGED_SETTINGS_PATH}" > /dev/null`
}

export function setAgentEnabledPlugins(name: string, provider: ChannelProviderType): void {
  const settingsDir = join(agentDir(name), '.claude')
  const settingsPath = join(settingsDir, 'settings.json')
  mkdirSync(settingsDir, { recursive: true })
  let existing: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try { existing = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { /* overwrite */ }
  }
  const plugins = (existing.enabledPlugins ?? {}) as Record<string, boolean>
  for (const [p, pluginKey] of Object.entries(CHANNEL_PLUGIN_IDS)) {
    plugins[pluginKey] = p === provider
  }
  existing.enabledPlugins = plugins
  atomicWriteFileSync(settingsPath, JSON.stringify(existing, null, 2))
}

export function resetAgentEnabledPlugins(name: string): void {
  const settingsPath = join(agentDir(name), '.claude', 'settings.json')
  if (!existsSync(settingsPath)) return
  try {
    const existing = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>
    delete existing.enabledPlugins
    atomicWriteFileSync(settingsPath, JSON.stringify(existing, null, 2))
  } catch { /* settings corrupt, nothing to reset */ }
}

function resolveAccessPath(name: string, provider: ChannelProviderType): string {
  const dir = name === MAIN_AGENT_ID
    ? channelStateDir(provider)
    : channelStateDir(provider, agentDir(name))
  return join(dir, 'access.json')
}

function extractBotId(token: string): string | null {
  const colon = token.indexOf(':')
  if (colon < 1) return null
  const id = token.slice(0, colon)
  return /^\d+$/.test(id) ? id : null
}

function findBotTokenDuplicate(
  provider: ChannelProviderType,
  token: string,
  excludeAgent: string,
): string | null {
  const botId = extractBotId(token)
  if (!botId) return null

  const candidates: Array<{ name: string; envPath: string }> = []

  // Main agent's channel .env
  if (excludeAgent !== MAIN_AGENT_ID) {
    const mainEnv = join(channelStateDir(provider), '.env')
    candidates.push({ name: MAIN_AGENT_ID, envPath: mainEnv })
  }

  // All sub-agents
  for (const agentName of listAgentNames()) {
    if (agentName === excludeAgent) continue
    const envPath = join(channelStateDir(provider, agentDir(agentName)), '.env')
    candidates.push({ name: agentName, envPath })
  }

  for (const { name, envPath } of candidates) {
    const existing = readChannelToken(provider, envPath)
    if (!existing) continue
    const existingBotId = extractBotId(existing)
    if (existingBotId === botId) return name
  }

  return null
}

interface AgentSummary {
  name: string
  displayName: string
  description: string
  /** The concrete model id this agent resolves to. Unchanged meaning: for a
   *  config that names a `model`, this is exactly what it always was. */
  model: string
  /** Card c755f4b2 Block B: how `model` was arrived at. Metadata only -- it
   *  reports the existing resolution, it does not change it. */
  modelProfile: string | null
  modelSource: 'explicit_model' | 'model_profile' | 'default'
  /** BELA 6891: the agent whose configuration this one follows (agent-config.json followConfigOf), else null.
   *  model, effort, plan, login and the rest then come from that agent; only displayName (and the channel and
   *  remote bindings) are this agent's own. */
  followsConfigOf: string | null
  /** The leader's display name for the UI (the id itself when it cannot be read). */
  followsConfigOfLabel: string | null
  /** Why the follow link is unusable (the agent will not start), else null. */
  followError: string | null
  /** Upstream 68f5c43a (plan 8.4, D11): the trace of an interrupted package update, or null. */
  interruptedUpdate: { from: string; to: string; startedAt: string } | null
  modelProfileError: string | null
  activeModel: string | null
  runningSince: number | null
  authMode: AuthMode
  securityProfile: string
  /** Named Claude subscription plan id (see claude-plans.ts), or null when the
   *  agent uses the raw claudeConfigDir / default resolution. */
  claudePlan: string | null
  team: TeamConfig
  hasTelegram: boolean
  telegramBotUsername?: string
  hasDiscord: boolean
  hasSlack: boolean
  hasGooglechat: boolean
  hasTeams: boolean
  status: 'configured' | 'draft'
  running: boolean
  /** Tri-state: 'running' | 'stopped' | 'unreachable' (remote ssh failure). */
  runState: AgentRunState
  /** Remote ssh destination + workdir, or null for a local agent. */
  remoteHost: string | null
  remoteWorkdir: string | null
  session?: string
  hasAvatar: boolean
  autoRestart: AutoRestartConfig
  /** Per-agent context-guard config, carried here for the same reason as
   *  autoRestart: the settings pane renders both from one detail fetch. */
  contextGuard: ContextGuardConfig
  /** Live context size in tokens (input+cache_read+cache_creation of the last
   *  turn), or null when not running / no transcript yet. */
  contextTokens: number | null
  /** True when the running session's pane shows a login/401 auth failure --
   *  drives the dashboard "reauth needed" badge + one-click /login button. */
  needsReauth: boolean
  reauthReason?: string
  /** The custom provider id the agent is set to when that provider no longer exists (the agent will not start),
   *  else null -- drives the warning on the agent card. */
  missingCustomProvider: string | null
  /** Upstream 9301a1dd (plan 4.2): the installed agent package, from its readable record; null for any other agent. */
  package: { slug: string; version: string; payloadSha256: string } | null
  /** This fork (BELA 6438): where a package agent stands with its owner approval; null for any other agent.
   *  'pending' covers an unreadable record too: either way the agent does not start. */
  packageApproval: 'approved' | 'pending' | null
  /** A model saved as the picker value ("custom:<id>") with no customProvider beside it: no model a provider knows,
   *  and the provider is on no record (the new-agent wizard saved it so before it sent the two apart), else null. */
  brokenCustomModel: string | null
}

interface AgentDetail extends AgentSummary {
  memoryIsolation: boolean
  customProvider: string | null
  claudeMd: string
  soulMd: string
  mcpJson: string
  skills: { name: string; hasSkillMd: boolean }[]
  hasAvatar: boolean
  hasApiKey: boolean
}

function getAgentSummary(name: string): AgentSummary {
  const dir = agentDir(name)
  const configRoot = agentConfigRoot(name)
  const claudeMd = readFileOr(join(configRoot, 'CLAUDE.md'), '')
  const soulMd = readFileOr(join(dir, 'SOUL.md'), '')
  const tg = readAgentTelegramConfig(name)
  const dc = readAgentDiscordConfig(name)
  const sc = readAgentSlackConfig(name)
  const gc = readAgentGooglechatConfig(name)
  const tc = readAgentTeamsConfig(name)
  const hasClaudeMd = claudeMd.trim().length > 0
  const hasSoulMd = soulMd.trim().length > 0
  // Card c755f4b2 Block B: resolve once and report both the answer and how it
  // was reached, so "configured" and "resolved" are never conflated in the API.
  // BELA 6891: the EFFECTIVE config (a follower's comes from its leader), so
  // modelProfile / brokenCustomModel describe what the agent actually runs on.
  const configResolution = resolveAgentConfig(name)
  const agentModelConfig: { model?: unknown; modelProfile?: unknown } = configResolution.config
  const modelResolution = resolveAgentModelDetailed(name)

  // Resolve run state through the cache (remote agents) so listing the fleet
  // never blocks on a sleeping laptop's ssh timeout. `running` is derived from
  // it; `unreachable` reads as not-running but is surfaced distinctly so the UI
  // does not show a still-alive remote agent as "stopped".
  //
  // MSGWARN908 (ported from upstream Szotasz/marveen 1ace193, 2026-09-10): the
  // MAIN agent lives in MAIN_CHANNELS_SESSION (`${MAIN_AGENT_ID}-channels`,
  // launchd/systemd via channels.sh), not `agent-<name>` -- agentRunStateCached
  // on its id always said 'stopped' here, so GET /api/agents/<main-id> (isKnownAgent
  // explicitly allows the main id) reported a running BÉLA as down. Probe the
  // channels session instead, same source the activity endpoint already uses.
  const isMain = isMainChannelsAgent(name)
  const remote = readAgentRemoteConfig(name)
  const mainSessionName = isMain ? MAIN_CHANNELS_SESSION : agentSessionName(name)
  const runState: AgentRunState = isMain
    ? (capturePane(MAIN_CHANNELS_SESSION) !== null ? 'running' : 'stopped')
    : agentRunStateCached(name, remote.host != null)
  const running = runState === 'running'
  const session = running ? mainSessionName : undefined
  const runningSince = running ? getAgentRunningSince(name, mainSessionName) : null

  // Reauth badge: only meaningful for a running session (a stopped agent has
  // no pane to inspect). One capture-pane per running agent on the list poll.
  const reauth = running ? detectReauthNeeded(capturePane(mainSessionName)) : { needsReauth: false }

  return {
    name,
    displayName: readAgentDisplayName(name),
    // Upstream 9301a1dd (plan 4.2, M13): a package agent's CLAUDE.md starts with the import lines, so its
    // description comes from the package record (an unreadable record keeps the old path).
    description: packageDescription(dir) ?? extractDescriptionFromClaudeMd(claudeMd),
    package: packageSummaryField(dir),
    packageApproval: (() => { const st = packageApprovalState(name).state; return st === 'not_package' ? null : st === 'approved' ? 'approved' : 'pending' })(),
    // Upstream 68f5c43a (plan 8.4, D11): an interrupted package update shows, instead of looking like an available one.
    interruptedUpdate: readUpdatingTrace(name),
    model: modelResolution.model,
    modelProfile: typeof agentModelConfig.modelProfile === 'string' ? agentModelConfig.modelProfile : null,
    modelSource: modelResolution.source,
    followsConfigOf: configResolution.followsConfigOf,
    followsConfigOfLabel: (() => {
      const leader = configResolution.followsConfigOf
      if (!leader) return null
      try { return configResolution.followProblem ? leader : readAgentDisplayName(leader) } catch { return leader }
    })(),
    followError: configResolution.followsConfigOf && configResolution.followProblem
      ? describeFollowProblem(name, configResolution.followsConfigOf, configResolution.followProblem)
      : null,
    modelProfileError: modelResolution.error ?? null,
    activeModel: running ? readActiveModelFromProjectDir(dir, runningSince ?? undefined, resolveAgentConfigDir(name).configDir ?? undefined) : null,
    runningSince,
    authMode: readAgentAuthMode(name),
    securityProfile: readAgentSecurityProfile(name),
    claudePlan: readAgentClaudePlan(name),
    team: readAgentTeam(name),
    hasTelegram: tg.hasTelegram,
    telegramBotUsername: tg.botUsername,
    hasDiscord: dc.hasDiscord,
    hasSlack: sc.hasSlack,
    hasGooglechat: gc.hasGooglechat,
    hasTeams: tc.hasTeams,
    status: hasClaudeMd && hasSoulMd ? 'configured' : 'draft',
    running,
    runState,
    remoteHost: remote.host,
    remoteWorkdir: remote.workdir,
    session,
    hasAvatar: findAvatarForAgent(name) !== null,
    autoRestart: readAutoRestartConfig(name),
    contextGuard: readContextGuardConfig(name),
    contextTokens: running ? readContextTokensFromProjectDir(dir, resolveAgentConfigDir(name).configDir ?? undefined) : null,
    needsReauth: reauth.needsReauth,
    reauthReason: reauth.reason,
    missingCustomProvider: (() => { const id = readAgentCustomProvider(name); return id && !loadCustomProvider(id) ? id : null })(),
    brokenCustomModel: typeof agentModelConfig.model === 'string' && agentModelConfig.model.startsWith('custom:') && !readAgentCustomProvider(name) ? agentModelConfig.model : null,
  }
}

function getAgentDetail(name: string): AgentDetail {
  const dir = agentDir(name)
  const configRoot = agentConfigRoot(name)
  const summary = getAgentSummary(name)
  const claudeMd = readFileOr(join(configRoot, 'CLAUDE.md'), '')
  const soulMd = readFileOr(join(dir, 'SOUL.md'), '')
  const mcpJson = readFileOr(join(dir, '.mcp.json'), '{}')

  const skillsDir = join(dir, '.claude', 'skills')
  let skills: { name: string; hasSkillMd: boolean }[] = []
  if (existsSync(skillsDir)) {
    skills = readdirSync(skillsDir)
      .filter((f) => {
        try { return statSync(join(skillsDir, f)).isDirectory() } catch { return false }
      })
      .map((f) => ({
        name: f,
        hasSkillMd: existsSync(join(skillsDir, f, 'SKILL.md')),
      }))
  }

  return {
    ...summary,
    memoryIsolation: readAgentMemoryIsolation(name),
    customProvider: readAgentCustomProvider(name),
    claudeMd,
    soulMd,
    mcpJson,
    skills,
    hasAvatar: findAvatarForAgent(name) !== null,
    hasApiKey: getSecret(`agent-${name}-api-key`) !== null,
  }
}

function listAgentSummaries(): AgentSummary[] {
  return listAgentNames().map(getAgentSummary)
}

// The picker-write CLI guard lives in agent-create.ts now (the create checks call it); re-exported so its importers
// keep their address.
export { refuseIfCliCannotLaunch } from '../agent-create.js'

// Max inter-agent messages a single main-agent inbox drain returns. The rest
// stay pending (FIFO) for the next turn's drain -- bounds the context a single
// turn absorbs, mirroring the router's MAX_MESSAGES_PER_TICK.
const INBOX_DRAIN_CAP = 10

export async function tryHandleAgents(ctx: RouteContext, webDir: string): Promise<boolean> {
  const { req, res, path, method } = ctx

  // Lists every model the dashboard is willing to serve up to an agent.
  // Claude IDs are static. DeepSeek is gated behind a vault secret because
  // the agent-process launcher reads the key from there at start time --
  // surfacing the option in the UI without the key would let the operator
  // pick a model that 401s on first prompt.
  //
  // NOTE: loadAvailableModels() in web/app.js consumes only `deepseek` and
  // `openrouter` from this payload -- the Claude options are static <option>
  // elements in web/index.html (wizard + edit panel). The `claude` array is
  // therefore an API-only listing today; keep it in sync with those options so
  // a client that does read it (or a future refactor that drops the static
  // markup) does not silently offer a stale set.
  if (path === '/api/models/available' && method === 'GET') {
    const hasDeepseek = getSecret('DEEPSEEK_API_KEY') !== null
    // Direct MiniMax API (bypasses the OpenRouter markup) -- same gating pattern.
    const hasMinimax = getSecret('MINIMAX_API_KEY') !== null
    // OpenRouter is gated behind the vault key, same as DeepSeek: surfacing the
    // options without the key would let the operator pick a model that 401s.
    const hasOpenRouter = getSecret('openrouter-fleet-key') !== null
    const orCatalog = loadOpenRouterCatalog()
    const cli = await measureClaudeCliVersion()
    const claudeSupport = claudeSupportForCli(cli.version)
    json(res, {
      cli: { version: cli.version, measuredAt: cli.measuredAt, error: cli.error, source: cli.source },
      claudeSupport,
      claude: [
        // Opus 5.5 deliberately has no plain-context option.
        { id: 'claude-opus-5-5[1m]', label: 'Opus 5.5 (1M kontextus, legújabb Opus)', minCli: CLAUDE_MODEL_MIN_CLI['claude-opus-5-5'].minCli },
        { id: 'claude-opus-5', label: 'Opus 5 (legújabb Opus)' },
        { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5 (legújabb Sonnet)', minCli: CLAUDE_MODEL_MIN_CLI['claude-sonnet-5-5'].minCli },
        { id: 'claude-sonnet-5', label: 'Sonnet 5' },
        { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
        { id: 'claude-fable-5', label: 'Fable 5' },
        { id: 'claude-opus-4-8[1m]', label: 'Opus 4.8 (1M kontextus)' },
        { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5 (leggyorsabb)' },
      ],
      deepseek: hasDeepseek
        ? [
            { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro (1M kontextus, erősebb)' },
            { id: 'deepseek-v4-flash', label: 'DeepSeek-V4-Flash (1M kontextus, gyorsabb/olcsóbb)' },
          ]
        : [],
      deepseekConfigured: hasDeepseek,
      // Direct MiniMax API -- native Anthropic-compatible endpoint (no OpenRouter markup).
      // Model id verified live against the real endpoint before this list is trusted;
      // see agent-provider-env.test.ts + the marveen kanban card 964a9567.
      minimax: hasMinimax ? [{ id: 'minimax-m3', label: 'MiniMax M3 (közvetlen API)' }] : [],
      minimaxConfigured: hasMinimax,
      // OpenRouter tiers for the model picker. `auto` per tier feeds the "Auto"
      // mode (stored as `openrouter-auto:<tierKey>`, resolved weekly-fresh at
      // launch); `manual` (2 ids) feeds the "Manual" mode.
      openrouter: hasOpenRouter
        ? {
            updated: orCatalog.updated,
            tiers: orCatalog.tiers.map(t => ({
              key: t.key,
              label: t.label,
              autoId: `openrouter-auto:${t.key}`,
              auto: t.auto,
              manual: t.manual,
            })),
          }
        : null,
      // User-curated manual models (ticked in the main agent's browse popup).
      // Feeds the "OpenRouter - kézi" optgroup in every agent's model dropdown.
      openrouterManual: hasOpenRouter ? loadCuratedManual() : [],
      openrouterConfigured: hasOpenRouter,
      // Custom Anthropic-compatible providers defined in store/custom-providers.json.
      customProviders: listCustomProviders(),
    })
    return true
  }

  // Curated manual-model list read/toggle. Curation is main-agent-only in the UI
  // (the browse popup is hidden for sub-agents), but the API just gates on the
  // vault key; the ticked set is shared across all agents' dropdowns.
  if (path === '/api/openrouter/manual' && method === 'GET') {
    if (getSecret('openrouter-fleet-key') === null) {
      json(res, { error: 'OpenRouter not configured' }, 403)
      return true
    }
    json(res, { models: loadCuratedManual() })
    return true
  }
  if (path === '/api/openrouter/manual' && method === 'POST') {
    if (getSecret('openrouter-fleet-key') === null) {
      json(res, { error: 'OpenRouter not configured' }, 403)
      return true
    }
    const body = await readBody(req)
    const { id, name, checked } = JSON.parse(body.toString()) as { id?: string; name?: string; checked?: boolean }
    if (!id || typeof id !== 'string') { json(res, { error: 'id is required' }, 400); return true }
    const models = checked ? addCuratedManual(id, name || id) : removeCuratedManual(id)
    json(res, { ok: true, models })
    return true
  }

  // Full OpenRouter model list for the manual "browse all" picker popup.
  // Gated behind the vault key like the tier group. The upstream /models list
  // is public; the module caches it for 6h.
  if (path === '/api/openrouter/models' && method === 'GET') {
    if (getSecret('openrouter-fleet-key') === null) {
      json(res, { error: 'OpenRouter not configured' }, 403)
      return true
    }
    try {
      const models = await fetchAllOpenRouterModels(Date.now())
      json(res, { models })
    } catch (err) {
      logger.warn({ err }, 'openrouter models list fetch failed')
      json(res, { error: 'Could not fetch OpenRouter models' }, 502)
    }
    return true
  }

  if (path === '/api/agents' && method === 'GET') {
    jsonMaybeGzip(req, res, listAgentSummaries())
    return true
  }

  // Named Claude subscription registry (store/claude-plans.json), resolved +
  // validated. Feeds the per-agent plan dropdown; empty array when no registry
  // file exists (opt-in feature). Read-only in PR1 -- editing the registry is a
  // separate surface.
  if (path === '/api/claude-plans' && method === 'GET') {
    json(res, readClaudePlans())
    return true
  }

  // Live activity panel: per-agent "what is it doing right now". Read-only,
  // polled by the dashboard every 3s; uses the same pane-state detector as the
  // scheduler (detectPaneState) and returns the last few output lines as a tail.
  // Includes the main agent's channels session so the operator sees the whole
  // fleet, not just sub-agents. Restored after #226 dropped this route while the
  // frontend kept calling /api/agents/activity (which then 404'd the panel).
  if (path === '/api/agents/activity' && method === 'GET') {
    const label = (running: boolean, pane: string | null): string => {
      if (!running) return 'stopped'
      if (pane === null) return 'unknown'
      const s = detectPaneState(pane)
      if (s === 'busy' || s === 'typing') return 'working'
      if (s === 'idle') return 'idle'
      return s // 'unknown' | 'error'
    }
    const tailOf = (pane: string | null): string[] =>
      pane === null
        ? []
        : pane
            .split('\n')
            .map(l => l.replace(/\s+$/, ''))
            .filter(l => l.trim().length > 0)
            .slice(-8)

    // The permission mode the agent is sitting in. Every mode counts as idle
    // for delivery, so `state` alone cannot distinguish "working normally" from
    // "will stop at its first tool call waiting for an approval nobody is
    // watching for" -- an agent spent hours in the second case on 2026-07-27
    // while the dashboard showed it as perfectly idle.
    const modeOf = (running: boolean, pane: string | null): string | null =>
      running && pane !== null ? detectPermissionMode(pane) : null

    const entries: Array<{ name: string; isMain: boolean; running: boolean; state: string; mode: string | null; tail: string[] }> = []

    // Main agent runs in the --channels session, not agent-<name>.
    {
      const mainPane = capturePane(MAIN_CHANNELS_SESSION)
      const running = mainPane !== null
      entries.push({
        name: MAIN_AGENT_ID,
        isMain: true,
        running,
        state: label(running, mainPane),
        mode: modeOf(running, mainPane),
        tail: tailOf(mainPane),
      })
    }

    for (const name of withoutMainAgent(listAgentNames())) {
      // Remote agents: resolve run state + pane through the short-TTL caches so
      // this 3s-polled endpoint never blocks the event loop on an ssh timeout.
      const host = readAgentRemoteHost(name)
      const runState = agentRunStateCached(name, host != null)
      const running = runState === 'running'
      let pane: string | null = null
      if (running) {
        pane = host
          ? remotePaneCache.getOrRefresh(name, Date.now(), () => capturePane(agentSessionName(name), host), null)
          : capturePane(agentSessionName(name))
      }
      const state = runState === 'unreachable' ? 'unreachable' : label(running, pane)
      entries.push({ name, isMain: false, running, state, mode: modeOf(running, pane), tail: tailOf(pane) })
    }

    jsonMaybeGzip(req, res, entries)
    return true
  }

  if (path === '/api/agents/model-suggest' && method === 'POST') {
    // Collect runtime signals once, then classify per agent.
    // I/O is centralised here; the classifier (model-suggest.ts) stays pure.

    // Token usage: per-agent average input tokens/call over the last 30 days
    const thirtyDaysAgo = Math.floor(Date.now() / 1000) - 30 * 24 * 3600
    const tokenSummaries = getTokenSummary(thirtyDaysAgo)
    const tokenMap = new Map(
      tokenSummaries.map(s => [s.agent, s.totalCalls > 0 ? s.totalInput / s.totalCalls : 0])
    )

    // Kanban: open and urgent/high card counts per assignee
    const db = getDb()
    type KanbanRow = { assignee: string | null; priority: string; cnt: number }
    const kanbanRows = db.prepare(
      `SELECT assignee, priority, COUNT(*) as cnt
       FROM kanban_cards
       WHERE archived_at IS NULL AND assignee IS NOT NULL
       GROUP BY assignee, priority`
    ).all() as KanbanRow[]
    const kanbanMap = new Map<string, { open: number; urgent: number }>()
    for (const row of kanbanRows) {
      if (!row.assignee) continue
      const cur = kanbanMap.get(row.assignee) ?? { open: 0, urgent: 0 }
      cur.open += row.cnt
      if (row.priority === 'urgent' || row.priority === 'high') cur.urgent += row.cnt
      kanbanMap.set(row.assignee, cur)
    }

    // Scheduled-task frequency: total estimated runs/day per agent (cron-derived)
    function cronFreqPerDay(cron: string): number {
      const parts = cron.trim().split(/\s+/)
      if (parts.length < 5) return 1
      const [min, hour] = parts
      if (min.startsWith('*/')) {
        const n = parseInt(min.slice(2), 10)
        if (!isNaN(n) && n > 0) return Math.round((60 / n) * 24)
      }
      if (hour === '*') return 24
      if (hour.startsWith('*/')) {
        const n = parseInt(hour.slice(2), 10)
        if (!isNaN(n) && n > 0) return Math.round(24 / n)
      }
      return 1
    }
    const schedFreqMap = new Map<string, number>()
    try {
      for (const task of listScheduledTasks()) {
        if (!task.enabled) continue
        const freq = cronFreqPerDay(task.schedule)
        schedFreqMap.set(task.agent, (schedFreqMap.get(task.agent) ?? 0) + freq)
      }
    } catch { /* scheduled-tasks dir may not exist yet */ }

    // MCP server count: read agents/<name>/.mcp.json
    function mcpServerCount(agentName: string): number {
      const mcpPath = join(agentDir(agentName), '.mcp.json')
      if (!existsSync(mcpPath)) return 0
      try {
        const cfg = JSON.parse(readFileSync(mcpPath, 'utf-8')) as { mcpServers?: Record<string, unknown> }
        return Object.keys(cfg.mcpServers ?? {}).length
      } catch { return 0 }
    }

    const names = withoutMainAgent(listAgentNames())
    const results = [MAIN_AGENT_ID, ...names].map(name => {
      const dir = agentDir(name)
      const claudeMd = readFileOr(join(dir, 'CLAUDE.md'), '')
      const personaPath = join(PROJECT_ROOT, 'personas', `${name}.md`)
      const personaMd = existsSync(personaPath) ? readFileSync(personaPath, 'utf-8') : ''
      const personaText = [claudeMd, personaMd].filter(Boolean).join('\n')
      const currentModel = readAgentModel(name)
      const contextTokens = readContextTokensFromProjectDir(dir) ?? 0

      const kanban = kanbanMap.get(name)
      const signals: AgentSignals = {
        tokenAvgInputPerCall: tokenMap.has(name) ? tokenMap.get(name) : undefined,
        kanbanOpenCount: kanban?.open,
        kanbanUrgentCount: kanban?.urgent,
        scheduledFreqPerDay: schedFreqMap.has(name) ? schedFreqMap.get(name) : undefined,
        mcpServerCount: mcpServerCount(name),
      }

      return suggestForAgent(name, currentModel, personaText, contextTokens, signals)
    })
    json(res, { results })
    return true
  }

  if (path === '/api/agents' && method === 'POST') {
    const body = await readBody(req)
    const data = JSON.parse(body.toString())
    const { description, model: rawModel, profile: rawProfile } = data as { name: string; description: string; model?: string; profile?: string }
    // A custom provider is stored apart from the model id, as the editor's PUT does. The wizard used to send its
    // picker value ("custom:<id>") as the model, so the agent ran that string as a model and the provider was on no
    // record: its delete named no agent, and the agent could not start.
    const customProvider = typeof data.customProvider === 'string' && data.customProvider.trim() ? data.customProvider.trim() : null
    const rawName = typeof data.name === 'string' ? data.name.trim() : ''
    const name = sanitizeAgentName(rawName)
    const model = resolveModelId(rawModel || DEFAULT_MODEL)
    const profileId = (rawProfile || 'default').trim() || 'default'

    // The create refusals and the base writes live in agent-create.ts, shared with the agent package installer.
    const refusal = await checkAgentCreatable(name, model, customProvider, {
      requireDescription: true, description, rawCustomProvider: data.customProvider,
    })
    if (refusal) { json(res, refusal.body, refusal.status); return true }
    writeAgentBase(name, { model, profileId, customProvider, displayName: rawName || undefined })

    logger.info({ name, description }, 'Generating agent CLAUDE.md and SOUL.md...')
    // Set when the personality fell back to a template. The response is deferred
    // to after the notification block so that BOTH outcomes announce the agent:
    // a template-personality agent exists and is usable, so the fleet has to hear
    // about it for the same reason a fully generated one does.
    let personalityPendingDetail: string | null = null
    try {
      const [claudeMd, soulMd] = await Promise.all([
        generateClaudeMd(name, description, model),
        generateSoulMd(name, description),
      ])
      atomicWriteFileSync(join(agentDir(name), 'CLAUDE.md'), claudeMd)
      atomicWriteFileSync(join(agentDir(name), 'SOUL.md'), soulMd)
      logger.info({ name }, 'Agent created successfully')
    } catch (err) {
      // NO DESTRUCTIVE ROLLBACK. This used to be
      //   rmSync(agentDir(name), { recursive: true, force: true })
      // which deleted the WHOLE agent directory when personality generation
      // failed. Reported by a user whose agent card showed on the dashboard
      // while the terminal answered "Agent not found" and restarting could not
      // help, because there was nothing left to start.
      //
      // Deleting was disproportionate. By this point scaffoldAgentDir() has
      // already produced a COMPLETE, valid agent -- .claude/{skills,hooks,
      // agents}, the channel state dir, memory/MEMORY.md, .mcp.json, the
      // quarantine-reader sub-agent -- and the model, security profile,
      // settings and display name are all written. The only thing missing is
      // the two PERSONALITY files, produced by the single most failure-prone
      // step: an LLM call that can time out, hit missing auth, a CLI error or a
      // network fault. Throwing away everything that succeeded because the
      // least essential part failed turns a slow generation into silent data
      // loss.
      //
      // So fall back to a minimal template and keep the agent usable. The
      // sentinel marks that the personality is a placeholder, and the response
      // says so and points at editing -- not at a regeneration that does not
      // exist.
      const detail = err instanceof Error ? err.message : 'Unknown error'
      logger.error({ err, name }, 'Agent personality generation failed -- falling back to template, agent kept')
      try {
        atomicWriteFileSync(join(agentDir(name), 'CLAUDE.md'), fallbackClaudeMd(name, description, model))
        atomicWriteFileSync(join(agentDir(name), 'SOUL.md'), fallbackSoulMd(name, description))
        atomicWriteFileSync(join(agentDir(name), PERSONALITY_PENDING_SENTINEL), `${new Date().toISOString()}\n${detail}\n`)
      } catch (fallbackErr) {
        // Even the template write failed (disk full, permissions). Still do NOT
        // delete: a half-built agent an operator can inspect beats a vanished
        // one they cannot.
        logger.error({ err: fallbackErr, name }, 'Fallback template write failed; agent left in place for inspection')
      }
      personalityPendingDetail = detail
    }

    // Notifications are deliberately OUTSIDE the try above. They used to sit
    // inside it, after the "Agent created successfully" log, so a failure here
    // (DB busy, a dead target session) ran the catch and deleted a fully
    // created agent. A greeting that does not go out must never cost the agent.
    //
    // This also runs on the template-fallback path, deliberately, and with the
    // SAME text. The agent exists and works either way, so a silent creation
    // would be a second silent outcome in the same handler. That the personality
    // is a placeholder is the response's job to say, not the greeting's: the
    // other agents are being told who joined, not how well it went.
    try {
      const runningAgents = listAgentNames().filter(a => a !== name && isAgentRunning(a))
      for (const target of [MAIN_AGENT_ID, ...runningAgents]) {
        createAgentMessage('system', target, `Uj csapattag erkezett: ${name}. Leirasa: ${description}. Udv neki ha legkozelebb beszeltek!`)
      }
    } catch (err) {
      logger.warn({ err, name }, 'Agent created, but the team notification failed')
    }

    if (personalityPendingDetail !== null) {
      // The warning says what actually happens next. An earlier wording promised
      // "It is queued for regeneration", and there is no queue: the sentinel is
      // written by this handler and read by nothing (grep PERSONALITY_PENDING_SENTINEL).
      // What DOES exist is PUT /api/agents/:name with claudeMd/soulMd, so that is
      // what the message points at. The sentinel stays as a marker for whenever a
      // regeneration path gets built; it just must not be described as one today.
      json(res, { ok: true, name, personalityPending: true, warning: 'Agent created with a template personality because generation failed. Edit CLAUDE.md and SOUL.md to replace it.', detail: personalityPendingDetail }, 200)
      return true
    }

    json(res, { ok: true, name })
    return true
  }

  const avatarUploadMatch = path.match(/^\/api\/agents\/([^/]+)\/avatar$/)
  if (avatarUploadMatch && method === 'POST') {
    const name = decodeURIComponent(avatarUploadMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }

    const body = await readBody(req)
    const contentType = req.headers['content-type'] || ''

    for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
      const p = join(agentDir(name), `avatar${ext}`)
      if (existsSync(p)) unlinkSync(p)
    }

    if (contentType.includes('application/json')) {
      const { galleryAvatar } = JSON.parse(body.toString()) as { galleryAvatar: string }
      if (!galleryAvatar) { json(res, { error: 'No avatar specified' }, 400); return true }
      if (galleryAvatar.includes('..') || galleryAvatar.includes('/') || galleryAvatar.includes('\\')) {
        json(res, { error: 'Invalid avatar name' }, 400); return true
      }
      const srcPath = join(webDir, 'avatars', galleryAvatar)
      if (!existsSync(srcPath)) { json(res, { error: 'Avatar not found' }, 404); return true }
      const ext = extname(galleryAvatar) || '.png'
      const destPath = join(agentDir(name), `avatar${ext}`)
      copyFileSync(srcPath, destPath)
      sendAvatarChangeMessage(name, destPath).catch(() => {})
      json(res, { ok: true })
      return true
    } else {
      const { file } = parseMultipart(body, contentType)
      if (!file) { json(res, { error: 'No file uploaded' }, 400); return true }
      const ext = extname(file.name) || '.png'
      const destPath = join(agentDir(name), `avatar${ext}`)
      writeFileSync(destPath, file.data)
      sendAvatarChangeMessage(name, destPath).catch(() => {})
      json(res, { ok: true })
      return true
    }
  }

  if (avatarUploadMatch && method === 'GET') {
    const name = decodeURIComponent(avatarUploadMatch[1])
    const avatarPath = findAvatarForAgent(name)
    // 1h client cache: see /api/marveen/avatar for the staleness trade-off.
    if (avatarPath) { serveFile(req, res, avatarPath, { cacheSeconds: 3600 }); return true }
    res.writeHead(404); res.end()
    return true
  }

  // GET /api/agents/:name/channels/slack/manifest
  const manifestMatch = path.match(/^\/api\/agents\/([^/]+)\/channels\/slack\/manifest$/)
  if (manifestMatch && method === 'GET') {
    const name = decodeURIComponent(manifestMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const displayName = readAgentDisplayName(name) || name
    json(res, {
      manifest: generateSlackAppManifest(displayName),
      instructions: getSlackAppSetupInstructions(),
    })
    return true
  }

  // POST /api/agents/:name/channels/slack/smoke-test
  const smokeTestMatch = path.match(/^\/api\/agents\/([^/]+)\/channels\/slack\/smoke-test$/)
  if (smokeTestMatch && method === 'POST') {
    const name = decodeURIComponent(smokeTestMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const provider = readAgentChannelProvider(name) as ChannelProviderType
    if (provider !== 'slack') { json(res, { error: 'Nem Slack provider' }, 400); return true }
    const scriptPath = join(agentDir(name), '..', '..', 'scripts', 'smoke-test-slack-channel.sh')
    if (!existsSync(scriptPath)) { json(res, { error: 'Smoke-test script nem található' }, 404); return true }
    const agentEnvPath = join(channelStateDir('slack', agentDir(name)), '.env')
    let envContent = ''
    try { envContent = readFileSync(agentEnvPath, 'utf-8') } catch { /* no .env */ }
    if (!/SLACK_SMOKE_TEST_ALLOWED=true/.test(envContent)) {
      json(res, { error: 'SLACK_SMOKE_TEST_ALLOWED=true nincs beállítva az agent .env-jében' }, 403)
      return true
    }
    try {
      const output = execSync(`bash "${scriptPath}" "${name}"`, {
        timeout: 60000,
        encoding: 'utf-8',
        env: { ...process.env, SLACK_SMOKE_TEST_ALLOWED: 'true' },
      })
      json(res, { ok: true, output })
    } catch (err: unknown) {
      const execErr = err as { stdout?: string; stderr?: string }
      json(res, { ok: false, output: (execErr.stdout || '') + (execErr.stderr || '') }, 200)
    }
    return true
  }

  // POST /api/agents/:name/channel/reconnect
  const reconnectMatch = path.match(/^\/api\/agents\/([^/]+)\/channel\/reconnect$/)
  if (reconnectMatch && method === 'POST') {
    const name = decodeURIComponent(reconnectMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404); return true
    }
    if (name !== MAIN_AGENT_ID && !isAgentRunning(name)) {
      json(res, { error: 'Agent is not running' }, 400); return true
    }
    const result = attemptChannelMcpReconnect(name)
    json(res, result)
    return true
  }

  // GET /api/agents/:name/channel/health
  const healthMatch = path.match(/^\/api\/agents\/([^/]+)\/channel\/health$/)
  if (healthMatch && method === 'GET') {
    const name = decodeURIComponent(healthMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404); return true
    }
    json(res, getChannelHealth(name))
    return true
  }

  // POST /api/agents/:name/channels/:provider/test (legacy: /telegram/test)
  const testMatch = matchChannelRoute(path, '/test')
  if (testMatch && method === 'POST') {
    const [name, provider] = testMatch
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const stateDir = channelStateDir(provider, agentDir(name))
    const envPath = join(stateDir, '.env')
    const token = readChannelToken(provider, envPath) || (provider === 'telegram' ? parseTelegramToken(name) : null)
    if (!token) { json(res, { error: `${provider} not configured for this agent` }, 404); return true }
    const channelProvider = getProvider(provider)
    const result = await channelProvider.validateToken(token)
    if (result.ok) { json(res, { ok: true, botName: result.botName }); return true }
    json(res, { error: result.error }, 400)
    return true
  }

  // POST /api/agents/:name/channels/:provider (legacy: /telegram) -- setup
  const setupMatch = matchChannelRoute(path, '')
  if (setupMatch && method === 'POST') {
    const [name, provider] = setupMatch
    const isMain = name === MAIN_AGENT_ID
    // Marveen lives at PROJECT_ROOT, not under agents/marveen/ -- skip the
    // dir check for the main agent and route writes to ~/.claude/channels/.
    if (!isMain && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }

    const body = await readBody(req)

    // Google Chat is creds-based (service-account key + Pub/Sub), not a bot
    // token. Handle it on its own path: write the channel .env + identity
    // access.json, enable the plugin, and restart.
    if (provider === 'googlechat') {
      const { saKeyPath, projectId, subscription, owner, allowDomain } =
        JSON.parse(body.toString()) as { saKeyPath?: string; projectId?: string; subscription?: string; owner?: string; allowDomain?: string }
      if (!saKeyPath?.trim() || !projectId?.trim() || !subscription?.trim() || !owner?.trim()) {
        json(res, { error: 'Google Chat: saKeyPath, projectId, subscription és owner kötelező' }, 400); return true
      }
      const gcDir = isMain ? channelStateDir(provider) : channelStateDir(provider, agentDir(name))
      mkdirSync(gcDir, { recursive: true })
      const gcEnv =
        `GOOGLE_APPLICATION_CREDENTIALS=${saKeyPath.trim()}\n` +
        `GOOGLECHAT_PROJECT_ID=${projectId.trim()}\n` +
        `GOOGLECHAT_SUBSCRIPTION=${subscription.trim()}\n`
      atomicWriteFileSync(join(gcDir, '.env'), gcEnv, { mode: 0o600 })
      atomicWriteFileSync(join(gcDir, 'access.json'), JSON.stringify({
        policy: allowDomain?.trim() ? 'domain' : 'allowlist',
        owner: owner.trim(),
        allowFrom: [],
        allowDomains: allowDomain?.trim() ? [allowDomain.trim()] : [],
        roles: {},
        spaces: {},
        flatReplies: true,
      }, null, 2))
      let gcRestarted = false
      let gcWasRunning = false
      let gcRestartRefused: string | null = null
      if (isMain) {
        const r = hardRestartMarveenChannels()
        gcRestarted = r.ok
        gcWasRunning = true
      } else {
        writeAgentChannelProvider(name, provider)
        setAgentEnabledPlugins(name, provider)
        gcWasRunning = isAgentRunning(name)
        // PROGI 6909 K2: a follower whose follow link is broken would be stopped
        // here and then refused by startAgentProcess -- left down. Do not stop it.
        gcRestartRefused = gcWasRunning ? followStartRefusal(name) : null
        if (gcRestartRefused) logger.error({ name, refusal: gcRestartRefused }, 'channel setup: restart skipped, the follow link is broken (agent left running)')
        if (gcWasRunning && !gcRestartRefused) {
          const stopRes = await stopAgentProcess(name)
          if (stopRes.ok) {
            await delay(2000)
            // 'Agent is already running' here means the 60s reconcile sweep
            // raced us in the stop..start gap and started the agent with the
            // NEW config (written above, before the stop) -- the end state is
            // exactly what a restart promises, only the starter differs
            // (PR1014KONFIG821).
            const gcStartRes = await startAgentProcess(name)
            gcRestarted = gcStartRes.ok || gcStartRes.error === 'Agent is already running'
          }
        }
      }
      json(res, { ok: true, botName: 'Google Chat', restarted: gcRestarted, wasRunning: gcWasRunning, ...(gcRestartRefused ? { restartRefused: gcRestartRefused } : {}) })
      return true
    }

    const { botToken, appToken, channelId } = JSON.parse(body.toString()) as { botToken: string; appToken?: string; channelId?: string }
    if (!botToken?.trim()) { json(res, { error: 'botToken is required' }, 400); return true }

    // Discord-specific channelId guard: the dashboard ships the channel where
    // the bot will post by default; without it the plugin spins up but cannot
    // resolve a default channel, and on the main Marveen agent the missing
    // value would still trigger hardRestartMarveenChannels and bounce the
    // live session for no useful reason. Reject before any state write.
    if (provider === 'discord') {
      const cidCheck = validateDiscordChannelId(channelId)
      if (!cidCheck.ok) { json(res, { error: cidCheck.error }, 400); return true }
    }

    const channelProvider = getProvider(provider)
    const validation = await channelProvider.validateToken(botToken.trim())
    if (!validation.ok) { json(res, { error: validation.error || 'Invalid token' }, 400); return true }

    const dupeOwner = findBotTokenDuplicate(provider, botToken.trim(), name)
    if (dupeOwner) {
      json(res, { error: `This bot token is already used by agent "${dupeOwner}". Each agent needs its own bot token to avoid getUpdates conflicts.` }, 409)
      return true
    }

    // MCPTOKEN807: a token reused from a PREVIOUS install (webhook bound, or a
    // poller still running elsewhere) passes getMe and the local dupe check,
    // then kills the plugin at runtime with an opaque -32000. Probe at save
    // time and answer with the remedy. Skipped when re-saving the token this
    // agent already runs with -- its OWN live poller would read as busy.
    if (provider === 'telegram') {
      const preEnvPath = join(isMain ? channelStateDir(provider) : channelStateDir(provider, agentDir(name)), '.env')
      const currentToken = readChannelToken(provider, preEnvPath)
      if (botToken.trim() !== currentToken) {
        const busyCheck = await checkTelegramTokenBusy(botToken.trim())
        if (busyCheck.busy) { json(res, { error: busyCheck.error }, 409); return true }
      }
    }

    if (provider === 'slack' && !isManagedSettingsReady()) {
      const displayName = readAgentDisplayName(name) || name
      json(res, {
        error: 'managed-settings-missing',
        sudoCommand: getManagedSettingsSudoCommand(),
        slackAppManifest: generateSlackAppManifest(displayName),
        slackAppInstructions: getSlackAppSetupInstructions(),
      }, 409)
      return true
    }

    // Main agent's channel state lives under ~/.claude/channels/<provider>,
    // sub-agents under agents/<name>/.claude/channels/<provider>.
    const stateDir = isMain ? channelStateDir(provider) : channelStateDir(provider, agentDir(name))
    mkdirSync(stateDir, { recursive: true })
    const tokenKey = provider === 'slack' ? 'SLACK_BOT_TOKEN'
      : provider === 'discord' ? 'DISCORD_BOT_TOKEN'
      : 'TELEGRAM_BOT_TOKEN'
    let envContent = `${tokenKey}=${botToken.trim()}\n`
    if (provider === 'slack' && appToken?.trim()) {
      envContent += `SLACK_APP_TOKEN=${appToken.trim()}\n`
    }
    if (provider === 'discord' && channelId?.trim()) {
      envContent += `DISCORD_CHANNEL_ID=${channelId.trim()}\n`
    }
    atomicWriteFileSync(join(stateDir, '.env'), envContent, { mode: 0o600 })
    atomicWriteFileSync(join(stateDir, 'access.json'), JSON.stringify({
      dmPolicy: 'pairing',
      allowFrom: [],
      groups: {},
      pending: {},
    }, null, 2))

    // Main agent doesn't have an agent-config.json or enabled-plugins entry
    // (the channels session reuses the system claude install), so skip the
    // sub-agent-specific bookkeeping. Restart goes through the dedicated
    // marveen-channels helper instead of the agent process lifecycle.
    let restarted = false
    let wasRunning = false
    let restartRefused: string | null = null
    if (isMain) {
      const r = hardRestartMarveenChannels()
      restarted = r.ok
      wasRunning = true
    } else {
      writeAgentChannelProvider(name, provider)
      setAgentEnabledPlugins(name, provider)
      if (provider === 'telegram') sendWelcomeMessage(name, botToken.trim()).catch(() => {})
      wasRunning = isAgentRunning(name)
      // PROGI 6909 K2: same as the Google Chat branch above.
      restartRefused = wasRunning ? followStartRefusal(name) : null
      if (restartRefused) logger.error({ name, refusal: restartRefused }, 'channel setup: restart skipped, the follow link is broken (agent left running)')
      if (wasRunning && !restartRefused) {
        const stopRes = await stopAgentProcess(name)
        if (stopRes.ok) {
          await delay(2000)
          const startRes = await startAgentProcess(name)
          // Same reconcile-race as the GC branch above: an 'already running'
          // start after our own stop means the agent IS up with the new
          // provider config (PR1014KONFIG821).
          restarted = startRes.ok || startRes.error === 'Agent is already running'
        }
      }
    }

    json(res, { ok: true, botName: validation.botName, restarted, wasRunning, ...(restartRefused ? { restartRefused } : {}) })
    return true
  }

  // DELETE /api/agents/:name/channels/:provider (legacy: /telegram) -- remove
  if (setupMatch && method === 'DELETE') {
    const [name, provider] = setupMatch
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const stateDir = channelStateDir(provider, agentDir(name))
    const envFile = join(stateDir, '.env')
    const accessFile = join(stateDir, 'access.json')
    if (existsSync(envFile)) unlinkSync(envFile)
    if (existsSync(accessFile)) unlinkSync(accessFile)
    writeAgentChannelProvider(name, '')
    resetAgentEnabledPlugins(name)
    json(res, { ok: true })
    return true
  }

  const secGetMatch = path.match(/^\/api\/agents\/([^/]+)\/security$/)
  if (secGetMatch && method === 'GET') {
    const name = decodeURIComponent(secGetMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const profileId = readAgentSecurityProfile(name)
    const profile = loadProfileTemplate(profileId)
    const placeholders = { HOME: homedir(), AGENT_DIR: agentDir(name) }
    json(res, {
      profile: profileId,
      label: profile.label,
      description: profile.description,
      permissionMode: profile.permissionMode,
      allow: profile.filesystem.allow.map(p => resolveProfilePlaceholders(p, placeholders)),
      deny: profile.filesystem.deny.map(p => resolveProfilePlaceholders(p, placeholders)),
    })
    return true
  }

  if (secGetMatch && method === 'PUT') {
    const name = decodeURIComponent(secGetMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // APIAGENTWRITE1104: the profile rewrites the agent's settings.json (its permission mode and filesystem
    // allow/deny), so it needs the owner, not the shared access token.
    if (!mayActAsOwner(ctx.auth, req)) {
      json(res, { ...OWNER_SESSION_REQUIRED, error: 'Changing an agent\'s security profile needs the dashboard login (an owner session).' }, 403)
      return true
    }
    const body = await readBody(req)
    const data = JSON.parse(body.toString()) as { profile?: string }
    const requested = (data.profile || '').trim()
    if (!requested) { json(res, { error: 'profile is required' }, 400); return true }
    const profile = loadProfileTemplate(requested)
    if (profile.id !== requested) { json(res, { error: `Unknown profile: ${requested}` }, 400); return true }
    writeAgentSecurityProfile(name, requested)
    writeAgentSettingsFromProfile(name, profile)
    json(res, { ok: true, requiresRestart: isAgentRunning(name) })
    return true
  }

  // PUT /api/agents/:name/auto-restart -- set the per-agent auto-restart config.
  // Accepts the main orchestrator id too (auto-restart applies to it as well).
  // The body is MERGED over the stored config -- an omitted key keeps its
  // value, and a valid dailyTime or intervalHours sent alone clears the other
  // half of the schedule (see writeAutoRestartConfig) -- and the result is
  // normalized server-side, so a partial/garbled VALUE is coerced to a safe
  // config rather than rejected. An unknown KEY is a different story:
  // normalization never looks at it, so it would vanish behind a 200 -- those
  // are rejected loudly (see checkConfigPutFields).
  const autoRestartMatch = path.match(/^\/api\/agents\/([^/]+)\/auto-restart$/)
  if (autoRestartMatch && method === 'PUT') {
    const name = decodeURIComponent(autoRestartMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const body = await readBody(req)
    let data: unknown
    try { data = JSON.parse(body.toString()) } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    const arFields = checkConfigPutFields(data, Object.keys(DEFAULT_AUTO_RESTART))
    if (!arFields.ok) {
      json(res, { error: arFields.message, rejected: arFields.rejected, known: Object.keys(DEFAULT_AUTO_RESTART) }, 400)
      return true
    }
    setStoreWriteActor('dashboard')
    const saved = writeAutoRestartConfig(name, data)
    json(res, { ok: true, autoRestart: saved })
    return true
  }

  // GET/PUT /api/agents/:name/context-guard -- per-agent context-guard config
  // (kanban #81). Default-off (opt-in): a GET for an agent with no store entry
  // returns the disabled defaults. PUT MERGES the body over the stored config
  // (an omitted key keeps its value -- see mergeContextGuardConfig), normalizes
  // the result, and like auto-restart rejects unknown keys instead of
  // swallowing them. (auto-restart merges the same way since upstream 08bfe387.)
  const contextGuardMatch = path.match(/^\/api\/agents\/([^/]+)\/context-guard$/)
  if (contextGuardMatch && (method === 'GET' || method === 'PUT')) {
    const name = decodeURIComponent(contextGuardMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    if (method === 'GET') {
      json(res, { ok: true, contextGuard: readContextGuardConfig(name) })
      return true
    }
    const body = await readBody(req)
    let data: unknown
    try { data = JSON.parse(body.toString()) } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    const cgFields = checkConfigPutFields(data, Object.keys(DEFAULT_CONTEXT_GUARD))
    if (!cgFields.ok) {
      json(res, { error: cgFields.message, rejected: cgFields.rejected, known: Object.keys(DEFAULT_CONTEXT_GUARD) }, 400)
      return true
    }
    setStoreWriteActor('dashboard')
    const saved = mergeContextGuardConfig(name, data)
    json(res, { ok: true, contextGuard: saved })
    return true
  }

  // GET /api/context-guard -- live guard status (phase + measured context pct)
  // for every agent, main included.
  if (path === '/api/context-guard' && method === 'GET') {
    json(res, { ok: true, agents: getContextGuardStatus() })
    return true
  }

  // GET/PUT /api/agents/:name/context-restart-gate -- per-agent proactive
  // context-restart-gate config (kanban 0d8bf173), same shape and rules as
  // context-guard just above: default-off (opt-in), GET returns the disabled
  // defaults for an agent with no store entry, PUT normalizes server-side and
  // rejects unknown keys via checkConfigPutFields instead of swallowing them.
  //
  // This is NOT an inert config surface: context-restart-gate-runner.ts's
  // startContextRestartGateRunner() (started at dashboard boot, web.ts) is
  // already sweeping every agent and calls readGateConfig(name) fresh on
  // every tick (context-restart-gate-runner.ts:checkAgent/scheduleSweep). A
  // PUT here with enabled:true takes effect on the agent's NEXT scheduled
  // sweep (up to its own retryIntervalMs later) -- no separate "activation"
  // step exists or is needed. See context-restart-gate-runner-wiring.test.ts
  // for a direct proof that the store write reaches the live sweep.
  //
  // PUT MERGES the body over the stored config (mergeGateConfig: an omitted key
  // keeps its value, a malformed value is coerced to its default), the same
  // contract as auto-restart and context-guard above (BELA msg 6130). It used
  // to replace the row, so {"enabled": false} silently reset a custom threshold.
  // See context-restart-gate-route.test.ts for the pinned case.
  const contextRestartGateMatch = path.match(/^\/api\/agents\/([^/]+)\/context-restart-gate$/)
  if (contextRestartGateMatch && (method === 'GET' || method === 'PUT')) {
    let name: string
    try { name = decodeURIComponent(contextRestartGateMatch[1]) }
    catch { json(res, { error: 'Invalid agent name encoding' }, 400); return true }
    // isKnownAgent() try/catches its own agentDir()/safeJoin() lookup, so a
    // name carrying a traversal component (../, %2e%2e%2f after decode, ...)
    // resolves to a clean 404 instead of an uncaught safeJoin() throw.
    if (!isKnownAgent(name)) { json(res, { error: 'Agent not found' }, 404); return true }
    if (method === 'GET') {
      json(res, { ok: true, contextRestartGate: readGateConfig(name) })
      return true
    }
    const body = await readBody(req)
    let data: unknown
    try { data = JSON.parse(body.toString()) } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    const crgFields = checkConfigPutFields(data, Object.keys(DEFAULT_GATE_CONFIG))
    if (!crgFields.ok) {
      json(res, { error: crgFields.message, rejected: crgFields.rejected, known: Object.keys(DEFAULT_GATE_CONFIG) }, 400)
      return true
    }
    setStoreWriteActor('dashboard')
    const saved = mergeGateConfig(name, data)
    json(res, { ok: true, contextRestartGate: saved })
    return true
  }

  // PUT /api/agents/:name/remote -- set or clear the remote host + workdir that
  // makes this agent's tmux session run on another machine over ssh. Empty
  // strings clear the fields (revert to local). The main agent is always local.
  const remoteCfgMatch = path.match(/^\/api\/agents\/([^/]+)\/remote$/)
  if (remoteCfgMatch && method === 'PUT') {
    const name = decodeURIComponent(remoteCfgMatch[1])
    if (name === MAIN_AGENT_ID) { json(res, { error: 'Main agent is always local' }, 400); return true }
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // APIAGENTWRITE1104: host and workdir decide on which machine, over ssh, the agent's session runs.
    if (!mayActAsOwner(ctx.auth, req)) {
      json(res, { ...OWNER_SESSION_REQUIRED, error: 'Changing where an agent runs (remote host, workdir) needs the dashboard login (an owner session).' }, 403)
      return true
    }
    const body = await readBody(req)
    let data: { host?: string; workdir?: string }
    try { data = JSON.parse(body.toString() || '{}') } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    const result = writeAgentRemoteConfig(name, data.host ?? '', data.workdir ?? '')
    if (!result.ok) { json(res, { error: result.error }, 400); return true }
    // Config changed -> drop any cached status so the next poll reflects it.
    remoteRunStateCache.invalidate(name)
    remotePaneCache.invalidate(name)
    json(res, { ok: true, remoteHost: result.remote.host, remoteWorkdir: result.remote.workdir })
    return true
  }

  if (path === '/api/team/graph' && method === 'GET') {
    const nodes: Array<{
      id: string
      label: string
      role: 'main' | 'leader' | 'member'
      reportsTo: string | null
      delegatesTo: string[]
      running?: boolean
      securityProfile?: string
    }> = []
    nodes.push({
      id: MAIN_AGENT_ID,
      label: currentBotName(),
      role: 'main',
      reportsTo: null,
      delegatesTo: [],
      running: true,
    })
    for (const agentName of listAgentNames()) {
      const team = readAgentTeam(agentName)
      nodes.push({
        id: agentName,
        label: readAgentDisplayName(agentName),
        role: team.role,
        reportsTo: team.reportsTo,
        delegatesTo: team.delegatesTo,
        running: isAgentRunning(agentName),
        securityProfile: readAgentSecurityProfile(agentName),
      })
    }
    const knownIds = new Set(nodes.map(n => n.id))
    const edges: Array<{ from: string; to: string }> = []
    for (const n of nodes) {
      const reports = n.reportsTo && knownIds.has(n.reportsTo)
        ? n.reportsTo
        : (n.id === MAIN_AGENT_ID ? null : MAIN_AGENT_ID)
      if (reports) edges.push({ from: reports, to: n.id })
    }
    jsonMaybeGzip(req, res, { nodes, edges, mainAgentId: MAIN_AGENT_ID })
    return true
  }

  const teamMatch = path.match(/^\/api\/agents\/([^/]+)\/team$/)
  if (teamMatch && method === 'GET') {
    const name = decodeURIComponent(teamMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, readAgentTeam(name))
    return true
  }

  if (teamMatch && method === 'PUT') {
    const name = decodeURIComponent(teamMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const body = await readBody(req)
    const data = JSON.parse(body.toString())
    const current = readAgentTeam(name)
    const proposed: TeamConfig = {
      role: data.role === 'leader' ? 'leader' : (data.role === 'member' ? 'member' : current.role),
      reportsTo: typeof data.reportsTo === 'string'
        ? (data.reportsTo.trim() || null)
        : (data.reportsTo === null ? null : current.reportsTo),
      delegatesTo: Array.isArray(data.delegatesTo)
        ? data.delegatesTo.filter((x: unknown) => typeof x === 'string')
        : current.delegatesTo,
      autoDelegation: typeof data.autoDelegation === 'boolean' ? data.autoDelegation : current.autoDelegation,
      trustFrom: Array.isArray(data.trustFrom)
        ? data.trustFrom.filter((x: unknown) => typeof x === 'string')
        : (current.trustFrom ?? []),
    }
    // Reject a reportsTo that would create a reporting cycle (e.g. dragging a
    // manager under its own report in the Team graph). Keep the current parent
    // and flag it so the UI can explain why the drop was ignored.
    let cycleRejected = false
    if (
      proposed.reportsTo &&
      proposed.reportsTo !== current.reportsTo &&
      reportsToCreatesCycle(name, proposed.reportsTo, readAgentTeam, MAIN_AGENT_ID)
    ) {
      proposed.reportsTo = current.reportsTo
      cycleRejected = true
    }
    const { team: next, warnings } = sanitizeTeamConfig(name, proposed)
    writeAgentTeam(name, next)
    json(res, { ok: true, team: next, warnings, cycleRejected })
    return true
  }

  // GET /api/agents/:name/channels/:provider/pending (legacy: /telegram/pending)
  const pendingMatch = matchChannelRoute(path, '/pending')
  if (pendingMatch && method === 'GET') {
    const [name, provider] = pendingMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    const accessPath = resolveAccessPath(name, provider)
    const accessContent = readFileOr(accessPath, '{}')
    try {
      const access = JSON.parse(accessContent)
      const pending = access.pending || {}
      const entries = Object.entries(pending).map(([code, entry]: [string, any]) => ({
        code,
        senderId: entry.senderId,
        chatId: entry.chatId,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      }))
      json(res, entries)
    } catch {
      json(res, [])
    }
    return true
  }

  // POST /api/agents/:name/channels/:provider/approve (legacy: /telegram/approve)
  const approveMatch = matchChannelRoute(path, '/approve')
  if (approveMatch && method === 'POST') {
    const [name, provider] = approveMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }

    const body = await readBody(req)
    const { code } = JSON.parse(body.toString()) as { code: string }
    if (!code?.trim()) { json(res, { error: 'Code is required' }, 400); return true }

    const chDir = name === MAIN_AGENT_ID
      ? channelStateDir(provider)
      : channelStateDir(provider, agentDir(name))
    const accessPath = join(chDir, 'access.json')
    const accessContent = readFileOr(accessPath, '{}')

    try {
      const access = JSON.parse(accessContent)
      const pending = access.pending || {}
      const entry = pending[code.trim()]

      if (!entry) { json(res, { error: 'Invalid or expired code' }, 404); return true }

      if (!access.allowFrom) access.allowFrom = []
      if (!access.allowFrom.includes(entry.senderId)) {
        access.allowFrom.push(entry.senderId)
      }

      delete access.pending[code.trim()]

      access.dmPolicy = 'allowlist'

      atomicWriteFileSync(accessPath, JSON.stringify(access, null, 2))

      const approvedDir = join(chDir, 'approved')
      mkdirSync(approvedDir, { recursive: true })
      // Marker contents = chatId, per the plugin's /telegram:access pair
      // contract (the channel server polls approved/ to send the "Paired!"
      // confirmation; current server keys off the filename, the chatId
      // contents keep us aligned with the documented format).
      writeFileSync(join(approvedDir, entry.senderId), String(entry.chatId ?? ''))

      logger.info({ name, provider, senderId: entry.senderId, code }, 'Channel pairing approved')
      json(res, { ok: true, senderId: entry.senderId })
    } catch (err) {
      logger.error({ err }, 'Failed to approve pairing')
      json(res, { error: 'Failed to approve pairing' }, 500)
    }
    return true
  }

  // GET /api/agents/:name/channels/:provider/allowed (legacy: /telegram/allowed)
  const allowedListMatch = matchChannelRoute(path, '/allowed')
  if (allowedListMatch && method === 'GET') {
    const [name, provider] = allowedListMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    const accessPath = resolveAccessPath(name, provider)
    const accessContent = readFileOr(accessPath, '{}')
    try {
      const access = JSON.parse(accessContent)
      const users: string[] = Array.isArray(access.allowFrom) ? access.allowFrom : []
      const groups = Object.entries(access.groups || {}).map(([id, policy]) => ({ id, policy }))
      json(res, { users, groups })
    } catch {
      json(res, { users: [], groups: [] })
    }
    return true
  }

  // POST /api/agents/:name/channels/:provider/invites (legacy: /telegram/invites)
  const inviteCreateMatch = matchChannelRoute(path, '/invites')
  if (inviteCreateMatch && method === 'POST') {
    const [name, provider] = inviteCreateMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    let botName: string | undefined
    if (provider === 'telegram') {
      botName = name === MAIN_AGENT_ID
        ? readMarveenTelegramConfig().botUsername
        : readAgentTelegramConfig(name).botUsername
      if (!botName) {
        const stateDir = name === MAIN_AGENT_ID ? channelStateDir(provider) : channelStateDir(provider, agentDir(name))
        const token = readChannelToken(provider, join(stateDir, '.env'))
        if (token) {
          const r = await getProvider(provider).validateToken(token)
          if (r.ok) botName = r.botName
        }
      }
    }
    const accessPath = resolveAccessPath(name, provider)
    try {
      const result = createInvite(accessPath, botName, provider)
      json(res, result)
    } catch (err) {
      logger.error({ err }, 'Failed to create invite')
      json(res, { error: 'Failed to create invite' }, 500)
    }
    return true
  }

  // GET /api/agents/:name/channels/:provider/invites (legacy: /telegram/invites)
  if (inviteCreateMatch && method === 'GET') {
    const [name, provider] = inviteCreateMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    const accessPath = resolveAccessPath(name, provider)
    let botName: string | undefined
    if (provider === 'telegram') {
      botName = name === MAIN_AGENT_ID
        ? readMarveenTelegramConfig().botUsername
        : readAgentTelegramConfig(name).botUsername
    }
    const cleanBotName = botName?.replace(/^@/, '')
    const items = listInvites(accessPath).map((inv) => ({
      ...inv,
      deepLink: provider === 'telegram' && cleanBotName
        ? `https://t.me/${cleanBotName}?start=invite-${inv.token}`
        : undefined,
    }))
    json(res, items)
    return true
  }

  // DELETE /api/agents/:name/channels/:provider/invites/:token (legacy: /telegram/invites/:token)
  const inviteRevokeNewMatch = path.match(/^\/api\/agents\/([^/]+)\/channels\/(telegram|slack|discord)\/invites\/(.+)$/)
  const inviteRevokeLegacyMatch = path.match(/^\/api\/agents\/([^/]+)\/telegram\/invites\/(.+)$/)
  const inviteRevokeMatch = inviteRevokeNewMatch
    ? { name: decodeURIComponent(inviteRevokeNewMatch[1]), provider: inviteRevokeNewMatch[2] as ChannelProviderType, token: decodeURIComponent(inviteRevokeNewMatch[3]) }
    : inviteRevokeLegacyMatch
      ? { name: decodeURIComponent(inviteRevokeLegacyMatch[1]), provider: 'telegram' as ChannelProviderType, token: decodeURIComponent(inviteRevokeLegacyMatch[2]) }
      : null
  if (inviteRevokeMatch && method === 'DELETE') {
    const { name, provider, token } = inviteRevokeMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    const accessPath = resolveAccessPath(name, provider)
    const ok = revokeInvite(accessPath, token)
    if (!ok) { json(res, { error: 'Invite not found' }, 404); return true }
    json(res, { ok: true })
    return true
  }

  // DELETE /api/agents/:name/channels/:provider/allowed/:type/:id (legacy: /telegram/allowed/:type/:id)
  const allowedRemoveNewMatch = path.match(/^\/api\/agents\/([^/]+)\/channels\/(telegram|slack|discord)\/allowed\/(user|group)\/(.+)$/)
  const allowedRemoveLegacyMatch = path.match(/^\/api\/agents\/([^/]+)\/telegram\/allowed\/(user|group)\/(.+)$/)
  const allowedRemoveMatch = allowedRemoveNewMatch
    ? { name: decodeURIComponent(allowedRemoveNewMatch[1]), provider: allowedRemoveNewMatch[2] as ChannelProviderType, kind: allowedRemoveNewMatch[3], id: decodeURIComponent(allowedRemoveNewMatch[4]) }
    : allowedRemoveLegacyMatch
      ? { name: decodeURIComponent(allowedRemoveLegacyMatch[1]), provider: 'telegram' as ChannelProviderType, kind: allowedRemoveLegacyMatch[2], id: decodeURIComponent(allowedRemoveLegacyMatch[3]) }
      : null
  if (allowedRemoveMatch && method === 'DELETE') {
    const { name, provider, kind, id } = allowedRemoveMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    const chDir = name === MAIN_AGENT_ID
      ? channelStateDir(provider)
      : channelStateDir(provider, agentDir(name))
    const accessPath = join(chDir, 'access.json')
    try {
      const access = JSON.parse(readFileOr(accessPath, '{}'))
      if (kind === 'user') {
        access.allowFrom = (access.allowFrom || []).filter((s: string) => s !== id)
        // safeJoin blocks a traversal id (e.g. "..%2F..%2Ftmp%2Fvictim") from
        // escaping the approved/ dir into an arbitrary unlinkSync target.
        try {
          const approvedFile = safeJoin(join(chDir, 'approved'), id)
          if (existsSync(approvedFile)) unlinkSync(approvedFile)
        } catch { /* ignore missing file or rejected traversal */ }
      } else {
        if (access.groups) delete access.groups[id]
      }
      atomicWriteFileSync(accessPath, JSON.stringify(access, null, 2))
      logger.info({ name, provider, kind, id }, 'Channel allowlist entry removed')
      json(res, { ok: true })
    } catch (err) {
      logger.error({ err }, 'Failed to remove allowlist entry')
      json(res, { error: 'Failed to remove allowlist entry' }, 500)
    }
    return true
  }

  // --- Channel Requests (Slack channel opt-in workflow) ---

  const chReqListMatch = path.match(/^\/api\/agents\/([^/]+)\/channel-requests$/)
  if (chReqListMatch && method === 'GET') {
    const name = decodeURIComponent(chReqListMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, listPendingChannelRequests(name))
    return true
  }

  const chReqApproveMatch = path.match(/^\/api\/agents\/([^/]+)\/channel-requests\/(\d+)\/approve$/)
  if (chReqApproveMatch && method === 'POST') {
    const name = decodeURIComponent(chReqApproveMatch[1])
    const reqId = Number(chReqApproveMatch[2])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }

    const body = await readBody(req)
    let opts: { requireMention?: boolean; allowFromAll?: boolean } = {}
    try { opts = JSON.parse(body.toString() || '{}') } catch { json(res, { error: 'Invalid JSON body' }, 400); return true }

    const pending = listPendingChannelRequests(name)
    const request = pending.find(r => r.id === reqId)
    if (!request) { json(res, { error: 'Request not found' }, 404); return true }

    const provider = readAgentChannelProvider(name) as ChannelProviderType
    if (provider !== 'slack') { json(res, { error: 'Only Slack agents support channel requests' }, 400); return true }

    const accessPath = resolveAccessPath(name, provider)
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let access: any = { dmPolicy: 'allowlist', allowFrom: [], groups: {} }
      if (existsSync(accessPath)) {
        try {
          access = JSON.parse(readFileSync(accessPath, 'utf-8'))
        } catch (parseErr) {
          const backupPath = `${accessPath}.corrupt-${Math.floor(Date.now() / 1000)}`
          try { renameSync(accessPath, backupPath) } catch { /* best effort */ }
          logger.warn({ parseErr, accessPath, backupPath }, 'Corrupt access.json backed up, starting fresh')
        }
      }
      if (!access.channels) access.channels = {}

      const channelConfig: Record<string, unknown> = { requireMention: opts.requireMention !== false }
      if (!opts.allowFromAll && request.user_id) {
        channelConfig.allowFrom = [request.user_id]
      }
      access.channels[request.channel_id] = channelConfig

      atomicWriteFileSync(accessPath, JSON.stringify(access, null, 2))
      updateChannelRequestStatus(reqId, 'approved')
      logger.info({ name, channelId: request.channel_id, channelName: request.channel_name }, 'Channel request approved')
      json(res, { ok: true })
    } catch (err) {
      logger.error({ err }, 'Failed to approve channel request')
      json(res, { error: 'Failed to approve request' }, 500)
    }
    return true
  }

  const chReqDenyMatch = path.match(/^\/api\/agents\/([^/]+)\/channel-requests\/(\d+)\/deny$/)
  if (chReqDenyMatch && method === 'POST') {
    const name = decodeURIComponent(chReqDenyMatch[1])
    const reqId = Number(chReqDenyMatch[2])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    if (updateChannelRequestStatus(reqId, 'denied')) {
      json(res, { ok: true })
    } else {
      json(res, { error: 'Request not found or already resolved' }, 404)
    }
    return true
  }

  // POST /api/agents/:name/auth/init -- trigger /login in the agent's tmux,
  // wait a few seconds for the auth URL to appear, then scrape it back.
  const authInitMatch = path.match(/^\/api\/agents\/([^/]+)\/auth\/init$/)
  if (authInitMatch && method === 'POST') {
    const name = decodeURIComponent(authInitMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    if (!isAgentRunning(name)) { json(res, { error: 'Agent is not running' }, 400); return true }
    const session = agentSessionName(name)
    const host = readAgentRemoteHost(name)
    try {
      await sendPromptToSession(session, '/login', host)
      // Wait for Claude Code to render the auth URL (typically 3-6s)
      let authUrl: string | null = null
      for (let i = 0; i < 12; i++) {
        await delay(1000)
        const pane = capturePane(session, host)
        if (!pane) continue
        const urlMatch = pane.match(/https:\/\/console\.anthropic\.com\/[^\s"']+/)
          || pane.match(/https:\/\/auth\.anthropic\.com\/[^\s"']+/)
          || pane.match(/https:\/\/claude\.ai\/[^\s"']+login[^\s"']*/)
        if (urlMatch) {
          authUrl = urlMatch[0]
          break
        }
      }
      if (authUrl) {
        json(res, { ok: true, authUrl })
      } else {
        json(res, { ok: false, error: 'Auth URL nem jelent meg 12 masodpercen belul. Probald ujra, vagy nezd a tmux session-t.' })
      }
    } catch (err) {
      logger.error({ err, name }, 'Auth init failed')
      json(res, { error: 'Auth flow indítása sikertelen' }, 500)
    }
    return true
  }

  const startMatch = path.match(/^\/api\/agents\/([^/]+)\/start$/)
  if (startMatch && method === 'POST') {
    const name = decodeURIComponent(startMatch[1])
    if (isMainChannelsAgent(name)) {
      json(res, { error: 'Main agent lifecycle is service-managed; use /api/marveen/restart for recovery' }, 400)
      return true
    }
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // Optional { "fresh": true } body -> no `--continue`. Required for channel
    // agents on Claude Code 2.1.193, where a `--continue` resume does not load
    // the --channels plugin MCP server (agent comes up deaf).
    let startFresh = false
    try { startFresh = JSON.parse((await readBody(req)).toString() || '{}').fresh === true } catch {}
    const result = await startAgentProcess(name, { fresh: startFresh })
    // Record operator intent so the monitor keeps this agent up across shared
    // tmux-server restarts / reboots (see agent-desired-state.ts).
    if (result.ok || result.error === 'Agent is already running') addDesiredAgent(name)
    if (result.ok) { json(res, { ok: true }); return true }
    json(res, { error: result.error }, 400)
    return true
  }

  const stopMatch = path.match(/^\/api\/agents\/([^/]+)\/stop$/)
  if (stopMatch && method === 'POST') {
    const name = decodeURIComponent(stopMatch[1])
    if (isMainChannelsAgent(name)) {
      json(res, { error: 'Main agent lifecycle is service-managed; use /api/marveen/restart for recovery' }, 400)
      return true
    }
    // Explicit stop clears intent so the monitor will not resurrect it -- and
    // it must happen BEFORE the stop yields. stopAgentProcess() now awaits ~2s
    // while the session settles; in that window the agent is already dead but
    // would still be listed as desired, so reconcileDesiredAgents() (every 60s,
    // looking for exactly "desired but not running") can restart it. The stop
    // then returns ok while the agent is back up and no longer desired -- a
    // live session nothing will ever reap, after the operator was told it
    // stopped. Unconditional, as before: a failed stop still clears intent.
    removeDesiredAgent(name)
    const result = await stopAgentProcess(name)
    if (result.ok) { json(res, { ok: true }); return true }
    json(res, { error: result.error }, 400)
    return true
  }

  // Main-agent inbox PULL (drain-inbox): atomically CLAIM the main agent's
  // pending inter-agent messages and return them already WRAPPED (single-source
  // security framing via agent-message-wrap), for the UserPromptSubmit hook to
  // print into the agent's context. The router skips main-agent tmux delivery,
  // so this is the SOLE delivery path for the main agent -- which is why it is
  // restricted to the main agent (serving a sub-agent here would double-deliver
  // alongside the router's still-active tmux push). Auth is the global /api
  // bearer gate. One quick claim+wrap per turn (NOT a hot loop -> not the #498
  // self-HTTP event-loop hazard).
  const drainMatch = path.match(/^\/api\/agents\/([^/]+)\/drain-inbox$/)
  if (drainMatch && method === 'POST') {
    const name = decodeURIComponent(drainMatch[1])
    if (name !== MAIN_AGENT_ID) {
      json(res, { error: 'drain-inbox is main-agent only (sub-agents use the router push path)' }, 400)
      return true
    }
    const claimed = claimPendingForAgent(name, INBOX_DRAIN_CAP)
    const blocks: string[] = []
    for (const msg of claimed) {
      const cls = classifyAgentMessage(msg.from_agent, msg.to_agent)
      if (!cls) {
        // The claim already flipped the row to 'delivered'; a silent skip
        // here is invisible message loss (delivered in the DB, never shown
        // to the agent, no log, no retry). Surface it like the router does.
        logger.warn({ id: msg.id, rawFrom: msg.from_agent }, 'drain-inbox: message rejected, from_agent cannot be framed safely')
        if (!markMessageFailed(msg.id, 'Invalid or empty from_agent')) {
          logger.warn({ id: msg.id }, 'markMessageFailed affected 0 rows (deleted concurrently?)')
        }
        continue
      }
      const { prefix, wrapped } = wrapAgentMessageForDelivery(cls.category, cls.safeFrom, msg.from_agent, msg.content, msg.id, msg.origin_note)
      blocks.push(prefix + wrapped)
    }
    json(res, { count: blocks.length, text: blocks.join('\n\n') })
    return true
  }

  const restartMatch = path.match(/^\/api\/agents\/([^/]+)\/restart$/)
  if (restartMatch && method === 'POST') {
    const name = decodeURIComponent(restartMatch[1])
    // The main agent runs in the systemd/launchd-managed `<id>-channels` session,
    // not the `agent-<name>` template. Restart it through the channels helper --
    // the agent-process path would spawn a rogue duplicate session and fire
    // `/remote-control` (needs a full-scope login token the agent lacks). Mirror
    // the precedent in the channels-config handler above. Sub-agents unchanged.
    if (isMainChannelsAgent(name)) {
      const r = hardRestartMarveenChannels()
      if (r.ok) { json(res, { ok: true }); return true }
      json(res, { error: r.error || 'Restart failed' }, 500)
      return true
    }
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // Optional { "fresh": true } body -> no `--continue` (see /start note).
    let restartFresh = false
    try { restartFresh = JSON.parse((await readBody(req)).toString() || '{}').fresh === true } catch {}
    const result = await restartAgentProcess(name, { fresh: restartFresh })
    if (result.ok) { json(res, { ok: true }); return true }
    json(res, { error: result.error }, 400)
    return true
  }

  const statusMatch = path.match(/^\/api\/agents\/([^/]+)\/status$/)
  if (statusMatch && method === 'GET') {
    const name = decodeURIComponent(statusMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, getAgentProcessInfo(name))
    return true
  }

  // --- Per-agent export/import bundle (move an agent to another machine) ---
  //
  // GET  /api/agents/:name/export?secrets=1   -> downloads a .tar.gz bundle
  // POST /api/agents/import                   -> uploads a bundle (multipart)
  //
  // The bundle is the portable subset of agents/<name>/ (identity + behaviour),
  // with channel tokens included only when ?secrets=1 is set explicitly. See
  // src/web/agent-bundle.ts. The main agent lives at PROJECT_ROOT (not under
  // agents/) so it is not exportable this way -- use scripts/backup.sh for a
  // whole-host move.
  // GET /api/agents/export-all?secrets=1 -> a single .tar.gz of EVERY sub-agent
  // (the main agent lives at PROJECT_ROOT and is excluded). Must be matched
  // before the generic /api/agents/:name GET further down, or "export-all"
  // would be read as an agent name.
  if (path === '/api/agents/export-all' && method === 'GET') {
    const names = listAgentNames().filter((n) => n !== MAIN_AGENT_ID)
    if (names.length === 0) { json(res, { error: 'No agents to export' }, 404); return true }
    const includeSecrets = /[?&]secrets=(1|true)\b/.test(req.url || '')
    const work = mkdtempSync(join(tmpdir(), 'marveen-fleet-dl-'))
    const outPath = join(work, fleetBundleFilename())
    try {
      const m = exportAllAgentsBundle(outPath, names, {
        includeSecrets,
        exportedBy: MAIN_AGENT_ID,
        exportedAt: new Date().toISOString(),
      })
      const data = readFileSync(outPath)
      const skipped = m?.skippedPackageAgents ?? []
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="${fleetBundleFilename()}"`,
        // Upstream 9301a1dd (plan 4.2): package agents are left out; the bundle manifest and this header name them.
        ...(skipped.length > 0 ? { 'X-Skipped-Package-Agents': skipped.join(',') } : {}),
        'Content-Length': String(data.length),
        'Cache-Control': 'private, no-store',
      })
      res.end(data)
    } catch (err) {
      logger.error({ err }, 'Fleet export failed')
      json(res, { error: 'Export failed', detail: err instanceof Error ? err.message : String(err) }, 500)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
    return true
  }

  const exportMatch = path.match(/^\/api\/agents\/([^/]+)\/export$/)
  if (exportMatch && method === 'GET') {
    const name = decodeURIComponent(exportMatch[1])
    if (name === MAIN_AGENT_ID) {
      json(res, { error: 'The main agent cannot be exported as a bundle; use scripts/backup.sh for a whole-host move.' }, 400)
      return true
    }
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const includeSecrets = /[?&]secrets=(1|true)\b/.test(req.url || '')
    const work = mkdtempSync(join(tmpdir(), 'marveen-agent-dl-'))
    const outPath = join(work, bundleFilename(name))
    try {
      exportAgentBundle(name, outPath, {
        includeSecrets,
        exportedBy: MAIN_AGENT_ID,
        exportedAt: new Date().toISOString(),
      })
      const data = readFileSync(outPath)
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="${bundleFilename(name)}"`,
        'Content-Length': String(data.length),
        'Cache-Control': 'private, no-store',
      })
      res.end(data)
    } catch (err) {
      // Upstream 9301a1dd (plan 4.2): a package agent is not exported; the answer says what to do instead.
      if (err instanceof PackageAgentExportError) { json(res, { error: 'package_agent_not_exportable', message: err.message }, 409); return true }
      logger.error({ err, name }, 'Agent export failed')
      json(res, { error: 'Export failed', detail: err instanceof Error ? err.message : String(err) }, 500)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
    return true
  }

  if (path === '/api/agents/import' && method === 'POST') {
    const body = await readBody(req)
    const contentType = req.headers['content-type'] || ''
    let bundle: Buffer | undefined
    let overrideName = ''
    let overwrite = false
    if (contentType.includes('multipart/form-data')) {
      const { file, fields } = parseMultipart(body, contentType)
      if (file) bundle = file.data
      overrideName = (fields.name || '').trim()
      overwrite = fields.overwrite === '1' || fields.overwrite === 'true'
    } else {
      // Raw .tar.gz body; name/overwrite from query string.
      bundle = body
      const url = req.url || ''
      const nameMatch = url.match(/[?&]name=([^&]+)/)
      if (nameMatch) overrideName = decodeURIComponent(nameMatch[1]).trim()
      overwrite = /[?&]overwrite=(1|true)\b/.test(url)
    }
    if (!bundle || bundle.length === 0) { json(res, { error: 'No bundle uploaded' }, 400); return true }
    // APIAGENTWRITE1104: with overwrite an import replaces an existing agent's whole directory (its CLAUDE.md and
    // .mcp.json among it), the same change PUT /api/agents/:name gates. Importing a NEW agent is OWNERGATE2-1104.
    if (overwrite && !mayActAsOwner(ctx.auth, req)) {
      json(res, { ...OWNER_SESSION_REQUIRED, error: 'Importing over an existing agent (overwrite) needs the dashboard login (an owner session).' }, 403)
      return true
    }
    try {
      // One endpoint accepts either format: peek the manifest, then dispatch to
      // the single-agent or whole-fleet importer.
      if (peekBundleKind(bundle) === 'fleet') {
        const result = importAllAgentsBundle(bundle, { overwrite })
        logger.info(
          { imported: result.imported.map((a) => a.name), skipped: result.skipped, secrets: result.includesSecrets },
          'Fleet imported from bundle',
        )
        // Any collision (even with some fresh agents already imported) returns
        // 409 so the UI can offer to overwrite the rest; re-POSTing with
        // overwrite=1 is idempotent for the already-imported ones.
        const hasCollision = result.skipped.some((s) => s.reason === 'already exists')
        json(res, {
          ok: true,
          kind: 'fleet',
          imported: result.imported,
          skipped: result.skipped,
          includedSecrets: result.includesSecrets,
        }, hasCollision ? 409 : 200)
        return true
      }

      const result = importAgentBundle(bundle, { overrideName: overrideName || undefined, overwrite })
      logger.info({ name: result.name, overwritten: result.overwritten, secrets: result.manifest.includesSecrets }, 'Agent imported from bundle')
      json(res, {
        ok: true,
        kind: 'agent',
        name: result.name,
        overwritten: result.overwritten,
        includedSecrets: result.manifest.includesSecrets,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // A name collision without overwrite is a 409 the UI can offer to resolve;
      // everything else (malformed bundle, bad name) is a 400.
      const status = /already exists/.test(msg) ? 409 : 400
      json(res, { error: msg }, status)
    }
    return true
  }

  const agentMatch = path.match(/^\/api\/agents\/([^/]+)$/)
  if (agentMatch && method === 'GET') {
    const name = decodeURIComponent(agentMatch[1])
    if (!isKnownAgent(name)) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, getAgentDetail(name))
    return true
  }

  if (agentMatch && method === 'PUT') {
    const name = decodeURIComponent(agentMatch[1])
    if (!isKnownAgent(name)) { json(res, { error: 'Agent not found' }, 404); return true }
    if (isMainChannelsAgent(name)) {
      json(res, { error: 'Main agent configuration is read-only through the dashboard API' }, 400)
      return true
    }
    const body = await readBody(req)
    const configRoot = agentConfigRoot(name)
    const data = JSON.parse(body.toString()) as {
      claudeMd?: string; soulMd?: string; mcpJson?: string; model?: string
      authMode?: AuthMode; apiKey?: string; claudePlan?: string; memoryIsolation?: boolean
      modelProfile?: string | null
      customProvider?: string | null
      followConfigOf?: string | null
    }

    // Unknown fields are rejected rather than silently dropped -- see
    // agent-put-fields.ts for why, and for the securityProfile redirect.
    const fieldCheck = checkAgentPutFields(name, data)
    if (!fieldCheck.ok) {
      json(res, { error: fieldCheck.message, rejected: fieldCheck.rejected, writable: AGENT_PUT_WRITABLE_FIELDS }, 400)
      return true
    }

    // APIAGENTWRITE1104: the owner gate runs BEFORE the first write. The fields below are written one after the
    // other, so a gate further down would leave the earlier ones on disk; here a refused body writes nothing, the
    // token-writable model included.
    const ownerFields = agentPutOwnerFields(data as Record<string, unknown>)
    if (ownerFields.length > 0 && !mayActAsOwner(ctx.auth, req)) {
      json(res, { ...OWNER_SESSION_REQUIRED, error: `Changing ${ownerFields.join(', ')} of an agent needs the dashboard login (an owner session); the shared access token can change only model and modelProfile.`, fields: ownerFields }, 403)
      return true
    }

    // customProvider, as in the POST and before the first write (a refused body writes nothing): null/''
    // clears it; otherwise it must name a provider that exists (and still validates) in
    // store/custom-providers.json, since an agent set to a missing one would not start. A non-string is
    // refused too: it would otherwise reach writeAgentCustomProvider's .trim() as a 500 after the earlier
    // fields were already written.
    if (data.customProvider !== undefined && data.customProvider !== null && data.customProvider !== '') {
      if (typeof data.customProvider !== 'string') {
        json(res, { error: 'customProvider must be null or the id of an existing custom provider (Settings > Providers)' }, 400)
        return true
      }
      if (!loadCustomProvider(data.customProvider.trim())) {
        json(res, { error: `Unknown custom provider: ${data.customProvider.trim()}` }, 400)
        return true
      }
    }

    // Upstream 9301a1dd (plan 4.2, 7.5): a package agent's CLAUDE.md must keep starting with the shell prefix, or its
    // next start is refused (the guard's third condition, same test: the manifest file exists and is not empty). The
    // check runs on the very bytes the save writes, and before the first write of this request.
    const claudeMdBytes = typeof data.claudeMd === 'string' ? Buffer.from(data.claudeMd, 'utf8') : null
    const packageAgent = name !== MAIN_AGENT_ID && hasPackageManifestFile(agentDir(name))
    if (claudeMdBytes !== null && packageAgent && !startsWithPackageShell(claudeMdBytes)) {
      json(res, {
        error: 'package_shell_required',
        message: 'This agent comes from a package: its CLAUDE.md must start with the two import lines (PACKAGE.md, an empty line, LOCAL.md), with nothing before them. Put them back at the very top, then save again.',
      }, 409)
      return true
    }

    // BELA 6891: config following. Decided here, written after the checks
    // below and before the first write of this handler.
    //  - followConfigOf: "<leader>" turns following on. It cannot ride along
    //    with a followed field (model, plan, ...): those would be thrown away
    //    by the very same request, which is the silent loss this guards against.
    //  - followConfigOf: null (or '') turns it off, writing the current
    //    effective config into this agent's own file, so the rest of the body
    //    then applies to an ordinary agent.
    //  - Without followConfigOf, a followed field on a follower is a 409: the
    //    change belongs on the leader, and writing it here would either be
    //    ignored or quietly break the link.
    const followedFields = agentPutFollowedFields(data as Record<string, unknown>)
    let followAction: { kind: 'attach'; target: string } | { kind: 'detach' } | null = null
    if (data.followConfigOf !== undefined) {
      if (data.followConfigOf !== null && typeof data.followConfigOf !== 'string') {
        json(res, { error: 'followConfigOf must be an agent id, or null to stop following' }, 400)
        return true
      }
      const target = typeof data.followConfigOf === 'string' ? data.followConfigOf.trim() : ''
      if (target) {
        if (followedFields.length > 0) {
          json(res, {
            error: `followConfigOf cannot be set together with ${followedFields.join(', ')}: a follower takes those from ${target}.`,
            fields: followedFields,
          }, 400)
          return true
        }
        const problem = checkAgentFollowTarget(name, target)
        if (problem) {
          json(res, { error: describeFollowProblem(name, target, problem), problem }, 409)
          return true
        }
        followAction = { kind: 'attach', target }
      } else {
        followAction = { kind: 'detach' }
      }
    } else if (followedFields.length > 0) {
      const leader = readAgentFollowTarget(name)
      if (leader) {
        json(res, {
          error: 'follows_config',
          followsConfigOf: leader,
          fields: followedFields,
          message: `${readAgentDisplayName(name)} a(z) ${readAgentDisplayName(leader)} beállításait követi (${followedFields.join(', ')}). ` +
            `Ezt ${readAgentDisplayName(leader)} beállításainál módosítsd, vagy előbb kapcsold ki a követést.`,
        }, 409)
        return true
      }
    }

    // The value checks of the fields written below, all BEFORE the first write
    // (PROGI 6909 K3). They used to sit next to their writes, so a refusal
    // left the earlier fields of the same body on disk -- and with
    // {"followConfigOf": null, "claudePlan": "nope"} the caller got a 400
    // while following had already been turned off, a silent state change.
    // Now a refused body writes nothing at all.
    if (data.model !== undefined) {
      const cliGate = await refuseIfCliCannotLaunch(String(data.model))
      if (cliGate) { json(res, cliGate, 422); return true }
      // When a custom provider is being set (either in this same request or
      // already persisted), validate the model id to prevent apostrophe/shell
      // metacharacter breakout from the single-quoted `'${model}'` in the
      // agent launch command. Same allowlist as everywhere else (MODEL_ID_RE,
      // model-id.ts) -- a narrower ad-hoc regex here used to 400 the `[1m]`
      // 1M-context suffix for custom-provider agents even though it is the
      // install's own default model shape. (A follower never gets here with a
      // model unless this body turns following off, and then its effective
      // provider is the one the detach writes, which readAgentCustomProvider
      // already returns.)
      const incomingProvider = data.customProvider !== undefined ? (data.customProvider || null) : readAgentCustomProvider(name)
      if (incomingProvider) {
        if (!isValidModelId(data.model)) {
          json(res, { error: new InvalidModelIdError(data.model).message }, 400)
          return true
        }
      }
    }
    // Card c755f4b2 Block B: optional generic capability tier. An unknown id
    // is a 400, never a persisted value -- storing one would leave the UI
    // showing a profile while resolution silently fell back to the install
    // default, i.e. a model change nobody asked for. Empty string clears it.
    if (data.modelProfile !== undefined && data.modelProfile !== '' && data.modelProfile !== null) {
      if (isModelProfileId(data.modelProfile)) {
        const mapState = readModelProfileMap()
        if (!mapState) {
          json(res, { error: 'No model-profile map is provisioned on this deployment; a modelProfile cannot be honoured yet.' }, 400)
          return true
        }
        if (!mapState.ok) {
          json(res, { error: `Model-profile map is unusable: ${mapState.error}` }, 400)
          return true
        }
      } else {
        json(res, { error: `modelProfile must be one of ${MODEL_PROFILE_IDS.join('|')}` }, 400)
        return true
      }
    }
    // Named Claude plan id. Empty string clears it (-> raw claudeConfigDir /
    // default). A non-empty id MUST exist in the registry, otherwise the
    // dashboard would show the agent as plan-assigned while launch silently
    // falls back to a different login (state/launch drift). Reject unknown ids
    // rather than persist them.
    if (data.claudePlan !== undefined) {
      // The main agent's Claude login comes up via channels.sh (hardcoded
      // CLAUDE_CONFIG_DIR), not this per-agent path, so a plan set here would be
      // a silent no-op at launch. Reject loudly rather than mislead the UI.
      if (name === MAIN_AGENT_ID) {
        json(res, { error: 'main agent plan is managed via channels.sh, not settable here' }, 400)
        return true
      }
      const planId = data.claudePlan.trim()
      if (planId && !readClaudePlans().some(p => p.id === planId)) {
        json(res, { error: `Ismeretlen Claude plan id: ${planId}` }, 400)
        return true
      }
    }

    // The follow switch: the first write of this handler.
    let followResult: { followsConfigOf: string | null; droppedFields: string[] } | null = null
    if (followAction?.kind === 'attach') {
      try {
        followResult = writeAgentFollowConfig(name, followAction.target)
        logger.info({ name, leader: followAction.target, droppedFields: followResult.droppedFields }, 'agent now follows another agent\'s config')
      } catch (err) {
        // The check above passed; this is only reachable if a leader changed in between.
        if (err instanceof FollowTargetError) {
          json(res, { error: err.message, problem: err.problem }, 409)
          return true
        }
        throw err
      }
    } else if (followAction?.kind === 'detach') {
      const before = readAgentFollowTarget(name)
      followResult = writeAgentFollowConfig(name, null)
      if (before) logger.info({ name, leader: before }, 'agent stopped following another agent\'s config (effective config written to its own file)')
    }

    if (data.memoryIsolation !== undefined) {
      // The main agent's cwd IS the install repo root, which is already a git
      // root: a memory boundary there is meaningless, and exposing the knob
      // for it would invite the classic main-agent footgun. Sub-agents only.
      if (isMainChannelsAgent(name)) {
        json(res, { error: 'memoryIsolation is not applicable to the main agent' }, 400)
        return true
      }
      writeAgentMemoryIsolation(name, data.memoryIsolation === true)
    }
    if (data.claudeMd !== undefined) {
      atomicWriteFileSync(join(configRoot, 'CLAUDE.md'), claudeMdBytes ?? data.claudeMd)
      // Upstream 9301a1dd (plan 7.2): a saved shell without the fleet-roster block would look like an unfinished
      // install; the roster writer puts the block back at once. The text is the owner's, so the save is not refused
      // when that fails: it is logged loudly instead.
      if (packageAgent) {
        ensureFleetRosterSection(name)
        if (!hasLaunchTrace(readFileOr(join(configRoot, 'CLAUDE.md'), ''))) {
          logger.error({ name }, 'package agent CLAUDE.md saved, but the fleet-roster block could not be written back')
        }
      }
      // A stale dashboard-editor buffer can carry a pre-federation snapshot
      // (or a block from a since-disabled state): reconcile the managed
      // federation section right after the write, not just at boot -- the
      // service runs for weeks between restarts. No-op for sub-agents.
      if (name === MAIN_AGENT_ID) ensureFederationClaudeMdSection()
    }
    if (data.soulMd !== undefined) atomicWriteFileSync(join(agentDir(name), 'SOUL.md'), data.soulMd)
    if (data.mcpJson !== undefined) atomicWriteFileSync(join(agentDir(name), '.mcp.json'), data.mcpJson)
    // Values checked above, before the first write (PROGI 6909 K3).
    if (data.model !== undefined) writeAgentModel(name, data.model)
    if (data.modelProfile !== undefined) {
      writeAgentModelProfile(name, data.modelProfile === '' || data.modelProfile === null ? null : data.modelProfile)
    }
    if (data.customProvider !== undefined) {
      writeAgentCustomProvider(name, data.customProvider || null)
    }
    if (data.authMode !== undefined) {
      writeAgentAuthMode(name, data.authMode)
      if (data.authMode === 'api' && typeof data.apiKey === 'string' && data.apiKey.trim()) {
        setSecret(`agent-${name}-api-key`, `API key for agent ${name}`, data.apiKey.trim())
      }
      if (data.authMode !== 'api') {
        deleteSecret(`agent-${name}-api-key`)
      }
    }
    // Checked above, before the first write (PROGI 6909 K3).
    if (data.claudePlan !== undefined) writeAgentClaudePlan(name, data.claudePlan.trim())
    // PROGI 6909 M5: a follow switch reports what it did (droppedFields: the
    // own settings that stopped mattering when following was turned on).
    json(res, followResult ? { ok: true, followsConfigOf: followResult.followsConfigOf, droppedFields: followResult.droppedFields } : { ok: true })
    return true
  }

  if (agentMatch && method === 'DELETE') {
    const name = decodeURIComponent(agentMatch[1])
    const dir = agentDir(name)
    if (!existsSync(dir)) { json(res, { error: 'Agent not found' }, 404); return true }
    // BELA 6917 (PROGI 6909 K4): deleting a leader would leave every agent that
    // follows its config unable to start, with nobody told. Refuse, name them,
    // and point at the way out: turn following off on each first. Before
    // anything else in this handler, so a refused delete changes nothing.
    const followers = listFollowersOf(name)
    if (followers.length > 0) {
      const labels = followers.map((f) => { try { return readAgentDisplayName(f) } catch { return f } })
      json(res, {
        error: 'has_followers',
        followers,
        message: `${readAgentDisplayName(name)} nem törölhető: ${labels.join(', ')} az ő beállításait követi. ` +
          'Előbb kapcsold ki a követést (a követő ügynök Beállítások fülén), utána töröld.',
      }, 409)
      return true
    }
    // Clear the desired run-state FIRST, before anything yields. Deleting an
    // agent is at least as strong a statement of intent as stopping one, so it
    // must clear the state the same way /stop does: without this the name
    // outlives its directory in agents-desired.json, the reconciler keeps
    // trying to start something that no longer exists (a permanent error-level
    // line for a machine behaving correctly), and -- the sharper hazard --
    // re-creating an agent with the same name later starts it immediately,
    // unasked.
    //
    // The ordering is load-bearing, not cosmetic. stopAgentProcess() now awaits
    // (it used to block the event loop with execSync('sleep 2')), so the ~2s it
    // spends settling is a window in which other work runs. The agent is
    // already dead in that window but would still be listed as desired, and
    // channel-monitor's reconcileDesiredAgents() sweep -- which fires every 60s
    // looking for exactly "desired but not running" -- would start it back up.
    // The rmSync below would then delete the directory out from under a live
    // session, producing precisely the orphan-ghost this handler exists to
    // prevent. Clearing intent up front makes the agent invisible to the
    // reconciler for the whole teardown.
    removeDesiredAgent(name)
    // Stop the running tmux session BEFORE removing the dir. Otherwise the
    // orphaned session survives the delete, rewrites a minimal .claude-config
    // under agents/<name>/, and the agent "returns" as an empty draft (persona
    // gone) that still reports running=true, with the model reset to the default.
    // stopAgentProcess() reads config from the dir (remote host, channel
    // provider) for its orphan reap, so it must run while the dir still exists.
    if (isAgentRunning(name)) await stopAgentProcess(name)
    rmSync(dir, { recursive: true, force: true })
    // KISPROGI 6476 (a), BELA 6478: a package agent's review request, owner approval and update trace go with it.
    forgetDeletedPackageAgent(name)
    cleanupTeamReferences(name)
    json(res, { ok: true })
    return true
  }

  // GET /api/agents/:name/voice-config
  const voiceConfigMatch = path.match(/^\/api\/agents\/([^/]+)\/voice-config$/)
  if (voiceConfigMatch && method === 'GET') {
    const name = decodeURIComponent(voiceConfigMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, { ...readAgentVoiceConfig(name), availableVoices: Array.from(KNOWN_VOICE_MODELS) })
    return true
  }

  // PUT /api/agents/:name/voice-config
  // Body: { responseMode?: 'text'|'voice'|'auto', voiceModel?: string }
  if (voiceConfigMatch && method === 'PUT') {
    const name = decodeURIComponent(voiceConfigMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const body = await readBody(req)
    let data: { responseMode?: string; voiceModel?: string }
    try { data = JSON.parse(body.toString()) } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    try {
      writeAgentVoiceConfig(name, {
        responseMode: data.responseMode as 'text' | 'voice' | 'auto' | undefined,
        voiceModel: data.voiceModel,
      })
    } catch (err: unknown) {
      if (err instanceof FollowerConfigError) {
        json(res, { error: err.message, followsConfigOf: err.leader }, 409)
        return true
      }
      json(res, { error: err instanceof Error ? err.message : 'invalid config' }, 400)
      return true
    }
    json(res, { ok: true, ...readAgentVoiceConfig(name) })
    return true
  }

  return false
}
