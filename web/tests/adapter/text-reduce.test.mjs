import assert from 'node:assert/strict'
import test from 'node:test'
import {reduce} from '../../src/ui/useMatter.ts'

test('只去重完全相同的文本，冲突及缺段需要重新同步', () => {
  const state={seq:1,messages:[{id:'x',text:'甲😀乙'}]}
  const text=(offset,chunk,seq=2)=>reduce(state,{type:'text',message:'x',offset,chunk,seq})
  assert.equal(text(1,'😀',1),state)
  assert.deepEqual(text(1,'😀'),{...state,seq:2})
  assert.equal(typeof text(0,'丙'),'symbol')
  assert.equal(typeof text(1,'😀乙丁'),'symbol')
  assert.equal(typeof text(7,'丙'),'symbol')
  assert.equal(typeof text(0.5,'甲'),'symbol')
  assert.equal(text(4,'丙').messages[0].text,'甲😀乙丙')
})
