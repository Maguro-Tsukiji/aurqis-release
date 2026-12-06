export interface InFlightTurnSend {
  token: number;
  sawTerminal: boolean;
}

export interface TurnSendTracker {
  inFlight: Map<string, InFlightTurnSend>;
  nextToken: number;
}

export function createTurnSendTracker(): TurnSendTracker {
  return {
    inFlight: new Map<string, InFlightTurnSend>(),
    nextToken: 1,
  };
}

/**
 * Mark that `session_send` / `session_resume` is currently in flight for `key`.
 */
export function beginTurnSend(tracker: TurnSendTracker, key: string): number {
  const token = tracker.nextToken++;
  tracker.inFlight.set(key, { token, sawTerminal: false });
  return token;
}

/**
 * Decide how a terminal adapter event (`turn.completed`, `turn.failed`,
 * `session.failed`, `session.completed`) should handle busy clearing and
 * pending-queue flushing.
 *
 * When a `session_send` / `session_resume` call is currently in flight for `key`,
 * `reattach` (`thread/resume`) can emit a terminal event (`turn.failed` /
 * `turn.completed`) for the PREVIOUS turn before emitting `session.started` and
 * starting the NEW turn. Deferring busy-clear + flush until `session_send`
 * resolves prevents prematurely flushing into the newly starting turn.
 */
export function handleTerminalTurnEvent(
  tracker: TurnSendTracker,
  key: string,
): "flush-now" | "defer" {
  const active = tracker.inFlight.get(key);
  if (!active) return "flush-now";
  active.sawTerminal = true;
  return "defer";
}

/**
 * Note `session.started` arriving while `session_send` / `session_resume` is
 * in flight: any terminal event seen before `session.started` belonged to the
 * pre-resume turn recovery, not the new turn starting after `session.started`.
 */
export function noteSessionStartedDuringSend(
  tracker: TurnSendTracker,
  key: string,
): boolean {
  const active = tracker.inFlight.get(key);
  if (!active || !active.sawTerminal) return false;
  active.sawTerminal = false;
  return true;
}

/**
 * Complete an in-flight `session_send` call. If a terminal event arrived after
 * the new turn started (i.e. without a following `session.started`), return
 * `"flush-now"` so the caller clears busy state and flushes pending queues.
 */
export function finishTurnSend(
  tracker: TurnSendTracker,
  key: string,
  token: number,
): "flush-now" | "keep-busy" {
  const active = tracker.inFlight.get(key);
  if (!active || active.token !== token) return "keep-busy";
  tracker.inFlight.delete(key);
  return active.sawTerminal ? "flush-now" : "keep-busy";
}

export function cancelTurnSend(
  tracker: TurnSendTracker,
  key: string,
  token: number,
): boolean {
  const active = tracker.inFlight.get(key);
  if (!active || active.token !== token) return false;
  tracker.inFlight.delete(key);
  return true;
}

export function clearTurnSendKeys(
  tracker: TurnSendTracker,
  shouldRemove: (key: string) => boolean,
): void {
  for (const key of [...tracker.inFlight.keys()]) {
    if (shouldRemove(key)) {
      tracker.inFlight.delete(key);
    }
  }
}
