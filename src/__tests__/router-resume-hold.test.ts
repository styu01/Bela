// PROGI2 7329 (2026-11-30): a guard-restarted session owes its context-guard
// resume prompt FIRST. Measured: the router delivered a supervisor message to
// the fresh PROGI session 31 s (04:28:01) and 2 min (06:43:59) after the
// restart, the agent worked on it for 20+ minutes, and the resume was dropped.
// While resume-delivery-hold.ts holds the agent, the router leaves the row
// PENDING -- no send, no failure, no inject-failure count, one log line -- and
// delivers on the first tick after the hold ends. Harness from router-dialog-held.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockGetPendingMessages = vi.fn()
const mockMarkDelivered = vi.fn((..._a: unknown[]) => true)
const mockMarkFailed = vi.fn((..._a: unknown[]) => true)
const mockSendPrompt = vi.fn(async (..._a: unknown[]) => 'sent' as const)
// The live status of each row, as the DB would answer it RIGHT NOW -- the test
// mutates this mid-tick to model a change landing while the tick runs.
const liveStatus = new Map<number, string | null>()
const mockGetMessageStatus = vi.fn((id: number) => liveStatus.get(id) ?? null)

const mockWarn = vi.fn()
const mockInfo = vi.fn()
vi.mock('../logger.js', () => ({
  logger: { info: (...a: unknown[]) => mockInfo(...a), warn: (...a: unknown[]) => mockWarn(...a), debug: vi.fn(), error: vi.fn() },
}))

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'orin',
  SUBAGENT_TELEGRAM_WAKE_ENABLED: false,
}))

vi.mock('../db.js', () => ({
  getPendingMessages: (toAgent?: string) => {
    if (toAgent) return [] // per-agent query of the reconnect pre-pass
    return mockGetPendingMessages()
  },
  getMessageStatus: (id: number) => mockGetMessageStatus(id),
  markMessageDelivered: (...a: unknown[]) => mockMarkDelivered(...a),
  markMessageFailed: (...a: unknown[]) => mockMarkFailed(...a),
  markMessageDone: (..._a: unknown[]) => true,
  markPendingFederatedFailed: (..._a: unknown[]) => true,
  setMessageResult: (..._a: unknown[]) => true,
  createAgentMessage: (..._a: unknown[]) => ({ id: 999 }),
  countNewerMessagesFromSameSender: (..._a: unknown[]) => 0,
  stampMessageTrace: (..._a: unknown[]) => false,
  upsertOtelSpan: (..._a: unknown[]) => undefined,
  closeOtelSpan: (..._a: unknown[]) => false,
}))

vi.mock('../web/voice-directive.js', () => ({
  resolveAgentChannelStateDir: () => '/tmp/none',
}))

vi.mock('../web/agent-config.js', () => ({
  readAgentRemoteHost: () => null,
  readAgentVoiceConfig: () => ({ responseMode: 'text' }),
  readAgentWorksourceChannel: () => false,
}))

vi.mock('../web/agent-process.js', () => ({
  clearFeedbackModalAndRecheck: () => false,
  agentSessionName: (name: string) => `agent-${name}`,
  isSessionReadyForPrompt: vi.fn(async () => true),
  clearStaleParkedInput: vi.fn(async () => false),
  sendPromptToSession: (...a: unknown[]) => mockSendPrompt(...a),
  sessionExistsOnHost: (..._a: unknown[]) => true,
  capturePane: (..._a: unknown[]) => '',
}))

vi.mock('../web/voice-modality.js', () => ({
  setLastInboundModality: vi.fn(),
}))

vi.mock('../web/main-agent.js', () => ({
  MAIN_CHANNELS_SESSION: 'orin-channels',
}))

vi.mock('../web/agent-message-wrap.js', () => ({
  classifyAgentMessage: () => ({ category: 'trusted-peer', safeFrom: 'orin' }),
  wrapAgentMessageForDelivery: () => ({ prefix: '', wrapped: 'payload' }),
}))

vi.mock('../web/telegram-inbox-wake.js', () => ({
  maybeWakeSubAgentsForTelegram: vi.fn(),
}))

import { runMessageRouterTick } from '../web/message-router.js'

function pendingRows(ids: number[]) {
  const nowSec = Math.floor(Date.now() / 1000)
  return ids.map((id) => ({
    id,
    from_agent: 'orin',
    to_agent: 'dex', // sub-agent -> tmux-inject path (the main agent PULLs)
    content: `payload ${id}`,
    created_at: nowSec,
    origin_note: null,
    trace_id: null,
    span_id: null,
  }))
}

function snapshot(ids: number[]) {
  liveStatus.clear()
  for (const id of ids) liveStatus.set(id, 'pending')
  mockGetPendingMessages.mockReturnValue(pendingRows(ids))
}



const resumeHeldLogs = () => mockInfo.mock.calls.filter((c) => String(c[1] ?? '').startsWith('Agent message held: target owes its context-guard resume prompt first')).length

const { holdDeliveriesForResume, releaseResumeDeliveryHold } = await import('../web/resume-delivery-hold.js')

describe('message router: a message to an agent that owes its context-guard resume', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    liveStatus.clear()
    mockMarkDelivered.mockReturnValue(true)
    mockMarkFailed.mockReturnValue(true)
    mockSendPrompt.mockImplementation(async () => 'sent' as const)
    releaseResumeDeliveryHold('dex')
  })

  it('stays pending while the hold is active (no send, no failure, logged once), then delivers', async () => {
    snapshot([601])
    holdDeliveriesForResume('dex', Date.now() + 60_000)
    for (let i = 0; i < 5; i++) await runMessageRouterTick()
    expect(mockSendPrompt).not.toHaveBeenCalled()
    expect(mockMarkDelivered).not.toHaveBeenCalled()
    expect(mockMarkFailed).not.toHaveBeenCalled()
    expect(resumeHeldLogs()).toBe(1)
    releaseResumeDeliveryHold('dex')
    await runMessageRouterTick()
    expect(mockSendPrompt).toHaveBeenCalledTimes(1)
    expect(mockMarkDelivered).toHaveBeenCalledWith(601)
  })

  it('a hold on ANOTHER agent does not touch this one', async () => {
    snapshot([602])
    holdDeliveriesForResume('someone-else', Date.now() + 60_000)
    await runMessageRouterTick()
    expect(mockMarkDelivered).toHaveBeenCalledWith(602)
    releaseResumeDeliveryHold('someone-else')
  })

  it('an expired hold lets the message through on its own (bounded: never strands the queue)', async () => {
    snapshot([603])
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(1_800_000_000_000))
      holdDeliveriesForResume('dex', Date.now() + 5_000)
      await runMessageRouterTick()
      expect(mockMarkDelivered).not.toHaveBeenCalled()
      vi.setSystemTime(new Date(1_800_000_000_000 + 5_001))
      snapshot([603])
      await runMessageRouterTick()
      expect(mockMarkDelivered).toHaveBeenCalledWith(603)
    } finally {
      vi.useRealTimers()
    }
  })
})
