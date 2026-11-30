// ---- Delivery hold while a resume is owed -----------------------------------
//
// The resume prompt has to be the FIRST thing a guard-restarted session gets.
// Measured 2026-11-30 (PROGI): the fresh session was prompt-ready ~15 s after
// the restart both times, but the restart notice made the supervisor hand-send
// a continuation, the message router delivered it within seconds (04:28:01,
// 06:43:59), and the agent then worked for 20+ minutes -- the guard, checking
// only between turns, never found the session free and dropped the resume.
//
// So every path that types a prompt into an agent session (message router,
// main-agent inbox nudge, schedule runner, Telegram inbox wake) defers while a
// hold is active. The hold is in-process (all of them run in the dashboard
// process), set when the restart succeeds, released the moment the resume is
// delivered or abandoned, and BOUNDED by time on its own: a session that is not
// prompt-ready within the window (slow boot, first-run dialog) must not strand
// the fleet's messages, so after RESUME_DELIVERY_HOLD_MS everything flows again
// and the resume simply competes like before.
//
// Also held (KISPROGI 7350 L3 / BELA 7351): the context-restart gate's wake
// nudge owed from an earlier /clear (deliverPendingWakeOnce keeps the debt and
// a later sweep retries) and the channel monitor's recovery brief after a
// channel-down fresh start (scheduleRecoveryBrief re-checks every 15 s, bounded
// by RESUME_DELIVERY_HOLD_MS of its own).
//
// NOT covered, and need not be: agent-worker. Its sessions are
// `<MAIN_AGENT_ID>-worker` / `-worker-fast`, not `agent-<name>` sessions of an
// agents/ directory and not the main channels session, so the guard never
// restarts them and never owes them a resume; and the worker only ever types
// into its own sessions. (Hidden agents/ directories such as heartbeat ARE
// swept by the guard, but they get their prompts through the schedule runner,
// which is held.) Cannot be held at all: a message arriving straight through a
// Telegram channel plugin. For that the guard's busy-session extension is the
// fallback: the resume stays owed while the session works on what came first.
//
// A module with NO imports on purpose: the router, the schedule runner, the
// inbox nudge and the Telegram wake import it, and a dependency here (config,
// fs) would both risk an import cycle with the guard runner and pull module
// side effects into every one of them.

/** Upper bound of the hold, from the restart. Covers the ~15 s boot, the ~13 s
 *  identity setup and a dozen fast readiness checks with a wide margin. */
export const RESUME_DELIVERY_HOLD_MS = 3 * 60_000

const deliveryHolds = new Map<string, number>()

/** Hold deliveries to `name` until `untilMs` (no-op for a time already past). */
export function holdDeliveriesForResume(name: string, untilMs: number, nowMs: number = Date.now()): void {
  if (untilMs > nowMs) deliveryHolds.set(name, untilMs)
}

/** Release the hold (resume delivered, abandoned, or the guard stood down). */
export function releaseResumeDeliveryHold(name: string): void {
  deliveryHolds.delete(name)
}

/** True while deliveries to `name` must wait for its resume prompt. Expires on its own. */
export function resumeDeliveryHoldActive(name: string, nowMs: number = Date.now()): boolean {
  const until = deliveryHolds.get(name)
  if (until === undefined) return false
  if (nowMs >= until) {
    deliveryHolds.delete(name)
    return false
  }
  return true
}
