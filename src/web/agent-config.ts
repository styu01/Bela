import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { isHiddenByInstallMarker } from './agent-package/marker.js'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { PROJECT_ROOT, MAIN_AGENT_ID, DEFAULT_AGENT_MODEL } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { safeJoin } from './sanitize.js'
import { isValidModelId, InvalidModelIdError } from '../model-id.js'
import {
  resolveAgentModelFromConfig,
  validateModelProfileMap,
  type AgentModelConfig,
  type ModelProfileMapState,
  type ModelResolution,
} from '../model-profiles.js'

export const AGENTS_BASE_DIR = join(PROJECT_ROOT, 'agents')

// Install-wide default (DEFAULT_AGENT_MODEL: config-overrides.json > .env >
// distribution default). Re-exported under the historical name so the many
// call sites -- and the 'inherit' alias below -- keep working unchanged.
export const DEFAULT_MODEL = DEFAULT_AGENT_MODEL

// Map short model names to full Claude model IDs (backwards compat with old configs)
export const MODEL_ALIASES: Record<string, string> = {
  'opus': 'claude-opus-5[1m]',
  'sonnet': 'claude-sonnet-5',
  'sonnet-5-5': 'claude-sonnet-5-5',
  'sonnet55': 'claude-sonnet-5-5',
  'sonnet-5': 'claude-sonnet-5',
  'sonnet5': 'claude-sonnet-5',
  'opus-5': 'claude-opus-5',
  'opus5': 'claude-opus-5',
  'haiku': 'claude-haiku-4-5-20251001',
  'inherit': DEFAULT_MODEL,
}

export function agentDir(name: string): string {
  // safeJoin rejects path-traversal components. The first line of defense is
  // still sanitizeAgentName() at the create-endpoint, but going through
  // safeJoin turns every non-whitelisted `name` (e.g. a buggy internal caller
  // that forgot to sanitize) into an explicit throw instead of silently
  // writing outside AGENTS_BASE_DIR.
  return safeJoin(AGENTS_BASE_DIR, name)
}

export function agentConfigRoot(name: string): string {
  if (name === MAIN_AGENT_ID) return PROJECT_ROOT
  return agentDir(name)
}

export function readFileOr(path: string, fallback: string): string {
  try { return readFileSync(path, 'utf-8') } catch { return fallback }
}

export function extractDescriptionFromClaudeMd(content: string): string {
  // Try to grab first meaningful paragraph after any heading
  const lines = content.split('\n').filter((l) => l.trim() && !l.startsWith('#'))
  return lines[0]?.trim().slice(0, 200) || ''
}

export function findAvatarForAgent(name: string): string | null {
  const dir = agentDir(name)
  for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
    const p = join(dir, `avatar${ext}`)
    if (existsSync(p)) return p
  }
  return null
}

export function resolveModelId(raw: string): string {
  return MODEL_ALIASES[raw] || raw
}

// ---- config following (BELA 6891, 2026-11-29) --------------------------------
//
// An agent may name another agent whose configuration it follows:
//
//   agents/kisokos/agent-config.json  {"followConfigOf": "okoska", "displayName": "KISOKOS"}
//
// Following is resolved at READ time, never by copying: every reader below
// goes through resolveAgentConfig(), which hands a follower the leader's
// CURRENT file with only FOLLOWER_LOCAL_FIELDS taken from the follower's own.
// So whoever changes the leader -- the dashboard model picker, a hand edit on
// an account switch -- the follower's next start already reads the new value;
// there is no copy that can drift and no sync job to forget.
//
// Local fields, and why each one cannot follow:
//   followConfigOf  the link itself.
//   displayName     the follower's own name (the one field the owner named).
//   channelProvider binds the agent to ITS OWN channel state (bot token .env,
//                   enabledPlugins) under its own directory; a followed value
//                   would point the follower at a channel it has no token for.
//   remoteHost/remoteWorkdir  the remote working directory holds the agent's
//                   own CLAUDE.md and session; a followed value would launch
//                   the follower inside the leader's folder.
//
// Rules: one level only (a leader may not itself follow, and an agent that is
// followed may not start following); no self-follow; the main agent can
// neither follow nor be followed (its config lives elsewhere and channels.sh
// launches it). When the link is broken -- leader missing, unreadable, or a
// follower itself -- the resolved config carries the local fields ONLY and a
// followProblem, and the start path refuses to launch (followStartRefusal), so
// a follower never silently runs on a stale or default configuration.
//
// claudeConfigDir and claudePlan follow too (BELA 6893: an account switch on
// the leader moves the follower with it). Should a leader ever get an
// agent-OWN config dir, the follower shares that CLAUDE_CONFIG_DIR as well
// (one .claude.json, settings and auto-memory for both) -- no agent has such a
// field today; keep it in mind before giving a leader one (PROGI 6909 M3).
//
// Writes: every config writer below refuses a follower (FollowerConfigError),
// except the writers of local fields. The only way to change a follower's
// followed settings is to change its leader, or to turn following off
// explicitly (writeAgentFollowConfig(name, null)), which writes the current
// effective config into the follower's own file so nothing changes abruptly.

