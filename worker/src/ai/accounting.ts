import type { MetricsDO, TurnMetricRow } from '../do/metrics'
import type { Receipt } from './attempt'

export interface AttemptAccounting {
  runId: string
  reserved: boolean
  usage: Receipt
  metric: TurnMetricRow
}

/** The owner commits this content-free record with the output and replays it before purging Pi. */
export async function settleCommittedAttempt(metrics: DurableObjectStub<MetricsDO>, record: AttemptAccounting) {
  const cost = record.reserved ? (await metrics.settle({ ...record.usage, runId: record.runId })).actualCostMicroCny : 0
  const { inputTokens, cachedInputTokens, outputTokens } = record.usage
  await metrics.writeTurnMetric({
    ...record.metric, runId: record.runId, inputTokens: inputTokens ?? undefined,
    cachedInputTokens: cachedInputTokens ?? undefined, outputTokens: outputTokens ?? undefined,
    costMicroCny: cost ?? undefined,
  })
}
