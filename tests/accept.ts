import assert from "node:assert/strict";
import { execFileSync,spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { temp,store,identity } from "./support.js";
import { readFile } from "node:fs/promises";

const cli=fileURLToPath(new URL("../src/cli.js",import.meta.url));
const run=(...args:string[])=>JSON.parse(execFileSync(process.execPath,[cli,...args],{encoding:"utf8"}));
const reg=["--registry","samples/registry.json"];

await temp(async folder=>{
  assert.ok(run("--help").commands.includes("deliver"));
  const subtitle=join(folder,"input.vtt");
  const placed=run("author","--script","samples/script.json","--output",subtitle);
  const track=await store(folder,"track.json",JSON.stringify(placed.asset));
  const assets=["--file",subtitle,"--track",track];
  const compared=run("compare",...assets,"--widths","1,7,231");
  assert.equal(compared.same,true);
  const result=run("inspect",...assets,"--chunk","1");
  assert.equal(result.count,3);
  const view=run("preview",...assets,...reg,"--show","First","--from","106400","--to","108200");
  assert.equal(view.unshown[0].end,108000);
  assert.equal(view.display.length,2);
  const evidence=run("evidence",...assets,"--cue","Opening");
  assert.match(evidence.text,/ខ្មែរ|ភ្លៀង/);
  const quality=run("quality",...assets,...reg,"--show","Second");
  assert.equal(quality.ready,false);
  const exportFile=join(folder,"delivered");
  assert.equal(run("deliver",...assets,...reg,"--show","First","--output",exportFile).proof.count,4);
  assert.equal(run("verify",...assets,...reg,"--show","First","--delivery",exportFile).verified,true);
  const release=join(folder,"release");
  const request=["--request","samples/release.json"];
  assert.equal(run("release",...assets,...reg,...request,"--output",release).published.length,1);
  assert.equal(run("release-check",...assets,...reg,...request,"--receipt",release).verified,true);
  const original=await readFile(subtitle);
  const broken=Buffer.concat([original,Buffer.from("NoTail\n")]);
  const corruptFile=await store(folder,"broken.vtt",broken);
  const corruptTrack=await store(folder,"broken.json",JSON.stringify(identity(broken,placed.asset)));
  const options=["--file",corruptFile,"--track",corruptTrack];
  const check=run("inspect",...options,"--partial","yes","--chunk","1");
  assert.equal(check.fault.code,"truncated_cue");
  assert.equal(check.count,3);
  const denied=spawnSync(process.execPath,[cli,"deliver",...options,...reg,"--show","First"],{encoding:"utf8"});
  assert.equal(denied.status,2);
  assert.equal(JSON.parse(denied.stderr).code,"truncated_cue");

  // 临时插播预告：提前报备重排、公告标识、未收尾忽略、单路输出无重叠
  const sheetOut=join(folder,"sheet");
  const sheet=run("insert","--file",subtitle,"--track",track,...reg,"--show","First",
    "--requests","samples/insert.json","--output",sheetOut);
  assert.deepEqual(sheet.applied,["trailer-one"]);
  assert.deepEqual(sheet.ignored.map((row:{reason:string})=>row.reason),["unclosed"]);
  const moved=sheet.timeline.find((row:{cue:string;status:string})=>
    row.cue==="Lantern"&&row.status==="deferred");
  assert.ok(moved&&moved.start===11000);
  assert.ok(sheet.timeline.some((row:{kind:string})=>row.kind==="announcement"));
  assert.equal(JSON.parse(await readFile(sheetOut+".json","utf8")).seal,sheet.seal);
  assert.match(await readFile(sheetOut+".vtt","utf8"),/【公告】/);
  // 提前报备与现场已开始两种安排对比，保留现场才无法兑现的承诺原因
  const diff=run("insert-diff","--file",subtitle,"--track",track,...reg,"--show","First",
    "--planned","samples/insert-planned.json","--live","samples/insert-live.json");
  assert.equal(diff.lost[0].cue,"Lantern");
  assert.equal(diff.lost[0].reason,"interrupted_on_air");
  console.log("跨块字幕、场次停显、原件回查、正式放映包、坏尾拒绝与临时插播重排均通过");
});