export const FOLLOW_CONFIG_FIELD = 'followConfigOf'

export const FOLLOWER_LOCAL_FIELDS: readonly string[] = [
  FOLLOW_CONFIG_FIELD, 'displayName', 'channelProvider', 'remoteHost', 'remoteWorkdir',
]

// Mirrored in scripts/agent-launch-model.py (the watchdog's reader).
const FOLLOW_LEADER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export type FollowProblem =
  | 'self_follow'
  | 'leader_is_main'
  | 'invalid_leader'
  | 'leader_missing'
  | 'leader_unreadable'
  | 'leader_is_follower'
  | 'has_followers'

export class FollowerConfigError extends Error {
  readonly follower: string
  readonly leader: string
  constructor(follower: string, leader: string) {
    super(
      `${follower} follows the configuration of ${leader}: change ${leader} instead, ` +
      `or turn following off first (PUT /api/agents/${follower} {"followConfigOf": null}).`,
    )
    this.name = 'FollowerConfigError'
    this.follower = follower
    this.leader = leader
  }
}

export class FollowTargetError extends Error {
  readonly problem: FollowProblem
  constructor(follower: string, leader: string, problem: FollowProblem) {
    super(describeFollowProblem(follower, leader, problem))
    this.name = 'FollowTargetError'
    this.problem = problem
  }
}

export function describeFollowProblem(follower: string, leader: string, problem: FollowProblem): string {
  switch (problem) {
    case 'self_follow': return `${follower} cannot follow its own configuration.`
    case 'leader_is_main': return `${follower} cannot follow the main agent (${leader}): its configuration is managed elsewhere.`
    case 'invalid_leader': return `${follower} follows "${leader}", which is not a valid agent name.`
    case 'leader_missing': return `${follower} follows ${leader}, but ${leader} has no agent-config.json (agent missing or deleted).`
    case 'leader_unreadable': return `${follower} follows ${leader}, but ${leader}'s agent-config.json is not a readable JSON object.`
    case 'leader_is_follower': return `${follower} follows ${leader}, but ${leader} follows another agent itself; only one level is allowed.`
    case 'has_followers': return `${follower} is followed by other agents, so it cannot follow ${leader} (only one level is allowed).`
  }
}

function agentConfigPath(name: string): string {
  return join(agentDir(name), 'agent-config.json')
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

// The agent's OWN file, with the historical leniency of every reader here: an
// unreadable or non-object config reads as {}.
function readOwnAgentConfig(name: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileOr(agentConfigPath(name), '{}'))
    return isPlainObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function followTargetOf(config: unknown): string | null {
  if (!isPlainObject(config)) return null
  const raw = config[FOLLOW_CONFIG_FIELD]
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

/** The leader this agent follows according to its own file, or null. The main agent never follows. */
export function readAgentFollowTarget(name: string): string | null {
  if (name === MAIN_AGENT_ID) return null
  return followTargetOf(readOwnAgentConfig(name))
}

/** Agents (hidden workers included) whose own file names `leader`. */
export function listFollowersOf(leader: string): string[] {
  return listAllAgentNames().filter((n) => n !== leader && readAgentFollowTarget(n) === leader)
}

// Can `follower` follow `leader` right now? Returns the leader's config when
// it can. Used both at resolution time and when a link is being created.
function checkFollowTarget(
  follower: string,
  leader: string,
): { ok: true; leaderConfig: Record<string, unknown> } | { ok: false; problem: FollowProblem } {
  if (leader === follower) return { ok: false, problem: 'self_follow' }
  if (leader === MAIN_AGENT_ID) return { ok: false, problem: 'leader_is_main' }
  // A plain directory name only. safeJoin alone would accept "okoska/." or
  // "x/.." (they stay inside agents/), which would make two spellings of one
  // leader and break the one-level and has-followers checks that compare names.
  if (!FOLLOW_LEADER_NAME_RE.test(leader)) return { ok: false, problem: 'invalid_leader' }
  let path: string
  try { path = agentConfigPath(leader) } catch { return { ok: false, problem: 'invalid_leader' } }
  if (!isKnownAgent(leader) || !existsSync(path)) return { ok: false, problem: 'leader_missing' }
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(path, 'utf-8')) } catch { return { ok: false, problem: 'leader_unreadable' } }
  if (!isPlainObject(parsed)) return { ok: false, problem: 'leader_unreadable' }
  if (followTargetOf(parsed)) return { ok: false, problem: 'leader_is_follower' }
  return { ok: true, leaderConfig: parsed }
}

function pickFields(config: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const f of fields) if (f in config) out[f] = config[f]
  return out
}

function omitFields(config: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(config)) if (!fields.includes(k)) out[k] = v
  return out
}

export interface AgentConfigResolution {
  /** What every reader acts on: the own file, or for a follower the leader's file with the local fields overlaid. */
  config: Record<string, unknown>
  /** The leader named in the agent's own file, or null for an agent that follows nobody. */
  followsConfigOf: string | null
  /** Why the link is unusable, or null. When set, `config` holds the local fields only. */
  followProblem: FollowProblem | null
}

