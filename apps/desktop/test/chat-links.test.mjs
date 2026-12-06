import { test } from "node:test";
import assert from "node:assert/strict";
import { Marked, Renderer, Tokenizer } from "marked";
import {
  ALLOWED_CHAT_URI_REGEXP,
  classifyChatLink,
  createChatMarkedExtension,
  fixIpv6PercentEncodedHost,
  normalizeExternalHttpUrl,
  sanitizeMarkdownImageSyntax,
  splitTextWithHttpUrls,
  trimDetectedUrl,
} from "@aurqis2/ui/chat-links";

test("classifyChatLink distinguishes external, mailto, anchor, local paths, and unsupported schemes", () => {
  assert.deepEqual(classifyChatLink(""), { kind: "empty" });
  assert.deepEqual(classifyChatLink("   "), { kind: "empty" });
  assert.deepEqual(classifyChatLink("#section-1"), { kind: "anchor", hash: "#section-1" });

  assert.deepEqual(classifyChatLink("https://example.com/a?x=1&y=2"), {
    kind: "external",
    url: "https://example.com/a?x=1&y=2",
  });
  assert.deepEqual(classifyChatLink("//example.com/path"), {
    kind: "external",
    url: "https://example.com/path",
  });

  assert.deepEqual(classifyChatLink("mailto:test@example.com"), {
    kind: "mailto",
    url: "mailto:test@example.com",
  });
  assert.deepEqual(classifyChatLink("mailto:invalid"), {
    kind: "unsupported",
    raw: "mailto:invalid",
  });

  // Relative paths and absolute local paths must NEVER be classified as external
  assert.deepEqual(classifyChatLink("apps/desktop/src/main.tsx"), {
    kind: "local",
    path: "apps/desktop/src/main.tsx",
  });
  assert.deepEqual(classifyChatLink("./README.md#L10"), {
    kind: "local",
    path: "./README.md#L10",
  });
  assert.deepEqual(classifyChatLink("/Users/example/Projects/AURQIS2/README.md"), {
    kind: "local",
    path: "/Users/example/Projects/AURQIS2/README.md",
  });
  assert.deepEqual(classifyChatLink("src/main.tsx:42:10"), {
    kind: "local",
    path: "src/main.tsx:42:10",
  });
  assert.deepEqual(classifyChatLink("file:///Users/example/test.txt#L5"), {
    kind: "local",
    path: "file:///Users/example/test.txt#L5",
  });
  assert.deepEqual(classifyChatLink("C:\\repo\\src\\main.tsx"), {
    kind: "local",
    path: "C:\\repo\\src\\main.tsx",
  });

  assert.deepEqual(classifyChatLink("javascript:alert(1)"), {
    kind: "unsupported",
    raw: "javascript:alert(1)",
  });
  assert.deepEqual(classifyChatLink("ftp://example.com/file"), {
    kind: "unsupported",
    raw: "ftp://example.com/file",
  });
});

test("normalizeExternalHttpUrl safely encodes Rust-rejected query/fragment chars and restores IPv6", () => {
  assert.equal(
    normalizeExternalHttpUrl("https://example.com/?a=1|2^3&q=a`b#x|y"),
    "https://example.com/?a=1%7C2%5E3&q=a%60b#x%7Cy",
  );
  assert.equal(
    normalizeExternalHttpUrl("http://%5B::1%5D:8080/test"),
    "http://[::1]:8080/test",
  );
  assert.equal(
    fixIpv6PercentEncodedHost("http://%5B2001:db8::1%5D:3000/ok"),
    "http://[2001:db8::1]:3000/ok",
  );
  assert.equal(normalizeExternalHttpUrl("HTTPS://EXAMPLE.COM/A"), "https://example.com/A");
  assert.equal(normalizeExternalHttpUrl("javascript:alert(1)"), null);
  assert.equal(normalizeExternalHttpUrl("https://bad|host.com/"), null);
});

