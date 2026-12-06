import { V2LabJudgment, V2LabPlans, V2LabValues, V2LabVariables, scenarioGuides } from '@prism/shared/domain'
import type { FrozenVariable, Judgment, JudgmentExperiment, RuleMatter, VersionEvidence } from '@prism/shared/domain/types'
import { ApiError } from '../../lib/errors'
import type { SqlExecutor } from '../../store/schema'
import { projectMatter } from '../b1/core/projection'
import { eventRows } from '../b1/core/events'
import { freezeProfiles } from '../b7/selection'
import { frozenSourceIds, type SourceGrant } from '../b5/scenario'

export function referenceRevoked() {
  return new ApiError(422, 'RULE_VIOLATION', '来源版本的引用授权已撤销。', { reason: 'reference_revoked' })
}

export function readGrants(sql: SqlExecutor, matterId: string, ids: string[]): SourceGrant[] {
  const unique = [...new Set(ids)]
  if (!unique.length) return []
  const refs = sql.exec(`SELECT authorization_id,version_id,judgment_id,scope_json FROM history_reference
    WHERE matter_id=? AND status='active' AND reference_id IN (SELECT value FROM json_each(?))`,
    matterId, JSON.stringify(unique)).toArray()
  if (refs.length !== unique.length) throw referenceRevoked()
  return refs.map(row => {
    const scope = JSON.parse(String(row.scope_json))
    return { id: String(row.authorization_id), version: String(row.version_id), judgment: String(row.judgment_id),
      reasons: !!scope.reasons?.length, conditions: !!scope.conditions?.length }
  })
}

/** Recheck the visitor's authority within the same transaction that publishes the frozen content. */
export function grantsCurrent(sql: SqlExecutor, userId: string, matterId: string, grants: SourceGrant[]): boolean {
  const now = Date.now()
  return grants.every(grant => {
    if (!grant.reasons && !grant.conditions) return false
    const row = sql.exec(`SELECT a.scope_json FROM authorization_record a JOIN judgment_version j
      ON j.version_id=a.version_id AND j.user_id=a.user_id AND j.judgment_id=a.judgment_id
      JOIN matter source ON source.matter_id=j.matter_id AND source.user_id=j.user_id AND source.deleted_at IS NULL
      JOIN matter target ON target.matter_id=a.matter_id AND target.user_id=a.user_id AND target.deleted_at IS NULL
      JOIN visitor v ON v.user_id=a.user_id AND v.deleting_at IS NULL
      WHERE (target.is_saved=1 OR target.expires_at>?) AND a.user_id=? AND a.matter_id=? AND a.authorization_id=? AND a.judgment_id=? AND a.version_id=?
      AND a.purpose='exploration_context' AND a.status='authorized'`,
      now, userId, matterId, grant.id, grant.judgment, grant.version).toArray()[0]
    if (!row) return false
    const scope = JSON.parse(String(row.scope_json))
    return (!grant.reasons || scope.reasons === true) && (!grant.conditions || scope.conditions === true)
  })
}

function unapproved(): never {
  throw new ApiError(422, 'RULE_VIOLATION', '理由须来自用户原话或已认可的线索。', { reason: 'reason_not_approved' })
}

function sameExperimentSequence(sql: SqlExecutor, matter: RuleMatter, seq: number | undefined) {
  if (seq === matter.seq) return true
  if (seq === undefined || seq > matter.seq) return false
  // Save-state mirrors can arrive after a judgment form reads its snapshot.
  const changes = eventRows(sql, matter.id, seq)
  return changes.length === matter.seq - seq && changes.every(event => {
    const set = event.payload.set as Record<string, unknown> | undefined
    return event.type === 'patch' && set && typeof set.draft === 'boolean' && Object.keys(set).length === 1
  })
}

