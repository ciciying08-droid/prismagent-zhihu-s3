import type { MetricSql } from './0002_unique_metric_run.mjs'

const fields = {
  A1: new Set(['next_question', 'next_question.title', 'next_question.slot', 'next_question.why',
    'next_question.options', 'next_question.options.text', 'next_question.options.alone', 'next_question.multi',
    'ask_user', 'reflection', 'notes', 'notes.slot', 'notes.value', 'notes.source_message_id', 'notes.status',
    'utterance_kind', 'understanding', 'understanding_reason', 'enough', 'slot_updates', 'slot_updates.slot',
    'slot_updates.value', 'slot_updates.quote', 'claim', 'claim.text', 'claim.quote', 'route_candidates',
    'route_candidates.text', 'condition_candidates', 'condition_candidates.label', 'condition_candidates.value_a',
    'condition_candidates.value_b', 'search_queries', 'correction', 'correction.condition_id', 'correction.value',
    'correction.quote', 'pending_change', 'pending_change.from_reason_id', 'pending_change.to_text', 'pending_change.quote']),
  A2: new Set(['items', 'items.material_id', 'items.claim_id', 'items.relation', 'items.headline', 'items.supports',
    'items.does_not_support', 'items.missing_conditions', 'items.quote', 'items.object_scope']),
  A3: new Set(['nodes', 'nodes.kind', 'nodes.depth', 'nodes.layer_hint', 'nodes.text', 'nodes.quote', 'nodes.reason_id',
    'nodes.depends_on_condition', 'nodes.depends_on_condition.label', 'nodes.depends_on_condition.values',
    'nodes.material_ids', 'nodes.basis_ids', 'nodes.how_to_verify']),
  A4: new Set(['reviews', 'reviews.candidate_id', 'reviews.verdict', 'reviews.basis', 'reviews.impact', 'reviews.uncertainty',
    'reviews.drop_reason']),
  A5: new Set(['text', 'uncertainty', 'uncertainty.basis', 'uncertainty.cannot_judge', 'uncertainty.how_to_verify',
    'cited_ids', 'history_hint']),
}
const codes = new Set(['not_verbatim', 'unknown_id', 'missing_field', 'invalid_dependency', 'out_of_range',
  'incomplete_question', 'no_submission', 'too_many_steps', 'too_many', 'below_minimum', 'duplicate_id', 'missing_review', 'forbidden_wording', 'truncated', 'type', 'required', 'additionalProperties', 'enum',
  'minimum', 'maximum', 'const', 'schema'])

/** Only known output paths and issue codes may travel to metrics. Model-provided JSON keys are untrusted. */
export function metricIssueCodes(kind: string, issues: readonly string[]): string | undefined {
  if (!Object.hasOwn(fields, kind)) return
  const allowed = fields[kind as keyof typeof fields]
  const safe = new Set<string>()
  for (const issue of issues) {
    const separator = issue.lastIndexOf(':')
    if (separator < 0) continue
    const code = issue.slice(separator + 1).trim()
    if (!codes.has(code)) continue
    const path = issue.slice(0, separator).replace(/\[\d+\]|\/\d+(?=\/|$)/g, '').replace(/^\//, '').replace(/\//g, '.')
    safe.add(`${allowed.has(path) ? path : 'output'}:${code}`)
    if (safe.size >= 32) break
  }
  return safe.size ? [...safe].join(',') : undefined
}

export function migrateMetricIssueCodes(sql: MetricSql, appliedAt: number): void {
  if (sql('SELECT version FROM schema_migration WHERE version = 3').length) return
  sql('ALTER TABLE turn_metric ADD COLUMN issue_codes TEXT')
  sql('INSERT INTO schema_migration (version, name, applied_at) VALUES (3, ?, ?)', '0003_metric_issue_codes', appliedAt)
}
