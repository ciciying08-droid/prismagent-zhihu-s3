import { scenarioGuides } from '@prism/shared/domain/scenarios'
import type { Scenario } from '@prism/shared/domain/types'
import type { SqlExecutor } from '../../store/schema'

export function sampleMetrics(sql: SqlExecutor, matterId: string) {
  const matter = sql.exec('SELECT scenario,original_topic FROM matter_state WHERE matter_id=?', matterId).one()
  const guide = scenarioGuides[matter.scenario as Scenario]
  return matter.original_topic === guide.prompt ? guide.metrics : []
}
