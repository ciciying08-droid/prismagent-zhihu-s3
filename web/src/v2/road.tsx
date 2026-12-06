/**
 * 岔路实验室的道路图。
 * 来源：队友 v2 修改版（docx/prd/椰椰稿/prismagent-v2(1).html）中直接写入打包文件的代码，2026-11-26 迁入源码。
 * 仍是 createElement 写法、未加类型；后续逐步改成 TSX。
 */
import * as l from 'react'
import { useMedia } from '../ui/useMedia'

export const V2RoadEl = l.createElement;
export const V2RoadWidth = 800;
export const V2RoadHeight = 425;
export const V2RoadPalettes = [
  { near: "#475953", far: "#8c9d94", accent: "#40584f", edge: "#bdccc4", change: "#eee9dd", shadow: "#495f57" },
  { near: "#46554f", far: "#788aad", accent: "#4f628e", edge: "#abbcdb", change: "#dfeaff", shadow: "#495c55" },
  { near: "#434e4a", far: "#5b6964", accent: "#414f4a", edge: "#bfc7c3", change: "#eee8dc", shadow: "#4a5a54" }
];
export const V2RoadCheckpoints = [
  { kind: "condition", title: "关键条件", icon: "M12 4 20 12l-8 8-8-8 8-8Zm0 6v4" },
  { kind: "verification", title: "风险与待验证", icon: "M12 4 21 19H3L12 4Zm0 6v3.5m0 2.7v.1" },
  { kind: "outlook", title: "阶段结果", icon: "M6 20V5c4-4 8 3 13 0v9c-5 3-9-4-13 0" }
];

export function V2RoadIcon({ index, size = 15 }: any) {
  return V2RoadEl("svg", {
    width:size, height:size, viewBox:"0 0 24 24", fill:"none", stroke:"currentColor",
    strokeWidth:1.8, strokeLinecap:"round", strokeLinejoin:"round", "aria-hidden":true,
  }, V2RoadEl("path",{d:V2RoadCheckpoints[index]?.icon??V2RoadCheckpoints[0].icon}));
}

export function V2RoadPath(points: any, close: any = false) {
  const path = points.map(([x,y]: any,index: any)=>`${index?"L":"M"}${x.toFixed(1)} ${y.toFixed(1)}`).join("");
  return close ? path+"Z" : path;
}

export function V2RoadCurve(target: any, index: any, count: any) {
  const offset=target-400;
  const middle = count===3&&index===1;
  const bends = [400, middle?364:400, middle?428:target-offset*.1, target];
  const depth = [315, 255, 184, 90];
  const at = (t: any) => {
    const s=1-t;
    const weights=[s**3,3*s*s*t,3*s*t*t,t**3];
    return [bends,depth].map((values: any)=>values.reduce((total: any,value: any,i: any)=>total+value*weights[i],0));
  };
  const edgeAt=(t: any,side: any) => {
    const [x,y]=at(t);
    const width=11+27*(1-t)**1.4;
    return [x+width*side,y];
  };
  const samples=Array.from({length:37},(_: any,step: any)=>step/36);
  const edges=[-1,1].map((side: any)=>samples.map((t: any)=>edgeAt(t,side)));
  return {
    at, edgeAt,
    band:V2RoadPath([...edges[0],...[...edges[1]].reverse()],true),
    shoulder:V2RoadPath([...samples.map((t: any)=>edgeAt(t,-1.12)),...[...samples].reverse().map((t: any)=>edgeAt(t,1.12))],true),
    edges:edges.map((points: any)=>V2RoadPath(points)),
  };
}

