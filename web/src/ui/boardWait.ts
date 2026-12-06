/**
 * 认知剖面生成中的等待画面，叠加在比赛打包版（电脑、手机原稿）的剖面插画上，不改原有元素的样子。
 * 原稿自带一份 React，所以这里只接收传入的 React 和 createElement，不直接引用。
 * 步骤状态只来自后端投影：generation（board 链各步的任务状态）、status、missingMaterial 和已生成的节点。
 */
import type { Matter } from '@prism/shared/domain/types'

export const LOCK_HINT = '正在生成，完成后可查看'
export const SLOW_AFTER_MS = 60_000
/** 建链时写入、材料登记后改写的状态文案（worker/src/modules/b3/board.ts）。 */
const SEARCHING = '正在查找相关材料…'

type WaitMatter = Pick<Matter, 'id' | 'generating' | 'generation' | 'status' | 'missingMaterial' | 'clues'>
export type StepState = 'todo' | 'doing' | 'done' | 'failed' | 'skipped'
export interface WaitStep { id: 'search' | 'claims' | 'evidence'; label: string; state: StepState; note: string }
/**
 * waiting 第一批节点还没出来；filling 第一批已出来、链还在跑；
 * failed 链结束且没有节点；partial 链结束、有节点但有步骤失败；idle 无需提示。
 */
export interface BoardWait { phase: 'waiting' | 'filling' | 'failed' | 'partial' | 'idle'; steps: WaitStep[] }

const active = (status?: string) => status === 'pending' || status === 'running' || status === 'uncertain'

export function boardWait(matter: WaitMatter): BoardWait {
  const generation: Partial<Record<string, string>> = matter.generation ?? {}
  const statuses = Object.values(generation)
  // matter.generating 也包含助手提问等其他任务；有生成链时只看链上的状态。
  const running = statuses.length ? statuses.some(active) : matter.generating
  // 用户原话、待补充占位和历史引用在建链时就写入，不算模型生成出的节点；“可以试做”不落在任何一层。
  const generated = matter.clues.some(clue => clue.source === 'ai' && !clue.missingSlot && !clue.ref && clue.kind !== '可以试做')
  // 节点是逐个流出的，第一批任务结束才算第一批出来。
  const ready = generated && !active(generation.A3_1)
  const failed = statuses.includes('failed')
  const phase = running ? (ready ? 'filling' : 'waiting') : failed ? (ready ? 'partial' : 'failed') : 'idle'

  const searching = running && (!statuses.length || (statuses.every(status => status === 'pending') && matter.status === SEARCHING))
  const registered = /^已登记 \d+ 份材料/.exec(matter.status ?? '')?.[0]
  const search: Pick<WaitStep, 'state' | 'note'> = searching ? { state: 'doing', note: '' }
    : { state: 'done', note: matter.missingMaterial ? '暂未找到可核对的材料' : registered ?? '' }

  const batches = [generation.A3_1, generation.A3_2]
  const claims: Pick<WaitStep, 'state' | 'note'> = searching ? { state: 'todo', note: '' }
    : batches.some(active) ? { state: 'doing', note: generation.A3_1 === 'failed' ? '第一批没有成功，正在尝试下一批' : '' }
    : { state: batches.includes('failed') ? 'failed' : batches.every(status => status === 'completed') ? 'done' : 'todo', note: '' }

  const check = generation.A2
  const evidence: Pick<WaitStep, 'state' | 'note'> = searching ? { state: 'todo', note: '' }
    : active(check) ? { state: 'doing', note: '' }
    : check === 'failed' ? { state: 'failed', note: '' }
    : check !== 'completed' ? { state: 'todo', note: '' }
    : matter.missingMaterial ? { state: 'skipped', note: '没有可核对的材料' } : { state: 'done', note: '' }

  return { phase, steps: [
    { id: 'search', label: '检索知乎与全网材料', ...search },
    { id: 'claims', label: '整理主张与隐含假设', ...claims },
    { id: 'evidence', label: '核对证据', ...evidence },
  ] }
}