function freezeExperiment(sql: SqlExecutor, matter: RuleMatter, submitted: JudgmentExperiment | null | undefined) {
  const stale = () => { throw new ApiError(409, 'REVISION_CONFLICT', '岔路实验已经变化，请重新打开判断并保存。') }
  if (!matter.labReady) {
    if (submitted) stale()
    return null
  }
  const guide = scenarioGuides[matter.scenario]
  const variables: FrozenVariable[] = V2LabVariables(matter, guide)
  const values = V2LabValues(matter, variables)
  if (submitted === undefined) return {matter:matter.id, pin:matter.pins.at(-1)?.id ?? null,
    snapshot:{routes:matter.routes,variables,values,results:V2LabPlans(matter,guide,variables,values)}}
  if (!submitted || !sameExperimentSequence(sql, matter, submitted.seq) || submitted.matter !== matter.id || submitted.pin !== (matter.pins.at(-1)?.id ?? null)) return stale()
  if(new TextEncoder().encode(JSON.stringify(submitted)).length > 512 * 1024)
    throw new ApiError(400,'INVALID_ARGUMENT','实验快照超过容量。')
  const {snapshot} = submitted
  const sameRoute = (row: {id:string;text:string}, i:number) =>
    row.id === matter.routes[i]?.id && row.text === matter.routes[i]?.text
  if (snapshot.routes.length !== matter.routes.length || snapshot.results.length !== matter.routes.length ||
      !snapshot.routes.every(sameRoute) || !snapshot.results.every((row,i)=>sameRoute(row.route,i))) return stale()
  const shown = new Set(snapshot.variables.map(v=>v.id))
  if (shown.size !== snapshot.variables.length || Object.keys(snapshot.values).length !== shown.size) return stale()
  for (const variable of snapshot.variables) {
    const definition = variables.find(row=>row.id === variable.id)
    if (!definition || definition.label !== variable.label || definition.kind !== variable.kind ||
        !Object.hasOwn(snapshot.values,variable.id) || snapshot.values[variable.id] !== values[variable.id]) return stale()
  }
  return submitted
}

