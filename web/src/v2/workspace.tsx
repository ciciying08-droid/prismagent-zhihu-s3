import { TopicBasisBanner } from '../ui/ledger'
import { personalModelRequired } from '../api/modelSettings'
import { isFullMatter, type AnyPrismClient, type ClientView } from '../api/client'
import { observeWorkspace } from '../api/workspace'
/**
 * 应用外壳：路由、认知剖面三栏、时间机器与个人中心页面。
 * 来源：队友 v2 修改版（docx/prd/椰椰稿/prismagent-v2(1).html）中直接写入打包文件的代码，2026-11-26 迁入源码。
 * 仍是 createElement 写法、未加类型；后续逐步改成 TSX。
 */
import * as l from 'react'
import type { GeoAnnotation, Matter } from '../domain/types'
import type { Session } from '../ui/context'
import { flushSync } from 'react-dom'
import { Bar } from '../ui/Bar'
import { Home, type HomeDraft } from '../features/Home'
import { allowed as v, key as _, options as g } from '../domain/rules'
import { Bubble as Ke, JudgmentPanel as Ue } from '../features/Actions'
import { Chat as me } from '../features/Chat'
import { History as He } from '../features/History'
import { LAYERS as ye, isPending as F, layerOf as xe, materialsOf as I } from '../features/strata'
import { Notice as k } from '../ui/Notice'
import { SessionContext as T, useV2Session as E } from '../ui/context'
import { store as Ze } from '../ui/store'
import { useMatter as ie } from '../ui/useMatter'
import { V2ProfileAppearance, V2ProfileCenter, V2ProfileMotionReduced, V2ProfileReferences } from './center'
import { V2LayerDetail } from './detail'
import { V2LabPage } from './lab'
import { V2ProfileThemeNormalize } from './profileState'
import { PdfStrata } from './pdfStrata'
import { usePlateScale } from '../ui/plate'

export const V2El = l.createElement;
export const V2Descriptions = [
  "你的起点、目标与现实条件",
  "核对支持与反向材料的适用范围",
  "拆开结论背后的前提",
  "寻找被遗漏的选择与约束",
  "带走真正会改变判断的条件",
];

export function V2Glyph({name, size = 19}: any) {
  const paths: Record<string, string> = {
    strata: "m3 7 9-4 9 4-9 4-9-4Zm0 5 9 4 9-4M3 17l9 4 9-4",
    fork: "M12 21v-7c0-5 5-7 7-10M12 15c0-5-5-7-7-11M5 8V4h4m6 0h4v4",
    time: "M4 12a8 8 0 1 1 2 5.3M4 7v5h5m3-4v4l3 2",
    person: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2m12-14a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z",
    plus: "M12 5v14M5 12h14",
    bubble: "M20 11.5a7.5 7.5 0 0 1-7.5 7.5H5l1.1-3.5A7.5 7.5 0 1 1 20 11.5Z",
    next: "m9 6 6 6-6 6",
    down: "M12 4v16m-5-5 5 5 5-5",
    document: "M6 3h9l3 3v15H6zm3 8h6m-6 4h6",
    check: "m5 12 4 4 10-10",
    send: "m5 12 7-7 7 7m-7-7v14",
    flag: "M6 21V4m0 1h12l-3 4 3 4H6",
    spark: "M12 2v5m0 10v5M2 12h5m10 0h5m-6-4 2-2m-2 10 2 2M8 8 6 6m2 10-2 2",
  };
  return V2El("svg", {width:size, height:size, viewBox:"0 0 24 24", fill:"none", stroke:"currentColor", strokeWidth:1.65, strokeLinecap:"round", strokeLinejoin:"round", "aria-hidden":true}, V2El("path",{d:paths[name]}));
}

