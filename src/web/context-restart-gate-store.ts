import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'
import {
  normalizeGateConfig,
  DEFAULT_GATE_CONFIG,
  type GateConfig,
} from '../context-restart-gate.js'

const CONFIG_PATH = join(PROJECT_ROOT, 'store', 'context-restart-gate.json')
const STATE_PATH  = join(PROJECT_ROOT, 'store', 'context-restart-gate-state.json')

// ---- Config (per-agent, keyed by agent name) --------------------------------

function readConfigRaw(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'))
    return (parsed && typeof parsed === 'object') ? parsed as Record<string, unknown> : {}
  } catch { return {} }
}

export function readGateConfig(name: string): GateConfig {
  const raw = readConfigRaw()
  return name in raw ? normalizeGateConfig(raw[name]) : { ...DEFAULT_GATE_CONFIG }
}

/**
 * Apply a PUT body to one agent's gate config: MERGE it over the stored config, then normalize (same contract as the
 * context-guard and auto-restart PUTs since upstream 0382bb4d / 08bfe387, asked for by BELA msg 6130). An omitted key
 * keeps its value; a malformed value is coerced to its default exactly as before; an agent with no row merges over
 * the disabled default, so a partial PUT never arms a gate nobody enabled.
 */
export function mergeGateConfig(name: string, patch: unknown): GateConfig {
  const raw = readConfigRaw()
  const current = name in raw ? normalizeGateConfig(raw[name]) : { ...DEFAULT_GATE_CONFIG }
  const fields = (patch && typeof patch === 'object' && !Array.isArray(patch)) ? patch as Record<string, unknown> : {}
  const merged = normalizeGateConfig({ ...current, ...fields })
  raw[name] = merged
  atomicWriteFileSync(CONFIG_PATH, JSON.stringify(raw, null, 2))
  return merged
}

export function writeGateConfig(name: string, cfg: unknown): GateConfig {
  const normalized = normalizeGateConfig(cfg)
  const raw = readConfigRaw()
  raw[name] = normalized
  atomicWriteFileSync(CONFIG_PATH, JSON.stringify(raw, null, 2))
  return normalized
}

// ---- State (per-agent run-state: blocking streak tracking) ------------------

export interface GateRunState {
  /** Epoch ms when continuous blocking started; null when not blocked. */
  firstBlockedAt: number | null
  /** Epoch ms of the last persistent-block alert sent to bigme. */
  lastAlertAt: number | null
  /** Epoch ms when the last /clear was successfully sent. */
  lastClearAt: number | null
  /** Epoch ms when the current proactive pre-clear notice was delivered. */
  preClearNoticeAt: number | null
  /**
   * Epoch ms of a /clear whose wake-nudge has NOT been delivered yet; null when
   * nothing is owed (upstream 8953cacf). Persisted (not just an in-memory timer)
   * so a dashboard restart between the /clear and the nudge still leaves the
   * fresh session woken on the next sweep instead of silently mute.
   */
  pendingWakeAt: number | null
  /**
   * Class of the CURRENT block reason (detail in parentheses stripped, see
   * blockReasonKey) and since when it has held; null when not blocked. The
   * streak clock (firstBlockedAt) spans every reason of one continuous block,
   * so it cannot say whether the SAME condition has been stuck -- measured
   * 2026-11-30: a 124-minute streak of busy/outbound/guard blocks was alerted
   * as "the same reason unchanged for 124 minutes" while the reason it named
   * had held for 4.
   */
  blockReason: string | null
  blockReasonSince: number | null
}

const EMPTY_STATE: GateRunState = {
  firstBlockedAt: null,
  lastAlertAt: null,
  lastClearAt: null,
  preClearNoticeAt: null,
  pendingWakeAt: null,
  blockReason: null,
  blockReasonSince: null,
}

function readStateRaw(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf-8'))
    return (parsed && typeof parsed === 'object') ? parsed as Record<string, unknown> : {}
  } catch { return {} }
}

function normalizeState(raw: unknown): GateRunState {
  const o = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {}
  const msOrNull = (v: unknown): number | null =>
    (typeof v === 'number' && Number.isFinite(v) && v > 0) ? Math.floor(v) : null
  return {
    firstBlockedAt: msOrNull(o.firstBlockedAt),
    lastAlertAt:    msOrNull(o.lastAlertAt),
    lastClearAt:    msOrNull(o.lastClearAt),
    preClearNoticeAt: msOrNull(o.preClearNoticeAt),
    pendingWakeAt:  msOrNull(o.pendingWakeAt),
    blockReason:    typeof o.blockReason === 'string' && o.blockReason.length > 0 ? o.blockReason : null,
    blockReasonSince: msOrNull(o.blockReasonSince),
  }
}

export function readGateRunState(name: string): GateRunState {
  const raw = readStateRaw()
  return name in raw ? normalizeState(raw[name]) : { ...EMPTY_STATE }
}

export function writeGateRunState(name: string, state: GateRunState): void {
  const raw = readStateRaw()
  raw[name] = state
  atomicWriteFileSync(STATE_PATH, JSON.stringify(raw, null, 2))
}
