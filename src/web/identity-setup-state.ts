// ---- "Identity setup in progress" marker per tmux session ------------------
//
// scheduleIdentitySetup (agent-process.ts) types `/name <display name>` into a
// freshly (re)spawned session ~13 s after the start (modal dismiss at 8 s, the
// command 5 s later), WITHOUT the session send lock. A prompt typed into the
// pane at the same moment would interleave with those keystrokes. KISPROGI
// 7350 L2 measured 171 logged starts at 13-17.2 s, so a fixed delay is only a
// guess; this marker is the deterministic answer: it is set when the setup is
// scheduled and cleared when the `/name` keystrokes are out (or failed), and
// the context guard's first resume waits for it.
//
// BOUNDED on its own (IDENTITY_SETUP_MAX_MS): a marker whose clear never runs
// (a crash between the two timers, a path that schedules without finishing)
// must never make a waiter wait forever. Waiters add their own bound too.
//
// NO imports on purpose: agent-process and the guard runner both use it, and
// test mocks of agent-process do not have to know about it.

/** A marker older than this no longer counts (the setup itself takes ~14 s). */
export const IDENTITY_SETUP_MAX_MS = 60_000

const pending = new Map<string, { since: number; token: number }>()
let nextToken = 1

/** The identity setup for `session` has been scheduled (call at schedule time).
 *  Returns the token to clear it with: a setup scheduled again before the
 *  previous one finished (two quick respawns) must not be cleared by the
 *  previous one's finish. */
export function markIdentitySetupPending(session: string, nowMs: number = Date.now()): number {
  const token = nextToken++
  pending.set(session, { since: nowMs, token })
  return token
}

/** The `/name` keystrokes of the setup that got `token` are out, or it gave up. */
export function markIdentitySetupDone(session: string, token: number): void {
  if (pending.get(session)?.token === token) pending.delete(session)
}

/** True while `session` is between "scheduled" and "done", for at most IDENTITY_SETUP_MAX_MS. */
export function identitySetupPending(session: string, nowMs: number = Date.now()): boolean {
  const entry = pending.get(session)
  if (entry === undefined) return false
  if (nowMs - entry.since >= IDENTITY_SETUP_MAX_MS) {
    pending.delete(session)
    return false
  }
  return true
}