export function V2Brand() {
  return V2El("svg", {width:34,height:34,viewBox:"0 0 34 34",fill:"none","aria-hidden":true},
    V2El("rect",{width:34,height:34,rx:10,fill:"#466b5d"}),
    V2El("path",{d:"M16.8 6.5 7 23.5l10 4 10-4-10.2-17Z",stroke:"#fff",strokeWidth:1.3,strokeLinejoin:"round"}),
    V2El("path",{d:"m16.8 6.5.2 12.8m-10 4.2 10-4.2 10 4.2m-10-4.2v8.2",stroke:"#eee8dc",strokeWidth:1.05,strokeLinejoin:"round"}),
    V2El("path",{d:"M23 15.6h6m-4.5 3.1H30",stroke:"#fff",strokeWidth:1.05,strokeLinecap:"round"}));
}

export function V2Nav({active, navigate, home}: any) {
  const destinations = [
    ["explore","strata","认知勘探"],
    ["lab","fork","认知岔路实验室"],
    ["time","time","认知时间机器"],
    ["profile","person","个人中心"],
  ];
  return V2El("header",{className:"v2-nav"},
    V2El("div",{className:"v2-nav-inner"},
      V2El("button",{className:"v2-brand",onClick:home,"aria-label":"PrismAgent 首页"},V2El(V2Brand),V2El("span",null,"PrismAgent")),
      V2El("nav",{"aria-label":"主导航"},
        destinations.map(([id,icon,label]: any) => V2El("button",{key:id,className:"v2-nav-link","aria-current":id===active?"page":undefined,onClick:()=>navigate(id)},V2El(V2Glyph,{name:icon,size:18}),label))),
      V2El("button",{className:"v2-new",onClick:()=>home(true)},V2El(V2Glyph,{name:"plus",size:17}),"新建决策")));
}

export function V2ConversationRail() {
  const {m: matter, run, go, history, assistant} = E();
  const [text, setText] = l.useState("");
  const [mode, setMode] = l.useState<"ask" | "fact" | "add">("ask");
  const [pending, setPending] = l.useState(false);
  const list = l.useRef<any>(null);
  const visible = matter.messages.filter((message: any)=>message.done || message.text).slice(-5);
  const last = visible.at(-1);
  l.useLayoutEffect(()=>{
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  },[last?.id,last?.text]);
  async function submit(event: any) {
    event.preventDefault();
    if (!text.trim() || pending) return;
    setPending(true);
    try {
      if (await run({type:"assist",mode,text:text.trim(),place:"board",kind:"可能原因"})) setText("");
    } finally { setPending(false); }
  }
  return V2El("aside",{className:"v2-conversation","aria-label":"AI 对话"},
    V2El("header",{className:"v2-rail-heading"},V2El("div",{className:"v2-agent-mark"},V2El(V2Glyph,{name:"spark",size:19})),V2El("div",null,V2El("h2",null,"勘探助手"),V2El("p",null,"模拟对话 · 当前事项"))),
    V2El(V2ProfileReferences,{compact:true}),
    V2El("div",{className:"v2-thread",ref:list,tabIndex:0,"aria-label":"最近对话"},
      visible.map((message: any)=>V2El("div",{key:message.id,className:"v2-rail-message "+(message.role==="user"?"is-user":"is-agent")},
        V2El("small",null,message.role==="user"?"你":"Agent"),
        V2El("p",null,message.text),
        message.action==="history"&&V2El("button",{className:"v2-plain",onClick:()=>history("saved")},"查看历史判断")))),
    V2El("form",{className:"v2-rail-form",onSubmit:submit},
      V2El("div",{className:"v2-rail-modes","aria-label":"消息用途"},
        [["ask","提问"],["fact","补充事实"],["add","添加线索"]].map(([id,label]: any)=>V2El("button",{key:id,type:"button","aria-pressed":mode===id,onClick:()=>setMode(id)},label))),
      V2El("div",{className:"v2-rail-input"},
        V2El("textarea",{"aria-label":"给勘探助手留言",rows:2,value:text,onChange:(event: any)=>setText(event.target.value),placeholder:mode==="ask"?"问一处已有的线索…":mode==="fact"?"补充一个已知事实…":"记录一个新发现…",onKeyDown:(event: any)=>{if(event.key==="Enter"&&!event.shiftKey&&!event.nativeEvent.isComposing)submit(event);}}),
        V2El("button",{className:"v2-send",disabled:pending||!text.trim(),"aria-label":"发送给勘探助手"},V2El(V2Glyph,{name:"send",size:17})))),
    V2El("button",{className:"v2-chat-full",onClick:assistant},V2El(V2Glyph,{name:"spark",size:17}),"更多助手操作",V2El(V2Glyph,{name:"next",size:15})),
    V2El("button",{className:"v2-chat-full",onClick:()=>go("chat")},V2El(V2Glyph,{name:"bubble",size:17}),"打开完整对话",V2El(V2Glyph,{name:"next",size:15})));
}

