// KISPROGI 7350 L3 / BELA 7351: the channel monitor's recovery brief (typed
// RECOVERY_BRIEF_DELAY_MS after a channel-down fresh start) must not get in
// front of a context-guard resume. While resume-delivery-hold.ts holds the
// agent, the brief re-checks every RECOVERY_BRIEF_HOLD_RETRY_MS; it goes out
// once the hold is gone, and never waits past RESUME_DELIVERY_HOLD_MS of
// deferral. Real scheduleRecoveryBrief and real hold module; only the send,
// the kanban read and the agent dir are stubbed (no tmux, no git).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ sends: [] as Array<{ session: string; text: string }> }))

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))
vi.mock('../web/agent-process.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendPromptToSession: vi.fn(async (session: string, text: string) => {
    h.sends.push({ session, text })
    return 'sent'
  }),
}))
vi.mock('../db.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listKanbanCards: () => [{ id: 'card-1', title: 'Work in flight', assignee: 'brief-agent', status: 'in_progress' }],
}))
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  agentDir: () => '/nonexistent/recovery-brief-hold-test',
}))

const AGENT = 'brief-agent'
const SESSION = 'agent-brief-agent'

const { scheduleRecoveryBrief, RECOVERY_BRIEF_DELAY_MS, RECOVERY_BRIEF_HOLD_RETRY_MS } = await import('../web/channel-monitor.js')
const { holdDeliveriesForResume, releaseResumeDeliveryHold, RESUME_DELIVERY_HOLD_MS } = await import('../web/resume-delivery-hold.js')

beforeEach(() => {
  vi.useFakeTimers()
  h.sends = []
})

afterEach(() => {
  releaseResumeDeliveryHold(AGENT)
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('recovery brief vs. the context-guard resume hold', () => {
  it('without a hold the brief goes out after RECOVERY_BRIEF_DELAY_MS, as before', async () => {
    scheduleRecoveryBrief(AGENT, SESSION)
    await vi.advanceTimersByTimeAsync(RECOVERY_BRIEF_DELAY_MS - 1)
    expect(h.sends).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.sends).toHaveLength(1)
    expect(h.sends[0].session).toBe(SESSION)
    expect(h.sends[0].text).toContain('[recovery-brief]')
    expect(h.sends[0].text).toContain('card-1')
  })

  it('an active hold defers the brief; it goes out at the first re-check after the resume released it', async () => {
    scheduleRecoveryBrief(AGENT, SESSION)
    await vi.advanceTimersByTimeAsync(RECOVERY_BRIEF_DELAY_MS - 10_000)
    holdDeliveriesForResume(AGENT, Date.now() + RESUME_DELIVERY_HOLD_MS)   // a guard restart in the meantime
    await vi.advanceTimersByTimeAsync(10_000 + 2 * RECOVERY_BRIEF_HOLD_RETRY_MS)
    expect(h.sends).toHaveLength(0)
    releaseResumeDeliveryHold(AGENT)                                         // the resume went out
    await vi.advanceTimersByTimeAsync(RECOVERY_BRIEF_HOLD_RETRY_MS)
    expect(h.sends).toHaveLength(1)
  })

  it('a hold that never ends does not hold the brief past RESUME_DELIVERY_HOLD_MS of deferral', async () => {
    scheduleRecoveryBrief(AGENT, SESSION)
    await vi.advanceTimersByTimeAsync(RECOVERY_BRIEF_DELAY_MS - 1)
    // Far longer than any real hold: only the brief's own bound can end the wait.
    holdDeliveriesForResume(AGENT, Date.now() + 10 * RESUME_DELIVERY_HOLD_MS)
    await vi.advanceTimersByTimeAsync(1 + RESUME_DELIVERY_HOLD_MS - RECOVERY_BRIEF_HOLD_RETRY_MS)
    expect(h.sends).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(RECOVERY_BRIEF_HOLD_RETRY_MS)
    expect(h.sends).toHaveLength(1)
  })
})
