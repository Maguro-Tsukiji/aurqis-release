import assert from "node:assert/strict";
import { test } from "node:test";
import { ACP_PRESETS, agentIdFor, splitArgs } from "../src/acp-agents.ts";

test("preset ids are unique and accepted by the host", () => {
  assert.equal(new Set(ACP_PRESETS.map((p) => p.id)).size, ACP_PRESETS.length);
  for (const p of ACP_PRESETS) assert.match(p.id, /^[a-z0-9][a-z0-9_-]{0,39}$/);
});

test("typed arguments split on spaces and respect quotes", () => {
  assert.deepEqual(splitArgs("  agent  stdio "), ["agent", "stdio"]);
  assert.deepEqual(splitArgs(`--dir "C:/My Files/x" --name='a b'`), ["--dir", "C:/My Files/x", "--name=a b"]);
  assert.deepEqual(splitArgs(""), []);
});

test("ids come from the name and avoid the ones in use", () => {
  assert.equal(agentIdFor("My Agent!", []), "my-agent");
  assert.equal(agentIdFor("My Agent", ["my-agent", "my-agent-2"]), "my-agent-3");
  assert.equal(agentIdFor("自作エージェント", []), "agent");
});
