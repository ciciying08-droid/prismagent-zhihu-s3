import { V2ProfileCategory } from '@prism/shared/domain/profile'
import type { MatterDO } from '../../do/matter'
import type { Env } from '../../env'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { assertRevision, executeIdempotent, requestDigest, type CommandContext, type CommandRequest,
  type CommandResult } from '../b1/core/command'
import { appendWorkspaceEvent } from '../b1/core/events'

const personalCommands = new Set(['profile', 'profileSave', 'removeProfile', 'profileReflect', 'profileRemoveReflection'])
export const isPersonalCommand = (type: string) => personalCommands.has(type)

const notFound = () => new ApiError(404, 'NOT_FOUND', '记录不存在。')

function profileText(value: unknown, max: number) {
  const text = String(value).trim()
  if (!text || [...text].length > max) throw new ApiError(400, 'INVALID_ARGUMENT',
    '内容长度必须为 1 至 ' + max + ' 字。', { field: 'text' })
  return text
}

function assertMatter(sql: SqlExecutor, userId: string, matterId: string) {
  if (!sql.exec(`SELECT 1 FROM matter WHERE matter_id=? AND user_id=? AND deleted_at IS NULL
    AND (is_saved=1 OR expires_at>?)`, matterId, userId, Date.now()).toArray().length) throw notFound()
}

/** Only return the provenance identifier to the authorized visitor object. */
export function profileAnswerSource(sql: SqlExecutor, userId: string, matterId: string, slot: string) {
  const row = sql.exec(`SELECT m.message_id FROM message m JOIN matter_state s USING(matter_id)
    JOIN checklist_item item ON item.matter_id=m.matter_id AND item.slot=m.slot AND item.topic_revision=s.topic_basis_revision AND item.status='confirmed'
    WHERE s.user_id=? AND s.matter_id=? AND m.role='user' AND m.kind='answer' AND m.slot=?
    ORDER BY m.created_at DESC,m.message_id DESC LIMIT 1`, userId, matterId, slot).toArray()[0]
  return row ? String(row.message_id) : null
}

export async function runPersonalCommand(sql: SqlExecutor, env: Env, storage: DurableObjectStorage, userId: string, envelope: CommandRequest) {
  const { command, matterId } = envelope
  const digest = await requestDigest(envelope, { userId, matterId: matterId ?? null })
  let sourceMessage: string | null = null
  if (command.type === 'profile') {
    // Replays need only the stored receipt. The original answer may already have been deleted.
    const prior = sql.exec("SELECT 1 FROM idempotency_record WHERE user_id=? AND scope_id='visitor' AND request_id=? AND expires_at>?",
      userId, envelope.requestId, Date.now()).toArray()
    if (!prior.length) {
      if (!matterId) throw new ApiError(400, 'INVALID_ARGUMENT', '从对话保存档案时需要事项编号。', { field: 'matterId' })
      assertMatter(sql, userId, matterId)
      const source = env.MATTERS.getByName(matterId) as DurableObjectStub<MatterDO>
      sourceMessage = await source.profileAnswerSource(userId, matterId, String(command.slot))
    }
  }

  return storage.transactionSync(() => {
    if (!sql.exec('SELECT 1 FROM visitor WHERE user_id=? AND deleting_at IS NULL', userId).toArray().length)
      throw new ApiError(401, 'UNAUTHENTICATED', '会话已失效。')
    const outcome = executeIdempotent({ sql, userId, scopeId: 'visitor', now: Date.now(), request: envelope, digest, matterId }, (context) => {
      if (command.type === 'profile') {
        assertMatter(sql, userId, matterId!)
        if (!sourceMessage) throw notFound()
      }
      switch (command.type) {
        case 'profile': case 'profileSave': return saveProfile(context, sourceMessage)
        case 'profileReflect': return saveReflection(context)
        case 'removeProfile': case 'profileRemoveReflection': return removeEntry(context)
        default: throw new Error('Unexpected personal command')
      }
    })
    return outcome.data
  })
}

