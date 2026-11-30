// KISPROGI 7350 L2 / BELA 7351: scheduleIdentitySetup types `/name` into a fresh
// session ~13 s after the start WITHOUT the send lock, so it marks the session
// "identity setup in flight" (identity-setup-state.ts) and the context guard's
// first resume waits for that. Pinned here on the REAL scheduleIdentitySetup:
// the marker is set at schedule time, held through the modal dismiss, and
// cleared once the `/name` keystrokes are out -- also when tmux fails. tmux is
// stubbed through child_process (as in main-custom-provider-respawn-order.test.ts),
// so nothing here can reach a live session.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tmux = vi.hoisted(() => ({ calls: [] as string[][], failSendKeys: false }))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  return {
    ...real,
    execFileSync: vi.fn((_cmd: string, args: string[] = []) => {
      tmux.calls.push(args)
      if (tmux.failSendKeys && args.includes('send-keys')) throw new Error('tmux: no such session')
      return ''
    }),
    execSync: vi.fn((cmd: string, opts?: unknown) => /^which [a-z-]+$/.test(cmd) ? real.execSync(cmd, opts as never) : ''),
    spawnSync: vi.fn(() => ({ status: 1, stdout: '', stderr: '', pid: 0, output: [], signal: null })),
    execFile: vi.fn(() => { throw new Error('execFile is not allowed in this test') }),
    exec: vi.fn(() => { throw new Error('exec is not allowed in this test') }),
    spawn: vi.fn(() => { throw new Error('spawn is not allowed in this test') }),
  }
})

vi.mock('../platform.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../platform.js')>()
  return { ...real, makeLazyBinResolver: (name: string) => () => `/nonexistent/fake-${name}` }
})

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

const SESSION = 'agent-identity-marker-test'
const sentName = () => tmux.calls.some((a) => a.includes('send-keys') && a.some((x) => x.startsWith('/name ')))

beforeEach(() => {
  vi.useFakeTimers()
  tmux.calls = []
  tmux.failSendKeys = false
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('scheduleIdentitySetup marks the session while `/name` is in flight', () => {
  it('pending from the schedule until the `/name` keystrokes are out', async () => {
    const { scheduleIdentitySetup } = await import('../web/agent-process.js')
    const { identitySetupPending } = await import('../web/identity-setup-state.js')
    await scheduleIdentitySetup(SESSION, 'Tester')
    expect(identitySetupPending(SESSION)).toBe(true)
    await vi.advanceTimersByTimeAsync(12_900)          // modal dismiss done (8 s), `/name` not yet typed (13 s)
    expect(sentName()).toBe(false)
    expect(identitySetupPending(SESSION)).toBe(true)
    await vi.advanceTimersByTimeAsync(2_200)           // `/name` + its 1 s pacing delay
    expect(sentName()).toBe(true)
    expect(identitySetupPending(SESSION)).toBe(false)
  })

  it('a failing tmux send still clears the marker', async () => {
    const { scheduleIdentitySetup } = await import('../web/agent-process.js')
    const { identitySetupPending } = await import('../web/identity-setup-state.js')
    tmux.failSendKeys = true
    await scheduleIdentitySetup(SESSION, 'Tester')
    expect(identitySetupPending(SESSION)).toBe(true)
    await vi.advanceTimersByTimeAsync(15_100)
    expect(identitySetupPending(SESSION)).toBe(false)
  })
})
