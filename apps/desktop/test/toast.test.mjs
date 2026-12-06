import { test } from "node:test";
import assert from "node:assert/strict";
import { createToastController } from "../src/toast.ts";

test("toast controller shows, replaces, dismisses by id, and auto-expires", async () => {
  const ctrl = createToastController();
  let notifications = 0;
  const unsub = ctrl.subscribe(() => {
    notifications += 1;
  });

  assert.equal(ctrl.getCurrent(), null);
  const id1 = ctrl.show("first", "info", 0);
  assert.deepEqual(ctrl.getCurrent(), { id: id1, message: "first", tone: "info" });

  // Stale dismiss id is ignored.
  ctrl.dismiss(id1 + 99);
  assert.equal(ctrl.getCurrent()?.id, id1);

  const id2 = ctrl.show("boom", "error", 40);
  assert.deepEqual(ctrl.getCurrent(), { id: id2, message: "boom", tone: "error" });

  // Old id cannot dismiss newer notice.
  ctrl.dismiss(id1);
  assert.equal(ctrl.getCurrent()?.id, id2);

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(ctrl.getCurrent(), null);

  ctrl.show("cleared", "info", 0);
  ctrl.clear();
  assert.equal(ctrl.getCurrent(), null);
  assert.ok(notifications >= 4);
  unsub();
});
