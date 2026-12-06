import { saveAnswerSlot } from '../../../src/modules/b2/checklist'
import { putRoute } from '../../../src/modules/b5/route-ledger'
import type { SqlExecutor } from '../../../src/store/schema'

/** Adapt pre-L2 setup data in board tests. Requests never split or persist a routes note. */
export function seedChecklist(sql: SqlExecutor,matterId:string,slot:string,text:string,source:string,now:number) {
  if (slot==='routes') {
    const quote=String(sql.exec('SELECT text FROM message WHERE message_id=?',source).one().text)
    for (const label of text.split(' / ')) putRoute(sql,matterId,now,{label,status:'accepted',origin:'user',quote,sourceMessageId:source})
    return
  }
  if (slot==='lean') {
    sql.exec('UPDATE matter_route SET is_lean=1 WHERE matter_id=? AND label=? AND status=\'accepted\'',matterId,text)
    return
  }
  saveAnswerSlot(sql,matterId,slot,text,source,now)
}