export const V2RoadLandmarks = {
  hills:[
    "M0 114C60 96 84 102 123 73 178 33 235 42 294 97 324 114 344 112 391 116L391 172H0Z",
    "M0 138C65 128 101 141 148 114 194 87 239 102 292 121 325 133 370 130 400 138V183H0Z",
    "M800 118C744 85 716 89 680 64 642 37 589 47 550 83 514 118 466 119 402 129V178H800Z",
    "M800 153C746 154 722 148 682 134 618 111 589 115 541 130 502 142 468 144 413 149V183H800Z"
  ],
  contours:[
    "M-37 198C28 171 77 205 132 192S217 153 282 170 337 180 368 158",
    "M-40 215C22 189 77 224 139 205S212 172 278 186 341 193 379 174",
    "M-37 230C30 207 79 237 140 219S222 189 273 201 340 206 368 192",
    "M-38 247C25 227 80 254 154 229S232 211 270 216 330 220 351 211",
    "M-38 267C32 257 86 269 146 250S232 222 281 232 332 237 352 224",
    "M-38 290C31 274 83 288 144 272S237 242 289 250 326 255 347 239",
    "M-29 316C27 296 73 312 136 298S215 258 266 266 321 275 347 255",
    "M-10 347C40 328 83 336 153 320S224 279 278 300 324 299 343 285",
    "M-34 377C20 346 79 365 158 346S230 314 282 336 320 332 333 315",
    "M839 194C776 174 720 200 681 191S596 149 535 164 464 181 433 162",
    "M830 212C783 188 711 218 670 207S589 172 542 180 480 195 438 176",
    "M830 229C769 206 710 234 661 222S602 187 537 195 482 211 446 195",
    "M831 248C783 232 718 248 659 238S593 204 539 210 486 224 450 210",
    "M821 272C754 251 717 273 655 255S577 220 527 229 481 243 448 231",
    "M831 294C766 271 720 292 647 272S571 240 523 250 492 263 458 253",
    "M831 320C775 304 718 313 651 296S581 257 523 271 484 283 460 268",
    "M833 351C768 323 706 329 638 312S578 284 529 296 491 311 466 294",
    "M839 376C785 355 717 356 657 339S599 312 537 321 493 342 473 319"
  ]
};

export function V2RoadBackdrop({id}: any) {
  return V2RoadEl("g",{className:"v2-road-backdrop"},
    V2RoadEl("rect",{width:800,height:425,fill:`url(#${id}-sky)`}),
    V2RoadEl("ellipse",{cx:401,cy:110,rx:292,ry:89,fill:`url(#${id}-haze)`}),
    V2RoadLandmarks.hills.map((path: any,index: any)=>V2RoadEl("path",{key:index,d:path,fill:["#e8e5de","#e5e1d9","#eae7e0","#e4e1d9"][index],opacity:.65})),
    V2RoadEl("path",{d:"M0 125C102 133 220 142 399 126c163-14 305 5 401 0v299H0Z",fill:`url(#${id}-surface)`}),
    V2RoadEl("g",{className:"v2-road-grid",clipPath:`url(#${id}-ground)`},
      [-690,-470,-260,-90,60,190,300,400,500,610,740,890,1060,1270,1490].map((x: any)=>V2RoadEl("path",{key:x,d:`M399 118 ${x} 426`})),
      [145,160,178,201,228,261,305,358,424].map((y: any)=>V2RoadEl("path",{key:y,d:`M0 ${y}H800`}))
    ),
    V2RoadEl("g",{className:"v2-road-contours"},
      V2RoadLandmarks.contours.map((path: any,index: any)=>V2RoadEl("path",{key:index,d:path,opacity:index%3===2?.43:.72}))
    ),
    V2RoadEl("g",{className:"v2-road-survey"},
      [[82,169],[722,169],[117,259],[688,245],[209,163],[616,146],[116,347],[682,350],[45,303],[751,298]].map(([x,y]: any,i: any)=>
        V2RoadEl("path",{key:i,d:`M${x-4} ${y}h8m-4-4v8`}))
    )
  );
}

