/**
 * 长期档案的纯数据规则：类别目录、关键词预选、了解清单合并与主题设置。
 * 由 web/src/v2/profileState.ts 迁入（T02 共享纯计算，前后端同一份）。
 * 浏览器 API（IndexedDB、Blob、FileReader、React hook）与依赖本地适配器的状态函数
 * （V2ProfileState、备份导入导出）仍留在 web，不在这里。
 *
 * 注意：本文件与 rules.ts 互相引用（rules 的 known() 用 V2ProfileChecklist，
 * 本文件的 V2ProfileChecklist 用 rules 的 slots）。两边都只在函数体内取值，
 * 模块顶层不立即使用对方导出，因此不会触发 TDZ。
 */
import { slots } from './rules.ts'

// shared 的 tsconfig 只启用 ES2022 lib（不含 DOM / Node 类型），这里声明本模块用到的
// 平台全局；运行时由 Node 24、Workers 与浏览器提供，不需要 polyfill。
declare const structuredClone: <T>(value: T) => T

export const V2ProfileCategories = [
  {id:"background",name:"基本个人背景",example:"例如，当前常住城市、生活阶段",terms:"城市 搬家 位置 地区 家庭 居住 通勤"},
  {id:"education",name:"教育经历",example:"例如，专业、研究方向、训练经历",terms:"升学 学位 学习 课程 专业 导师 研究 科研 选题 问卷 论文 学校"},
  {id:"career",name:"职业经历",example:"例如，做过的岗位、项目或行业",terms:"职业 工作 转岗 岗位 求职 团队 晋升 实习 规划 运营 产品 就业 招聘"},
  {id:"skills",name:"个人技能",example:"例如，熟悉的方法、擅长的工具",terms:"技能 能力 工作 项目 学习 研究 选题 岗位 分析 方法 数据"},
  {id:"goals",name:"长期目标",example:"例如，想在未来几年达成什么",terms:"长期 目标 规划 未来 成长 发展 选择"},
  {id:"interests",name:"兴趣与偏好",example:"例如，偏好的学习或工作方式",terms:"兴趣 偏好 方向 选择 适合 学习 工作"},
  {id:"values",name:"价值观及决策优先级",example:"例如，稳定性、成长空间或自由度",terms:"价值 优先 取舍 权衡 稳定 成长 选择 决策"},
  {id:"risk",name:"风险接受程度",example:"例如，可接受的试错周期或预算",terms:"试错 风险 投资 收益 预算 成本 不确定 稳妥"},
  {id:"constraints",name:"长期现实限制",example:"例如，有限的时间、预算或地点",terms:"现实 限制 通勤 时间 期限 提交 八周 预算 地点 照顾 交接 返工 合同"},
  {id:"memory",name:"希望 Agent 记住的信息",example:"例如，希望在类似问题中参考的背景",terms:""},
];
export const V2LegacyProfileCategories: Record<string, string>={limit:"constraints",deadline:"constraints",experience:"background",reason:"values",lean:"interests"};
export function V2ProfileCategory(entry: any) {
  const id=entry.category??V2LegacyProfileCategories[entry.slot];
  return V2ProfileCategories.find((category: any)=>category.id===id)??V2ProfileCategories[0];
}
export function V2ProfileCategoryLabel(entry: any) {
  return V2ProfileCategory(entry).name;
}

export function V2ProfileSuggestions(profiles: any, topic: any) {
  const query=topic.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu,"");
  if (!query) return [];
  const generic=new Set(["现在","准备","考虑","还是","是否","希望","可以","一下","选择","喜欢","之间","我想","目前","一个","需要","自己","这个","应该","职业","工作","优先","使用","比如","情况","未来","比较","目前"]);
  const queryChars=Array.from(query);
  const fragments=new Set(queryChars.slice(1).map((letter: any,index: any)=>queryChars[index]+letter).filter((term: any)=>!generic.has(term)));
  return profiles.map((profile: any)=>{
    const category=V2ProfileCategory(profile);
    const body=profile.text.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu,"");
    const common=[...fragments].filter((term: any)=>body.includes(term)).length;
    const topical=category.terms.split(" ").filter((term: any)=>term&&query.includes(term)).length;
    const familiar=!profile.category && (["reason","lean"].includes(profile.slot)||profile.slot==="deadline"&&/(周|月|年|之前|截止)/.test(topic));
    const exact=body.length>=4 && (query.includes(body)||body.includes(query));
    return {profile,score:(exact?6:0)+Math.min(common,4)*2+Math.min(topical,3)+(familiar?3:0)};
  }).filter((item: any)=>item.score>=2).sort((a: any,b: any)=>b.score-a.score).slice(0,5).map((item: any)=>item.profile.id);
}
export function V2ProfileForDecision(profiles: any,topic: any,selected: any) {
  const ids=Array.isArray(selected)?selected:V2ProfileSuggestions(profiles,topic);
  return structuredClone(profiles.filter((profile: any)=>ids.includes(profile.id)));
}
export function V2ProfileChecklist(matter: any) {
  const pairs=matter.profiles.filter((entry: any)=>Object.hasOwn(slots,entry.slot)).map((entry: any)=>[entry.slot,entry.text]);
  // A single user-selected standing constraint can answer the demo's existing checklist slot.
  const constraints=matter.profiles.filter((entry: any)=>entry.category==="constraints" && !entry.slot);
  if (constraints.length===1 && !pairs.some(([slot]: any)=>slot==="limit")) pairs.push(["limit",constraints[0].text]);
  return {...Object.fromEntries(pairs),...matter.known};
}

export function V2ProfileRetractSlot(matter: any,slot: any) {
  const mapped=matter.profiles.filter((entry: any)=>entry.category==="constraints"&&!entry.slot);
  const supplement=slot==="limit"&&mapped.length===1&&!matter.profiles.some((entry: any)=>entry.slot==="limit")?mapped[0].id:null;
  return matter.profiles.filter((entry: any)=>entry.slot!==slot&&entry.id!==supplement);
}

export const V2ProfileThemeDefaults = Object.freeze({preset:"lavender",accent:"",opacity:22,blur:8,motion:true});
export function V2ProfileThemeNormalize(raw: any) {
  const level=raw?.motionLevel;
  const motionLevel=level==="full"||level==="soft"||level==="simple"
    ? level : raw?.motion===false ? "simple" : "full";
  return {...V2ProfileThemeDefaults,motionLevel,motion:motionLevel!=="simple"};
}

export const V2ProfileBackupType="PrismAgent.local-backup";
export const V2ProfileImageTypes=new Set(["image/png","image/jpeg","image/webp"]);
export function V2ProfileImageSignature(bytes: any,type: any) {
  if (type==="image/png") return [137,80,78,71,13,10,26,10].every((byte: any,index: any)=>bytes[index]===byte);
  if (type==="image/jpeg") return bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
  if (type==="image/webp") return [82,73,70,70,87,69,66,80].every((byte: any,index: any)=>bytes[index+(index>=4?4:0)]===byte);
  return false;
}
