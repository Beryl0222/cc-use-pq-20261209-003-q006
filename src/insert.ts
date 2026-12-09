import { createHash } from "node:crypto";
import { demand } from "./line.js";
import { id,integer,object } from "./registry.js";
import type { Schedule } from "./schedule.js";
import { clock } from "./vtt.js";

interface Interval {
  start:number;
  end:number;
}

/**
 * 一条公告类字幕。公告允许在插播开始前的有限时段（earlyStart）提前显示，
 * 但在输出里始终使用与画面对白不同的 kind 标识（announcement）。
 */
export interface AnnouncementInput {
  id:string;
  start:number;
  end:number;
  earlyStart:number;
  text:string;
}

export type InsertPhase="planned" | "live";

export interface InsertRequest {
  id:string;
  start:number;
  end:number;
  at:number;
  phase:InsertPhase;
  sceneGap:number;
  sceneBoundaries:number[];
  closed:boolean;
  announcements:AnnouncementInput[];
}

export type SheetKind="dialogue" | "announcement";
export type SheetStatus="locked" | "deferred" | "missed" | "delivered";

export interface SheetEntry {
  id:string;
  kind:SheetKind;
  start:number;
  end:number;
  originalStart:number;
  originalEnd:number;
  status:SheetStatus;
  /** false 表示该条不进入播放输出（错过的对白），仅保留可追查记录。 */
  played:boolean;
  reason:string|null;
  delay:number;
  cue:string|null;
  text:string[];
}

export interface Commitment {
  cue:string;
  originalStart:number;
  originalEnd:number;
  reason:string;
}

export interface DelayRange {
  min:number;
  max:number;
  count:number;
}

export interface Worksheet {
  film:string;
  language:string;
  applied:string[];
  ignored:{id:string;reason:string}[];
  timeline:SheetEntry[];
  delays:DelayRange;
  commitments:Commitment[];
  basis:string;
  seal:string;
}

const MAX_MS=36_000_000;

function announcementText(value:unknown,index:number):string {
  demand(typeof value==="string" && value.trim() && value.length<=180 && !/[\u0000-\u001f]/u.test(value),
    "announcement",index,0,"公告正文为空、过长或包含控制字符");
  return value.normalize("NFC");
}

function announcement(value:unknown,index:number):AnnouncementInput {
  const row=object(value,["id","start","end","earlyStart","text"],"announcement",index);
  const start=integer(row.start,0,MAX_MS-1,"start");
  const earlyStart=integer(row.earlyStart,0,MAX_MS,"earlyStart");
  demand(start-earlyStart>=0,"announcement",index,0,"公告提前量超出放映起点");
  return {
    id:id(row.id,"announcement"),
    start,
    end:integer(row.end,start+1,MAX_MS,"end"),
    earlyStart,
    text:announcementText(row.text,index),
  };
}

/** 解析并校验一份插播申请（提前报备 planned 或现场已开始 live）。 */
export function insertRequest(value:unknown):InsertRequest {
  const row=object(value,["id","start","length","at","phase","sceneGap","sceneBoundaries","closed","announcements"],
    "insert");
  const start=integer(row.start,0,MAX_MS-1,"start");
  const end=start+integer(row.length,1,MAX_MS,"length");
  demand(end<=MAX_MS,"insert",0,0,"插播结束时刻超出允许范围");
  const phase=row.phase;
  demand(phase==="planned"||phase==="live","insert",0,0,"插播阶段只能是 planned 或 live");
  const at=integer(row.at,0,MAX_MS,"at");
  if(phase==="live") demand(at>=start,"insert",0,0,"现场插播的已开始时刻不能早于插播起点");
  else demand(at<=start,"insert",0,0,"提前报备的决定时刻不能晚于插播起点");
  const sceneGap=integer(row.sceneGap,1,MAX_MS,"sceneGap");
  demand(Array.isArray(row.sceneBoundaries)&&row.sceneBoundaries.length<=1024,"insert",0,0,"场景边界需要数组");
  const sceneBoundaries=row.sceneBoundaries.map(point=>integer(point,0,MAX_MS,"sceneBoundaries"));
  demand(new Set(sceneBoundaries).size===sceneBoundaries.length,"insert",0,0,"场景边界重复登记");
  demand(Array.isArray(row.announcements)&&row.announcements.length<=256,"insert",0,0,"公告登记数量超出范围");
  const announcements=row.announcements.map(announcement);
  demand(new Set(announcements.map(item=>item.id)).size===announcements.length,"insert",0,0,"公告编号重复");
  return {id:id(row.id,"insert"),start,end,at,phase,sceneGap,sceneBoundaries,
    closed:row.closed===true,announcements};
}

