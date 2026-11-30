// PROGI2 7329: the bounded in-process hold that lets a guard-restarted session
// get its resume prompt before anything else is typed into it.
import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  holdDeliveriesForResume,
  releaseResumeDeliveryHold,
  resumeDeliveryHoldActive,
  RESUME_DELIVERY_HOLD_MS,
} from '../web/resume-delivery-hold.js'

const HERE = dirname(fileURLToPath(import.meta.url))

describe('resume delivery hold', () => {
  beforeEach(() => { releaseResumeDeliveryHold('a'); releaseResumeDeliveryHold('b') })

  it('is active until its end, then expires by itself', () => {
    holdDeliveriesForResume('a', 2_000, 1_000)
    expect(resumeDeliveryHoldActive('a', 1_500)).toBe(true)
    expect(resumeDeliveryHoldActive('a', 1_999)).toBe(true)
    expect(resumeDeliveryHoldActive('a', 2_000)).toBe(false)
    // and stays gone (the entry was dropped)
    expect(resumeDeliveryHoldActive('a', 1_500)).toBe(false)
  })

  it('a hold whose end is already past is never set', () => {
    holdDeliveriesForResume('a', 1_000, 1_000)
    expect(resumeDeliveryHoldActive('a', 999)).toBe(false)
  })

  it('release ends it at once and is per agent', () => {
    holdDeliveriesForResume('a', 10_000, 0)
    holdDeliveriesForResume('b', 10_000, 0)
    releaseResumeDeliveryHold('a')
    expect(resumeDeliveryHoldActive('a', 1)).toBe(false)
    expect(resumeDeliveryHoldActive('b', 1)).toBe(true)
  })

  it('is bounded to a few minutes', () => {
    expect(RESUME_DELIVERY_HOLD_MS).toBeGreaterThanOrEqual(60_000)
    expect(RESUME_DELIVERY_HOLD_MS).toBeLessThanOrEqual(5 * 60_000)
  })

  it('has no imports (no cycle with the guard runner, no side effects in the four prompt paths)', () => {
    const src = readFileSync(join(HERE, '../web/resume-delivery-hold.ts'), 'utf-8')
    expect(src).not.toMatch(/^\s*import\s/m)
  })

  // Every path that types a prompt into an agent session consults the hold
  // BEFORE its readiness check (behavior is proven for the router in
  // router-resume-hold.test.ts; the other three are pinned at the source so a
  // refactor cannot silently drop one).
  it.each([
    ['message-router.ts', 'resumeDeliveryHoldActive(msg.to_agent, now)'],
    ['inbox-nudge-watcher.ts', 'resumeDeliveryHoldActive(MAIN_AGENT_ID, now)'],
    ['schedule-runner.ts', 'resumeDeliveryHoldActive(agentName)'],
    ['telegram-inbox-wake.ts', 'resumeDeliveryHoldActive(name, now)'],
  ])('%s consults the hold before isSessionReadyForPrompt', (file, call) => {
    const src = readFileSync(join(HERE, '../web', file), 'utf-8')
    const at = src.indexOf(call)
    expect(at).toBeGreaterThan(-1)
    const readyAfter = src.indexOf('isSessionReadyForPrompt(', at)
    expect(readyAfter).toBeGreaterThan(at)
  })
})
