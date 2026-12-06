import type { OfflineCondition } from '@prism/shared/domain/types'

export type ConditionSuggestions = {conditionSuggestions?: OfflineCondition[]}

// Candidate cards share the ledger's wire shape, but only active conditions drive the lab.
export function presentLabConditions<T extends {conditions: OfflineCondition[]}>(
  matter: T | undefined,
): (T & ConditionSuggestions) | undefined {
  const conditionSuggestions = matter?.conditions.filter(c => c.status === 'candidate')
  if (!matter || !conditionSuggestions?.length) return matter
  return {...matter, conditions:matter.conditions.filter(c => c.status !== 'candidate'), conditionSuggestions}
}