export function judgmentSnapshot(sql: SqlExecutor, matterId: string, judgment: Judgment) {
  const reasons = judgment.reasons.filter(row => row.text.trim())
  if (!judgment.stance.trim() || !reasons.length) {
    throw new ApiError(422, 'RULE_VIOLATION', '请填写判断和至少一条理由。', { reason: 'judgment_incomplete' })
  }
  if ([...judgment.stance].length > 2000) throw new ApiError(400, 'INVALID_ARGUMENT', '判断最多 2000 字。')
  const levels: Record<string, string> = { 高: 'high', 中: 'medium', 低: 'low', high: 'high', medium: 'medium', low: 'low' }
  const confidence = judgment.confidence ? levels[judgment.confidence] : null
  if (judgment.confidence && !Object.hasOwn(levels, judgment.confidence)) throw new ApiError(400, 'INVALID_ARGUMENT', '信心值无效。')
  const seq = Number(sql.exec('SELECT seq_high FROM matter_state WHERE matter_id=?',matterId).one().seq_high)
  const matter = projectMatter(sql, matterId, seq, 'active') as unknown as RuleMatter
  const nodes = sql.exec(`SELECT node_id,origin,layer,kind,status,visibility FROM strata_node WHERE matter_id=?`, matterId).toArray()
  const nodeById = new Map(nodes.map(row => [String(row.node_id), row]))
  const isApproved = (row: typeof nodes[number]) => row.visibility === 'visible' &&
    (row.status === 'accepted' || row.status === 'edited' || row.origin === 'user' && row.status !== 'irrelevant')
  const used = new Set<string>()
  const labReasons = sql.exec(`SELECT reason_id,route_id,node_id,status,origin FROM lab_reason WHERE matter_id=?`, matterId).toArray()
  const labById = new Map(labReasons.flatMap(row => [
    [String(row.reason_id), row] as const, [row.route_id + '/' + row.reason_id, row] as const,
  ]))
  const draft: Judgment = V2LabJudgment(matter, scenarioGuides[matter.scenario])
  const proposed = new Set(draft.reasons.map(item => item.id))
  const messages = new Map(matter.messages.map(message => [message.id, message]))
  for (const reason of reasons) {
    const node = nodeById.get(reason.id)
    // Older clients prefix even unassigned ledger reasons with a route ID.
    const separator = reason.id.lastIndexOf('/')
    const lab = labById.get(reason.id) ?? (separator < 0 ? undefined : labById.get(reason.id.slice(separator + 1)))
    if (node) {
      if (!isApproved(node)) unapproved()
      used.add(reason.id)
    } else if (lab) {
      const source = lab.node_id ? nodeById.get(String(lab.node_id)) : undefined
      if (lab.status !== 'active' || lab.origin === 'node' && !source || source && !isApproved(source)) unapproved()
      if (source) used.add(String(source.node_id))
    } else if (reason.id === 'user-reason' || reason.id.includes('/')) {
      if (!proposed.has(reason.id)) unapproved()
    } else if (messages.has(reason.id) && messages.get(reason.id)!.role !== 'user') unapproved()
    // The editable judgment panel also assigns local note IDs to newly typed reasons.
    // Such notes remain user text and never create a source-node association.
  }
  const approvedClues = matter.clues.filter(c => c.status === '已认可' || c.status === '已改' || used.has(c.id))
  const clues = approvedClues.map(c => ({ id: c.id, text: c.text, layer: c.layer ?? '', kind: c.kind }))
  const associations = approvedClues.map(c => ({ id: c.id, role: c.ref ? 'reference' : used.has(c.id) ? 'reason' :
    c.kind === '可以试做' ? 'trial' : 'claim' }))
  const evidence = sql.exec(`WITH included(node_id) AS (SELECT value FROM json_each(?)), basis AS (
    SELECT nm.evidence_id,nm.node_id FROM node_material nm JOIN included USING(node_id)
    UNION SELECT r.evidence_id,r.claim_node_id FROM evidence_relation r JOIN included ON included.node_id=r.claim_node_id
      JOIN strata_node n ON n.node_id=r.claim_node_id AND n.matter_id=r.matter_id
      WHERE r.matter_id=? AND r.review_status='valid' AND r.claim_revision=n.revision
        AND n.visibility='visible' AND n.status<>'irrelevant')
    SELECT e.evidence_id AS evidenceId,s.source_id AS sourceId,e.card_status AS cardStatus,e.quote_text AS quote,
      s.title,s.url,s.published_at AS publishedAt,s.retrieved_at AS retrievedAt,
      json_group_array(b.node_id ORDER BY b.node_id) AS targets
    FROM basis b JOIN evidence e USING(evidence_id) JOIN material_source s USING(source_id)
    WHERE e.matter_id=? GROUP BY e.evidence_id ORDER BY e.evidence_id`,
    JSON.stringify(clues.map(c => c.id)), matterId, matterId).toArray().map(({ targets, ...row }) => ({
      ...(row as unknown as VersionEvidence), nodeIds: JSON.parse(String(targets)) as string[],
    }))
  const verified = new Map([...matter.conditions, ...Object.values(matter.facts)].map(c => [c.id, c.verified]))
  const conditions = judgment.conditions.filter(c => c.text.trim()).map(c => ({ ...c, verifiedValue: verified.get(c.id) ?? null }))
  const references = matter.references.map(r => ({ referenceId: r.id, versionId: r.version, label: r.label }))
  const active = new Set(references.map(r => r.referenceId))
  const pins = matter.pins.flatMap(pin => {
    const refs = pin.reasonRules ? pin.refs : frozenSourceIds(sql, matterId, pin.id, pin.refs)
    return refs.every(ref => active.has(ref)) ? [{ ...pin, refs }] : []
  })
  const grants = readGrants(sql, matterId, [...active])
  const trial = approvedClues.find(c => c.kind === '可以试做' && c.text === judgment.next)
  const nextStep = judgment.next.trim() ? { text: judgment.next, conditionIds: trial?.condition ? [trial.condition] : [] } : null
  return { type: 'save' as const, topic: matter.topic, confidence, associations, grants,
    snapshot: { uncertainty: judgment.uncertainty ?? '', experiment: freezeExperiment(sql, matter, judgment.experiment), reasons, conditions, clues, pins, profiles: freezeProfiles(sql, matterId), known: matter.known, evidence, nextStep, references } }
}