export function V2Board() {
  const {m: matter, routeLayer, view, go, openLayer, run, judge, assetTarget} = E();
  const [digging, setDigging] = l.useState<any>(null);
  const [filter, setFilter] = l.useState("all");
  l.useEffect(()=>{if(assetTarget?.kind==="clue"||assetTarget?.kind==="variable")setFilter("all");},[assetTarget]);
  const timer = l.useRef<any>(null);
  const transition = l.useRef(false);
  const heading = l.useRef<any>(null);
  const shovel = l.useRef<HTMLButtonElement>(null);
  const live = l.useRef(false);
  const geo: Partial<NonNullable<Matter["geoV2"]>> = matter.geoV2 ?? {};
  const explored = geo.explored ?? [];
  const annotations = geo.annotations ?? {};
  const next = ye.findIndex((_: any,index: any)=>!explored.includes(index));
  const target = geo.active ?? next;
  const activeIndex = !explored.includes(target) && target >= 0 ? target : next;
  const all = matter.clues.filter((clue: any)=>clue.status!=="不相关");
  function acceptFilter(clue: any) {
    return filter==="all" || F(clue) || (filter==="blind"?clue.kind==="可能没想到":clue.materials.length>0);
  }
  const layers = ye.map((layer: any,index: any)=>{
    const items = index===1 ? [
      ...I(all.filter((clue: any)=>!F(clue)&&(filter!=="blind"||clue.kind==="可能没想到"))),
      ...all.filter((clue: any)=>F(clue)&&xe(clue)===1)
    ]
      : all.filter((clue: any)=>xe(clue)===index && acceptFilter(clue))
        .sort((a: any,b: any)=>Number(F(a))-Number(F(b))||Number(!!b.lean)-Number(!!a.lean));
    return {...layer,desc:V2Descriptions[index],items,count:items.filter((item: any)=>!F(item)).length};
  });
  const picked = all.filter((clue: any)=>!F(clue)&&clue.picked).length;
  const lastScenePosition = l.useRef<any>(null);
  const focusShovel = l.useRef(false);
  l.useEffect(()=>{
    live.current = true;
    return ()=>{ live.current = false;clearTimeout(timer.current); };
  },[]);
  function focusDigControl() {
    const button = shovel.current;
    (button ?? heading.current)?.focus({preventScroll:true});
    if (!button) return;
    const {top, bottom, left, right} = button.getBoundingClientRect();
    if (top<0 || bottom>window.innerHeight || left<0 || right>document.documentElement.clientWidth) {
      button.scrollIntoView({block:"nearest",behavior:V2ProfileMotionReduced()?"instant":"smooth"});
    }
  }
  l.useLayoutEffect(()=>{
    if (routeLayer==null) {
      if (lastScenePosition.current!==null && !focusShovel.current) {
        window.scrollTo(0,lastScenePosition.current);
        heading.current?.focus({preventScroll:true});
      } else if (focusShovel.current) {
        focusDigControl();
      }
      focusShovel.current=false;
    } else {
      window.scrollTo(0,0);
      document.querySelector<HTMLElement>(".v2d-hero h1")?.focus({preventScroll:true});
    }
  },[routeLayer]);
  async function visit(index: any, excavated: any = false) {
    if (transition.current && !excavated) return;
    transition.current = true;
    if (routeLayer==null) lastScenePosition.current = window.scrollY;
    try {
      if (!explored.includes(index) && !await run({type:"geoVisit",index,excavated})) return;
      if (live.current) openLayer(index);
    } finally {
      transition.current = false;
      if (live.current) setDigging(null);
    }
  }
  async function begin(index: any = activeIndex) {
    if (index<0 || transition.current) return;
    transition.current = true;
    try {
      if (await run({type:"geoBegin",index}) && live.current) {
        if (routeLayer!=null) {
          focusShovel.current=true;
          go("board");
        } else {
          requestAnimationFrame(focusDigControl);
        }
      }
    } finally { transition.current=false; }
  }
  function dig(index: any) {
    if (index!==activeIndex || !geo.started || transition.current) return;
    transition.current = true;
    setDigging(index);
    if (V2ProfileMotionReduced()) visit(index,true);
    else timer.current = setTimeout(()=>visit(index,true),820);
  }
  async function enterLab() {
    if (matter.labEntry && matter.labEntry.mode!=="auto" && !matter.labReady) { go("lab"); return; }
    if (await run({type:"labCarry"})) go("lab");
  }
  function annotate(key: string, fields: GeoAnnotation) {
    return run({type:"geoAnnotate",key,...fields});
  }
  if (routeLayer!=null) {
    return V2El(V2LayerDetail,{
      key:routeLayer,layerIndex:routeLayer,layers,explored,onBack:()=>go("board"),
      onOpen:visit,onContinue:()=>{
        if (routeLayer===ye.length-1) { go("board");return; }
        if (explored.includes(routeLayer+1)) visit(routeLayer+1);
        else begin(routeLayer+1);
      },
      onLab:enterLab,annotations,onAnnotate:annotate,
    });
  }
  return V2El("main",{className:"v2-board",id:"v2-main"},
    V2El(TopicBasisBanner,{H:V2El,matter,area:"board",run,go}),
    V2El("header",{className:"v2-board-header"},
      V2El("div",null,
        V2El("h1",{ref:heading,tabIndex:-1},"认知剖面"),
        V2El("p",{className:"v2-board-topic"},V2El(V2Glyph,{name:"flag",size:15}),V2El("span",null,matter.topic))),
      V2El("div",{className:"v2-board-actions"},
        V2El("button",{className:"v2-secondary",onClick:judge},V2El(V2Glyph,{name:"document",size:17}),"形成我的判断"),
        V2El("button",{className:"primary v2-main-button",onClick:enterLab},V2El(V2Glyph,{name:"fork",size:18}),"进入岔路实验室",picked>0&&V2El("span",{className:"v2-button-count"},picked)))),
    V2El("div",{className:"v2-workbench"},
      V2El(V2ConversationRail),
      V2El("section",{className:"v2-stage","aria-label":"立体地层"},
        V2El("header",{className:"v2-stage-heading"},V2El("div",null,V2El("h2",null,"立体地层"),V2El("p",null,digging!==null?"正在揭开"+layers[digging].name+"层":activeIndex<0?"五层均可随时重新打开":geo.started?"点击小铲子或当前地层继续挖掘":"点击开始勘探，或直接查看任意一层")),
          V2El("span",{className:"v2-stage-status",role:"status"},V2El("i"),matter.generating?"正在整理线索":"线索已整理")),
        V2El(PdfStrata,{layers,activeIndex,explored,started:!!geo.started,digging,onDig:dig,onOpen:visit,shovelRef:shovel})),
      V2El("aside",{className:"v2-progress","aria-labelledby":"v2-progress-title"},
        V2El("div",{className:"v2-progress-top"},V2El("h2",{id:"v2-progress-title"},"勘探进度"),V2El("span",{className:"v2-progress-number"},V2El("strong",null,explored.length),"/ 5")),
        V2El("div",{className:"sr-only",role:"progressbar","aria-valuenow":explored.length,"aria-valuemax":layers.length,"aria-valuemin":0,"aria-label":"已探索地层"}),
        V2El("h3",null,"直接查看地层"),
        V2El("ol",{className:"v2-layer-list"},layers.map((layer: any,index: any)=>{
          const done=explored.includes(index);
          return V2El("li",{key:layer.name},V2El("button",{onClick:()=>visit(index),disabled:digging!==null,"aria-label":"直接查看"+layer.name,"aria-description":layer.count+" 条线索",className:done?"is-done":geo.started&&index===activeIndex?"is-target":""},
            V2El("span",{className:"v2-depth"},done?V2El(V2Glyph,{name:"check",size:15}):String(index+1).padStart(2,"0")),
            V2El("span",null,layer.name),V2El("span",{className:"v2-layer-count","aria-hidden":true},layer.count)));
        })),
        V2El("div",{className:"v2-filters"},V2El("h3",null,"筛选线索"),V2El("div",null,[["all","全部"],["blind","盲点"],["materials","有材料"]].map(([id,label]: any)=>V2El("button",{key:id,"aria-pressed":filter===id,onClick:()=>setFilter(id)},label)))),
        activeIndex>=0&&!geo.started&&V2El("div",{className:"v2-terrain-action pdf-strata-action"},
          V2El("button",{type:"button",className:"v2-terrain-start",onClick:()=>begin()},"开始勘探")))),
    V2El("footer",{className:"v2-board-foot"},V2El("span",{role:"status"},matter.status || "正在整理决策主题…"),view.demo&&V2El("span",null,"演示数据 · 知乎材料为人工核对的样本，其余为样例，未联网检索")));
}