function overlap(left:Interval,right:Interval) {
  return left.start<right.end && right.start<left.end;
}

interface Piece extends Interval {
  id:string;
  rows:string[];
}

function piecesOf(plan:Schedule):Piece[] {
  const pieces:Piece[]=[];
  for(const row of plan.active) {
    pieces.push({id:row.id,
      start:row.start-plan.show.start,end:row.end-plan.show.start,
      rows:row.cue.rows.map(line=>line.text)});
  }
  pieces.sort((a,b)=>a.start-b.start || a.end-b.end || (a.id<b.id?-1:Number(a.id>b.id)));
  return pieces;
}

/**
 * 以原始对白间隙和显式边界把片段顺序切分成场景编号。
 * 两个片段之间若隔着场次静默区间，静默时长也要计入场景间隙。
 */
function assignScenes(pieces:Piece[],request:InsertRequest,skips:Interval[]):number[] {
  const scenes=new Array<number>(pieces.length).fill(0);
  let scene=0;
  for(let i=1;i<pieces.length;i++) {
    let gap=pieces[i].start-pieces[i-1].end;
    for(const skip of skips) {
      if(skip.start>=pieces[i-1].end&&skip.end<=pieces[i].start) gap+=skip.end-skip.start;
    }
    const boundary=request.sceneBoundaries.some(point=>pieces[i-1].end<=point&&point<=pieces[i].start);
    if(gap>request.sceneGap||boundary) scene++;
    scenes[i]=scene;
  }
  return scenes;
}

/**
 * 在 earliest..deadline 内找首个能容纳 length 的空闲起点（半开边界）。
 * 依次把游标推过每个与 [cursor, cursor+length) 相交的占用块，直到放下或越过 deadline。
 */
function place(occupied:Interval[],length:number,earliest:number,deadline:number):number|null {
  let cursor=earliest;
  const busy=[...occupied].sort((a,b)=>a.start-b.start||a.end-b.end);
  for(let i=0;i<busy.length;) {
    if(cursor+length<=deadline) {
      const block=busy[i];
      if(block.end<=cursor) { i++; continue; }
      if(block.start>=cursor+length) return cursor;
      cursor=block.end;
    } else {
      return null;
    }
    i++;
  }
  return cursor+length<=deadline?cursor:null;
}

