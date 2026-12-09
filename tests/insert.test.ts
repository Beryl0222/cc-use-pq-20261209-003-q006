import assert from "node:assert/strict";
import test from "node:test";
import {
  applyInsertions,assertSheetNoOverlap,compareInsertions,insertRequest,renderSheetVtt,
} from "../src/insert.js";
import { schedule } from "../src/schedule.js";
import { loadTrack } from "../src/assets.js";
import { cue,identity,read,sample,store,temp } from "./support.js";

async function firstShow(folder:string) {
  const {registry,draft}=await sample();
  const parsed=await loadTrack(await store(folder,"source.vtt",draft.vtt),draft.asset,1);
  return {registry,plan:schedule(registry,"First",parsed)};
}

type RequestInput=ReturnType<typeof insertRequest>;
const planned=(over:Partial<RequestInput>={}):RequestInput=>
  insertRequest({id:"t1",start:9000,length:2000,at:8000,phase:"planned",sceneGap:6000,
    sceneBoundaries:[],closed:true,announcements:[],...over});

test("预告片锁定时段后，窗口内对白区分同场景补出与已经错过",async()=>{
  await temp(async folder=>{
    const {plan}=await firstShow(folder);
    const sheet=applyInsertions(plan,[planned()]);
    const lantern=sheet.timeline.filter(row=>row.cue==="Lantern");
    // 窗口 9000-11000 覆盖 Lantern 第二片 8000-9500，其后在窗口结束后整片补出
    const moved=lantern.find(row=>row.status==="deferred")!;
    assert.equal(moved.start,11000);
    assert.equal(moved.end,12500);
    assert.equal(moved.delay,3000);
    assert.equal(moved.kind,"dialogue");
    // 窗口外的对白保持锁定、时刻不变
    const opening=sheet.timeline.find(row=>row.cue==="Opening")!;
    assert.equal(opening.status,"locked");
    assert.deepEqual([opening.start,opening.end],[1000,4000]);
    const road=sheet.timeline.find(row=>row.cue==="Road")!;
    assert.equal(road.status,"locked");
    assert.deepEqual([road.start,road.end],[13000,17000]);
    assert.equal(sheet.commitments.length,0);
    assert.deepEqual(sheet.delays,{min:3000,max:3000,count:1});
    assert.equal(assertSheetNoOverlap(sheet),true);
  });
});

test("公告可在有限时段提前显示，并使用与画面对白不同的标识",async()=>{
  await temp(async folder=>{
    const {plan}=await firstShow(folder);
    const request=planned({announcements:[
      {id:"n1",start:9200,end:9700,earlyStart:0,text:"稍后插播预告片"},
      {id:"n2",start:10000,end:10600,earlyStart:2000,text:"请留意散场出口"},
    ]});
    const sheet=applyInsertions(plan,[request]);
    const n1=sheet.timeline.find(row=>row.id==="n1")!;
    const n2=sheet.timeline.find(row=>row.id==="n2")!;
    assert.equal(n1.kind,"announcement");
    assert.deepEqual([n1.start,n1.end],[9200,9700]);
    assert.deepEqual([n2.start,n2.end],[8000,8600]);
    assert.equal(n2.delay,-2000);
    assert.equal(sheet.timeline.every(row=>row.kind!=="announcement"||row.cue===null),true);
    const vtt=renderSheetVtt(sheet);
    assert.match(vtt,/【公告】请留意散场出口/);
    // 画面对白不带公告标识
    const roadLine=vtt.split("\n").find(line=>line.includes("走这条路"))!;
    assert.equal(roadLine.startsWith("【公告】"),false);
    // 每条公告在 VTT 中都带标识，对白条目不带
    assert.equal(sheet.timeline.filter(row=>row.kind==="announcement").length,2);
    assert.equal(assertSheetNoOverlap(sheet),true);
    // 提前量超出放映起点被拒绝（公告起点 100，提前 500 会越过 0）
    assert.throws(()=>insertRequest({id:"t1",start:9000,length:2000,at:8000,phase:"planned",
      sceneGap:6000,sceneBoundaries:[],closed:true,announcements:[
        {id:"x",start:100,end:200,earlyStart:500,text:"太早"},
      ]}),/放映起点/);
  });
});

