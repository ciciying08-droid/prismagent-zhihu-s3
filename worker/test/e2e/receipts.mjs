import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

const hasId = value => typeof value === 'string' && value.trim().length > 0

export async function confirmedCommand(req) {
  try {
    const response = await req.response()
    if (!response?.ok() || response.headers()['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return
    const body = await response.json()
    if (body?.ok !== true || !hasId(body.traceId) || !body.data || typeof body.data !== 'object' || Array.isArray(body.data)) return
    const { requestId, command, matterId } = req.postDataJSON()
    const route = /^\/api\/(?:matters\/([^/]+)\/)?commands$/.exec(new URL(req.url()).pathname)
    if (!route || !hasId(requestId) || !hasId(command?.type)) return
    const target = route[1] ? decodeURIComponent(route[1]) : null
    if (target && matterId !== undefined && matterId !== target) return
    const { created, versionId, versionNumber } = body.data
    if (command.type === 'start' && !hasId(created)) return
    if (command.type === 'save' && !(hasId(versionId) && Number.isSafeInteger(versionNumber) && versionNumber >= 1)) return
    return { requestId, target, command, created, versionId, versionNumber }
  } catch { /* An interrupted request or malformed response supplies no receipt. */ }
}

// Optimistic DOM updates can precede the matching HTTP request. Keep requests
// in arrival order and wait for the entire expected sequence under one deadline.
export function collectCommands(timeout) {
  const receipts = []
  let wake
  function add(receipt) {
    receipts.push(receipt)
    wake?.()
  }
  async function commands(check) {
    let timer, lastError
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(lastError ?? Error('等候在线命令回执超时')), timeout)
    })
    try {
      for (;;) {
        const count = receipts.length
        const rows = await Promise.race([Promise.all(receipts.slice(0, count)), deadline])
        try {
          const result = check(commandSequence(rows))
          receipts.splice(0, count)
          return result
        } catch (error) {
          if (error.code !== 'ERR_ASSERTION') throw error
          lastError = error
        }
        if (receipts.length === count) await Promise.race([new Promise(resolve => { wake = resolve }), deadline])
      }
    } finally { clearTimeout(timer); wake = undefined }
  }
  return { add, commands }
}

// Consume successful logical writes in request order. A transport replay of the
// same requestId can never count as a second user action.
export function commandSequence(receipts) {
  let index = 0
  const seen = new Set()
  return (type, target, matches = () => true) => {
    while (index < receipts.length) {
      const row = receipts[index++]
      if (!row || seen.has(row.requestId)) continue
      seen.add(row.requestId)
      if (row.command.type === type && row.target === target && matches(row)) return row
    }
    assert.fail('在线路径缺少匹配的成功命令 ' + type)
  }
}

export function checkWeekWrites(next, matter, edits) {
  for (const { id, value } of edits) {
    next('labValue', matter, row => row.command.id === id && row.command.value === value)
  }
}

export function checkBlindEdits(next, matter, accepted, removed, note) {
  const key = '3:' + accepted
  next('clue', matter, ({ command }) => command.op === 'accept' && command.id === accepted)
  next('geoAnnotate', matter, ({ command }) => command.key === key && command.status === '已认可')
  next('geoAnnotate', matter, ({ command }) => command.key === key && Array.isArray(command.notes) && command.notes.at(-1) === note)
  next('clue', matter, ({ command }) => command.op === 'remove' && command.id === removed)
}

// In the exploration path the unedited draft uses the user's stated reason
// followed by accepted or edited evidence, in the matter's display order.
export function explorationReasons(matter, acceptedId, shownTexts) {
  const reasons = matter.clues.filter(clue => ['已认可','已改'].includes(clue.status) && clue.kind !== '可以试做')
    .map(({ id, text }) => ({ id, text }))
  assert.ok(reasons.some(reason => reason.id === acceptedId), '草稿须包含刚认可的节点')
  if (matter.known.reason) reasons.unshift({ id:'user-reason', text:matter.known.reason })
  assert.deepEqual(reasons.map(reason => reason.text), shownTexts, '草稿显示理由须与事项节点逐条对应')
  return reasons
}

export function checkDraftSave(next, matter, addedVersionId, version, reasons) {
  next('decline', matter)
  next('openDraft', null, ({ command }) => command.id === matter)
  assert.equal(version.matter, matter)
  assert.deepEqual(version.reasons, reasons, '新增版本的理由须对应保存前的节点 ID 和文字')
  const { stance, conditions, confidence, next:step } = version
  const judgment = { stance, reasons, conditions, confidence, next:step }
  next('save', matter, row => row.versionId === addedVersionId && row.versionNumber === version.number &&
    isDeepStrictEqual(row.command.judgment, {...judgment, ...(row.command.judgment.uncertainty !== undefined ? {uncertainty:version.uncertainty} : {}), ...(row.command.judgment.experiment !== undefined ? {experiment:version.experiment} : {})}))
}

// Bind the request to the independent UI selection or the state returned by
// a fresh read. Additional transport fields (e.g. revisions) may be present.
export function writeFor(next, type, target, fields) {
  return next(type, target, ({ command }) => Object.entries(fields).every(([key, expected]) =>
    isDeepStrictEqual(command[key], expected)))
}

export function startFor(next, scenario, topic, entry) {
  return next('start', null, ({ command }) => command.scenario === scenario && command.topic === topic &&
    (command.entry ?? 'explore') === entry).created
}

export function checkConfiguration(next, matter, routes, conditions) {
  writeFor(next,'configure',matter,{routeIds:routes.map(r=>r.id),conditionIds:conditions.map(c=>c.id)})
}

export function addedRecord(before, after, fields) {
  const existing = new Set(before.map(row => row.id))
  const added = after.filter(row => !existing.has(row.id) &&
    Object.entries(fields).every(([key, value]) => row[key] === value))
  assert.equal(added.length, 1, '事项快照须包含本次操作新增的唯一记录')
  assert.ok(hasId(added[0].id))
  return added[0].id
}

export function checkCorrection(next, matter, condition, value, question, correctionId) {
  writeFor(next, 'correct', matter, { condition, value })
  writeFor(next, 'assist', matter, { mode:'ask', place:'lab', text:question })
  writeFor(next, 'undo', matter, { id:correctionId })
}

export function checkReference(next, matter, version, referenceId) {
  writeFor(next, 'reference', matter, { version })
  writeFor(next, 'revoke', matter, { id:referenceId })
}

export function checkExploration(next, matter, answers, blindIndex) {
  assert.ok(answers.length > 0, '问答链至少完成一题')
  for (const answer of answers) writeFor(next, 'answer', matter, answer)
  next('board', matter)
  writeFor(next, 'geoBegin', matter, { index:0 })
  writeFor(next, 'geoVisit', matter, { index:blindIndex, excavated:false })
}
