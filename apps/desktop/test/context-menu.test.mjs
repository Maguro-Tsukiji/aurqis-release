import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clampMenuPosition,
  createContextMenuController,
  isEditableTextTarget,
  normalizeContextMenuItems,
} from "../src/context-menu.ts";

test("normalizeContextMenuItems strips leading, trailing, and duplicate separators", () => {
  const noop = () => undefined;
  const normalized = normalizeContextMenuItems([
    { type: "separator" },
    { id: "a", label: "A", onSelect: noop },
    { type: "separator" },
    { type: "separator" },
    { id: "b", label: "B", onSelect: noop },
    { type: "separator" },
  ]);
  assert.deepEqual(
    normalized.map((item) => (item.type === "separator" ? "sep" : item.id)),
    ["a", "sep", "b"],
  );

  assert.deepEqual(normalizeContextMenuItems([{ type: "separator" }, { type: "separator" }]), []);
  assert.deepEqual(normalizeContextMenuItems([]), []);
});

test("clampMenuPosition keeps context menu inside viewport and flips on overflow", () => {
  // Normal fit inside viewport
  assert.deepEqual(clampMenuPosition(100, 120, 200, 150, 1280, 800), { left: 100, top: 120 });

  // Overflow on right and bottom edges flips left/above cursor
  assert.deepEqual(clampMenuPosition(1200, 760, 200, 150, 1280, 800), { left: 1000, top: 610 });

  // Negative/edge coordinates clamp to margin
  assert.deepEqual(clampMenuPosition(2, 3, 200, 150, 1280, 800), { left: 8, top: 8 });
});

test("isEditableTextTarget identifies text inputs/textareas and excludes non-text inputs and xterm helper", () => {
  assert.equal(isEditableTextTarget({ tagName: "TEXTAREA" }), true);
  assert.equal(isEditableTextTarget({ tagName: "textarea" }), true);
  assert.equal(isEditableTextTarget({ tagName: "INPUT", type: "text" }), true);
  assert.equal(isEditableTextTarget({ tagName: "INPUT", type: "search" }), true);
  assert.equal(isEditableTextTarget({ tagName: "INPUT", type: "checkbox" }), false);
  assert.equal(isEditableTextTarget({ tagName: "INPUT", type: "range" }), false);
  assert.equal(isEditableTextTarget({ tagName: "INPUT", type: "color" }), false);
  assert.equal(
    isEditableTextTarget({
      tagName: "TEXTAREA",
      classList: { contains: (cls) => cls === "xterm-helper-textarea" },
    }),
    false,
  );
  assert.equal(isEditableTextTarget({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(isEditableTextTarget({ tagName: "A" }), false);
  assert.equal(isEditableTextTarget(null), false);
});

test("createContextMenuController manages open, close by expectedId, and empty-item close", () => {
  const ctrl = createContextMenuController();
  let ticks = 0;
  const unsub = ctrl.subscribe(() => {
    ticks += 1;
  });

  assert.equal(ctrl.getCurrent(), null);
  assert.equal(ctrl.open(10, 20, [{ type: "separator" }]), null);
  assert.equal(ctrl.getCurrent(), null);

  const id1 = ctrl.open(50, 60, [
    { type: "separator" },
    { id: "copy", label: "Copy", onSelect: () => undefined },
  ]);
  assert.ok(id1 !== null);
  assert.equal(ctrl.getCurrent()?.items.length, 1);

  // Stale close id is ignored.
  ctrl.close(id1 + 10);
  assert.equal(ctrl.getCurrent()?.id, id1);

  const id2 = ctrl.open(70, 80, [{ id: "open", label: "Open", onSelect: () => undefined }]);
  assert.ok(id2 !== null && id2 !== id1);
  assert.equal(ctrl.getCurrent()?.id, id2);

  // Closing with previous id does not dismiss newer menu.
  ctrl.close(id1);
  assert.equal(ctrl.getCurrent()?.id, id2);

  ctrl.close(id2);
  assert.equal(ctrl.getCurrent(), null);
  assert.ok(ticks >= 3);
  unsub();
});