export function V2RoadDeck({id,road,onClick}: any) {
  const {index,curve,palette,route,isActive,isChanged,isHovered} = road;
  const highlighted = isActive || isChanged || isHovered;
  const stripes=[.066,.18,.292,.403,.513,.614,.709,.801,.886,.961];
  return V2RoadEl("g",{className:["v2-road-path",isActive&&"is-active",isChanged&&"is-changed",isHovered&&"is-hovered"].filter(Boolean).join(" "),
      "data-route":route.id,style:{"--road-hue":palette.accent,"--road-light":palette.change}},
    V2RoadEl("path",{d:curve.shoulder,fill:palette.shadow,opacity:.23,transform:"translate(0 4)",pointerEvents:"none"}),
    V2RoadEl("path",{d:curve.shoulder,fill:palette.edge,stroke:palette.shadow,strokeOpacity:.2,strokeWidth:.8,pointerEvents:"none"}),
    V2RoadEl("path",{className:"v2-road-tarmac",d:curve.band,fill:`url(#${id}-road-${index})`,pointerEvents:"none"}),
    V2RoadEl("path",{className:"v2-road-path-light",d:curve.band,fill:palette.change,pointerEvents:"none"}),
    curve.edges.map((path: any,index: any)=>V2RoadEl("path",{key:index,d:path,fill:"none",stroke:palette.change,strokeWidth:index===0?1.6:1.1,opacity:highlighted?.65:.46,pointerEvents:"none"})),
    V2RoadEl("g",{pointerEvents:"none",className:"v2-road-stripes",fill:"none",stroke:"#fff",strokeLinecap:"round"},
      stripes.map((start: any,i: any)=> {
        const end = Math.min(1,start+.042-.017*start);
        return V2RoadEl("path",{key:start,d:V2RoadPath([curve.at(start),curve.at((start+end)/2),curve.at(end)]),strokeWidth:2.8-1.5*start,opacity:isActive?.87:.66+i*.012});
      })
    ),
    [.27,.58,.89].flatMap((t: any,marker: any)=>[-1,1].map((side: any)=>{
      const [x,y]=curve.edgeAt(t,side*1.08);
      const height=7-4*t;
      return V2RoadEl("path",{key:marker+":"+side,d:`M${x.toFixed(1)} ${y.toFixed(1)}v-${height.toFixed(1)}`,stroke:palette.change,strokeWidth:1.5,opacity:.78,strokeLinecap:"round",pointerEvents:"none"});
    })),
    onClick && V2RoadEl("path",{className:"v2-road-hit",d:curve.band,fill:"transparent","data-route":route.id,onClick,pointerEvents:"all"})
  );
}

export function V2RoadForeground({id}: any) {
  const base="M362 309C363 339 350 381 335 425H465C450 381 437 339 438 309C428 319 420 323 400 323S372 319 362 309Z";
  return V2RoadEl("g",{className:"v2-road-trunk",pointerEvents:"none"},
    V2RoadEl("path",{d:base,fill:"#3e4d47",stroke:"#8a9c93",strokeWidth:9,strokeLinejoin:"round",transform:"translate(0 3)",opacity:.20}),
    V2RoadEl("path",{d:base,fill:`url(#${id}-trunk)`}),
    V2RoadEl("path",{d:"M362 311c1 32-12 75-27 114m103-114c-1 32 12 75 27 114",stroke:"#e0dace",strokeWidth:2,fill:"none"}),
    V2RoadEl("path",{d:"M400 328v9m0 12v13m0 16v16m0 18v13",stroke:"#fbf9f5",strokeWidth:3.5,strokeOpacity:.8,fill:"none",strokeLinecap:"round"}),
    V2RoadEl("path",{d:"M363 381 437 381l-4-12h-66z",fill:"#f4f1eb",opacity:.78}),
    V2RoadEl("path",{d:"M348 387H452",stroke:"#f4f1eb",opacity:.62,strokeWidth:.7})
  );
}