export function V2LegacyBar({module,stage,children,actions}: any) {
  if (!module && !children && !actions) return null;
  return V2El("header",{className:"v2-subbar"},
    V2El("div",{className:"v2-subbar-title"},V2El(V2Glyph,{name:module==="fork"?"fork":"bubble",size:20}),
      V2El("strong",null,module==="fork"?"认知岔路实验室":"决策对话"),
      stage && V2El("span",null,stage)),
    children&&V2El("div",{className:"bar-mid"},children), actions&&V2El("div",{className:"bar-actions"},actions));
}

export function V2WorkspacePage({kind,tab,focus}: any) {
  const {navigate} = E();
  if (kind==="profile") return V2El(V2ProfileCenter,{initialTab:tab==="saved"?undefined:tab});
  return V2El(He,{key:tab+"-"+(focus?.id??""),initial:tab,focused:focus,close:()=>navigate("explore")});
}

/** 没有记录页面时按数据推断：有路和条件去岔路，有线索或正在生成去认知剖面，否则对话。 */
export const Xe=(matter: any)=>matter.labReady||matter.setup||matter.routes.length?"lab":matter.cursor>0||matter.generating?"board":"chat";

export const V2HashPages = ["chat","board","lab"];
export function V2ReadRoute() {
  const [,type,id,page,layer] = location.hash.split("/");
  const depth = /^[1-5]$/.test(layer??"")?Number(layer)-1:null;
  if (type==="m"&&id) return {id,page:V2HashPages.includes(page)?page:null,layer:page==="board"?depth:null};
  if (type==="lab"||type==="time"||type==="profile") return {id:null,page:null,layer:null,workspace:type,
    tab:type==="profile"&&["profile","assets","theme","data","api"].includes(id)||type==="time"&&["saved","drafts","experiments"].includes(id)?id:undefined};
  return {id:null,page:null,layer:null};
}
export function V2RouteHash({id,page,layer,workspace,tab}: any) {
  return id ? "#/m/"+id+(page?"/"+page:"")+(page==="board"&&layer!=null?"/"+(layer+1):"") : "#/"+(workspace||"")+(tab?"/"+tab:"");
}