function hash(value:unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

interface InsertState {
  /** 排期算法使用的全部占用。 */
  occupied:Interval[];
  entries:SheetEntry[];
  commitments:Commitment[];
}

function insertOne(pieces:Piece[],state:InsertState,
  request:InsertRequest,plan:Schedule):InsertState {
  const duration=plan.film.duration;
  demand(request.end<=duration,"insert_window",0,0,"插播时段超出片长");
  const window:Interval={start:request.start,end:request.end};
  // 窗口只能覆盖画面对白；公告、已补出片段等非对白条目一旦与窗口相交即拒绝。
  for(const entry of state.entries) {
    demand(entry.kind!=="announcement"||!overlap(entry,window),
      "insert_window",0,0,"插播时段与已锁定字幕重叠");
    if(entry.kind==="dialogue"&&entry.status!=="locked") {
      demand(!overlap(entry,window),"insert_window",0,0,"插播时段与已锁定字幕重叠");
    }
  }

  // 移除与窗口相交的占用与对白条目，稍后按可补/错过重排；公告等锁定内容本就不会相交。
  const nextOccupied=state.occupied.filter(block=>!overlap(block,window));
  const nextEntries=state.entries.filter(entry=>!(entry.kind==="dialogue"&&overlap(entry,window)));
  const nextCommitments=state.commitments.filter(item=>
    !(item.originalStart<window.end&&window.start<item.originalEnd));
  const scenes=assignScenes(pieces,request,plan.show.skip.map(skip=>({start:skip.start,end:skip.end})));

  for(const [index,piece] of pieces.entries()) {
    if(!overlap(piece,window)) continue;
    const originalStart=piece.start;
    const originalEnd=piece.end;
    const miss=(reason:string)=>{
      // 错过的对白保留原始区间用于追查，但 played=false 不进入播放输出，也不参与播放重叠校验。
      nextEntries.push({id:piece.id,kind:"dialogue",start:originalStart,end:originalEnd,
        originalStart,originalEnd,status:"missed",played:false,reason,delay:0,
        cue:piece.id,text:piece.rows});
      nextCommitments.push({cue:piece.id,originalStart,originalEnd,reason});
    };
    // 现场已开始插播：窗口内已经在播的对白按播放进度区分。
    if(request.phase==="live"&&piece.start<request.at) {
      if(piece.end<=request.at) {
        // 整条在插播决定前已经播完：观众承诺已兑现，保留原时段、不重排。
        nextOccupied.push({start:originalStart,end:originalEnd});
        nextEntries.push({id:piece.id,kind:"dialogue",start:originalStart,end:originalEnd,
          originalStart,originalEnd,status:"delivered",played:true,reason:null,delay:0,
          cue:piece.id,text:piece.rows});
      } else {
        // 正在播出时被打断：无法在同场景补出。
        miss("interrupted_on_air");
      }
      continue;
    }
    // 场景终点：下一场景的首个片段起点、显式场景边界或片长，取最近者。
    // 同场景内的锁定字幕不作为 deadline，而是通过占用表让 place() 自动避让或顺延到其后。
    const nextScene=pieces.find((other,otherIndex)=>scenes[otherIndex]>scenes[index]);
    // 不早于本片段起点的显式边界同样结束当前场景。
    const boundary=request.sceneBoundaries.find(point=>point>=piece.start);
    const deadline=Math.min(nextScene?.start??Number.POSITIVE_INFINITY,
      boundary??Number.POSITIVE_INFINITY,duration);
    const start=place(nextOccupied,piece.end-piece.start,window.end,deadline);
    if(start===null) {
      // 同场景内（含锁定字幕之后）已放不下，又不能越过场景边界挤占后续锁定时段。
      miss("locked_ahead");
      continue;
    }
    const end=start+(piece.end-piece.start);
    // 补出后的片段此后不可再被覆盖（其条目状态非 locked，下一次插播会拒绝覆盖它）。
    nextOccupied.push({start,end});
    nextEntries.push({id:piece.id,kind:"dialogue",start,end,originalStart,originalEnd,
      status:"deferred",played:true,reason:null,delay:start-originalStart,cue:piece.id,text:piece.rows});
  }

  for(const note of request.announcements) {
    demand(note.end<=duration,"announcement",0,0,"公告时段超出片长");
    const allowed:Interval={start:Math.max(0,note.start-note.earlyStart),end:window.end};
    demand(note.end<=allowed.end,"announcement",0,0,"公告安排不在插播允许的时段内");
    const start=place(nextOccupied,note.end-note.start,allowed.start,allowed.end);
    demand(start!==null&&start<=note.start,"announcement",0,0,"公告提前时段与锁定字幕冲突");
    const end=start+(note.end-note.start);
    nextOccupied.push({start,end});
    nextEntries.push({id:note.id,kind:"announcement",start,end,
      originalStart:note.start,originalEnd:note.end,
      status:"locked",played:true,reason:null,delay:start-note.start,cue:null,text:[note.text]});
  }

  return {occupied:nextOccupied,entries:nextEntries,commitments:nextCommitments};
}

/**
 * 对同一份工作表依次应用一串插播申请。确定性纯函数：输入相同结果即相同，
 * 与离线读取时的分片宽度无关。重复申请或没收尾（closed=false）不改变场单。
 */
export function applyInsertions(plan:Schedule,requests:InsertRequest[]):Worksheet {
  const pieces=piecesOf(plan);
  const basis=hash({track:plan.film.id,show:plan.show.id,
    pieces:pieces.map(piece=>({id:piece.id,start:piece.start,end:piece.end}))});
  const applied:string[]=[];
  const ignored:{id:string;reason:string}[]=[];
  // 初始状态：所有原始对白都是占用；插播窗口允许覆盖对白条目，但不能覆盖公告或已补出片段。
  let state:InsertState={
    occupied:pieces.map(piece=>({start:piece.start,end:piece.end})),
    entries:pieces.map(piece=>({
      id:piece.id,kind:"dialogue",start:piece.start,end:piece.end,
      originalStart:piece.start,originalEnd:piece.end,
      status:"locked",played:true,reason:null,delay:0,cue:piece.id,text:piece.rows})),
    commitments:[],
  };

  const ordered=[...requests].sort((a,b)=>a.start-b.start || (a.id<b.id?-1:Number(a.id>b.id)));
  for(const request of ordered) {
    if(!request.closed) {
      ignored.push({id:request.id,reason:"unclosed"});
      continue;
    }
    if(applied.includes(request.id)) {
      ignored.push({id:request.id,reason:"duplicate"});
      continue;
    }
    state=insertOne(pieces,state,request,plan);
    applied.push(request.id);
  }

  const entries=state.entries;
  const commitments=state.commitments;

  entries.sort((a,b)=>a.start-b.start || a.end-b.end || (a.id<b.id?-1:Number(a.id>b.id)));
  const deferred=entries.filter(entry=>entry.status==="deferred");
  const delays:DelayRange=deferred.length?{
    min:Math.min(...deferred.map(entry=>entry.delay)),
    max:Math.max(...deferred.map(entry=>entry.delay)),
    count:deferred.length,
  }:{min:0,max:0,count:0};
  // seal 只覆盖实际场单内容：重复或没收尾的申请不改变场单，因此内容指纹保持一致；
  // applied/ignored 作为处理元数据保留在输出里，但不进入内容指纹。
  const content={film:plan.film.id,language:plan.show.language,
    timeline:entries,delays,commitments,basis};
  const body={film:plan.film.id,language:plan.show.language,applied,ignored,
    timeline:entries,delays,commitments,basis};
  return {...body,seal:hash(content)};
}

/** 校验工作表的播放输出里没有任何已确认时段重叠（半开边界）；错过的记录不参与播放。 */
export function assertSheetNoOverlap(sheet:Worksheet):true {
  const rows=sheet.timeline.filter(entry=>entry.played)
    .sort((a,b)=>a.start-b.start || a.end-b.end);
  for(let i=1;i<rows.length;i++) {
    demand(rows[i-1].end<=rows[i].start,"sheet_overlap",rows[i].start,0,"工作表存在重叠的播放时段");
  }
  return true;
}

export interface InsertDiff {
  film:string;
  planned:{status:string;applied:string[];delays:DelayRange;commitments:Commitment[]};
  live:{status:string;applied:string[];delays:DelayRange;commitments:Commitment[]};
  lost:Commitment[];
  cues:{cue:string;planned:string[];live:string[];reasons:string[]}[];
}

/** 对比同一插播在“提前报备”和“现场已开始”两种情况下的后续安排。 */
export function compareInsertions(plan:Schedule,planned:InsertRequest,live:InsertRequest):InsertDiff {
  demand(planned.phase==="planned"&&live.phase==="live","insert_diff",0,0,"需要一条 planned 与一条 live 申请");
  demand(planned.id===live.id,"insert_diff",0,0,"对比的两条申请须是同一插播编号");
  const plannedSheet=applyInsertions(plan,[planned]);
  const liveSheet=applyInsertions(plan,[live]);
  const plannedMissed=new Set(plannedSheet.commitments.map(item=>item.cue));
  // 保留现场情况下才无法满足、而提前报备时仍可兑现的观众原承诺及原因。
  const lost=liveSheet.commitments.filter(item=>!plannedMissed.has(item.cue));
  const ids=new Set([...plannedSheet.timeline.map(row=>row.cue),
    ...liveSheet.timeline.map(row=>row.cue)].filter((x):x is string=>x!==null));
  const uniq=(values:string[])=>[...new Set(values)].sort();
  const cues=[...ids].sort().map(cue=>{
    const left=plannedSheet.timeline.filter(row=>row.cue===cue);
    const right=liveSheet.timeline.filter(row=>row.cue===cue);
    return {cue,planned:uniq(left.map(row=>row.status)),live:uniq(right.map(row=>row.status)),
      reasons:uniq([...left,...right].map(row=>row.reason).filter((x):x is string=>x!==null))};
  });
  return {film:plan.film.id,
    planned:{status:plannedSheet.applied.length?"applied":"ignored",applied:plannedSheet.applied,
      delays:plannedSheet.delays,commitments:plannedSheet.commitments},
    live:{status:liveSheet.applied.length?"applied":"ignored",applied:liveSheet.applied,
      delays:liveSheet.delays,commitments:liveSheet.commitments},
    lost,cues};
}

/** 把工作表渲染成单路 WebVTT 输出；公告行带与画面对白不同的标识；错过的条目不输出。 */
export function renderSheetVtt(sheet:Worksheet):string {
  const blocks=["WEBVTT",""];
  let sequence=0;
  for(const entry of sheet.timeline) {
    if(!entry.played) continue;
    sequence++;
    const identity=(entry.kind==="announcement"?"a":"s")+String(sequence).padStart(5,"0");
    const body=entry.kind==="announcement"?entry.text.map(line=>"【公告】"+line):entry.text;
    blocks.push(identity,clock(entry.start)+" --> "+clock(entry.end),...body,"");
  }
  return blocks.join("\n")+"\n";
}
