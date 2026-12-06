import { test } from "node:test";
import assert from "node:assert/strict";
import { copyTextToClipboard } from "../src/clipboard.ts";

test("copyTextToClipboard reports empty, unavailable, copied, and failed states", async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    assert.equal(await copyTextToClipboard(""), "empty");

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {},
    });
    assert.equal(await copyTextToClipboard("hello"), "unavailable");

    let written = "";
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (txt) => {
            written = txt;
          },
        },
      },
    });
    assert.equal(await copyTextToClipboard("https://example.com"), "copied");
    assert.equal(written, "https://example.com");

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          writeText: async () => {
            throw new Error("denied");
          },
        },
      },
    });
    assert.equal(await copyTextToClipboard("secret"), "failed");
  } finally {
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    } else {
      delete globalThis.navigator;
    }
  }
});
