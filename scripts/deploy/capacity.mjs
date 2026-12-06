// Evaluate one AT12 measurement from a quiet UTC window on the preview account.
import { readFileSync } from 'node:fs'

const hasText = value => typeof value === 'string' && value.trim().length > 0
const count = value => Number.isSafeInteger(value) && value >= 0
const measured = row => row?.source === 'platform' && hasText(row.evidence)

function utcMillis(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) return NaN
  const canonical = value.length === 20 ? value.slice(0, -1) + '.000Z' : value
  const milliseconds = Date.parse(value)
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === canonical ? milliseconds : NaN
}

function evaluate(record) {
  const gaps = []
  if (record.environment !== 'preview') gaps.push('environment')
  if (typeof record.commit !== 'string' || !/^[a-f0-9]{40}$/.test(record.commit)) gaps.push('commit')
  if (!hasText(record.workerVersion)) gaps.push('workerVersion')
  if (!['career', 'research'].includes(record.scenario)) gaps.push('scenario')
  if (record.modelMode !== 'fake' || record.zhihuMode !== 'fake') gaps.push('upstreams')
  if (!hasText(record.isolatedWindowEvidence)) gaps.push('isolatedWindowEvidence')
  const start = utcMillis(record.startUtc)
  const end = utcMillis(record.endUtc)
  if (!(end > start) || record.startUtc.slice(0, 10) !== record.endUtc.slice(0, 10)) gaps.push('utcWindow')
  for (const step of ['create', 'board', 'save', 'cleanup']) {
    if (!hasText(record.steps?.[step])) gaps.push('steps.' + step)
  }

  const daily = {}
  const atOrAbove70Percent = []
  for (const name of ['workerRequests', 'doRequests', 'sqliteRowsRead', 'sqliteRowsWritten', 'doDurationGbMs']) {
    const row = record.daily?.[name]
    if (!measured(row) || !count(row.before) || !count(row.after) || !count(row.limit) ||
        row.limit === 0 || row.after <= row.before) {
      gaps.push('daily.' + name)
      continue
    }
    const consumed = row.after - row.before
    const remaining = Math.max(0, row.limit - row.after)
    daily[name] = { consumed, remaining, matters: Math.floor(remaining / consumed) }
    if (row.after / row.limit >= 0.7) atOrAbove70Percent.push(name)
  }
  const rows = Object.entries(daily)
  const additionalMatters = gaps.length ? null : Math.min(...rows.map(([, row]) => row.matters))
  const limitingMetrics = rows.filter(([, row]) => row.matters === additionalMatters).map(([name]) => name)

  const subrequests = {}
  for (const name of ['external', 'internal']) {
    const row = record.subrequests?.[name]
    if (!measured(row) || !count(row.peak) || !count(row.limit) || row.limit === 0) {
      gaps.push('subrequests.' + name)
      subrequests[name] = 'unknown'
    } else if (row.peak > row.limit) subrequests[name] = 'exceeded'
    else if (row.peak === row.limit) subrequests[name] = 'atLimit'
    else subrequests[name] = 'belowLimit'
  }
  return { commit: record.commit ?? null, scenario: record.scenario ?? null,
    daily, additionalMatters, limitingMetrics, atOrAbove70Percent, subrequests, gaps }
}

try {
  if (process.argv.length !== 3) throw Error('usage: node scripts/deploy/capacity.mjs <record.json or ->')
  const file = process.argv[2]
  const record = JSON.parse(readFileSync(file === '-' ? 0 : file, 'utf8'))
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw Error('expected a JSON object')
  const result = evaluate(record)
  console.log(JSON.stringify(result, null, 2))
  if (result.gaps.length || result.atOrAbove70Percent.length ||
      Object.values(result.subrequests).some(status => status !== 'belowLimit')) process.exitCode = 1
} catch (error) {
  console.error(error instanceof SyntaxError ? 'Invalid JSON' : error.message)
  process.exitCode = 2
}