test("trimDetectedUrl and splitTextWithHttpUrls handle Japanese punctuation, brackets, and newlines", () => {
  assert.equal(trimDetectedUrl("https://example.com/foo）と本文"), "https://example.com/foo");
  assert.equal(trimDetectedUrl("https://example.com/foo。"), "https://example.com/foo");
  assert.equal(
    trimDetectedUrl("https://en.wikipedia.org/wiki/Foo_(bar)"),
    "https://en.wikipedia.org/wiki/Foo_(bar)",
  );
  assert.equal(
    trimDetectedUrl("https://ja.wikipedia.org/wiki/日本語"),
    "https://ja.wikipedia.org/wiki/日本語",
  );

  const segments = splitTextWithHttpUrls(
    "参照：（https://example.com/a?x=1|2）\n次行：https://ja.wikipedia.org/wiki/日本語。",
  );
  assert.deepEqual(segments, [
    { type: "text", value: "参照：（" },
    { type: "link", value: "https://example.com/a?x=1|2", url: "https://example.com/a?x=1%7C2" },
    { type: "text", value: "）\n次行：" },
    {
      type: "link",
      value: "https://ja.wikipedia.org/wiki/日本語",
      url: "https://ja.wikipedia.org/wiki/%E6%97%A5%E6%9C%AC%E8%AA%9E",
    },
    { type: "text", value: "。" },
  ]);
});

test("createChatMarkedExtension trims Japanese delimiters, restores IPv6, and supports bold links", () => {
  const desktopMarked = new Marked();
  desktopMarked.use(
    createChatMarkedExtension(Tokenizer.prototype.url, Renderer.prototype.link),
  );

  const jpOut = desktopMarked.parse("（https://example.com/a）と続き", { async: false });
  assert.match(jpOut, /（<a href="https:\/\/example\.com\/a">https:\/\/example\.com\/a<\/a>）と続き/);

  const ipv6Out = desktopMarked.parse("[ipv6](http://[::1]:8080/test)", { async: false });
  assert.match(ipv6Out, /<a href="http:\/\/\[::1\]:8080\/test">ipv6<\/a>/);

  const boldOut = desktopMarked.parse("[**bold**](https://example.com/x)", { async: false });
  assert.match(boldOut, /<a href="https:\/\/example\.com\/x"><strong>bold<\/strong><\/a>/);

  const mobileMarked = new Marked();
  mobileMarked.use(
    createChatMarkedExtension(Tokenizer.prototype.url, Renderer.prototype.link, {
      externalTargetBlank: true,
    }),
  );
  const mobileExt = mobileMarked.parse("[ext](https://example.com)", { async: false });
  assert.match(
    mobileExt,
    /<a target="_blank" rel="noopener noreferrer" href="https:\/\/example\.com">ext<\/a>/,
  );
  const mobileRel = mobileMarked.parse("[rel](./src/main.tsx)", { async: false });
  assert.doesNotMatch(mobileRel, /target="_blank"/);
});

test("ALLOWED_CHAT_URI_REGEXP permits file:// and http(s) while rejecting script/data URIs", () => {
  assert.equal(ALLOWED_CHAT_URI_REGEXP.test("https://example.com"), true);
  assert.equal(ALLOWED_CHAT_URI_REGEXP.test("http://localhost:3000"), true);
  assert.equal(ALLOWED_CHAT_URI_REGEXP.test("mailto:test@example.com"), true);
  assert.equal(ALLOWED_CHAT_URI_REGEXP.test("file:///Users/example/README.md"), true);
  assert.equal(ALLOWED_CHAT_URI_REGEXP.test("./src/main.tsx"), true);
  assert.equal(ALLOWED_CHAT_URI_REGEXP.test("#heading"), true);
  assert.equal(ALLOWED_CHAT_URI_REGEXP.test("javascript:alert(1)"), false);
  assert.equal(ALLOWED_CHAT_URI_REGEXP.test("data:text/html,hi"), false);
  assert.equal(ALLOWED_CHAT_URI_REGEXP.test("vbscript:msgbox(1)"), false);
});

test("sanitizeMarkdownImageSyntax preserves remote/data images and degrades local paths", () => {
  assert.equal(
    sanitizeMarkdownImageSyntax("![ok](https://example.com/a.png)"),
    "![ok](https://example.com/a.png)",
  );
  assert.equal(
    sanitizeMarkdownImageSyntax("![shot](C:/Users/me/a.png)"),
    "🖼 shot",
  );
});