function saveProfile(context: CommandContext, sourceMessage: string | null): CommandResult {
  const { sql, userId, command, now } = context
  const text = profileText(command.text, 2000)
  const old = command.id ? sql.exec('SELECT * FROM profile WHERE profile_id=? AND user_id=?', command.id, userId).toArray()[0] : undefined
  if (command.id && !old) throw notFound()
  if (old) assertRevision(Number(old.revision), context.expectedRevision, '档案')
  const id = old ? String(old.profile_id) : uuidv7(now)
  const category = command.type === 'profile' ? V2ProfileCategory({ slot: command.slot }).id : String(command.category)
  const slot = command.type === 'profile' ? command.slot : old?.category === category ? old.slot : null
  const revision = Number(old?.revision ?? 0) + 1
  // Editing in the personal center preserves the conversation in which the entry originated.
  const matter = command.type === 'profile' ? context.matterId : old?.source_matter_id ?? null
  const message = command.type === 'profile' ? sourceMessage : old?.source_message_id ?? null
  if (old) {
    sql.exec(`UPDATE profile SET category=?,slot=?,text=?,source_matter_id=?,source_message_id=?,revision=?,updated_at=?
      WHERE profile_id=? AND user_id=?`, category, slot, text, matter, message, revision, now, id, userId)
  } else {
    sql.exec(`INSERT INTO profile(profile_id,user_id,category,slot,text,source_matter_id,source_message_id,revision,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`, id, userId, category, slot, text, matter, message, revision, now, now)
  }
  sql.exec(`INSERT INTO profile_revision(profile_id,revision_number,category,slot,text,source_matter_id,source_message_id,revised_at)
    VALUES(?,?,?,?,?,?,?,?)`, id, revision, category, slot, text, matter, message, now)
  return { data: { id, workspaceSeq: appendWorkspaceEvent(sql, userId, ['profiles'], now) }, revision }
}

function saveReflection(context: CommandContext): CommandResult {
  const { sql, userId, command, now } = context
  const text = profileText(command.text, 5000)
  const old = command.id ? sql.exec('SELECT * FROM reflection WHERE reflection_id=? AND user_id=?', command.id, userId).toArray()[0] : undefined
  if (command.id && !old) throw notFound()
  const id = old ? String(old.reflection_id) : uuidv7(now)
  const version = old?.version_id ?? command.version
  const source = sql.exec(`SELECT j.matter_id,m.title FROM judgment_version j JOIN matter m ON m.matter_id=j.matter_id
    AND m.user_id=j.user_id WHERE j.version_id=? AND j.user_id=? AND m.deleted_at IS NULL`, version, userId).toArray()[0]
  if (!source || (context.matterId !== undefined && source.matter_id !== context.matterId) ||
    (command.matter !== undefined && source.matter_id !== command.matter) ||
    (command.version !== undefined && command.version !== version)) throw notFound()
  const revision = Number(old?.revision ?? 0) + 1
  if (old) {
    assertRevision(Number(old.revision), context.expectedRevision, '反思')
    sql.exec('UPDATE reflection SET text=?,revision=?,updated_at=? WHERE reflection_id=? AND user_id=?', text, revision, now, id, userId)
  } else {
    sql.exec(`INSERT INTO reflection(reflection_id,user_id,matter_id,version_id,topic,text,revision,created_at,updated_at)
      VALUES(?,?,?,?,?,?,1,?,?)`, id, userId, source.matter_id, version, source.title, text, now, now)
  }
  return { data: { id, workspaceSeq: appendWorkspaceEvent(sql, userId, ['reflections'], now) }, revision }
}

function removeEntry({ sql, command, userId, now }: CommandContext): CommandResult {
  const profile = command.type === 'removeProfile'
  const query = profile ? 'DELETE FROM profile WHERE profile_id=? AND user_id=? RETURNING profile_id'
    : 'DELETE FROM reflection WHERE reflection_id=? AND user_id=? RETURNING reflection_id'
  if (!sql.exec(query, command.id, userId).toArray().length) throw notFound()
  return { data: { id: command.id, workspaceSeq: appendWorkspaceEvent(sql, userId, [profile ? 'profiles' : 'reflections'], now) } }
}