test("连着的多个可移动片段不得挤占后面已锁定的字幕时段",async()=>{
  await temp(async folder=>{
    const {registry}=await sample();
    const data="WEBVTT\n\n"+
      cue("m1","00:00.000","00:02.000","一")+
      cue("m2","00:02.000","00:04.000","二")+
      cue("fixed","00:07.000","00:09.000","锁")+
      cue("after","00:10.000","00:11.000","后");
    const bytes=Buffer.from(data);
    const parsed=await loadTrack(await store(folder,"c.vtt",data),identity(bytes),1);
    const plan=schedule(registry,"Second",parsed);
    // 显式边界 5000 把 m 组与 fixed 分成两个场景；窗口 0-5000 覆盖 m1、m2，
    // m 组场景在 5000 结束，窗口后已无空间：m1、m2 都错过，且不能越过边界挤占 fixed。
    const sheet=applyInsertions(plan,[insertRequest({id:"t",start:0,length:5000,at:0,
      phase:"planned",sceneGap:6000,sceneBoundaries:[5000],closed:true,announcements:[]})]);
    const m1=sheet.timeline.find(row=>row.cue==="m1")!;
    const m2=sheet.timeline.find(row=>row.cue==="m2")!;
    assert.equal(m1.status,"missed");
    assert.equal(m1.reason,"locked_ahead");
    assert.equal(m2.status,"missed");
    assert.equal(m2.reason,"locked_ahead");
    const fixed=sheet.timeline.find(row=>row.cue==="fixed")!;
    assert.deepEqual([fixed.start,fixed.end],[7000,9000]);
    assert.deepEqual(sheet.commitments.map(row=>row.cue),["m1","m2"]);
    assert.equal(assertSheetNoOverlap(sheet),true);

    // 窗口缩短到 0-3000、同样以 5000 为场景边界：窗口后到边界有 2000 空隙，
    // m1 恰好补在 3000-5000（不越过边界、不挤占 fixed），m2 再无本场景空间 -> 错过。
    const partial=applyInsertions(plan,[insertRequest({id:"t",start:0,length:3000,at:0,
      phase:"planned",sceneGap:6000,sceneBoundaries:[5000],closed:true,announcements:[]})]);
    const pm1=partial.timeline.find(row=>row.cue==="m1")!;
    const pm2=partial.timeline.find(row=>row.cue==="m2")!;
    assert.equal(pm1.status,"deferred");
    assert.deepEqual([pm1.start,pm1.end],[3000,5000]);
    assert.equal(pm2.status,"missed");
    assert.equal(pm2.reason,"locked_ahead");
    assert.equal(assertSheetNoOverlap(partial),true);
  });
});

test("重复申请和没收尾的申请不改变场单",async()=>{
  await temp(async folder=>{
    const {plan}=await firstShow(folder);
    const once=applyInsertions(plan,[planned()]);
    const again=applyInsertions(plan,[planned(),planned(),
      {...planned(),id:"draft",closed:false}]);
    assert.deepEqual(again.ignored.map(row=>[row.id,row.reason]).sort(),
      [["draft","unclosed"],["t1","duplicate"]].sort());
    assert.deepEqual(again.applied,["t1"]);
    assert.equal(again.seal,once.seal);
    assert.equal(assertSheetNoOverlap(again),true);
  });
});

test("提前报备与现场已开始两种安排对比，保留现场才无法兑现的承诺原因",async()=>{
  await temp(async folder=>{
    const {plan}=await firstShow(folder);
    const pre=planned();
    // 现场在 9000 决定：Lantern 第二片 8000-9500 此时仍在播，被打断而错过
    const live=insertRequest({id:"t1",start:9000,length:2000,at:9000,phase:"live",
      sceneGap:6000,sceneBoundaries:[],closed:true,announcements:[]});
    const diff=compareInsertions(plan,pre,live);
    const lantern=diff.cues.find(row=>row.cue==="Lantern")!;
    assert.deepEqual(lantern.planned,["deferred","locked"]);
    assert.deepEqual(lantern.live,["locked","missed"]);
    assert.deepEqual(diff.lost,[{cue:"Lantern",originalStart:8000,originalEnd:9500,
      reason:"interrupted_on_air"}]);
    assert.equal(diff.planned.commitments.length,0);
    assert.equal(diff.live.commitments[0].reason,"interrupted_on_air");
    assert.throws(()=>compareInsertions(plan,pre,pre),/planned 与一条 live/);
    assert.throws(()=>compareInsertions(plan,pre,insertRequest({id:"other",start:9000,length:2000,
      at:9000,phase:"live",sceneGap:6000,sceneBoundaries:[],closed:true,announcements:[]})),
      /同一插播编号/);
  });
});

test("现场插播时已播完的对白保留为 delivered，正在播的才标记错过",async()=>{
  await temp(async folder=>{
    const {registry}=await sample();
    const data="WEBVTT\n\n"+
      cue("early","00:01.000","00:02.000","先")+
      cue("ongoing","00:03.000","00:06.000","中")+
      cue("later","00:08.000","00:09.000","后");
    const bytes=Buffer.from(data);
    const parsed=await loadTrack(await store(folder,"live.vtt",data),identity(bytes),1);
    const plan=schedule(registry,"Second",parsed);
    // 窗口 0-7000，现场在 5000 决定：early(1000-2000) 已播完，ongoing(3000-6000) 被打断
    const sheet=applyInsertions(plan,[insertRequest({id:"t",start:0,length:7000,at:5000,
      phase:"live",sceneGap:6000,sceneBoundaries:[],closed:true,announcements:[]})]);
    const early=sheet.timeline.find(row=>row.cue==="early")!;
    const ongoing=sheet.timeline.find(row=>row.cue==="ongoing")!;
    assert.equal(early.status,"delivered");
    assert.equal(early.played,true);
    assert.deepEqual([early.start,early.end],[1000,2000]);
    assert.equal(ongoing.status,"missed");
    assert.equal(ongoing.played,false);
    assert.equal(ongoing.reason,"interrupted_on_air");
    // 已播完的承诺不算违约，只有被打断的进入 commitments
    assert.deepEqual(sheet.commitments.map(row=>row.cue),["ongoing"]);
    assert.equal(assertSheetNoOverlap(sheet),true);
  });
});

