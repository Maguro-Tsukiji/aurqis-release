export type AutomationSchedule =
  | { kind: "interval"; minutes: number }
  | { kind: "weekly"; time: string; days: number[] }; // time "HH:MM" local; days 0 (Sunday) to 6, empty = every day

export type AutomationResult = "started" | "missed" | "busy" | "unavailable";

export interface Automation {
  id: string;
  name: string;
  prompt: string;
  projectId: string | null;
  agentId: string;
  schedule: AutomationSchedule;
  enabled: boolean;
  nextAt: number;
  lastAt?: number;
  lastResult?: AutomationResult;
  lastChatId?: string;
}

export const MIN_INTERVAL_MINUTES = 15;

// A run that could not start on time (app closed, PC asleep) is skipped rather
// than fired late: nobody expects the 3 a.m. job to start when they sit down.
export const LATE_LIMIT_MS = 10 * 60_000;

export function nextRunAt(schedule: AutomationSchedule, after: number): number {
  if (schedule.kind === "interval") return after + Math.max(MIN_INTERVAL_MINUTES, schedule.minutes) * 60_000;
  const [hours, minutes] = schedule.time.split(":").map(Number);
  const at = new Date(after);
  at.setHours(hours, minutes, 0, 0);
  // Stepping by calendar day keeps the local time fixed across clock changes.
  for (let i = 0; i < 8; i++) {
    if (at.getTime() > after && (!schedule.days.length || schedule.days.includes(at.getDay()))) break;
    at.setDate(at.getDate() + 1);
    at.setHours(hours, minutes, 0, 0);
  }
  return at.getTime();
}

export function scheduleError(schedule: AutomationSchedule): "interval" | "time" | null {
  if (schedule.kind === "interval") return Number.isFinite(schedule.minutes) && schedule.minutes >= MIN_INTERVAL_MINUTES ? null : "interval";
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time) ? null : "time";
}

/** Automations whose time has come, and whether each is still worth starting. */
export function dueAutomations(list: readonly Automation[], now: number): { automation: Automation; late: boolean }[] {
  return list.filter((a) => a.enabled && a.nextAt <= now).map((automation) => ({ automation, late: now - automation.nextAt > LATE_LIMIT_MS }));
}
