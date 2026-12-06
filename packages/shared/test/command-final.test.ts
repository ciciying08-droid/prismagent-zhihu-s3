import { expect, test } from 'vitest'
import { COMMANDS_IMPLEMENTED, COMMAND_SPECS, requiresRevision } from '../src/index.ts'
import { checkCommandRequest, KNOWN_COMMAND_TYPES, validateCommandRequest } from '../src/validation.ts'
import { commandSamples } from '../../../web/src/api/commandSamples.ts'

const requestId = '0193f1c2-0000-7000-8000-000000000000'
const commands = [
  ...commandSamples.filter(command=>!((command.type==='configure'||command.type==='setup') && 'routes' in command)),
  {type:'setup',routeIds:['r1','r2'],conditionIds:[]},
  { type: 'openDraft', id: 'matter' },
  { type: 'resolvePendingChange', id: 'change', decision: 'confirm' },
] as const

test('识别 59 个命令，分流明确拒绝和已下线的命令', () => {
  expect(KNOWN_COMMAND_TYPES).toEqual(Object.keys(COMMAND_SPECS))
  for (const [type, reason] of [
    ['reset', 'offline_only'], ['profileImport', 'offline_only'], ['profileAppearance', 'frontend_only'],
  ]) {
    expect(validateCommandRequest({ requestId, command: { type } })).toMatchObject({
      ok: false, status: 422, error: { code: 'RULE_VIOLATION', details: { reason } },
    })
  }
  for (const type of ['switch', 'pin', 'factText', 'addClue', 'addCondition', 'labFromBoard']) {
    expect(validateCommandRequest({ requestId, command: { type } })).toMatchObject({
      ok: false, status: 400, error: { code: 'INVALID_ARGUMENT' },
    })
  }
  for (const type of ['unknown', '__proto__', 'constructor']) {
    expect(validateCommandRequest({ requestId, command: { type } })).toMatchObject({
      ok: false, status: 400, error: { code: 'INVALID_ARGUMENT', details: { reason: 'unknown_command' } },
    })
  }
})

test('50 个线上命令逐项闭合校验，并按操作要求修订号', () => {
  const implemented = new Set<string>(COMMANDS_IMPLEMENTED)
  const seen = new Set<string>()
  for (const command of commands) {
    if (!implemented.has(command.type)) continue
    seen.add(command.type)
    const expectedRevision = requiresRevision(command) ? 3 : undefined
    const envelope = { requestId, command, ...(expectedRevision === undefined ? {} : { expectedRevision }) }
    expect(checkCommandRequest(envelope), command.type).toBe(true)
    expect(validateCommandRequest({ ...envelope, command: { ...command, unrecognized: true } }), command.type).toMatchObject({
      ok: false, status: 400, error: { code: 'INVALID_ARGUMENT', details: { field: 'unrecognized' } },
    })
    if (expectedRevision !== undefined) {
      expect(validateCommandRequest({ requestId, command }), command.type).toMatchObject({
        ok: false, status: 400, error: { code: 'INVALID_ARGUMENT', details: { field: 'expectedRevision' } },
      })
    }
  }
  expect(seen).toEqual(implemented)
})

test('按修订对象处理编辑，普通操作省略修订号', () => {
  for (const command of [
    { type: 'clue', id: 'n', op: 'edit', text: '新文本' },
    { type: 'profile', id: 'p', slot: 'limit', text: '新文本' },
    { type: 'profileSave', id: 'p', category: 'constraints', text: '新文本' },
    { type: 'profileReflect', id: 'r', text: '新文本' },
  ]) {
    expect(checkCommandRequest({ requestId, command })).toBe(false)
    expect(checkCommandRequest({ requestId, command, expectedRevision: 3 })).toBe(true)
  }
  expect(checkCommandRequest({ requestId, command: { type: 'clue', id: 'n', op: 'pick' } })).toBe(true)
  expect(checkCommandRequest({ requestId, command: { type: 'board' }, expectedRevision: 3 })).toBe(false)
  expect(checkCommandRequest({ requestId, command: { type: 'editClaim', changeType: 'wording', text: '主张' }, expectedRevision: 0 })).toBe(false)
})