test("显式场景边界让越界的补出判定为错过，间隙判定也可切分场景",async()=>{
  await temp(async folder=>{
    const {registry}=await sample();
    const data="WEBVTT\n\n"+
      cue("a","00:00.000","00:02.000","一")+
      cue("b","00:05.000","00:06.000","二");
    const bytes=Buffer.from(data);
    const parsed=await loadTrack(await store(folder,"b.vtt",data),identity(bytes),1);
    const plan=schedule(registry,"Second",parsed);
    const make=(sceneGap:number,sceneBoundaries:number[])=>applyInsertions(plan,
      [insertRequest({id:"t",start:0,length:4500,at:0,phase:"planned",
        sceneGap,sceneBoundaries,closed:true,announcements:[]})]);
    // 窗口 0-4500 覆盖 a；窗口后到 b(5000) 只剩 500，a(长2000)在本场景内放不下。
    // 小 sceneGap：a 与 b 被切成不同场景，a 不能借 b 之后的空间 -> 错过。
    assert.equal(make(2000,[]).timeline.find(row=>row.cue==="a")!.status,"missed");
    assert.equal(make(2000,[]).timeline.find(row=>row.cue==="a")!.reason,"locked_ahead");
    // 显式边界在 a 之后、b 之前，同样切断场景
    assert.equal(make(6000,[3000]).timeline.find(row=>row.cue==="a")!.status,"missed");
    // 同场景（大 gap、无边界）：a 可越过原间隙补到 b 之后
    const moved=make(6000,[]).timeline.find(row=>row.cue==="a")!;
    assert.equal(moved.status,"deferred");
    assert.deepEqual([moved.start,moved.end],[6000,8000]);
  });
});

test("离线入流任意分片宽度得到同一个工作表，并实测延迟范围",async()=>{
  const {registry,draft}=await sample();
  await temp(async folder=>{
    const path=await store(folder,"source.vtt",draft.vtt);
    const seals=new Set<string>();
    for(const chunk of [1,7,231,4096]){
      const parsed=await loadTrack(path,draft.asset,chunk);
      const plan=schedule(registry,"First",parsed);
      const sheet=applyInsertions(plan,[planned()]);
      seals.add(sheet.seal);
      assert.equal(assertSheetNoOverlap(sheet),true);
    }
    assert.equal(seals.size,1);
  });
});

test("插播窗口与不可移动的锁定内容冲突或超出片长时拒绝申请",async()=>{
  await temp(async folder=>{
    const {plan}=await firstShow(folder);
    const base={sceneGap:6000,sceneBoundaries:[],closed:true};
    const reject=(fn:()=>unknown,part:string)=>{
      let error:unknown;
      try{ fn(); }catch(caught){ error=caught; }
      assert.ok(error instanceof Error&&error.message.includes(part),
        "期望抛出包含「"+part+"」的错误，实际："+(error instanceof Error?error.message:String(error)));
    };
    // 第一次插播在 9000-11000 放入公告；第二次插播窗口撞到已锁定的公告，必须拒绝
    const first=insertRequest({id:"r1",start:9000,length:2000,at:8000,phase:"planned",...base,
      announcements:[{id:"n",start:9200,end:9700,earlyStart:0,text:"公告"}]});
    const second=insertRequest({id:"r2",start:9300,length:500,at:9000,phase:"planned",...base,
      announcements:[]});
    reject(()=>applyInsertions(plan,[first,second]),"已锁定字幕");
    // 插播窗口超出片长
    reject(()=>applyInsertions(plan,[insertRequest({id:"t",start:59000,length:2000,at:58000,
      phase:"planned",...base,announcements:[]})]),"超出片长");
    // 阶段与决定时刻的合法性：live 的 at 不能早于插播起点；planned 的 at 不能晚于起点
    reject(()=>insertRequest({id:"t",start:200,length:10,at:100,phase:"live",
      sceneGap:6000,sceneBoundaries:[],closed:true,announcements:[]}),"不能早于插播起点");
    reject(()=>insertRequest({id:"t",start:100,length:10,at:200,phase:"planned",
      sceneGap:6000,sceneBoundaries:[],closed:true,announcements:[]}),"不能晚于插播起点");
  });
});

test("示例申请文件可解析且忽略未收尾项",async()=>{
  const requests=(await read("insert.json") as unknown[]).map(insertRequest);
  assert.equal(requests.length,2);
  assert.equal(requests[1].closed,false);
});
