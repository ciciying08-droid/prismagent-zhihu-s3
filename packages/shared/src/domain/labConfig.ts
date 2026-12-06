import { uid } from './id.ts'
import type { Note, OfflineCondition, LabVariableSpec } from './types.ts'

export const LAB_CONDITION_LIMIT = 8
export const LAB_ROUTE_LIMIT = 3

export function configurationIssue(routes: Note[], conditions: OfflineCondition[]) {
  if (routes.length < 2 || routes.length > LAB_ROUTE_LIMIT) return { reason:'route_count' } as const
  if (conditions.length < 1 || conditions.length > LAB_CONDITION_LIMIT) return { reason:'condition_limit' } as const
  const distinct = (values: string[]) => new Set(values).size === values.length
  const routeIds = new Set(routes.map(r => r.id))
  if (routeIds.size !== routes.length || !distinct(routes.map(r => r.text.trim())) ||
      routes.some(r => !r.text.trim())) return { field:'routes' } as const
  if (!distinct(conditions.map(c => c.id)) || !distinct(conditions.map(c => c.label.trim())) ||
      conditions.some(c => routeIds.has(c.id) || !c.label.trim() || c.values.some(v => !v.trim()) ||
        c.values[0].trim() === c.values[1].trim())) return { field:'conditions' } as const
}

/** 服务端用本事项已解析的来源映射分配编号。请求中的编辑器临时 ID 不作持久主键。 */
export function allocateConfiguredRows<T extends {id: string}>(rows: T[], resolveSource: (id: string) => string | undefined): T[] {
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw Error('配置来源编号重复。')
  const allocated = new Set<string>()
  return rows.map(row => {
    const id = resolveSource(row.id) ?? uid()
    if (allocated.has(id)) throw Error('配置来源编号重复。')
    allocated.add(id)
    return {...row, id}
  })
}

export function validNumberVariable(spec: Pick<LabVariableSpec, 'kind' | 'min' | 'max' | 'initial'>) {
  if (spec.kind !== 'number') return true
  return typeof spec.min === 'number' && Number.isFinite(spec.min) &&
    typeof spec.max === 'number' && Number.isFinite(spec.max) && spec.min <= spec.max &&
    (spec.initial === null || (typeof spec.initial === 'number' && Number.isFinite(spec.initial)))
}
