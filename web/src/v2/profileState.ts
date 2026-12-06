/**
 * 长期档案、反思、主题设置、备份与背景图的数据规则。
 * 来源：队友 v2 修改版（docx/prd/椰椰稿/prismagent-v2(1).html）中直接写入打包文件的代码，2026-11-26 迁入源码。
 * 仍是 createElement 写法、未加类型；后续逐步改成 TSX。
 */
import { clearDemoModel } from '../api/modelSettings'
import { scripts } from '../api/fixtures'
import type { Matter, Script } from '../domain/types'

const nt: Record<string, Script> = scripts
import { readBackupSnapshot, seed as st } from '../api/local'
import { clone as L } from './labState'
import { uid as Oe } from '../domain/id'
import { slots as f } from '../domain/rules'
import {
  V2ProfileBackupType,
  V2ProfileCategories,
  V2ProfileCategory,
  V2ProfileThemeNormalize,
} from '@prism/shared/domain/profile'

export * from '@prism/shared/domain/profile'

export function V2ProfileState(state: any, command: any) {
  switch(command.type) {
    case "profileSave": {
      const entry=state.profiles.find((profile: any)=>profile.id===command.id);
      const category=V2ProfileCategories.find((item: any)=>item.id===command.category);
      const text=command.text.trim();
      if (!text || !category) throw Error("请填写资料内容并选择一个类别。");
      if (command.id && !entry) throw Error("这条资料已移除，请重新打开编辑器。");
      const now=Date.now();
      const next: any={id:entry?.id??Oe(),text,category:category.id,created:entry?.created??now,updated:now};
      if (entry?.slot && V2ProfileCategory(entry).id===category.id) next.slot=entry.slot;
      state.profiles=entry?state.profiles.map((profile: any)=>profile.id===entry.id?next:profile):[...state.profiles,next];
      return entry?"个人档案已更新":"已存入长期档案";
    }
    case "profileAppearance": {
      const patch=command.patch;
      const settings={...state.appearance,...patch};
      if (typeof patch.motion==="boolean" && patch.motionLevel===undefined) delete settings.motionLevel;
      state.appearance={...V2ProfileThemeNormalize(settings),backgroundId:null};
      return;
    }
    case "profileReflect": {
      const {id,matter,version}=command;
      const text=command.text.trim();
      if (!text) throw Error("请先填写反思。");
      const current=(state.reflections??[]).find((item: any)=>item.id===id);
      if (id&&!current) throw Error("这条反思已删除。");
      if (!current && !state.versions.some((item: any)=>item.matter===matter && item.id===version)) throw Error("请选择此事项已保存的判断版本。");
      const now=Date.now();
      const next={id:current?.id??Oe(),matter:current?.matter??matter,version:current?.version??version??null,
        text,topic:current?.topic??state.matters.find((item: any)=>item.id===matter)?.topic??state.versions.find((item: any)=>item.id===version)?.topic??command.topic??"",
        created:current?.created??now,updated:now};
      state.reflections=current?state.reflections.map((item: any)=>item.id===id?next:item):[next,...state.reflections??[]];
      return "个人反思已保存";
    }
    case "profileRemoveReflection":
      state.reflections=(state.reflections??[]).filter((item: any)=>item.id!==command.id);
      return "个人反思已删除";
    case "profileImport": {
      const demoFreeUsed=state.demoFreeUsed??0;
      const revision=state.revision;
      const existing=new Map<string, Matter>(state.matters.map((matter: any)=>[matter.id,matter]));
      for (const key of Object.keys(state)) delete state[key];
      Object.assign(state,L(command.state),{revision,demoFreeUsed});
      for (const matter of state.matters) {
        const previous=existing.get(matter.id);
        matter.seq=Math.max(matter.seq,previous?.seq??0)+1;
      }
      delete state.localRevisionHighs;
      return "本地数据已导入";
    }
    case "profileClear": {
      clearDemoModel();
      const revision=state.revision;
      for (const key of Object.keys(state)) delete state[key];
      Object.assign(state,st(),{revision});
      return "本地数据已清除，已恢复初始演示";
    }
  }
}

export async function V2ProfileBackupData() {
  const {state:data,pending}=await readBackupSnapshot();
  if (data.appearance) data.appearance={...V2ProfileThemeNormalize(data.appearance),backgroundId:null};
  return {format:V2ProfileBackupType,version:1,exportedAt:new Date().toISOString(),data,pending,background:null};
}

