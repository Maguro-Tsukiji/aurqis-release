import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildHostAvatarsSignature,
  resolveRemoteAvatars,
} from "../src/remote/avatars.ts";

test("resolveRemoteAvatars prefers remote host icons and falls back for custom instances", () => {
  const localAdapterIcons = {
    "claude-code": "data:image/png;base64,LOCAL_CLAUDE",
    codex: "data:image/png;base64,LOCAL_CODEX",
  };
  const remoteAvatars = {
    "claude-code": "data:image/png;base64,HOST_CUSTOM_CLAUDE",
    muse: "data:image/png;base64,HOST_MUSE",
    codex: "", // empty string must not hide valid local icon
  };
  const remoteAgents = [
    { id: "claude-code", adapterId: "claude-code" },
    { id: "claude-code-2", adapterId: "claude-code" },
    { id: "review-bot", adapterId: "codex" },
    { id: "codex-3" }, // older host omitting adapterId still matches longest prefix
  ];

  const resolved = resolveRemoteAvatars(localAdapterIcons, remoteAvatars, remoteAgents);
  assert.equal(resolved["claude-code"], "data:image/png;base64,HOST_CUSTOM_CLAUDE");
  assert.equal(resolved["claude-code-2"], "data:image/png;base64,HOST_CUSTOM_CLAUDE");
  assert.equal(resolved["review-bot"], "data:image/png;base64,LOCAL_CODEX");
  assert.equal(resolved["codex-3"], "data:image/png;base64,LOCAL_CODEX");
  assert.equal(resolved.muse, "data:image/png;base64,HOST_MUSE");
});

test("resolveRemoteAvatars works when client has no local adapter icons (packaged app / empty map)", () => {
  const resolved = resolveRemoteAvatars(
    {},
    {
      antigravity: "data:image/png;base64,REMOTE_ANTIGRAVITY",
      "custom-inst": "data:image/png;base64,REMOTE_CUSTOM_INST",
    },
    [
      { id: "antigravity-work", adapterId: "antigravity" },
      { id: "custom-inst", adapterId: "antigravity" },
    ],
  );
  assert.equal(resolved["antigravity-work"], "data:image/png;base64,REMOTE_ANTIGRAVITY");
  assert.equal(resolved["custom-inst"], "data:image/png;base64,REMOTE_CUSTOM_INST");
});

test("buildHostAvatarsSignature detects equal-length image swaps and client count changes", () => {
  const sigA = buildHostAvatarsSignature(
    { "claude-code": "data:image/png;base64,AAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
    { "claude-code": { scale: 1, x: 0, y: 0 } },
    0,
  );
  const sigB = buildHostAvatarsSignature(
    { "claude-code": "data:image/png;base64,BBBBBBBBBBBBBBBBBBBBBBBBBBBB" },
    { "claude-code": { scale: 1, x: 0, y: 0 } },
    0,
  );
  const sigOnline = buildHostAvatarsSignature(
    { "claude-code": "data:image/png;base64,AAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
    { "claude-code": { scale: 1, x: 0, y: 0 } },
    1,
  );

  assert.notEqual(sigA, sigB);
  assert.notEqual(sigA, sigOnline);
});
