import assert from "node:assert/strict";
import { test } from "node:test";
import { artifactBlocks, artifactComment, resolveProjectLink } from "../src/artifact-document.ts";
import { conversationOverview } from "../src/conversation-overview.ts";

test("Markdown review anchors survive CRLF, reference definitions and repeated paragraphs", () => {
  const source = "[ref]: example.md\r\n\r\n# Plan\r\n\r\nRead [more][ref].\r\nNext.\r\n\r\nRead [more][ref].\r\n";
  const blocks = artifactBlocks(source);
  assert.deepEqual(blocks.map(b => [b.type,b.first,b.last]), [["heading",3,3],["paragraph",5,6],["paragraph",8,8]]);
  assert.match(blocks[1].html,/href="example.md"/);
  assert.equal(artifactComment("docs/plan.md",blocks[1],"  revise "), "docs/plan.md #L5-6\n> Read [more][ref].\n> Next.\nrevise");
  assert.equal(resolveProjectLink("docs/plan.md","../my%20picture.png#details"),"my picture.png");
  for (const link of ["../../outside","%2froot","file:///tmp/a","../.git/config","%5cfoo","https://example.test"]) {
    assert.equal(resolveProjectLink("docs/plan.md",link),null);
  }
  assert.match(artifactBlocks("![demo](img.png)")[0].html,/data-project-image="img.png"/);
});

test("overview uses only this chat and maps merged worktree files to their repository", () => {
  const messages = [
    {chatId:"unrelated",kind:"user",text:"https://unrelated.test"},
    {chatId:"selected",id:"1",kind:"user",text:"See [plan](https://example.test/review)."},
    {chatId:"selected",id:"2",kind:"activity",sessionId:"sid",changedFiles:["C:\\Tmp\\Work\\docs\\plan.md","../bad"]},
    {chatId:"selected",id:"3",kind:"changes",changes:{sessionId:"sid",worktreePath:"C:\\Tmp\\Work",decision:"merged",files:["docs/plan.md"],
      fileChanges:[{path:"docs/plan.md",added:7,deleted:2,removed:false}]}},
    {chatId:"selected",id:"4",kind:"activity",sessionId:"direct",changedFiles:["src/edit.ts"]},
  ];
  const result = conversationOverview("selected","C:\\Project",messages,{direct:{hasWorktree:false}});
  assert.deepEqual(result.urls, ["https://example.test/review"]);
  assert.deepEqual(result.files.map(f => [f.root,f.path,f.added,f.deleted,f.liveRevision]), [
    ["C:\\Project","docs/plan.md",7,2,undefined], ["C:\\Project","src/edit.ts",null,null,"4"]]);
  const older = conversationOverview("selected","/project",[{chatId:"selected",kind:"activity",sessionId:"s",changedFiles:["docs/a.md"]}],
    {s:{path:"/worktrees/one",fileChanges:[{path:"unrelated",added:4,deleted:1},{path:"docs/a.md",added:3,deleted:0}]}});
  assert.deepEqual(older.files.map(f => [f.root,f.path,f.added]),[["/worktrees/one","docs/a.md",3]]);
});
