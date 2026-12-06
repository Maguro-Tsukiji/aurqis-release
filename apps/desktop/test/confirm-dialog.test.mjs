import { test } from "node:test";
import assert from "node:assert/strict";
import {
  confirm,
  confirmController,
  createConfirmController,
} from "../src/confirm-dialog.ts";

test("confirm resolves true on confirm and false on cancel", async () => {
  const ctrl = createConfirmController();

  const pConfirm = ctrl.confirm({
    title: "確認",
    message: "実行しますか？",
    confirmLabel: "OK",
    cancelLabel: "キャンセル",
  });
  const first = ctrl.getCurrent();
  assert.ok(first);
  assert.equal(first.title, "確認");
  assert.equal(first.message, "実行しますか？");
  assert.equal(ctrl.getPendingCount(), 1);
  assert.equal(ctrl.resolveCurrent(true, first.id), true);
  assert.equal(await pConfirm, true);
  assert.equal(ctrl.getCurrent(), null);
  assert.equal(ctrl.getPendingCount(), 0);

  const pCancel = ctrl.confirm("キャンセルする？");
  const second = ctrl.getCurrent();
  assert.ok(second);
  assert.equal(second.message, "キャンセルする？");
  assert.equal(ctrl.resolveCurrent(false, second.id), true);
  assert.equal(await pCancel, false);
  assert.equal(ctrl.getCurrent(), null);
});

test("concurrent confirm requests queue sequentially in FIFO order", async () => {
  const ctrl = createConfirmController();
  const resolvedOrder = [];

  const p1 = ctrl.confirm({ message: "one\nline2", danger: true }).then((v) => {
    resolvedOrder.push(["one", v]);
    return v;
  });
  const p2 = ctrl.confirm({ message: "two" }).then((v) => {
    resolvedOrder.push(["two", v]);
    return v;
  });
  const p3 = ctrl.confirm({ message: "three" }).then((v) => {
    resolvedOrder.push(["three", v]);
    return v;
  });

  assert.equal(ctrl.getPendingCount(), 3);
  assert.equal(ctrl.getCurrent()?.message, "one\nline2");
  assert.equal(ctrl.getCurrent()?.danger, true);

  const id1 = ctrl.getCurrent().id;
  // Wrong/stale expectedId is ignored and does not disturb the queue.
  assert.equal(ctrl.resolveCurrent(false, id1 + 999), false);
  assert.equal(ctrl.getPendingCount(), 3);
  assert.equal(ctrl.getCurrent()?.id, id1);

  assert.equal(ctrl.resolveCurrent(true, id1), true);
  assert.equal(await p1, true);
  assert.equal(ctrl.getPendingCount(), 2);
  assert.equal(ctrl.getCurrent()?.message, "two");

  // Re-resolving id1 after it already shifted must not affect #2.
  assert.equal(ctrl.resolveCurrent(false, id1), false);
  assert.equal(ctrl.getCurrent()?.message, "two");

  assert.equal(ctrl.resolveCurrent(false), true);
  assert.equal(await p2, false);
  assert.equal(ctrl.getPendingCount(), 1);
  assert.equal(ctrl.getCurrent()?.message, "three");

  assert.equal(ctrl.resolveCurrent(true), true);
  assert.equal(await p3, true);
  assert.equal(ctrl.getCurrent(), null);
  assert.equal(ctrl.getPendingCount(), 0);
  assert.deepEqual(resolvedOrder, [
    ["one", true],
    ["two", false],
    ["three", true],
  ]);
});

test("cancelAll settles active and queued promises with false on cleanup/unmount", async () => {
  const ctrl = createConfirmController();
  let notifications = 0;
  const unsubscribe = ctrl.subscribe(() => {
    notifications += 1;
  });

  assert.equal(ctrl.resolveCurrent(false), false);
  assert.equal(ctrl.cancelAll(), 0);

  const p1 = ctrl.confirm({ message: "first", danger: true });
  const p2 = ctrl.confirm({ message: "second" });
  const p3 = ctrl.confirm({ message: "third" });
  assert.equal(ctrl.getPendingCount(), 3);

  const cancelledCount = ctrl.cancelAll();
  assert.equal(cancelledCount, 3);
  assert.equal(ctrl.getCurrent(), null);
  assert.equal(ctrl.getPendingCount(), 0);
  assert.deepEqual(await Promise.all([p1, p2, p3]), [false, false, false]);

  unsubscribe();
  const prevNotifications = notifications;
  const p4 = ctrl.confirm("after unsubscribe");
  assert.equal(notifications, prevNotifications);
  ctrl.cancelAll();
  assert.equal(await p4, false);
});

test("module-level confirm helper delegates to confirmController", async () => {
  try {
    const pending = confirm({
      title: "削除",
      message: "line1\nline2",
      confirmLabel: "削除する",
      cancelLabel: "キャンセル",
      danger: true,
    });
    const current = confirmController.getCurrent();
    assert.ok(current);
    assert.equal(current.message, "line1\nline2");
    confirmController.resolveCurrent(true, current.id);
    assert.equal(await pending, true);
  } finally {
    confirmController.cancelAll();
  }
});
