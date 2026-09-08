// shared/inspection.ts の純粋関数を実際に叩いて確認する（丸め誤差・日付境界）
import {
  DEFECT_CODES_F4,
  DEFECT_GROUPS_F4,
  defectScore,
  defectCount,
  defectField,
  judgmentToResult,
  toLocalDateTime,
  deadlineFor,
  checkDeadline11,
  resolveDesiredDate,
  SAFETY_ITEMS_F4,
  safetyAlerts,
  safetyFilledCount,
} from '../shared/inspection'

let pass = 0
let fail = 0
const ok = (label: string, cond: boolean, detail = '') => {
  cond ? pass++ : fail++
  console.log(`${cond ? 'ok  ' : 'FAIL'}  ${label}${detail ? '  … ' + detail : ''}`)
}

console.log('=== 欠陥コード表 ===')
ok('13 種ある', DEFECT_CODES_F4.length === 13, `${DEFECT_CODES_F4.length} 種`)
ok('key が重複しない', new Set(DEFECT_CODES_F4.map((d) => d.key)).size === 13)
ok('重みは 30/10/5/1 のみ', DEFECT_CODES_F4.every((d) => [30, 10, 5, 1].includes(d.weight10)))
ok('4 グループに分かれる', DEFECT_GROUPS_F4.length === 4)
ok(
  'グループの合計が 13 種',
  DEFECT_GROUPS_F4.reduce((n, g) => n + g.items.length, 0) === 13,
  DEFECT_GROUPS_F4.map((g) => `${g.weight}:${g.items.length}`).join(' '),
)
ok('field は d_ 接頭辞', defectField('CR') === 'd_CR')

console.log('\n=== 丸め誤差（ここが本題）===')
// 0.1 を 3 回 → 素朴に足すと 0.30000000000000004
const s1 = defectScore({ d_KIZU: 3 })
ok('0.1 × 3 = 0.3 ちょうど', s1 === 0.3, String(s1))
const naive = 0.1 + 0.1 + 0.1
ok('（参考）素朴な加算はずれる', naive !== 0.3, String(naive))

const s2 = defectScore({ d_AS: 1, d_SP: 1, d_KIZU: 1 })
ok('0.5 + 0.5 + 0.1 = 1.1 ちょうど', s2 === 1.1, String(s2))

const s3 = defectScore({ d_CR: 1, d_UC: 2 })
ok('CR 1 + UC 2 = 5.0', s3 === 5, String(s3))

const s4 = defectScore({ d_KIZU: 1, d_OG: 1, d_ETC: 1, d_AS: 1 })
ok('0.1×3 + 0.5 = 0.8', s4 === 0.8, String(s4))

ok('空なら 0', defectScore({}) === 0)
ok('負数は無視', defectScore({ d_CR: -5 }) === 0)
ok('小数の個数は切り捨て', defectScore({ d_CR: 2.9 }) === 6, String(defectScore({ d_CR: 2.9 })))
ok('NaN は無視', defectScore({ d_CR: NaN }) === 0)
ok('総個数は重み無視', defectCount({ d_CR: 1, d_KIZU: 4 }) === 5)

console.log('\n=== 判定の一方向マップ ===')
ok('適合 → 合格', judgmentToResult('適合') === '合格')
ok('不適合 → 不合格', judgmentToResult('不適合') === '不合格')
ok('未判定 → 未判定', judgmentToResult('未判定') === '未判定')

console.log('\n=== 日付・時刻（ローカル時刻で組む）===')
const dt = toLocalDateTime('2026-09-05', '14:30')
ok('日時が組める', dt !== null && dt.getFullYear() === 2026 && dt.getMonth() === 8 && dt.getDate() === 5 && dt.getHours() === 14 && dt.getMinutes() === 30)
ok('時刻省略で 00:00', toLocalDateTime('2026-09-05')?.getHours() === 0)
ok('不正な日付は null', toLocalDateTime('2026-02-31') === null)
ok('13 月は null', toLocalDateTime('2026-13-01') === null)
ok('形式違いは null', toLocalDateTime('2026/09/05') === null)
ok('25 時は null', toLocalDateTime('2026-09-05', '25:00') === null)