export function V2ProfileBackupImport(json: any) {
  const parsed=JSON.parse(json,(key: any,value: any)=>["__proto__","constructor","prototype"].includes(key)?undefined:value);
  const wrapped=parsed?.format===V2ProfileBackupType;
  if (wrapped&&parsed.version!==1) throw Error("这份备份使用了当前版本无法读取的格式。");
  const data=wrapped?parsed.data:parsed;
  const object=(value: any)=>Boolean(value&&typeof value==="object"&&!Array.isArray(value));
  const isText=(value: any)=>typeof value==="string";
  const id=(value: any)=>isText(value)&&/^[\w\/-]{1,200}$/.test(value)&&!["constructor","prototype","__proto__"].includes(value);
  const arrayOf=(value: any,check: any)=>Array.isArray(value)&&value.every(check);
  const shape=(value: any,required: any)=>object(value)&&required.every((field: any)=>isText(value[field]));
  const distinct=(value: any)=>new Set(value.map((item: any)=>item.id)).size===value.length;
  const condition=(item: any)=>object(item)&&id(item.id)&&isText(item.label)&&arrayOf(item.values,isText)&&
    item.values.length===2&&(item.verified===null||[0,1].includes(item.verified));
  const route=(item: any)=>object(item)&&id(item.id)&&isText(item.text);
  const profile=(item: any)=>route(item)&&(item.category==null||V2ProfileCategories.some((category: any)=>category.id===item.category))&&
    (item.slot==null||Object.hasOwn(f,item.slot));
  const reason=(item: any)=>route(item)&&(!Array.isArray(item.links)||arrayOf(item.links,(link: any)=>object(link)&&id(link.condition)&&[0,1].includes(link.value)));
  const pin=(item: any)=>object(item)&&id(item.id)&&arrayOf(item.conditions,condition)&&object(item.values)&&
    arrayOf(item.results,(entry: any)=>object(entry)&&route(entry.route)&&arrayOf(entry.lines,route))&&
    (item.plans==null||arrayOf(item.plans,(entry: any)=>object(entry)&&route(entry.route)&&arrayOf(entry.reasons,reason)))&&
    (item.review==null||arrayOf(item.review,(entry: any)=>object(entry)&&route(entry.route)&&["satisfied","unmet","benefits","risk","scope","verification","next"].every((key: any)=>
      arrayOf(entry[key],(line: any)=>isText(line)||shape(line,["text"])))))&&
    (item.variables==null||arrayOf(item.variables,(entry: any)=>object(entry)&&id(entry.id)&&isText(entry.label)&&isText(entry.kind))&&object(item.controlValues));
  const version=(item: any)=>object(item)&&id(item.id)&&id(item.matter)&&isText(item.topic)&&isText(item.stance)&&Number.isFinite(item.time)&&
    arrayOf(item.reasons,route)&&arrayOf(item.conditions,route)&&arrayOf(item.clues,route)&&arrayOf(item.pins,pin)&&
    (item.profiles==null||arrayOf(item.profiles,profile))&&(item.known==null||object(item.known));
  const clue=(item: any)=>route(item)&&isText(item.kind)&&isText(item.status)&&arrayOf(item.links,isText)&&
    (item.conditionLabel===undefined||isText(item.conditionLabel))&&
    (item.conditionOptions===undefined||arrayOf(item.conditionOptions,isText)&&item.conditionOptions.length===2)&&
    arrayOf(item.materials,(material: any)=>object(material)&&id(material.id)&&isText(material.source));
  const matter=(item: any)=>object(item)&&id(item.id)&&Object.hasOwn(nt,item.scenario)&&isText(item.topic)&&Number.isSafeInteger(item.seq)&&
    (item.topicRevision===undefined||Number.isSafeInteger(item.topicRevision)&&item.topicRevision>0)&&
    Number.isFinite(item.updated)&&Number.isInteger(item.cursor)&&item.cursor>=0&&item.cursor<=nt[item.scenario].clues.length&&
    arrayOf(item.profiles,profile)&&arrayOf(item.routes,route)&&arrayOf(item.conditions,condition)&&arrayOf(item.clues,clue)&&
    arrayOf(item.reasons,(entry: any)=>reason(entry)&&id(entry.route)&&Array.isArray(entry.links))&&arrayOf(item.pins,pin)&&
    arrayOf(item.messages,(entry: any)=>object(entry)&&id(entry.id)&&shape(entry,["text","role","kind"])&&
      (entry.kind!=="question"||nt[item.scenario].questions.some((question: any)=>question.slot===entry.slot)))&&
    ["dialogue","seen","corrections","audit","references","boardCarry"].every((field: any)=>Array.isArray(item[field]))&&
    ["values","metrics","facts","known"].every((field: any)=>object(item[field]))&&
    (item.geoV2==null||object(item.geoV2)&&arrayOf(item.geoV2.explored,(depth: any)=>Number.isInteger(depth)&&depth>=0&&depth<5)&&object(item.geoV2.annotations))&&
    (item.labV2==null||object(item.labV2)&&object(item.labV2.values)&&object(item.labV2.baseline)&&
      (item.labV2.retiredValues===undefined||object(item.labV2.retiredValues)&&Object.entries(item.labV2.retiredValues)
        .every(([key,value])=>id(key)&&(value===null||value===0||value===1)))&&
      (item.labV2.retiredOptions===undefined||object(item.labV2.retiredOptions)&&Object.entries(item.labV2.retiredOptions)
        .every(([key,pair])=>id(key)&&Array.isArray(pair)&&pair.length===2&&pair.every(isText)))&&
      (item.labV2.retiredRevisions===undefined||object(item.labV2.retiredRevisions)&&
        Object.entries(item.labV2.retiredRevisions).every(([key,v])=>id(key)&&Number.isSafeInteger(v)&&Number(v)>0))&&
      arrayOf(item.labV2.custom,(variable: any)=>object(variable)&&id(variable.id)&&isText(variable.label)&&
        ["number","binary","select","constraint"].includes(variable.kind)&&
        (variable.rule==null||object(variable.rule)&&arrayOf(variable.rule.routeIds,id))));
  if (!object(data)||!arrayOf(data.profiles,profile)||!arrayOf(data.matters,matter)||!arrayOf(data.versions,version)||
      ![data.profiles,data.matters,data.versions].every(distinct)||
      (data.experiments!=null&&!arrayOf(data.experiments,(item: any)=>pin(item)&&id(item.matter)&&isText(item.name)&&
        isText(item.topic)&&Number.isFinite(item.time)))||
      (data.reflections!=null&&!arrayOf(data.reflections,(item: any)=>route(item)&&id(item.matter)&&
        Number.isFinite(item.created)&&Number.isFinite(item.updated)))) throw Error("备份中的档案、决策或实验记录不完整，导入已停止。");
  const pending=wrapped&&object(parsed.pending)?parsed.pending:{};
  for (const item of data.matters) {
    item.topicRevision ??= 1;
    for (const message of item.messages) if (message.kind==="explain"&&!message.done) {
      const complete=Object.hasOwn(pending,message.id)&&isText(pending[message.id])?pending[message.id]:message.text;
      Object.assign(message,{text:complete,done:true});
    }
  }
  const state={...data,appearance:{...V2ProfileThemeNormalize(data.appearance),backgroundId:null}};
  return {state};
}

