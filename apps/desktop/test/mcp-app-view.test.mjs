import assert from "node:assert/strict";
import {test} from "node:test";
import {appDocumentUrl, appHostReceiver, readAppResource} from "../src/mcp-app-view.ts";

test("MCP tabs handle UTF-8 resources and scope network requests to declared HTTPS origins", () => {
  const html="<h1>こんにちは</h1>";
  const resource={uri:"ui://example/app",mimeType:"text/html;profile=mcp-app",blob:Buffer.from(html).toString("base64"),
    _meta:{ui:{csp:{resourceDomains:["https://cdn.example","https://cdn.example","data:"],connectDomains:["http://localhost","https://api.example; *"]}}}};
  const view=readAppResource({resource,toolInput:{query:"検索"},toolResult:{content:[]}});
  assert.equal(view.html,html);
  assert.deepEqual(view.resourceOrigins,["https://cdn.example"]);
  assert.deepEqual(view.connectOrigins,[]);
  const url=appDocumentUrl(view, "11111111222243338444555555555555");
  assert.ok(url.startsWith("data:text/html;"));
  assert.match(decodeURIComponent(url),/connect-src 'none'/);
  assert.ok(decodeURIComponent(url).endsWith(html));
  assert.throws(()=>readAppResource({resource:{...resource,uri:"file:///test"}}));
  assert.throws(()=>readAppResource({resource:{...resource,mimeType:"text/plain"}}));
  assert.throws(()=>readAppResource({resource:{...resource,text:"あ".repeat(200000)}}));
});

test("MCP resource MIME parses parameter order/quoting and rejects a damaged profile", () => {
  const read = mimeType => readAppResource({resource:{uri:"ui://app/test",mimeType,text:"<h1>App</h1>"}});
  for (const type of ['TEXT/HTML; charset=UTF-8; PROFILE="mcp-app"', 'text/html;profile=mcp-app;charset=utf-8', 'text/html;note="a;b";profile=mcp-app']) {
    assert.equal(read(type).uri,"ui://app/test");
  }
  for (const type of ['text/html;profile="mcp-app','text/html;profile=mcp-app"','text/html;profile=other;profile=mcp-app','text/html']) {
    assert.throws(()=>read(type));
  }
});

test("app initialization uses the UI locale and delivers a result once across repeated notifications", () => {
  const sent = [];
  const handle = appHostReceiver({toolInput:{x:1},toolResult:{content:[{type:"text",text:"Test"}]}},()=> "en",msg=>sent.push(msg));
  const ready = {jsonrpc:"2.0",method:"ui/notifications/initialized"};
  const init = {jsonrpc:"2.0",id:1,method:"ui/initialize"};
  handle(ready); assert.equal(sent.length,0);
  handle(init); assert.equal(sent[0].result.hostContext.locale,"en");
  handle(ready); handle(ready); handle(init); handle(ready);
  assert.deepEqual(sent.filter(row=>row.method).map(row=>row.method),["ui/notifications/tool-input","ui/notifications/tool-result"]);
});
