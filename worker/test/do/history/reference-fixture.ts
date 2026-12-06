import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import type { Env } from '../../../src/env'
import { uuidv7 } from '../../../src/lib/ids'

export const cases = [
  {
    scenario: 'career',
    topic: '职业方向选择',
    before: '先落实带教再转',
    after: '等带教确认后再转',
    news: '带教人已换组',
  },
  {
    scenario: 'research',
    topic: '升学科研方案选择',
    before: '先核实招募再选题',
    after: '确认样本渠道后再选题',
    news: '招募渠道关闭',
  },
]
export async function referenceFixture(
  example: (typeof cases)[number],
  evidence: { nodeIds?: readonly string[]; acquiredOffset?: number; longReasons?: boolean } = {},
) {
  const api = 'https://prism.test/api'
  const session = await exports.default.fetch(api + '/session', { method: 'POST' })
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const {
    data: { userId },
  } = (await session.json()) as { data: { userId: string } }
  const post = (route: string, command: object, requestId = uuidv7(), expectedRevision?: number) =>
    exports.default.fetch(api + route, {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ requestId, command, expectedRevision }),
    })
  const created = await post('/commands', { type: 'start', scenario: example.scenario, topic: example.topic })
  const {
    data: { created: matterId },
  } = (await created.json()) as { data: { created: string } }
  const bindings = env as unknown as Env,
    visitor = bindings.VISITORS.getByName(userId)
  const source = uuidv7(),
    target = uuidv7(),
    series = uuidv7(),
    historical = uuidv7()
  await runInDurableObject(visitor, (_, ctx) => {
    // Existing frozen versions, including evidence published before V1 but first read after V1.
    const sql = ctx.storage.sql,
      saved = Date.now() - 5_000
    sql.exec(
      "INSERT INTO matter(matter_id,user_id,title,scenario,entry,is_saved,created_at,updated_at) VALUES(?,?,?,?,'explore',1,?,?)",
      historical,
      userId,
      example.topic,
      example.scenario,
      saved,
      saved,
    )
    sql.exec(
      'INSERT INTO judgment_record(judgment_id,user_id,matter_id,title,last_version_number,created_at,updated_at) VALUES(?,?,?,?,2,?,?)',
      series,
      userId,
      historical,
      example.topic,
      saved,
      saved,
    )
    for (const [index, id] of [source, target].entries()) {
      const snapshot = {
        reasons: evidence.longReasons
          ? [
              { id: 'r', text: example.before.repeat(200) },
              { id: 'r2', text: example.after.repeat(200) },
            ]
          : [{ id: 'r', text: index ? example.after : example.before }],
        conditions: [{ id: 'c', text: index ? example.news : '安排已确认' }],
        evidence: [
          {
            evidenceId: 'e',
            sourceId: 's',
            quote: example.news,
            publishedAt: saved - 100,
            retrievedAt: saved + (evidence.acquiredOffset ?? 100),
            nodeIds: evidence.nodeIds,
          },
        ],
      }
      sql.exec(
        `INSERT INTO judgment_version(version_id,judgment_id,user_id,matter_id,version_number,title,stance_text,snapshot_schema_version,snapshot_json,saved_at)
        VALUES(?,?,?,?,?,?,'先核实',1,?,?)`,
        id,
        series,
        userId,
        historical,
        index + 1,
        example.topic,
        JSON.stringify(snapshot),
        saved + index * 200,
      )
    }
  })
  const command = (cmd: object, id?: string, revision?:number) => post('/matters/' + matterId + '/commands', cmd, id,revision)
  const explain = (cmd: object, id?: string) => post('/versions/' + source + '/explanations', cmd, id)
  return { source, target, userId, cookie, matterId, visitor, command, explain, post, bindings }
}
