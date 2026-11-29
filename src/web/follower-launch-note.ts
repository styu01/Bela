// What a FOLLOWER agent launches with (BELA 6891, 2026-11-29).
//
// A follower (agent-config.json {"followConfigOf": "<leader>"}, see
// agent-config.ts) reads its leader's configuration at every start. Nothing
// restarts a running follower when the leader changes: the change takes
// effect at the follower's next start. This module makes that visible in the
// dashboard log: every follower start logs the followed values it launches
// with, and a second line when they differ from the previous start's, so
// "KISOKOS picked up OKOSKA's new model" is a line someone can grep for.
//
// The previous start's values sit in store/.agent-<name>-follow-launch.json
// (gitignored store, machine-local, tiny). A missing or unreadable record just
// means no comparison this time.

import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { STORE_DIR } from '../config.js'
import { logger } from '../logger.js'
import { atomicWriteFileSync } from './atomic-write.js'
import {
  readAgentFollowTarget,
  readAgentModel,
  readAgentEffort,
  readAgentClaudePlan,
  readAgentClaudeConfigDir,
  readAgentAuthMode,
  readAgentCustomProvider,
} from './agent-config.js'

export interface FollowerLaunchSnapshot {
  leader: string
  model: string
  effort: string
  claudePlan: string | null
  claudeConfigDir: string | null
  authMode: string
  customProvider: string | null
}

const COMPARED_KEYS: readonly (keyof FollowerLaunchSnapshot)[] = [
  'leader', 'model', 'effort', 'claudePlan', 'claudeConfigDir', 'authMode', 'customProvider',
]

/** The followed values this agent would launch with now, or null for an agent that follows nobody. */
export function followerLaunchSnapshot(name: string): FollowerLaunchSnapshot | null {
  const leader = readAgentFollowTarget(name)
  if (!leader) return null
  return {
    leader,
    model: readAgentModel(name),
    effort: readAgentEffort(name),
    claudePlan: readAgentClaudePlan(name),
    claudeConfigDir: readAgentClaudeConfigDir(name),
    authMode: readAgentAuthMode(name),
    customProvider: readAgentCustomProvider(name),
  }
}

/** Keys whose value differs between two snapshots. Pure. */
export function changedSnapshotKeys(prev: Partial<FollowerLaunchSnapshot>, next: FollowerLaunchSnapshot): string[] {
  return COMPARED_KEYS.filter((k) => (prev[k] ?? null) !== (next[k] ?? null))
}

export function followerLaunchRecordPath(name: string, storeDir: string = STORE_DIR): string {
  return join(storeDir, `.agent-${name}-follow-launch.json`)
}

function readPrevious(path: string): Partial<FollowerLaunchSnapshot> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Partial<FollowerLaunchSnapshot> : null
  } catch {
    return null
  }
}

/**
 * Log what a follower launches with, compare against its previous launch, and
 * record this launch. No-op (returns null) for an agent that follows nobody.
 * Never throws: a logging aid must not block a launch.
 *
 * `hasOwnApiKey`: whether the follower's OWN vault key (agent-<name>-api-key)
 * exists. authMode is followed, the key is deliberately not (BELA 6893), so a
 * follower in api mode without its own key launches on the host login -- the
 * same fallback every agent without a key gets, but here it is said out loud.
 */
export function noteFollowerLaunch(
  name: string,
  opts: { hasOwnApiKey: (name: string) => boolean; storeDir?: string },
): FollowerLaunchSnapshot | null {
  try {
    const snap = followerLaunchSnapshot(name)
    if (!snap) return null
    logger.info(
      { name, ...snap },
      `${name} follows ${snap.leader}: launching with model=${snap.model} effort=${snap.effort || '(CLI default)'}`,
    )
    const path = followerLaunchRecordPath(name, opts.storeDir)
    const prev = readPrevious(path)
    if (prev) {
      const changed = changedSnapshotKeys(prev, snap)
      if (changed.length > 0) {
        logger.info(
          { name, leader: snap.leader, changed, previous: prev, now: snap },
          `${name}: followed config changed since its last launch (${changed.join(', ')})`,
        )
      }
    }
    // Same condition the launcher injects ANTHROPIC_API_KEY under (isClaude && authMode === 'api').
    if (snap.authMode === 'api' && !snap.customProvider && snap.model.startsWith('claude-') && !opts.hasOwnApiKey(name)) {
      logger.warn(
        { name, leader: snap.leader },
        `${name} follows ${snap.leader}'s authMode "api", but its own vault key agent-${name}-api-key is missing; ` +
        `the leader's key is not copied, so this launch falls back to the host login. Add agent-${name}-api-key to the vault to run it on an API key.`,
      )
    }
    try {
      atomicWriteFileSync(path, JSON.stringify(snap, null, 2))
    } catch (err) {
      logger.warn({ err, name }, 'could not record the follower launch snapshot (continuing)')
    }
    return snap
  } catch (err) {
    logger.warn({ err, name }, 'follower launch note failed (continuing)')
    return null
  }
}