test('拒绝非 UUIDv7 和非法嵌套参数', () => {
  const start = { type: 'start', topic: '选题', scenario: 'research' }
  for (const invalid of ['abcdefgh', requestId + '\n', requestId.replace('-7000-', '-4000-'), requestId.replace('-8000-', '-c000-')]) {
    expect(validateCommandRequest({ requestId: invalid, command: start })).toMatchObject({
      ok: false, status: 400, error: { code: 'INVALID_ARGUMENT', details: { field: 'requestId' } },
    })
  }
  for (const command of [
    { ...start, topic: '' }, { ...start, topic: '字'.repeat(501) },
    { ...start, selectedProfileIds: ['a', 'b', 'c', 'd', 'e', 'f'] },
    { ...start, sampleId: 'career' }, { ...start, sampleId: 'research' },
    { type: 'clue', id: 'n', op: 'edit' },
    { type: 'configure', routes: [], conditions: [{ id: 'c', label: '条件', verified: null, values: ['一'] }] },
    { type: 'setup', routes: [{ id: 'r', text: '路', extra: true }], conditions: [] },
    { type: 'labAdd', spec: { label: '变量', kind: 'binary', hint: '', initial: null, extra: true } },
    { type: 'geoVisit', index: 5 },
    { type: 'geoAnnotate', key: '0:x', notes: ['字'.repeat(501)] },
    { type: 'correct', condition: 'c', value: -1 },
    { type: 'profileReflect', id: 'r', version: null, text: '反思' },
    { type: 'reason', id: 'r', op: 'link', condition: 'c', value: 2 },
    { type: 'start', topic: '选题', scenario: 'research', modelMode: 'replay' },
  ]) {
    expect(checkCommandRequest({ requestId, command }), JSON.stringify(command)).toBe(false)
  }
  expect(checkCommandRequest({
    requestId,
    command: { ...start, topic: '我在问卷和公开数据两个选题间犹豫，八周后要交初稿', sampleId: 'research' },
  })).toBe(true)
  expect(validateCommandRequest({ requestId, command: { type: 'profileReflect', text: '反思' } })).toMatchObject({
    ok: false, status: 422, error: { code: 'RULE_VIOLATION', details: { reason: 'version_required' } },
  })
})

test('编辑反例带有效修订号并定位参数字段', () => {
  for (const [command, field] of [
    [{ type:'clue', id:'n', op:'edit' }, 'text'],
    [{ type:'correct', condition:'c', value:-1 }, 'value'],
    [{ type:'profileReflect', id:'r', version:null, text:'反思' }, 'version'],
    [{ type:'reason', id:'r', op:'link', condition:'c', value:2 }, 'value'],
  ]) {
    expect(validateCommandRequest({ requestId, command, expectedRevision:3 })).toMatchObject({
      ok:false, status:400, error:{details:{field}},
    })
  }
})

test('旧配置对象返回迁移提示，新配置仅接收事项中的实体编号', () => {
  const routeIds=['a','b'], conditionIds=['c']
  for (const type of ['setup','configure']) {
    expect(validateCommandRequest({requestId,command:{type,routes:[],conditions:[]},expectedRevision:4})).toMatchObject({
      ok:false,status:400,error:{details:{field:'routes',reason:'use_route_command'}},
    })
    expect(checkCommandRequest({requestId,command:{type,routeIds,conditionIds},expectedRevision:4})).toBe(true)
  }
})

test('按新版成员编号验证路与条件的数量', () => {
  const check=(routeIds:string[],conditionIds:string[])=>validateCommandRequest({
    requestId,expectedRevision:4,command:{type:'configure',routeIds,conditionIds},
  })
  for (const ids of [[],['a'],['a','a'],['a','b','c','d']])
    expect(check(ids,[])).toMatchObject({ok:false,status:422,error:{details:{reason:'route_count'}}})
  expect(check(['a','b'],['c','c'])).toMatchObject({ok:false,status:422,error:{details:{reason:'condition_limit'}}})
  expect(check(['a','b'],[]).ok).toBe(true)
})

test('数值变量必须有有限的有序上下界，快照名和保存判断保持闭合约束', () => {
  const spec = {label:'周数',kind:'number',hint:'',initial:null}
  for (const fields of [{}, {min:2}, {min:3,max:2}, {min:0,max:NaN}, {min:0,max:3,initial:Infinity}, {min:0,max:3,initial:'无'}]) {
    expect(checkCommandRequest({requestId,command:{type:'labAdd',spec:{...spec,...fields}}})).toBe(false)
  }
  expect(checkCommandRequest({requestId,command:{type:'labAdd',spec:{...spec,min:0,max:3}}})).toBe(true)
  expect(checkCommandRequest({requestId,command:{type:'labValue',id:'c',value:NaN}})).toBe(false)
  expect(validateCommandRequest({requestId,command:{type:'labSaveScenario',name:'景'.repeat(101)}})).toMatchObject({
    ok:false,status:400,error:{details:{field:'name'}},
  })
  expect(validateCommandRequest({requestId,command:{type:'save',judgment:{
    stance:'先访谈',reasons:[],conditions:[],confidence:'中',next:'',extra:true,
  }}})).toMatchObject({ok:false,status:400,error:{details:{field:'judgment.extra'}}})
})