export const V2ProfileBackgroundDB="prismagent.appearance";
export const V2ProfileBackgroundStore="backgrounds";
export let V2ProfileBackgroundQueue=Promise.resolve();
export function V2ProfileMediaSequence(task: any) {
  if (navigator.locks) return navigator.locks.request("prismagent.appearance.update",task);
  const update=V2ProfileBackgroundQueue.then(task,task);
  V2ProfileBackgroundQueue=update.catch(()=>{});
  return update;
}

export function V2ProfileMedia(mode: any, action: any) {
  return new Promise((resolve: any,reject: any)=>{
    if (!globalThis.indexedDB) {reject(Error("当前浏览器无法访问背景图片存储。"));return;}
    const request=indexedDB.open(V2ProfileBackgroundDB,1);
    request.onupgradeneeded=()=>request.result.createObjectStore(V2ProfileBackgroundStore);
    request.onerror=()=>reject(request.error);
    request.onblocked=()=>reject(Error("背景图片存储正被另一个窗口占用。"));
    request.onsuccess=()=>{
      const database=request.result;
      let result: any;
      try {
        const transaction=database.transaction(V2ProfileBackgroundStore,mode);
        const operation=action(transaction.objectStore(V2ProfileBackgroundStore));
        operation.onsuccess=()=>{result=operation.result;};
        transaction.oncomplete=()=>{database.close();resolve(result);};
        transaction.onabort=()=>{database.close();reject(transaction.error??Error("背景图片存储未完成。"));};
      } catch(error: any){database.close();reject(error);}
    };
  });
}

export function V2ProfileClearBackgrounds() {
  return V2ProfileMedia("readwrite",(store: any)=>store.clear());
}
