// 複製(コピー&貼り付け・雛形挿入)で親子の参照が正しく張り替わるかを確認する。
// remapShapes は純粋関数なのでブラウザ無しで検証できる。
import { remapShapes } from '../client/src/canvas/clone'
import { defaultsFor, type InspectionLineShape, type InspectionSlipShape, type RequestCardShape, type Shape } from '../shared/shapes'

let pass = 0
let fail = 0
const ok = (l: string, c: boolean, d = '') => {
  c ? pass++ : fail++
  console.log(`${c ? 'ok  ' : 'FAIL'}  ${l}${d ? '  … ' + d : ''}`)
}

const mk = <T extends Shape>(type: Shape['type'], id: string, extra: Record<string, unknown> = {}): T =>
  ({ ...defaultsFor(type), id, x: 0, y: 0, z: 1, by: 'u', updatedAt: 1, ...extra }) as unknown as T

const slip = mk<InspectionSlipShape>('inspection-slip', 'slip1', { no: 'QC4-2026-0001' })
const line1 = mk<InspectionLineShape>('inspection-line', 'line1', { slipId: 'slip1', memberNo: 'G1-A', order: 0 })
const line2 = mk<InspectionLineShape>('inspection-line', 'line2', { slipId: 'slip1', memberNo: 'G1-B', order: 1 })

// ---- 貼り付け（resetCards: true。受付番号は採番し直す）--------------------
{
  const out = remapShapes([slip, line1, line2], { x: 20, y: 20 }, { resetCards: true, exists: () => false })
  const newSlip = out.find((s) => s.type === 'inspection-slip') as InspectionSlipShape
  const newLines = out.filter((s) => s.type === 'inspection-line') as InspectionLineShape[]
  ok('3 図形が複製される', out.length === 3)
  ok('依頼票に新しい id が振られる', newSlip.id !== 'slip1')
  ok('明細行が新しい依頼票を指す', newLines.every((l) => l.slipId === newSlip.id), newLines.map((l) => l.slipId).join(','))
  ok('元の依頼票を指したままにならない', newLines.every((l) => l.slipId !== 'slip1'))
  ok('受付番号は空になる（採番し直し）', newSlip.no === '', newSlip.no)
  ok('位置がずれる', newSlip.x === 20 && newSlip.y === 20)
  ok('部材番号は保たれる', newLines.map((l) => l.memberNo).sort().join(',') === 'G1-A,G1-B')
  ok('元の図形は変更されない', slip.no === 'QC4-2026-0001' && line1.slipId === 'slip1')
}

// ---- 雛形の挿入（resetCards: false。ここが従来の穴）-----------------------
{
  const out = remapShapes([slip, line1], { x: 0, y: 0 }, { resetCards: false, exists: () => false })
  const newSlip = out.find((s) => s.type === 'inspection-slip') as InspectionSlipShape
  const newLine = out.find((s) => s.type === 'inspection-line') as InspectionLineShape
  ok('雛形挿入でも明細行が新しい依頼票を指す', newLine.slipId === newSlip.id, newLine.slipId)
  ok('雛形挿入では受付番号を消さない', newSlip.no === 'QC4-2026-0001')
}

// ---- 明細行だけを複製した場合（親は複製されない）--------------------------
{
  const out = remapShapes([line1], { x: 10, y: 10 }, { resetCards: true, exists: () => true })
  const newLine = out[0] as InspectionLineShape
  ok('親を含めずに複製したら参照はそのまま（孤児にしない）', newLine.slipId === 'slip1', newLine.slipId)
}

// ---- 既存の依頼カードの振る舞いが変わっていないこと ------------------------
{
  const card = mk<RequestCardShape>('request-card', 'c1', { no: 'QC-2026-0001', kintoneRecordId: '42', linkedShapeIds: ['img1'] })
  const img = mk('image', 'img1')
  const out = remapShapes([card, img], { x: 5, y: 5 }, { resetCards: true, exists: () => false })
  const nc = out.find((s) => s.type === 'request-card') as RequestCardShape
  const ni = out.find((s) => s.type === 'image')!
  ok('依頼カードの受付番号は従来どおり空になる', nc.no === '')
  ok('kintone 番号も従来どおり空になる', nc.kintoneRecordId === '')
  ok('紐付け図面は新しい id に張り替わる', nc.linkedShapeIds.length === 1 && nc.linkedShapeIds[0] === ni.id)

  const out2 = remapShapes([card], { x: 0, y: 0 }, { resetCards: false, exists: () => false })
  const nc2 = out2[0] as RequestCardShape
  ok('resetCards:false のときは従来どおり受付番号を残す', nc2.no === 'QC-2026-0001')
}

console.log(`\n結果: ${pass} 件成功 / ${fail} 件失敗`)
process.exit(fail === 0 ? 0 : 1)