export function V2LabRoad({plans = [],active,point,changed = [],onSelect}: any) {
  const id = "v2-road-"+l.useId().replace(/[^\w-]/g,"");
  const [hovered,setHovered]=l.useState<any>(null);
  const smallScreen = useMedia('(max-width: 400px)')
  const compact = smallScreen && plans.length === 3
  if (!plans.length) return null;
  const endpoints=plans.length===1?[400]:plans.length===2?[188,612]:[140,400,660];
  const roads=plans.slice(0,3).map((plan: any,index: any)=>{
    const palette=V2RoadPalettes[index];
    const route=plan.route;
    return {
      ...plan,route,index,palette,end:endpoints[index],curve:V2RoadCurve(endpoints[index],index,Math.min(plans.length,3)),
      isActive:active===route.id,isChanged:changed instanceof Set?changed.has(route.id):changed.includes(route.id),
      isHovered:hovered===route.id,
    };
  });
  const choose = (routeId: any,nodeId?: any) => onSelect?.(routeId,nodeId??null);
  const svg = V2RoadEl("svg",{className:"v2-road-picture",viewBox:`0 0 ${V2RoadWidth} ${V2RoadHeight}`,preserveAspectRatio:"none","aria-hidden":true},
    V2RoadEl("defs",null,
      V2RoadEl("linearGradient",{id:id+"-sky",x2:"0",y2:"1",gradientUnits:"objectBoundingBox"},
        V2RoadEl("stop",{stopColor:"#fbf8f3"}),V2RoadEl("stop",{offset:"1",stopColor:"#f3efe8"})),
      V2RoadEl("linearGradient",{id:id+"-surface",x2:"0",y2:"1",gradientUnits:"objectBoundingBox"},
        V2RoadEl("stop",{stopColor:"#f4f2ed",stopOpacity:.36}),V2RoadEl("stop",{offset:".45",stopColor:"#ece9e0"}),V2RoadEl("stop",{offset:"1",stopColor:"#e7e3d9"})),
      V2RoadEl("radialGradient",{id:id+"-haze"},V2RoadEl("stop",{stopColor:"#fcfbf8",stopOpacity:.95}),V2RoadEl("stop",{offset:"1",stopColor:"#fcfbf8",stopOpacity:0})),
      V2RoadEl("linearGradient",{id:id+"-trunk",x2:"0",y2:"1",gradientUnits:"objectBoundingBox"},
        V2RoadEl("stop",{stopColor:"#52615c"}),V2RoadEl("stop",{offset:"1",stopColor:"#404b47"})),
      V2RoadEl("clipPath",{id:id+"-ground"},V2RoadEl("path",{d:"M0 127C112 137 234 140 399 127c175-12 295 4 401 1v297H0Z"})),
      V2RoadEl("linearGradient",{id:id+"-fade",x2:"0",y2:"1",gradientUnits:"objectBoundingBox"},
        V2RoadEl("stop",{offset:".12",stopColor:"#000"}),V2RoadEl("stop",{offset:".76",stopColor:"#fff"})),
      V2RoadEl("mask",{id:id+"-fog"},V2RoadEl("rect",{width:800,height:425,fill:`url(#${id}-fade)`})),
      roads.map(({index,palette}: any)=>V2RoadEl("linearGradient",{key:index,id:`${id}-road-${index}`,x2:"0",y2:"1",gradientUnits:"objectBoundingBox"},
        V2RoadEl("stop",{stopColor:palette.far}),V2RoadEl("stop",{offset:"1",stopColor:palette.near})))
    ),
    V2RoadEl(V2RoadBackdrop,{id}),
    V2RoadEl("g",{className:"v2-road-fog",mask:`url(#${id}-fog)`,pointerEvents:"none"},V2RoadEl("path",{d:"M0 351C129 347 285 348 400 364c145 19 287 1 400-11v72H0Z",fill:"#d6d0c1",opacity:.26})),
    roads.map((road: any)=>V2RoadEl("g",{key:road.route.id,onMouseEnter:()=>setHovered(road.route.id),onMouseLeave:()=>setHovered(null)},
      V2RoadEl(V2RoadDeck,{id,road,onClick:onSelect?()=>choose(road.route.id):undefined}))),
    V2RoadEl(V2RoadForeground,{id}),
    roads.map(({end,route,palette}: any)=>V2RoadEl("g",{key:route.id,fill:"none",stroke:palette.accent,opacity:.56,pointerEvents:"none"},
      V2RoadEl("path",{d:`M${end} 90V72`,strokeWidth:1.2,strokeDasharray:"2 2"}),
      V2RoadEl("circle",{cx:end,cy:90,r:4,fill:palette.change,strokeWidth:1.1})))
  );
  return V2RoadEl("figure",{className:"v2-road-figure","aria-label":"决策道路与关键节点"},
    V2RoadEl("div",{className:"v2-road-scene"+(compact?" is-compact-three":"")},
      svg,
      roads.map(({curve,route,end,palette,index,checkpoints,subtitle,isActive,isChanged}: any)=> {
        const pathLabel = "路线 "+String.fromCharCode(65+index);
        const assets={"--road-accent":palette.accent,"--road-wash":palette.change};
        return V2RoadEl(l.Fragment,{key:route.id},
          V2RoadEl("button",{type:"button",className:"v2-road-sign","data-route":route.id,style:{...assets,"--road-x":(end/V2RoadWidth*100)+"%"},
            "aria-pressed":isActive&&!point,"aria-label":"查看"+pathLabel+" "+route.text,title:route.text,
            onFocus:()=>setHovered(route.id),onBlur:()=>setHovered(null),onMouseEnter:()=>setHovered(route.id),onMouseLeave:()=>setHovered(null),
            onClick:()=>choose(route.id)},
            V2RoadEl("span",{className:"v2-road-sign-index"},pathLabel),
            V2RoadEl("strong",null,route.text),
            subtitle && V2RoadEl("small",null,subtitle)
          ),
          checkpoints?.slice(0,3).map((checkpoint: any,checkpointIndex: any)=>{
            const [x,y]=curve.at([.39,.635,.827][checkpointIndex]);
            const metadata=V2RoadCheckpoints[checkpointIndex];
            const selected=isActive&&point===checkpoint.id;
            const caption=checkpoint.label&&checkpoint.label!==metadata.title?metadata.title+" · "+checkpoint.label:metadata.title;
            const position = {...assets,"--road-x":(x/V2RoadWidth*100)+"%","--road-y":(y/V2RoadHeight*100)+"%"};
            const button = V2RoadEl("button",{key:checkpoint.id,type:"button",
              className:["v2-road-node",isChanged&&"is-changed",isActive&&"is-route-active"].filter(Boolean).join(" "),
              "data-route":route.id,"data-point":checkpoint.id,"data-state":checkpoint.state??"unknown","data-kind":checkpoint.kind??metadata.kind,
              style:compact ? {...position, marginLeft:checkpointIndex===0?(index-1)*9:0, marginTop:[10,5,0][checkpointIndex]} : position,
              "aria-pressed":selected,"aria-label":pathLabel+" "+route.text+" · "+caption,title:caption,
              onFocus:()=>setHovered(route.id),onBlur:()=>setHovered(null),onMouseEnter:()=>setHovered(route.id),onMouseLeave:()=>setHovered(null),
              onClick:()=>choose(route.id,checkpoint.id)},compact ? null : V2RoadEl(V2RoadIcon,{index:checkpointIndex}));
            if (!compact) return button;
            // Keep the marker on the frozen curve. Only its transparent button moves.
            return V2RoadEl(l.Fragment,{key:checkpoint.id},
              button,
              V2RoadEl("span",{className:"v2-road-marker"+(isChanged?" is-changed":""),
                "data-state":checkpoint.state??"unknown",style:position,"aria-hidden":true},
                V2RoadEl(V2RoadIcon,{index:checkpointIndex})));
          })
        );
      }),
      V2RoadEl("div",{className:"v2-road-origin"},V2RoadEl("span",{"aria-hidden":true}),"当前决策")
    ),
    V2RoadEl("figcaption",{className:"v2-road-legend"},
      V2RoadCheckpoints.map((checkpoint: any,index: any)=>V2RoadEl("span",{key:checkpoint.kind},V2RoadEl(V2RoadIcon,{index,size:15}),checkpoint.title)))
  );
}