/** 按层给出是否暂时不能打开；counts 是各层不含待补充项的条数。 */
export function lockedLayers(matter: WaitMatter, counts: number[]): boolean[] {
  const { phase } = boardWait(matter)
  return counts.map(count => phase === 'waiting' || (phase === 'filling' && !count))
}

const STATE_WORDS: Record<StepState, string> = { todo: '等待中', doing: '进行中', done: '已完成', failed: '未成功', skipped: '已跳过' }

// 记录开始等待的时间，离开剖面页或刷新后 60 秒的提示仍按原来的起点计算。
const startTimes = new Map<string, number>()
const storageKey = (id: string) => 'prism.board-wait.' + id
function startedAt(id: string) {
  let value = startTimes.get(id)
  if (value === undefined) {
    try { value = Number(sessionStorage.getItem(storageKey(id))) || undefined } catch { /* 无痕模式 */ }
    value ??= Date.now()
    startTimes.set(id, value)
    try { sessionStorage.setItem(storageKey(id), String(value)) } catch { /* 无痕模式 */ }
  }
  return value
}
function forgetStart(id: string) {
  startTimes.delete(id)
  try { sessionStorage.removeItem(storageKey(id)) } catch { /* 无痕模式 */ }
}

interface WaitProps {
  React: Pick<typeof import('react'), 'useState' | 'useEffect' | 'useLayoutEffect' | 'useRef'>
  H: typeof import('react').createElement
  matter: WaitMatter
  /** 重发 board 命令：后端只把失败的步骤重新排队。 */
  retry: () => Promise<unknown>
  notify: (message: string) => void
  /** 等待画面里依次亮起的层名，按所在页面的层序和叫法传入。 */
  layerNames: string[]
}

/** 放在剖面插画的定位容器里；调用方用事项 id 作 key。 */
export function BoardWaitLayer({ React, H, matter, retry, notify, layerNames }: WaitProps) {
  const { phase, steps } = boardWait(matter)
  const waiting = phase === 'waiting'
  const [slow, setSlow] = React.useState(false)
  const [leaving, setLeaving] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const wasWaiting = React.useRef(waiting)

  React.useEffect(() => {
    setSlow(false)
    if (!waiting) {
      forgetStart(matter.id)
      return
    }
    const timer = setTimeout(() => setSlow(true), Math.max(0, startedAt(matter.id) + SLOW_AFTER_MS - Date.now()))
    return () => clearTimeout(timer)
  }, [matter.id, waiting])

  // 第一批节点出来后让等待层淡出，淡出期间不拦截点击。
  React.useLayoutEffect(() => {
    const fade = wasWaiting.current && !waiting && phase !== 'failed'
    wasWaiting.current = waiting
    setLeaving(fade)
    if (!fade) return
    const timer = setTimeout(() => setLeaving(false), 700)
    return () => clearTimeout(timer)
  }, [waiting])

  async function again() {
    if (busy) return
    setBusy(true)
    forgetStart(matter.id)
    try { await retry() } finally { setBusy(false) }
  }
  const retryButton = () => H('button', { type: 'button', className: 'prism-wait-retry', disabled: busy, onClick: again },
    busy ? '正在重试…' : '重试')
  const stepList = () => H('ol', { className: 'prism-wait-steps', 'aria-label': '生成步骤' },
    steps.map(step => H('li', { key: step.id, 'data-step': step.id, 'data-state': step.state },
      H('i', { 'aria-hidden': true }),
      H('span', null, step.label, step.note && H('small', null, step.note)),
      H('em', null, STATE_WORDS[step.state]))))
  const style = H('style', { key: 'style' }, CSS)

  if (waiting || leaving) {
    return H('div', { className: 'prism-wait' + (waiting ? '' : ' is-leaving'), 'data-phase': waiting ? 'waiting' : 'leaving',
      title: waiting ? LOCK_HINT : undefined, onClick: waiting ? () => notify(LOCK_HINT) : undefined },
    style,
    H('div', { className: 'prism-wait-mist', 'aria-hidden': true }, H('i'), H('i'), H('i')),
    H('div', { className: 'prism-wait-card' },
      H('div', { role: 'status' },
        H('strong', null, '正在生成认知剖面'),
        H('p', { className: 'prism-wait-time', 'data-slow': slow || undefined },
          slow ? '比平时慢一些，还在继续' : '通常需要约 30 秒')),
      H('div', { className: 'prism-wait-strata', 'aria-hidden': true },
        layerNames.map((name, index) => H('span', { key: name, style: { '--wait-i': index } as object }, name))),
      stepList(),
      H('p', { className: 'prism-wait-lock' }, '五层暂时不能打开，生成后即可查看')))
  }
  if (phase === 'failed') {
    return H('div', { className: 'prism-wait is-failed', 'data-phase': 'failed' },
      style,
      H('div', { className: 'prism-wait-card' },
        H('div', { role: 'alert' },
          H('strong', null, '这次没有生成出来'),
          H('p', { className: 'prism-wait-time' }, '重试只会重新执行失败的步骤')),
        stepList(),
        retryButton()))
  }
  if (phase === 'filling' || phase === 'partial') {
    return H('div', { className: 'prism-wait-bar', 'data-phase': phase },
      style,
      H('span', { role: 'status' }, phase === 'filling' ? '还在继续生成，空着的层稍后可打开' : '部分步骤失败，已有内容可以查看'),
      phase === 'partial' && retryButton())
  }
  return null
}

