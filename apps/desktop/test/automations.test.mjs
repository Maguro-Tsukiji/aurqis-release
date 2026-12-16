import assert from "node:assert/strict";
import { test } from "node:test";
import { LATE_LIMIT_MS, dueAutomations, nextRunAt, scheduleError } from "../src/automations.ts";

const at = (...parts) => new Date(...parts).getTime();

test("a daily schedule runs later today, or tomorrow once the time has passed", () => {
  const daily = { kind: "weekly", time: "09:30", days: [] };
  assert.equal(nextRunAt(daily, at(2026, 11, 15, 8, 0)), at(2026, 11, 15, 9, 30));
  assert.equal(nextRunAt(daily, at(2026, 11, 15, 9, 30)), at(2026, 11, 16, 9, 30));
  assert.equal(nextRunAt(daily, at(2026, 11, 31, 23, 0)), at(2027, 0, 1, 9, 30));
});

test("a weekly schedule only lands on the chosen days", () => {
  // 2026-12-15 is a Tuesday.
  const weekdays = { kind: "weekly", time: "09:00", days: [1, 2, 3, 4, 5] };
  assert.equal(nextRunAt(weekdays, at(2026, 11, 18, 10, 0)), at(2026, 11, 21, 9, 0));
  const tuesdays = { kind: "weekly", time: "09:00", days: [2] };
  assert.equal(nextRunAt(tuesdays, at(2026, 11, 15, 9, 0)), at(2026, 11, 22, 9, 0));
});

test("an interval never goes below the minimum", () => {
  assert.equal(nextRunAt({ kind: "interval", minutes: 60 }, 0), 3_600_000);
  assert.equal(nextRunAt({ kind: "interval", minutes: 1 }, 0), 15 * 60_000);
});

test("bad schedules are reported", () => {
  assert.equal(scheduleError({ kind: "interval", minutes: 5 }), "interval");
  assert.equal(scheduleError({ kind: "interval", minutes: NaN }), "interval");
  assert.equal(scheduleError({ kind: "weekly", time: "24:00", days: [] }), "time");
  assert.equal(scheduleError({ kind: "weekly", time: "", days: [] }), "time");
  assert.equal(scheduleError({ kind: "weekly", time: "07:05", days: [] }), null);
});

test("due runs are found, and ones missed while the app was closed are marked late", () => {
  const base = { enabled: true, nextAt: 1000 };
  const list = [{ ...base, id: "due" }, { ...base, id: "off", enabled: false }, { ...base, id: "later", nextAt: 1e12 }];
  assert.deepEqual(dueAutomations(list, 2000).map((d) => [d.automation.id, d.late]), [["due", false]]);
  assert.equal(dueAutomations(list, 1001 + LATE_LIMIT_MS)[0].late, true);
});