export function resolveAgentConfig(name: string): AgentConfigResolution {
  const own = readOwnAgentConfig(name)
  const leader = name === MAIN_AGENT_ID ? null : followTargetOf(own)
  if (!leader) return { config: own, followsConfigOf: null, followProblem: null }
  const local = pickFields(own, FOLLOWER_LOCAL_FIELDS)
  const check = checkFollowTarget(name, leader)
  if (!check.ok) return { config: local, followsConfigOf: leader, followProblem: check.problem }
  return {
    config: { ...omitFields(check.leaderConfig, FOLLOWER_LOCAL_FIELDS), ...local },
    followsConfigOf: leader,
    followProblem: null,
  }
}

/** Start guard: a reason to refuse launching this agent because its follow link is broken, else null. */
export function followStartRefusal(name: string): string | null {
  const r = resolveAgentConfig(name)
  if (!r.followsConfigOf || !r.followProblem) return null
  return describeFollowProblem(name, r.followsConfigOf, r.followProblem)
}

// Read-modify-write of the agent's OWN file. Refuses a follower unless the
// caller writes a local field only (allowFollower).
function updateOwnAgentConfig(
  name: string,
  mutate: (config: Record<string, unknown>) => void,
  opts: { allowFollower?: boolean; configPath?: string } = {},
): void {
  const configPath = opts.configPath ?? agentConfigPath(name)
  let config: Record<string, unknown> = {}
  try { config = JSON.parse(readFileOr(configPath, '{}')) } catch { /* start fresh */ }
  if (!opts.allowFollower && name !== MAIN_AGENT_ID) {
    const leader = followTargetOf(config)
    if (leader) throw new FollowerConfigError(name, leader)
  }
  mutate(config)
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

/** Refuse when `name` is a follower: for callers that write follower-shaped state outside this module. */
export function assertNotFollower(name: string): void {
  const leader = readAgentFollowTarget(name)
  if (leader) throw new FollowerConfigError(name, leader)
}

/**
 * Could `name` start following `leader` right now? The problem, or null.
 * Read-only: callers check this before their first write and only then call
 * writeAgentFollowConfig (which checks again).
 */
export function checkAgentFollowTarget(name: string, leader: string): FollowProblem | null {
  if (name === MAIN_AGENT_ID) return 'leader_is_main'
  const target = leader.trim()
  const check = checkFollowTarget(name, target)
  if (!check.ok) return check.problem
  if (listFollowersOf(name).length > 0) return 'has_followers'
  return null
}

export interface FollowWriteResult {
  followsConfigOf: string | null
  /** Own fields that stopped mattering when the link was made (they were overridden by the leader's). */
  droppedFields: string[]
}

/**
 * Turn following on (leader id) or off (null).
 *
 * On: the leader must be usable right now and `name` must not be followed by
 * anyone (one level). The own file keeps its local fields only; the rest would
 * be dead weight that a human reading the file would take for live settings.
 *
 * Off: the CURRENT effective config is written into the own file, so the
 * agent's next start uses exactly what it would have used while following.
 * When the link was broken, only the local fields exist to keep.
 */
export function writeAgentFollowConfig(name: string, leader: string | null): FollowWriteResult {
  if (name === MAIN_AGENT_ID) throw new Error('The main agent cannot follow another agent.')
  const configPath = agentConfigPath(name)
  if (leader === null) {
    const r = resolveAgentConfig(name)
    if (!r.followsConfigOf) return { followsConfigOf: null, droppedFields: [] }
    const materialized = omitFields(r.config, [FOLLOW_CONFIG_FIELD])
    atomicWriteFileSync(configPath, JSON.stringify(materialized, null, 2))
    return { followsConfigOf: null, droppedFields: [] }
  }
  const target = leader.trim()
  const problem = checkAgentFollowTarget(name, target)
  if (problem) throw new FollowTargetError(name, target, problem)
  const own = readOwnAgentConfig(name)
  const kept = pickFields(own, FOLLOWER_LOCAL_FIELDS.filter((f) => f !== FOLLOW_CONFIG_FIELD))
  const droppedFields = Object.keys(own).filter((k) => !FOLLOWER_LOCAL_FIELDS.includes(k))
  atomicWriteFileSync(configPath, JSON.stringify({ [FOLLOW_CONFIG_FIELD]: target, ...kept }, null, 2))
  return { followsConfigOf: target, droppedFields }
}

// ---- model-profile map (deployment-local, card c755f4b2 Block B) -------------
//
// store/ is gitignored, so the concrete profile -> model mapping never leaves
// the machine. config-examples/model-profile-map.example.json documents the
// shape. A missing map is FINE: every agent that names a concrete `model`
// keeps working untouched, which is every agent today.
const MODEL_PROFILE_MAP_PATH = join(PROJECT_ROOT, 'store', 'model-profile-map.json')

let cachedProfileMap: { state: ModelProfileMapState; mtimeMs: number } | null = null

export function readModelProfileMap(): ModelProfileMapState | null {
  try {
    if (!existsSync(MODEL_PROFILE_MAP_PATH)) return null
    const mtimeMs = statSync(MODEL_PROFILE_MAP_PATH).mtimeMs
    if (cachedProfileMap && cachedProfileMap.mtimeMs === mtimeMs) return cachedProfileMap.state
    let state: ModelProfileMapState
    try {
      state = validateModelProfileMap(JSON.parse(readFileSync(MODEL_PROFILE_MAP_PATH, 'utf-8')))
    } catch {
      state = { ok: false, error: 'profile_map_unparseable' }
    }
    cachedProfileMap = { state, mtimeMs }
    return state
  } catch {
    return { ok: false, error: 'profile_map_read_error' }
  }
}

export function invalidateModelProfileMapCache(): void {
  cachedProfileMap = null
}

// Full resolution result, for callers that need to show or log WHY an agent is
// on a given model (the /api/agents payload, the profile canary).
export function resolveAgentModelDetailed(name: string): ModelResolution {
  // A follower resolves through its leader's file (resolveAgentConfig). An
  // unreadable own config reads as {} there, which resolves to the default --
  // the same answer the old parse-failure branch gave.
  const config = resolveAgentConfig(name).config as AgentModelConfig
  return resolveAgentModelFromConfig(config, readModelProfileMap(), DEFAULT_MODEL, resolveModelId)
}

// Unchanged contract: the concrete model id this agent runs on. For every
// config that names a `model` -- which is all of them today -- this returns
// byte-identically what it returned before Block B existed.
export function readAgentModel(name: string): string {
  return resolveAgentModelDetailed(name).model
}

// EFFORT806-B (2026-09-03): per-agent reasoning effort, config-driven like
// readAgentModel. Several agents (autobot/kisprogi/progi/vizsla/okoska) have
// carried an `effortLevel` field in agent-config.json since their scaffold
// was created, but nothing ever read it -- startAgentProcess's launch command
// passed --model only, so every sub-agent silently ran on the CLI's own
// built-in default regardless of this field (found during KISPROGI's
// 2026-09-02 audit of the da4c801 --effort fix, which wired the flag for the
// MAIN agent's launch path but not this one; that commit's own claim that
// sub-agents "already pass --effort via a different code path" did not hold
// up against the source). Unlike model there is no distribution-default
// fallback: an agent with no effortLevel set (or an unreadable config) just
// returns '', so the caller omits the --effort flag entirely and the CLI
// falls back to its own default -- the same "absent means omit, no invented
// default" contract as scripts/channels.sh's resolve_main_effort() and
// channel-monitor.ts's readConfiguredMainEffort() for the main agent.
export function readAgentEffort(name: string): string {
  try {
    const config = resolveAgentConfig(name).config
    const raw = typeof config.effortLevel === 'string' ? config.effortLevel.trim() : ''
    if (raw) return raw
  } catch { /* fall through -- unreadable config just means no explicit effort */ }
  return ''
}

// Card c755f4b2 Block B. Passing null REMOVES the key rather than writing a
// null: an absent field and an explicit null must not become two ways of
// saying the same thing in a config a human also edits by hand.
export function writeAgentModelProfile(name: string, profile: string | null): void {
  updateOwnAgentConfig(name, (config) => {
    if (profile === null) delete config.modelProfile
    else config.modelProfile = profile
  })
}

export function writeAgentModel(name: string, model: string): void {
  if (!isValidModelId(model)) throw new InvalidModelIdError(model)
  updateOwnAgentConfig(name, (config) => { config.model = model })
}

export function readAgentDisplayName(name: string): string {
  try {
    // displayName is a local field: a follower keeps its own (never the leader's).
    const config = resolveAgentConfig(name).config
    const raw = typeof config.displayName === 'string' ? config.displayName.trim() : ''
    if (raw) return raw
  } catch { /* fall through */ }
  // Fall back to a title-cased version of the sanitized name.
  return name.charAt(0).toUpperCase() + name.slice(1)
}

export function writeAgentDisplayName(name: string, displayName: string): void {
  updateOwnAgentConfig(name, (config) => { config.displayName = displayName }, { allowFollower: true })
}

export function readAgentSecurityProfile(name: string): string {
  try {
    const config = resolveAgentConfig(name).config
    if (typeof config.securityProfile === 'string' && config.securityProfile.trim()) {
      return (config.securityProfile as string).trim()
    }
  } catch { /* fall through */ }
  return 'default'
}

// Pure-logic resolver for the optional per-agent claudeConfigDir field.
// Takes the raw agent-config.json text (or `{}` when no file exists) plus an
// explicit home-dir, and returns the absolute path to use as
// CLAUDE_CONFIG_DIR, or null when the field is missing/blank/non-string or
// the JSON is unparseable. Tilde forms are expanded against the supplied
// homeDir. Kept dependency-free so it can be unit-tested without the fs.
//
// Allowed character set for the path: alphanumerics, dot, slash, hyphen,
// underscore, tilde. Anything else is rejected.
//
// This is a whitelist rather than a blacklist for a reason. The launcher
// inlines the path into a tmux command via nested template literals, which
// produces a shell string with both an outer and an inner double-quoted
// region. Bash treats the inner `"` as a quote delimiter, not a literal,
// so the path actually lands partly inside and partly outside double-quote
// context. Inside double quotes most metachars are tame; outside, almost
// anything (parens, single quote, spaces, semicolons, &, |) is shell-
// significant. Enumerating "safe outside double quotes" by blacklist is a
// trap -- a whitelist of characters that survive both layers is far
// shorter to write and more robust to future changes in the launcher.
//
// Local config is only writable by the host operator, so this is defense-
// in-depth rather than a hard security boundary, but it cheaply removes
// the trivial way to break the launcher with a config typo.
//
// Path values containing `..` segments are also rejected. Without this
// guard `path.join` would silently collapse them ("~/../../../etc/passwd"
// resolves to "/etc/passwd"), which is almost never what the operator
// meant. Absolute paths without `..` remain accepted, so legitimate non-
// home locations like "/var/lib/claude-coding" still work.
const CLAUDE_CONFIG_DIR_ALLOWED = /^[A-Za-z0-9_./~-]+$/

// Only `..` segments are rejected, not `.` (current dir) or empty segments
// from doubled slashes (`//`). Both of those are no-ops -- the OS and
// `path.join` normalize them away without changing where the path points.
// `..` is the only segment that meaningfully alters the destination, so
// it's the only one we treat as suspicious.
function hasParentTraversal(raw: string): boolean {
  return raw.split('/').some(segment => segment === '..')
}

// Expand + validate a raw config-dir string (already extracted from wherever
// it was stored) against the launcher's shell-safety rules. Shared by the
// per-agent `claudeConfigDir` resolver and the named-plan registry
// (claude-plans.ts) so both feed the tmux launcher through the exact same
// whitelist/traversal/tilde gauntlet -- there is only one place that decides
// what is safe to inline into the launch command. Returns the absolute path,
// or null when the value is blank/malformed/unsafe.
export function expandAndValidateConfigDir(
  rawValue: string,
  homeDir: string,
): string | null {
  const raw = rawValue.trim()
  if (!raw) return null
  if (!CLAUDE_CONFIG_DIR_ALLOWED.test(raw)) return null
  if (hasParentTraversal(raw)) return null
  // Tilde may appear at most once, and only as the bare `~` or as the
  // leading `~/` of a `~/...` form. `~user`, mid-string `~`, double tildes
  // -- all rejected because the runtime shell would re-expand them at
  // assignment time even though our resolver does not, and we do not want
  // the launcher to silently route an agent to a different user's home
  // directory or to a path the operator did not write.
  if (raw.includes('~')) {
    const tildeCount = raw.split('~').length - 1
    const validForm = raw === '~' || raw.startsWith('~/')
    if (!validForm || tildeCount > 1) return null
  }
  let resolved: string
  if (raw === '~') resolved = homeDir
  else if (raw.startsWith('~/')) resolved = join(homeDir, raw.slice(2))
  else resolved = raw
  // Re-validate after expansion: if `homeDir` itself contains a character
  // outside the whitelist (e.g. a space in a multi-word account name), the
  // resolved path would land in unquoted shell context and break the
  // launcher cmd. Reject rather than ship a broken export.
  if (!CLAUDE_CONFIG_DIR_ALLOWED.test(resolved)) return null
  return resolved
}

export function resolveClaudeConfigDir(
  rawConfigJson: string,
  homeDir: string,
): string | null {
  let config: unknown
  try { config = JSON.parse(rawConfigJson) } catch { return null }
  if (!config || typeof config !== 'object') return null
  const value = (config as Record<string, unknown>).claudeConfigDir
  if (typeof value !== 'string') return null
  return expandAndValidateConfigDir(value, homeDir)
}

// Optional per-agent override for the Claude Code config directory. When set,
// the launcher injects CLAUDE_CONFIG_DIR into the tmux command, letting that
// agent use a different login (credentials, plugins, sessions) than the host
// default. When null, no env var is injected and Claude Code uses its built-in
// default location (`~/.claude/` on macOS/Linux).
export function readAgentClaudeConfigDir(name: string): string | null {
  return resolveClaudeConfigDir(JSON.stringify(resolveAgentConfig(name).config), homedir())
}

// --- Remote agent config (remoteHost + remoteWorkdir) ---
//
// When BOTH a valid host and a valid absolute workdir are present, the agent's
// tmux session runs on a remote machine over ssh instead of locally. Validation
// mirrors resolveClaudeConfigDir's whitelist-not-blacklist philosophy: the host
// is passed as a raw ssh-destination argv element (never shell-interpolated), so
// the charset is defense-in-depth, but the workdir IS inlined into the remote
// launch command (shQuoted), so it is validated strictly too.

// ssh alias or user@host. NO ':' -- `ssh host:port` is not valid syntax; the
// port belongs in the ~/.ssh/config `Port` directive.
const REMOTE_HOST_ALLOWED = /^[A-Za-z0-9_.@-]+$/
// Absolute path only. Tilde is rejected: a `~/proj` workdir would encode to
// `~-proj` for the --continue probe but Claude Code stores the tilde-EXPANDED
// path as `-home-user-proj`, so the probe would never match and --continue would
// be silently dropped. Requiring an absolute path makes the encoding
// deterministic.
const REMOTE_WORKDIR_ALLOWED = /^\/[A-Za-z0-9_./@+-]*$/

export interface RemoteAgentConfig {
  host: string | null
  workdir: string | null
}

// Pure resolver: takes the raw agent-config.json text and returns the remote
// {host, workdir}. An agent is "remote" only when BOTH validate; a
// half-configured agent (host set but workdir invalid, or vice-versa) is
// treated as local (both null) so it never launches into an undefined dir.
export function resolveRemoteConfig(rawConfigJson: string): RemoteAgentConfig {
  const NONE: RemoteAgentConfig = { host: null, workdir: null }
  let config: unknown
  try { config = JSON.parse(rawConfigJson) } catch { return NONE }
  if (!config || typeof config !== 'object') return NONE
  const rawHost = (config as Record<string, unknown>).remoteHost
  const rawWorkdir = (config as Record<string, unknown>).remoteWorkdir
  if (typeof rawHost !== 'string' || typeof rawWorkdir !== 'string') return NONE
  const host = rawHost.trim()
  const workdir = rawWorkdir.trim()
  if (!host || !workdir) return NONE
  if (!REMOTE_HOST_ALLOWED.test(host)) return NONE
  if (!REMOTE_WORKDIR_ALLOWED.test(workdir)) return NONE
  if (hasParentTraversal(workdir)) return NONE
  return { host, workdir }
}

export function readAgentRemoteConfig(name: string): RemoteAgentConfig {
  // remoteHost/remoteWorkdir are local fields: a follower keeps its own.
  return resolveRemoteConfig(JSON.stringify(resolveAgentConfig(name).config))
}

// Convenience for the many callers that only need the host to decide whether a
// session is remote. Returns null for local agents.
export function readAgentRemoteHost(name: string): string | null {
  return readAgentRemoteConfig(name).host
}

// Validate-and-persist the remote config. Empty strings clear the fields
// (revert the agent to local). Returns the resolved config on success, or an
// error string when a non-empty value fails validation.
export function writeAgentRemoteConfig(
  name: string,
  host: string,
  workdir: string,
): { ok: true; remote: RemoteAgentConfig } | { ok: false; error: string } {
  const h = host.trim()
  const w = workdir.trim()

  // Clearing: both empty -> remove the fields, agent becomes local. Local
  // fields, so a follower may write them (see FOLLOWER_LOCAL_FIELDS).
  if (!h && !w) {
    updateOwnAgentConfig(name, (config) => {
      delete config.remoteHost
      delete config.remoteWorkdir
    }, { allowFollower: true })
    return { ok: true, remote: { host: null, workdir: null } }
  }

  // Setting: both required and both must validate together.
  if (!h || !w) {
    return { ok: false, error: 'Both remoteHost and remoteWorkdir are required (or both empty to clear).' }
  }
  const probe = resolveRemoteConfig(JSON.stringify({ remoteHost: h, remoteWorkdir: w }))
  if (!probe.host || !probe.workdir) {
    return {
      ok: false,
      error: 'Invalid remoteHost (alias or user@host, no port/metachars) or remoteWorkdir (must be an absolute path without `..`).',
    }
  }
  updateOwnAgentConfig(name, (config) => {
    config.remoteHost = probe.host
    config.remoteWorkdir = probe.workdir
  }, { allowFollower: true })
  return { ok: true, remote: probe }
}

export function readAgentChannelProvider(name: string): string | null {
  try {
    // channelProvider is a local field: a follower keeps its own channel binding.
    const config = resolveAgentConfig(name).config
    if (typeof config.channelProvider === 'string' && config.channelProvider.trim()) {
      return config.channelProvider.trim()
    }
  } catch { /* fall through */ }
  return null
}

export function writeAgentChannelProvider(name: string, provider: string): void {
  updateOwnAgentConfig(name, (config) => { config.channelProvider = provider }, { allowFollower: true })
}

export type AuthMode = 'shared' | 'own_team' | 'api'

const VALID_AUTH_MODES = new Set<AuthMode>(['shared', 'own_team', 'api'])

export function readAgentAuthMode(name: string): AuthMode {
  try {
    const config = resolveAgentConfig(name).config
    if (typeof config.authMode === 'string' && VALID_AUTH_MODES.has(config.authMode as AuthMode)) {
      return config.authMode as AuthMode
    }
  } catch { /* fall through */ }
  return 'shared'
}

// Opt-in per-agent auto-memory isolation (default OFF). When true, the
// launcher plants a stub git root in the agent dir so Claude Code's
// file-based auto-memory resolves to the agent's own project key instead of
// the shared install-root key. See src/web/memory-boundary.ts for the full
// mechanism and trade-offs. Absent/false = current shared behavior, unchanged.
export function readAgentMemoryIsolation(name: string): boolean {
  try {
    const config = resolveAgentConfig(name).config
    return config.memoryIsolation === true
  } catch { /* fall through */ }
  return false
}

// Persist the opt-in memoryIsolation flag. `false` removes the key so the
// config file stays minimal and the default-OFF semantics remain explicit.
export function writeAgentMemoryIsolation(name: string, enabled: boolean): void {
  updateOwnAgentConfig(name, (config) => {
    if (enabled) config.memoryIsolation = true
    else delete config.memoryIsolation
  })
}

export function writeAgentAuthMode(name: string, mode: AuthMode): void {
  if (!VALID_AUTH_MODES.has(mode)) return
  updateOwnAgentConfig(name, (config) => { config.authMode = mode })
}

export function writeAgentSecurityProfile(name: string, profileId: string): void {
  updateOwnAgentConfig(name, (config) => { config.securityProfile = profileId })
}

// Optional per-agent named Claude subscription plan. Stores a registry id
// (see claude-plans.ts) that resolves to a CLAUDE_CONFIG_DIR at launch. This
// is the operator-facing, dashboard-selectable indirection over the raw
// `claudeConfigDir` field: a plan bundles {configDir, planType, channelsAllowed}
// under a stable id so many agents can share one login without repeating the
// path. When unset (null), launch falls back to the raw claudeConfigDir and
// then to Claude Code's default -- fully backwards-compatible.
export function readAgentClaudePlan(name: string): string | null {
  try {
    const config = resolveAgentConfig(name).config
    const value = config.claudePlan
    if (typeof value === 'string' && value.trim()) return value.trim()
  } catch { /* fall through */ }
  return null
}

// Set (non-empty string) or clear (empty/whitespace) the per-agent plan id.
// Clearing removes the key so the agent reverts to the raw-configDir/default
// resolution path.
export function writeAgentClaudePlan(name: string, planId: string): void {
  const trimmed = planId.trim()
  updateOwnAgentConfig(name, (config) => {
    if (trimmed) config.claudePlan = trimmed
    else delete config.claudePlan
  })
}

// Sentinel filename. A subdirectory under agents/ that contains this empty
// file is treated as a TECHNICAL worker, not a first-class agent: it stays
// out of listAgentNames() (so it never appears on the dashboard, in the
// schedule runner, in inter-agent message routing, etc.), but is still a
// real directory on disk for whatever workflow needs it. Used today by
// agents/heartbeat-worker/, the sentinel cwd for the SDK-spawned hourly
// heartbeat sub-agent (Szabi 2026-06-02: "ez a technikai agent meg se
// jelenjen a dashboardon").
export const HIDDEN_AGENT_SENTINEL = '.hidden-from-dashboard'

/**
 * EVERY agent directory, hidden technical workers included.
 *
 * This answers "what does the fleet have to KEEP ALIVE"; listAgentNames()
 * answers "what should the operator SEE". They were the same call for a long
 * time, and that is precisely how the hourly heartbeat went silent on
 * 2026-08-04: agents/heartbeat carries HIDDEN_AGENT_SENTINEL, so the
 * context-guard sweep -- the ONLY mechanism that rescues a 100%-context
 * session -- never visited it. The schedule runner correctly refuses to inject
 * into a saturated pane and defers to the retry queue, but that deferral
 * assumes somebody eventually rescues the session. Nobody did, so the retry sat
 * unbounded and two hourly ticks plus a support-inbox tick died quietly.
 *
 * Hiding an agent from the dashboard is a VISIBILITY decision. It must never
 * decide whether that agent gets kept alive. Lifecycle sweeps use this
 * function; anything that renders a list to the operator uses listAgentNames().
 */
export function listAllAgentNames(): string[] {
  if (!existsSync(AGENTS_BASE_DIR)) return []
  return readdirSync(AGENTS_BASE_DIR).filter((f) => {
    // Upstream 9301a1dd (MIOAGENTINSTALL1114, plan 4.2, 7.2): a folder under a VALID package install marker is an
    // unfinished install, not an agent. This one choke point keeps it out of the roster, delivery, export and the
    // scheduler. A marker that does not count is logged and ignored: the agent stays listed.
    if (isHiddenByInstallMarker(f)) return false
    try { return statSync(join(AGENTS_BASE_DIR, f)).isDirectory() } catch { return false }
  })
}

export function listAgentNames(): string[] {
  // Hide technical workers explicitly opted out via the sentinel file. Cheap
  // fs stat -- one extra existsSync per agent dir per tick; the agent list is
  // small (~6 today).
  return listAllAgentNames().filter((f) => {
    try { return !existsSync(join(AGENTS_BASE_DIR, f, HIDDEN_AGENT_SENTINEL)) } catch { return false }
  })
}

// ---- per-agent voice config -----------------------------------------------

export type VoiceResponseMode = 'text' | 'voice' | 'auto'

export interface AgentVoiceConfig {
  responseMode: VoiceResponseMode
  voiceModel: string
}

// Canonical set of bundled voice model identifiers (basename without .onnx).
// Extend here when new models are added to the installer.
export const KNOWN_VOICE_MODELS = new Set<string>([
  'hu_HU-imre-medium',
  'hu_HU-anna-medium',
])

const VALID_RESPONSE_MODES = new Set<VoiceResponseMode>(['text', 'voice', 'auto'])

export const DEFAULT_VOICE_CONFIG: AgentVoiceConfig = {
  responseMode: 'text',
  voiceModel: 'hu_HU-imre-medium',
}

export function readAgentVoiceConfig(name: string): AgentVoiceConfig {
  const configPath = join(agentConfigRoot(name), 'agent-config.json')
  try {
    // The main agent's file lives at the install root and never follows; a
    // sub-agent resolves through resolveAgentConfig like every other reader.
    const config = name === MAIN_AGENT_ID
      ? JSON.parse(readFileOr(configPath, '{}'))
      : resolveAgentConfig(name).config
    const vc = (config.voice ?? {}) as Partial<AgentVoiceConfig>
    return {
      responseMode: VALID_RESPONSE_MODES.has(vc.responseMode as VoiceResponseMode)
        ? (vc.responseMode as VoiceResponseMode)
        : DEFAULT_VOICE_CONFIG.responseMode,
      voiceModel: KNOWN_VOICE_MODELS.has(vc.voiceModel ?? '')
        ? (vc.voiceModel as string)
        : DEFAULT_VOICE_CONFIG.voiceModel,
    }
  } catch {
    return { ...DEFAULT_VOICE_CONFIG }
  }
}

export function writeAgentVoiceConfig(name: string, patch: Partial<AgentVoiceConfig>): void {
  if (patch.responseMode !== undefined && !VALID_RESPONSE_MODES.has(patch.responseMode)) {
    throw new Error(`Invalid responseMode: ${patch.responseMode}`)
  }
  if (patch.voiceModel !== undefined && !KNOWN_VOICE_MODELS.has(patch.voiceModel)) {
    throw new Error(`Unknown voiceModel: ${patch.voiceModel}`)
  }
  const configPath = join(agentConfigRoot(name), 'agent-config.json')
  const current = readAgentVoiceConfig(name)
  updateOwnAgentConfig(name, (config) => {
    config.voice = {
      responseMode: patch.responseMode ?? current.responseMode,
      voiceModel: patch.voiceModel ?? current.voiceModel,
    }
  }, { configPath })
}

// ---- agent lookup ----------------------------------------------------------

// Does this identifier refer to a registered agent? MAIN_AGENT_ID always
// counts (it lives outside agents/ but is a first-class peer). Sub-agents
// need a directory on disk. One fs stat per call -- the router calls this
// twice per pending message on its 5s tick, roughly 10-20 stats per tick
// in practice, no memoisation needed.
export function isKnownAgent(name: string): boolean {
  if (!name) return false
  if (name === MAIN_AGENT_ID) return true
  // An unfinished package install is not an agent (see listAllAgentNames).
  if (isHiddenByInstallMarker(name)) return false
  try {
    const dir = agentDir(name)
    return existsSync(dir) && statSync(dir).isDirectory()
  } catch {
    return false
  }
}

// Parse YAML frontmatter capabilities from a persona file.
// Expected format (first block in the file):
//   ---
//   capabilities: [tag1, tag2, tag3]
//   ---
// Returns [] if the file has no frontmatter or no capabilities key.
function parsePersonaCapabilities(name: string): string[] {
  const personaPath = join(PROJECT_ROOT, 'personas', `${name}.md`)
  try {
    const content = readFileSync(personaPath, 'utf-8')
    const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
    if (!fmMatch) return []
    const lineMatch = fmMatch[1].match(/^capabilities:\s*\[([^\]]*)\]/m)
    if (!lineMatch) return []
    return lineMatch[1].split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  } catch {
    return []
  }
}

// Capability resolution order (first match wins):
//   1. agent-config.json "capabilities" field (runtime override via PUT API)
//   2. personas/<name>.md YAML frontmatter "capabilities:" line (auto-derived)
export function readAgentCapabilities(name: string): string[] {
  try {
    const config = resolveAgentConfig(name).config
    if (Array.isArray(config.capabilities)) return config.capabilities
  } catch { /* fall through to persona */ }
  return parsePersonaCapabilities(name)
}

export function writeAgentCapabilities(name: string, capabilities: string[]): void {
  updateOwnAgentConfig(name, (config) => { config.capabilities = capabilities })
}

// ---- per-agent custom provider ---------------------------------------------

export function readAgentCustomProvider(name: string): string | null {
  try {
    const config = resolveAgentConfig(name).config
    const value = config.customProvider
    if (typeof value === 'string' && value.trim()) return value.trim()
  } catch { /* fall through */ }
  return null
}

export function writeAgentCustomProvider(name: string, id: string | null): void {
  updateOwnAgentConfig(name, (config) => {
    if (id && id.trim()) config.customProvider = id.trim()
    else delete config.customProvider
  })
}