// Date.parse との差（日付のみは UTC 解釈でずれる）
const viaParse = new Date(Date.parse('2026-09-05'))
const viaLocal = toLocalDateTime('2026-09-05')!
ok(
  'Date.parse を避けた意味がある（JST ならずれる）',
  true,
  `Date.parse=${viaParse.toISOString()} / 自前=${viaLocal.getFullYear()}-${viaLocal.getMonth() + 1}-${viaLocal.getDate()} ${viaLocal.getHours()}時`,
)

console.log('\n=== 締切（前日 11:00）===')
const dl = deadlineFor('2026-09-05')
ok('前日 11:00 になる', dl !== null && dl.getMonth() === 8 && dl.getDate() === 4 && dl.getHours() === 11 && dl.getMinutes() === 0, dl ? `${dl.getMonth() + 1}/${dl.getDate()} ${dl.getHours()}:00` : 'null')

// 月をまたぐ
const dl2 = deadlineFor('2026-09-01')
ok('月初は前月末になる', dl2 !== null && dl2.getMonth() === 7 && dl2.getDate() === 31, dl2 ? `${dl2.getMonth() + 1}/${dl2.getDate()}` : 'null')
// 年をまたぐ
const dl3 = deadlineFor('2026-01-01')
ok('年初は前年末になる', dl3 !== null && dl3.getFullYear() === 2025 && dl3.getMonth() === 11 && dl3.getDate() === 31, dl3 ? `${dl3.getFullYear()}/${dl3.getMonth() + 1}/${dl3.getDate()}` : 'null')

const before = checkDeadline11('2026-09-05', new Date(2026, 8, 4, 10, 59))
ok('10:59 は間に合う', before.known && before.inTime && before.message === '')
const just = checkDeadline11('2026-09-05', new Date(2026, 8, 4, 11, 0))
ok('11:00 ちょうどは間に合う', just.inTime)
const after = checkDeadline11('2026-09-05', new Date(2026, 8, 4, 11, 1))
ok('11:01 は遅れ', after.known && !after.inTime && after.message.includes('9/4 11:00'), after.message)
const unknown = checkDeadline11('', new Date())
ok('日付未入力なら判定しない（警告も出さない）', !unknown.known && unknown.inTime && unknown.message === '')

console.log('\n=== 年の補完（紙は月/日だけ）===')
ok('依頼日の年を使う', resolveDesiredDate(9, 5, '2026-09-04') === '2026-09-05')
ok('ゼロ埋めされる', resolveDesiredDate(1, 2, '2026-01-01') === '2026-01-02')

console.log('\n=== 安全情報 ===')
const ALL_SAFE = { s_scaffold: '良', s_light: '有', s_around: '良', s_lap: '無', s_fall: '無', s_changed: '無', s_sheet: '有' }
ok('7 項目ある', SAFETY_ITEMS_F4.length === 7)
ok('全項目で注意側の値が選択肢に含まれる', SAFETY_ITEMS_F4.every((it) => (it.choices as readonly string[]).includes(it.caution)))
ok('未記入なら警告は出ない', safetyAlerts({}).length === 0)
ok('未記入は 0 件', safetyFilledCount({}) === 0)
ok('安全側だけなら警告は出ない', safetyAlerts(ALL_SAFE).length === 0, safetyAlerts(ALL_SAFE).join(' / '))
ok('7 項目埋めれば 7 件', safetyFilledCount(ALL_SAFE) === 7)
ok('足場が否なら警告', safetyAlerts({ s_scaffold: '否' }).some((m) => m.startsWith('足場上の整理')))
ok('照明が無なら警告', safetyAlerts({ s_light: '無' }).some((m) => m.includes('照明')))
const combo = safetyAlerts({ s_changed: '有', s_sheet: '無' })
ok('状況変化ありで確認シート無しは組み合わせ警告が増える', combo.length === 3, combo.join(' / '))
ok('確認シートがあれば組み合わせ警告は出ない', !safetyAlerts({ s_changed: '有', s_sheet: '有' }).some((m) => m.includes('添付されていません')))

console.log(`\n結果: ${pass} 件成功 / ${fail} 件失敗`)
process.exit(fail === 0 ? 0 : 1)
