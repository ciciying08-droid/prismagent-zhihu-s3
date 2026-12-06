export const LEDGER_ROUTE_LABEL_MAX = 16
export const LEDGER_CONDITION_LABEL_MAX = 12
export const LEDGER_CONDITION_VALUE_MAX = 8
export const LEDGER_EFFECT_NOTE_MAX = 40

export type LedgerStatus = 'candidate' | 'accepted' | 'withdrawn'

export interface LedgerRoute {
  id: string
  label: string
  detail?: string
  status: LedgerStatus
  origin: 'user' | 'ai' | 'reference'
  lean: boolean
  quote?: string
  sourceMessageId?: string
  revision: number
  inLab: boolean
  basedOnOldTopic?: boolean
}

export interface TopicBasis {
  revision: number
  needsReframe: boolean
  boardBasedOnOldTopic: boolean
  labBasedOnOldTopic: boolean
}

export interface ConditionEffect {
  route: string
  value: 0 | 1
  effect: 'favor' | 'against' | 'none'
  note: string
  origin: 'ai' | 'user'
}

export interface LabEntry {
  mode: 'auto' | 'pick' | 'needMore'
  routeIds: string[]
}
