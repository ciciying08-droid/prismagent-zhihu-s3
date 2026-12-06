import type { SqlExecutor } from '../../../store/schema'

// One matter_state row per MatterDO. Use this expression inside scoped SQL.
export const LAB_TOPIC = '(SELECT COALESCE(lab_topic_revision, topic_basis_revision) FROM matter_state)'
export const CURRENT_TOPIC = '(SELECT topic_basis_revision FROM matter_state)'

export function currentTopicRevision(sql: SqlExecutor, matterId: string) {
  return Number(sql.exec('SELECT topic_basis_revision FROM matter_state WHERE matter_id=?', matterId).one().topic_basis_revision)
}

export function topicBasis(state: Record<string, unknown>) {
  const revision = Number(state.topic_basis_revision ?? 1)
  return {
    revision,
    needsReframe: Number(state.dialogue_topic_revision ?? 1) < revision,
    boardBasedOnOldTopic: state.board_topic_revision != null && Number(state.board_topic_revision) < revision,
    labBasedOnOldTopic: state.lab_topic_revision != null && Number(state.lab_topic_revision) < revision,
  }
}
