import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildComposerSubmission,
  extractPastedFileCandidates,
  fileBadgeOf,
} from "../src/composer-attachments.ts";

test("fileBadgeOf classifies markdown, code, data, folder, and unknown extensions", () => {
  assert.deepEqual(fileBadgeOf("context-menu-proposal-2026-11-28.md"), { code: "MD", tone: "md" });
  assert.deepEqual(fileBadgeOf("main.tsx"), { code: "TSX", tone: "code" });
  assert.deepEqual(fileBadgeOf("Cargo.toml"), { code: "TOML", tone: "data" });
  assert.deepEqual(fileBadgeOf("notes", true), { code: "DIR", tone: "dir" });
  assert.deepEqual(fileBadgeOf("Makefile"), { code: "FILE", tone: "file" });
});

test("extractPastedFileCandidates detects file URIs, local paths, and markdown file links while ignoring prose and web URLs", () => {
  assert.deepEqual(
    extractPastedFileCandidates("/Users/example/Projects/AURQIS2/docs/notes.md"),
    ["/Users/example/Projects/AURQIS2/docs/notes.md"],
  );
  assert.deepEqual(
    extractPastedFileCandidates("[context-menu-proposal.md](file:///Users/example/context-menu-proposal.md)"),
    ["file:///Users/example/context-menu-proposal.md"],
  );
  assert.deepEqual(
    extractPastedFileCandidates("ignored name", "file:///tmp/a.png\n# comment\nfile:///tmp/b.md"),
    ["file:///tmp/a.png", "file:///tmp/b.md"],
  );
  assert.deepEqual(
    extractPastedFileCandidates("~/Desktop/screen.png"),
    ["~/Desktop/screen.png"],
  );
  assert.deepEqual(
    extractPastedFileCandidates("apps/desktop/src/main.tsx:120"),
    ["apps/desktop/src/main.tsx:120"],
  );

  // Regular prose, URLs, commands, and numbers should stay null
  assert.equal(extractPastedFileCandidates("https://example.com/docs/readme.md"), null);
  assert.equal(extractPastedFileCandidates("/model"), null);
  assert.equal(extractPastedFileCandidates("src/main.tsx を修正してください"), null);
  assert.equal(extractPastedFileCandidates("1.2.3"), null);
  assert.equal(extractPastedFileCandidates("[link](https://github.com/org/repo)"), null);
});

test("buildComposerSubmission separates display text from agent attachment block", () => {
  const attachments = [
    {
      key: "file:/tmp/spec.md",
      kind: "file",
      name: "spec.md",
      path: "/tmp/spec.md",
      ext: "md",
      isDir: false,
    },
    {
      key: "img:att-1",
      kind: "image",
      id: "att-1",
      name: "shot.png",
      mime: "image/png",
      path: "/data/attachments/att-1.png",
      dataUrl: "data:image/png;base64,AAA",
    },
  ];

  const withPrompt = buildComposerSubmission("Neonの案だけど", attachments);
  assert.equal(withPrompt.displayText, "Neonの案だけど");
  assert.match(withPrompt.agentText, /^Neonの案だけど\n\n【添付ファイル】/);
  assert.match(withPrompt.agentText, /\/tmp\/spec\.md/);
  assert.match(withPrompt.agentText, /\/data\/attachments\/att-1\.png/);
  assert.equal(withPrompt.imageAttachments.length, 1);
  assert.equal(withPrompt.fileAttachments.length, 1);

  const onlyAttachments = buildComposerSubmission("   ", attachments);
  assert.equal(onlyAttachments.displayText, "");
  assert.match(onlyAttachments.agentText, /^【添付ファイル】/);
});
