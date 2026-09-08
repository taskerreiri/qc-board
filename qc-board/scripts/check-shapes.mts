// 新しい図形型が既定値・正規化・検索テキストを正しく通るかを実際に叩いて確認する
import { defaultsFor, normalizeShape, shapeTexts, SLIP_W, LINE_W, type InspectionLineShape, type InspectionSlipShape } from '../shared/shapes'
import { defectScore } from '../shared/inspection'

let pass = 0
let fail = 0
const ok = (l: string, c: boolean, d = '') => {
  c ? pass++ : fail++
  console.log(`${c ? 'ok  ' : 'FAIL'}  ${l}${d ? '  … ' + d : ''}`)
}

const slipD = defaultsFor('inspection-slip')
const lineD = defaultsFor('inspection-line')

ok('slip の既定値が取れる', slipD.type === 'inspection-slip')
ok('slip に幅が入る（base は w:0 なので指定漏れを検出）', (slipD as InspectionSlipShape).w === SLIP_W, String((slipD as InspectionSlipShape).w))
ok('line に幅が入る', (lineD as InspectionLineShape).w === LINE_W, String((lineD as InspectionLineShape).w))
ok('slip の様式は 4', (slipD as InspectionSlipShape).formType === '4')
ok('line の判定は未判定', (lineD as InspectionLineShape).judgment === '未判定')
ok('line の欠陥は全て 0', defectScore(lineD as InspectionLineShape) === 0)
ok('line の order は 0', (lineD as InspectionLineShape).order === 0)
ok('line は取消でない', (lineD as InspectionLineShape).voided === false)

// 保存 → 読み込みの往復（欠損項目が既定値で補われるか）
const stored = { id: 's1', type: 'inspection-slip', x: 10, y: 20, z: 1, by: 'u', updatedAt: 1, no: 'QC-2026-0001', projectName: '○○橋梁工事' }
const back = normalizeShape(stored as Record<string, unknown>)
ok('欠損項目つきでも復元できる', back !== null && back.type === 'inspection-slip')
if (back && back.type === 'inspection-slip') {
  ok('入力値は保たれる', back.no === 'QC-2026-0001' && back.projectName === '○○橋梁工事')
  ok('欠損項目は既定値で埋まる', back.formType === '4' && back.status === '未受付' && back.s_scaffold === '')
  ok('座標も保たれる', back.x === 10 && back.y === 20)
}

const lineStored = { id: 'l1', type: 'inspection-line', x: 0, y: 0, z: 2, by: 'u', updatedAt: 1, slipId: 's1', memberNo: 'G1-A', d_CR: 1, d_UC: 2 }
const lback = normalizeShape(lineStored as Record<string, unknown>)
ok('明細行も復元できる', lback !== null && lback.type === 'inspection-line')
if (lback && lback.type === 'inspection-line') {
  ok('親への参照が保たれる', lback.slipId === 's1')
  ok('欠陥の個数が保たれる', lback.d_CR === 1 && lback.d_UC === 2)
  ok('未入力の欠陥は 0 で埋まる', lback.d_SL === 0 && lback.d_OG === 0)
  ok('重み合計が計算できる (CR1 + UC2 = 5)', defectScore(lback) === 5, String(defectScore(lback)))
}

// 検索テキスト（shapeTexts は default があり型で守られない箇所）
const slip = { ...(slipD as InspectionSlipShape), id: 's2', x: 0, y: 0, z: 1, by: 'u', updatedAt: 1, no: 'QC-2026-0002', projectName: 'PJ名', structure: '構造物A', block: 'B1', place: '第2工場', reqTeam: '溶接班', reqBy: '担当' }
const st = shapeTexts(slip)
ok('slip が検索対象になる', st.includes('QC-2026-0002') && st.includes('PJ名') && st.includes('構造物A') && st.includes('第2工場'), st.filter(Boolean).join('/'))

const line = { ...(lineD as InspectionLineShape), id: 'l2', x: 0, y: 0, z: 1, by: 'u', updatedAt: 1, memberNo: 'G1-B', remark: 'メモ' }
const lt = shapeTexts(line)
ok('line が検索対象になる', lt.includes('G1-B') && lt.includes('メモ'), lt.filter(Boolean).join('/'))

// 既存型への影響が無いこと
const card = defaultsFor('request-card')
ok('既存の依頼カードは無傷', card.type === 'request-card' && (card as { title: string }).title === '検査依頼')

console.log(`\n結果: ${pass} 件成功 / ${fail} 件失敗`)
process.exit(fail === 0 ? 0 : 1)