export function V2App({api}: {api:AnyPrismClient}) {
  usePlateScale();
  const [view, setView] = l.useState<ClientView>();
  const [loadError, setError] = l.useState("");
  const [startupStatus, setStartupStatus] = l.useState("");
  const online = !!api.openWorkspace;
  const [browserMotion,setBrowserMotion]=l.useState(()=>{
    try {return localStorage.getItem("prism.motion-level")} catch {return null}
  });
  const appearance=V2ProfileThemeNormalize(view?.demo?view.state.appearance:{motionLevel:browserMotion});
  const [route, setRoute] = l.useState<any>(V2ReadRoute);
  const [section, setSection] = l.useState<any>(null);
  const [dialog, setDialog] = l.useState<any>(null);
  const [message, setMessage] = l.useState("");
  const noticeTimer = l.useRef<any>(null);
  const navState = l.useRef<any>(null);
  const blockedDraft = l.useRef<HomeDraft>(undefined);
  const focusNewDecision = l.useRef(false);
  const notify = l.useCallback((text: any)=>{
    clearTimeout(noticeTimer.current);
    setMessage(text);
    if (text) noticeTimer.current=setTimeout(()=>setMessage(""),3000);
  },[]);
  const sync = l.useCallback((state: ClientView['state'])=>setView(previous=>{
    if (!previous || state.revision<previous.state.revision) return previous;
    // read 和 execute 来自同一适配器，采用同一种工作区表示。
    return {...previous,state} as ClientView;
  }),[]);
  l.useEffect(()=>{
    const unsubscribe=observeWorkspace(api,result=>{
      setView(previous=>!previous||result.state.revision>=previous.state.revision?result:previous);
    },setError,setStartupStatus);
    const restore=()=>{setRoute(V2ReadRoute());setSection(null);setDialog(null);};
    window.addEventListener("popstate",restore);
    return ()=>{unsubscribe();window.removeEventListener("popstate",restore);clearTimeout(noticeTimer.current);};
  },[api]);
  const entry = view?.state.matters.find(matter=>matter.id===route.id);
  const stored = view?.demo ? view.state.matters.find(matter=>matter.id===route.id) : undefined;
  const observed = ie(api,online&&!view?null:route.id,stored);
  // Commands write to the same store as the streaming view. Prefer the latest revision while events catch up.
  const matter = observed.m && stored ? observed.m.seq>=stored.seq?observed.m:stored : observed.m??stored;
  const page = route.page??(matter?Xe(matter):"chat");
  navState.current={matter,page,seen:view?.demo ? matter?.seen : undefined};
  const commitRoute = l.useCallback((next: any, destinationNotice = "")=>{
    const current=navState.current;
    if (current.matter && current.seen && current.page==="lab" && current.matter.labReady &&
        (next.id!==current.matter.id || next.page!=="lab") &&
        g(current.matter).some((values: any)=>v(current.matter.conditions,values)&&!current.seen.includes(_(values))) &&
        !Ze.get("prism.warned").includes(current.matter.id)) {
      Ze.add("prism.warned",current.matter.id);
      notify("还有未看的情景，稍后可以回来继续。");
    }
    const hash=V2RouteHash(next);
    const apply=()=>{
      // 普通导航清掉上一屏提示，操作完成后可在目标页显示结果。
      notify(destinationNotice);
      if (location.hash!==hash) window.history.pushState(null,"",hash);
      setRoute(next);
      setSection(null);
      setDialog(null);
    };
    if (document.startViewTransition && !V2ProfileMotionReduced()) document.startViewTransition(()=>flushSync(apply));
    else apply();
  },[notify]);
  l.useEffect(()=>{
    if ((observed.gone || view&&route.id&&!entry&&!matter)) {
      const fallback={id:null,page:null,layer:null};
      window.history.replaceState(null,"","#/");
      setRoute(fallback);
    }
  },[observed.gone,view,route.id,entry,matter]);
  l.useEffect(()=>{
    if (page!=="board" || section) window.scrollTo(0,0);
  },[route.id,page,route.workspace,section]);
  l.useLayoutEffect(()=>{
    if (focusNewDecision.current && !route.id && !route.workspace) {
      const topic=document.getElementById("topic");
      if (topic) {
        focusNewDecision.current=false;
        topic.focus();
      }
    }
  },[route,view]);
  const active = section?.kind??route.workspace??(matter&&page==="lab"?"lab":"explore");
  function go(next: any) { commitRoute({id:route.id,page:next,layer:null}); }
  function open(id: any,next: any) { commitRoute({id,page:next??null,layer:null}); }
  function home(focus: any = false) {
    focusNewDecision.current=focus===true;
    commitRoute({id:null,page:null,layer:null});
  }
  function navigate(kind: any) {
    if (kind==="time"||kind==="profile") {
      if (route.id) setSection({kind,tab:"saved"});
      else commitRoute({id:null,page:null,layer:null,workspace:kind});
      setDialog(null);
    } else if (kind==="explore") {
      if (matter) {
        if (page==="lab") {
          run({type:"carryToExplore"}).then((result: any)=>{if(result) go(matter.cursor>0||matter.generating?"board":"chat");});
        } else setSection(null);
      } else home();
    } else if (matter) {
      if (page==="lab") setSection(null);
      else if (page==="board" && (!matter.labEntry || matter.labEntry.mode==="auto" || matter.labReady))
        run({type:"labCarry"}).then((result: any)=>{if(result)go("lab");});
      else go("lab");
    } else commitRoute({id:null,page:null,layer:null,workspace:"lab"});
  }
  async function run(command: any, expectedRevision?: number, id = matter?.id??null) {
    try {
      const result=await api.execute(command,id,expectedRevision);
      if (command.type==="start" && result.created) blockedDraft.current=undefined;
      sync(result.state);
      if(result.message)notify(result.message);
      return result;
    } catch(error: any) {
      if(command.type==="start" && (error?.details?.reason==="personal_api_required" || error?.message===personalModelRequired)) {
        blockedDraft.current={topic:command.topic,scenario:command.scenario};
        commitRoute({id:null,page:null,layer:null,workspace:"profile",tab:"api"},personalModelRequired);
        return undefined;
      }
      if (command.type === "editClaim" && error?.status === 409 && error.code === "REVISION_CONFLICT") throw error;
      notify(error instanceof Error?error.message:String(error));
      return undefined;
    }
  }
  function openAsset(asset: any) {
    const current=matter?.id===asset.matter ? matter : view?.state.matters.find(item=>item.id===asset.matter);
    const openPins=current && isFullMatter(current) ? current.pins : [];
    function time(tab: any,focus: any) {
      if (route.id) {setSection({kind:"time",tab,focus});setDialog(null);}
      else commitRoute({id:null,page:null,layer:null,workspace:"time",tab,focus});
    }
    if (asset.kind==="decision") return time("saved",asset);
    if (asset.kind==="scenario"&&asset.archived) return time("experiments",asset);
    if (asset.version && (!current || asset.historical || asset.kind==="clue" || asset.kind==="variable" || asset.kind==="scenario"&&!openPins.some(pin=>pin.id===asset.id))) return time("saved",{...asset,id:asset.version});
    if (!current) {notify("这条资产关联的原事项已删除。");return;}
    if (Number.isInteger(asset.layer)) return commitRoute({id:current.id,page:"board",layer:asset.layer,focus:asset});
    return commitRoute({id:current.id,page:"lab",layer:null,focus:asset});
  }
  function resetProfileRoute(message?: string) {
    blockedDraft.current=undefined;
    commitRoute({id:null,page:null,layer:null,workspace:"profile",tab:"data"}, message);
  }
  async function setMotionLevel(level: "full" | "soft" | "simple") {
    if (view?.demo) {
      await run({type:"profileAppearance",patch:{motionLevel:level,motion:level!=="simple"}});
      return;
    }
    setBrowserMotion(level);
    try {localStorage.setItem("prism.motion-level",level)} catch {notify("动效已应用，本次浏览结束后将恢复默认设置。")}
  }
  if (loadError) return V2El("main",{className:"fallback"},V2El("h1",null,online?"无法读取访客工作区":"无法读取本地演示"),V2El("p",null,loadError),V2El("button",{onClick:()=>location.reload()},"重新打开"));
  if (!view) return online
    ? V2El("main",{className:"fallback",role:"status"},startupStatus||"正在打开访客工作区…")
    : V2El("main",{className:"fallback","aria-busy":true},"正在准备演示…");
  const reconnecting=observed.connection==="reconnecting"?"事项连接中断，正在重连…":"";
  const atLibrary=active==="profile"||active==="time";
  const value={
    view,m:matter,run,api,refreshMatter:observed.refresh,notify,home,go,open,page,navigate,openAsset,appearance,setMotionLevel,resetProfileRoute,
    resumeDraft:blockedDraft.current?()=>home(true):undefined,
    assetTarget:route.focus,
    routeLayer:route.layer,openLayer:(index: any)=>commitRoute({id:route.id,page:"board",layer:index}),
    history:(tab: any="saved")=>{notify("");setDialog({kind:"history",tab});},
    judge:()=>setDialog({kind:"judge"}),
    assistant:()=>setDialog({kind:"bubble"}),
    expanded:!!matter&&Ze.get("prism.expanded").includes(matter.id),
    expand:()=>matter&&Ze.add("prism.expanded",matter.id),
  };
  const libraryTab=section?.tab??route.tab??"saved";
  const libraryFocus=section?.focus??route.focus;
  return V2El(T.Provider,{value:value as unknown as Session},
    V2El(V2ProfileAppearance,{settings:appearance}),
    // 顶栏用我方原设计（品牌、当前模块、演示三步进度、个人中心、认知时间机器）；首页与对话页自带顶栏
    (atLibrary || route.id && matter && page!=="chat") && V2El(Bar,{
      module:atLibrary?undefined:page==="lab"?"fork":"explore",
      stage:atLibrary?undefined:page==="lab"?undefined:route.layer!=null?ye[route.layer]?.name:"认知剖面"}),
    !route.id && atLibrary && V2El(V2WorkspacePage,{key:active+"-"+libraryTab,kind:active,tab:libraryTab,focus:libraryFocus}),
    !route.id && !atLibrary && V2El(Home,{key:active,draft:blockedDraft.current}),
    route.id && matter && V2El("div",{key:matter.id,className:"v2-workspace"},
      V2El("div",{className:"v2-workspace-content",hidden:atLibrary},page==="chat"?V2El(me):page==="board"?V2El(V2Board):V2El(V2LabPage)),
      atLibrary && V2El(V2WorkspacePage,{key:active+"-"+libraryTab,kind:active,tab:libraryTab,focus:libraryFocus})),
    route.id && !matter && (online
      ? V2El("main",{className:"fallback",role:"status"},reconnecting||"正在连接事项…")
      : V2El("main",{className:"fallback","aria-busy":true},"正在打开事项…")),
    matter && dialog?.kind==="judge"&&V2El(Ue,{close:()=>setDialog(null)}),
    matter && dialog?.kind==="bubble"&&V2El(Ke,{close:()=>setDialog(null)}),
    dialog?.kind==="history"&&V2El(He,{key:dialog.tab,initial:dialog.tab,close:()=>setDialog(null)}),
    V2El(k,{text:message||(matter&&!atLibrary?reconnecting:"")}));
}