const CSS = `
#root .prism-wait{position:absolute;inset:0;z-index:8;display:grid;place-items:center;padding:8px;overflow:hidden;cursor:progress;isolation:isolate}
#root .prism-wait.is-failed{cursor:default;pointer-events:none}
#root .prism-wait.is-failed .prism-wait-card{pointer-events:auto}
#root .prism-wait.is-leaving{pointer-events:none;animation:prism-wait-out .7s ease forwards}
#root .prism-wait-mist{position:absolute;inset:0;z-index:-1;background:color-mix(in srgb,var(--surface,#faf6ee) 62%,transparent);
  -webkit-mask-image:radial-gradient(ellipse 72% 70% at 50% 50%,#000 58%,transparent 100%);mask-image:radial-gradient(ellipse 72% 70% at 50% 50%,#000 58%,transparent 100%)}
#root .prism-wait-mist i{position:absolute;width:75%;height:42%;border-radius:50%;filter:blur(28px);
  background:radial-gradient(closest-side,color-mix(in srgb,var(--primary,#2f6b5e) 42%,transparent),transparent);animation:prism-wait-drift 11s ease-in-out infinite alternate}
#root .prism-wait-mist i:nth-child(1){left:-12%;top:8%}
#root .prism-wait-mist i:nth-child(2){right:-18%;top:36%;animation-duration:14s;animation-delay:-5s;animation-direction:alternate-reverse}
#root .prism-wait-mist i:nth-child(3){left:12%;bottom:0;animation-duration:17s;animation-delay:-9s}
#root .prism-wait-card{box-sizing:border-box;width:min(360px,100%);max-height:100%;overflow:auto;display:flex;flex-direction:column;gap:9px;
  padding:14px 18px;border:1px solid var(--line,#cdd8cc);border-radius:16px;text-align:center;color:var(--ink,#1f332d);
  background:color-mix(in srgb,var(--surface,#faf6ee) 94%,transparent);box-shadow:0 14px 40px rgb(24 62 52 / 18%);font-family:var(--font-sans,system-ui,sans-serif)}
#root .prism-wait-card strong{display:block;font-family:var(--font-cn-serif,var(--font-sans,serif));font-size:20px;line-height:1.35;color:var(--primary-deep,#173e34)}
#root .prism-wait-card p{margin:0;font-size:13px;line-height:1.5;color:var(--muted,#566b62)}
#root .prism-wait-time[data-slow]{font-weight:650;color:var(--ink,#1f332d)}
#root .prism-wait-strata{display:flex;flex-direction:column;align-items:center;gap:2px}
#root .prism-wait-strata span{display:block;width:calc(52% + var(--wait-i) * 9%);height:15px;line-height:15px;font-size:11px;letter-spacing:.2em;
  color:var(--primary-deep,#173e34);border-radius:48% 52% 44% 56% / 70% 62% 38% 30%;opacity:.55;
  background:linear-gradient(100deg,color-mix(in srgb,var(--primary,#2f6b5e) 12%,transparent),color-mix(in srgb,var(--primary,#2f6b5e) 38%,transparent) 55%,color-mix(in srgb,var(--primary,#2f6b5e) 14%,transparent));
  background-size:220% 100%;animation:prism-wait-glow 3s ease-in-out infinite;animation-delay:calc(var(--wait-i) * .42s)}
#root .prism-wait-steps{list-style:none;margin:0;padding:0;text-align:left}
#root .prism-wait-steps li{display:grid;grid-template-columns:16px minmax(0,1fr) auto;align-items:center;column-gap:8px;margin:0;padding:3px 0;font-size:14px;line-height:1.4}
#root .prism-wait-steps li span small{display:block;font-size:12px;color:var(--muted,#566b62)}
#root .prism-wait-steps li em{font-style:normal;font-size:12px;color:var(--muted,#566b62)}
#root .prism-wait-steps li i{box-sizing:border-box;width:12px;height:12px;border-radius:50%;border:1.5px solid var(--line-strong,#9bb0a3);justify-self:center}
#root .prism-wait-steps li[data-state=doing] i{border-color:var(--primary,#2f6b5e);border-top-color:transparent;animation:prism-wait-spin 1.1s linear infinite}
#root .prism-wait-steps li[data-state=done] i{border-color:var(--primary,#2f6b5e);background:var(--primary,#2f6b5e)}
#root .prism-wait-steps li[data-state=failed] i{border-color:#a5483a;background:#a5483a}
#root .prism-wait-steps li[data-state=failed] em{color:#a5483a}
#root .prism-wait-steps li[data-state=todo],#root .prism-wait-steps li[data-state=skipped]{opacity:.62}
#root .prism-wait-card .prism-wait-lock{padding-top:6px;border-top:1px dashed var(--line,#cdd8cc);font-size:12px}
#root .prism-wait-retry{flex:none;min-height:40px;padding:6px 22px;border:1px solid var(--primary,#2f6b5e);border-radius:999px;cursor:pointer;
  font:inherit;font-size:14px;color:var(--primary-deep,#173e34);background:var(--surface-solid,#faf6ee)}
#root .prism-wait-retry:disabled{opacity:.6;cursor:default}
#root .prism-wait-card .prism-wait-retry{align-self:center}
#root .prism-wait-bar{position:absolute;z-index:8;bottom:8px;left:50%;transform:translateX(-50%);box-sizing:border-box;width:max-content;max-width:calc(100% - 16px);
  display:flex;align-items:center;gap:12px;padding:6px 14px;border:1px solid var(--line,#cdd8cc);border-radius:999px;font-size:13px;line-height:1.4;
  color:var(--ink,#1f332d);background:color-mix(in srgb,var(--surface,#faf6ee) 94%,transparent);box-shadow:0 6px 18px rgb(24 62 52 / 14%)}
#root .prism-wait-bar .prism-wait-retry{min-height:32px;padding:3px 14px}
@keyframes prism-wait-drift{from{transform:translate3d(-8%,-4%,0) scale(.92)}to{transform:translate3d(16%,7%,0) scale(1.12)}}
@keyframes prism-wait-glow{0%,60%,100%{opacity:.45;background-position:100% 0}28%{opacity:1;background-position:0 0}}
@keyframes prism-wait-spin{to{transform:rotate(360deg)}}
@keyframes prism-wait-out{to{opacity:0;visibility:hidden}}
@media (max-height:560px){#root .prism-wait-strata{display:none}#root .prism-wait-card{gap:6px;padding-block:10px}}
@media (prefers-reduced-motion:reduce){
  #root .prism-wait,#root .prism-wait *{animation:none!important}
  #root .prism-wait.is-leaving{display:none}
  #root .prism-wait-strata span{opacity:.8}
  #root .prism-wait-steps li[data-state=doing] i{border-top-color:var(--primary,#2f6b5e);background:color-mix(in srgb,var(--primary,#2f6b5e) 35%,transparent)}
}
html[data-v2-motion=off] #root .prism-wait,html[data-v2-motion=off] #root .prism-wait *{animation:none!important}
html[data-v2-motion=off] #root .prism-wait.is-leaving{display:none}
`
