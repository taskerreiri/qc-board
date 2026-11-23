import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultsFor, toRequestRecord, type RequestCardShape } from '../../shared/shapes'
import { DISPLAY_STATES, INSP_METHODS } from '../../shared/vocab'
import { PROTECTED_CARD_FIELDS } from '../../shared/shapes'
import { COLUMNS, WRITABLE_KINDS, dueState } from '../../client/src/panel/sheetColumns'
import { bulkPatches, bulkSkipNote, coerceCell, pastePatches, parseTsv, rectOf, toTsv } from '../../client/src/panel/sheetRange'
import { summaryStats } from '../../client/src/panel/summaryStats'

const card = (id: string, o: Partial<RequestCardShape> = {}): RequestCardShape =>
  ({ ...defaultsFor('request-card'), id, x: 0, y: 0, z: 0, by: '', updatedAt: 0, ...o }) as RequestCardShape

const col = (key: string) => {
  const c = COLUMNS.find((x) => x.key === key)
  assert.ok(c, `${key} の列が無い`)
  return c
}
const cols = (...keys: string[]) => keys.map(col)

// ---- 列 ---------------------------------------------------------------------
test('COLUMNS: 受付番号・状態・同期・工事名・検査方法がある。kintone と検査結果の列は無い', () => {
  const keys = COLUMNS.map((c) => c.key as string)
  for (const k of ['no', 'status', 'syncState', 'project', 'inspMethod']) assert.ok(keys.includes(k), k)
  for (const k of ['kintoneRecordId', 'result', 'resultNote', 'judgedBy', 'judgedAt']) assert.ok(!keys.includes(k), k)
  assert.equal(new Set(keys).size, keys.length, '列の key が重複している')
  assert.ok(COLUMNS.every((c) => c.label !== 'kintone'))
})

test('COLUMNS: 受付番号・状態・同期は読むだけ(セルから書けない種類)', () => {
  assert.equal(col('no').kind, 'readonly')
  assert.equal(col('status').kind, 'readonly')
  assert.equal(col('syncState').kind, 'sync')
  for (const k of ['no', 'status', 'syncState']) assert.ok(!WRITABLE_KINDS.includes(col(k).kind), k)
})

test('COLUMNS: 守る欄を書ける種類の列は 1 つも無い', () => {
  const protectedKeys = PROTECTED_CARD_FIELDS as readonly string[]
  for (const c of COLUMNS) {
    if (protectedKeys.includes(c.key)) assert.ok(!WRITABLE_KINDS.includes(c.kind), `${c.key} が書ける列(${c.kind})`)
  }
})

test('COLUMNS: 並びは受付番号・状態・同期が先頭の 3 つ', () => {
  assert.deepEqual(COLUMNS.slice(0, 3).map((c) => c.key), ['no', 'status', 'syncState'])
})

// ---- coerceCell ---------------------------------------------------------------
test('coerceCell: 守る欄の列は何を貼っても null', () => {
  for (const k of ['no', 'status', 'syncState']) {
    assert.equal(coerceCell(col(k), '完了'), null, k)
    assert.equal(coerceCell(col(k), 'R-0001'), null, k)
  }
})

test('coerceCell: 列の種類の表が間違っていても、守る欄の key なら書かない(二重の守り)', () => {
  for (const key of ['no', 'status', 'syncState'] as const) {
    assert.equal(coerceCell({ key, label: 'x', width: 80, kind: 'text' }, '値'), null, key)
  }
})

test('coerceCell: 守る欄でなくても、読むだけの種類の列には書かない', () => {
  for (const kind of ['readonly', 'sync'] as const) assert.equal(coerceCell({ key: 'title', label: 'x', width: 80, kind }, '値'), null, kind)
})

test('coerceCell: 優先度・検査方法は決まった値だけ', () => {
  assert.deepEqual(coerceCell(col('priority'), '至急'), { priority: '至急' })
  assert.equal(coerceCell(col('priority'), '急ぎ'), null)
  assert.deepEqual(coerceCell(col('inspMethod'), 'UT'), { inspMethod: 'UT' })
  assert.equal(coerceCell(col('inspMethod'), 'XX'), null)
  for (const m of INSP_METHODS) assert.deepEqual(coerceCell(col('inspMethod'), m), { inspMethod: m })
})

test('coerceCell: 日付は YYYY-MM-DD に寄せ、読めなければ null、空は空に', () => {
  assert.deepEqual(coerceCell(col('dueDate'), '2026/9/5'), { dueDate: '2026-09-05' })
  assert.deepEqual(coerceCell(col('dueDate'), ''), { dueDate: '' })
  assert.equal(coerceCell(col('dueDate'), 'あした'), null)
})

test('coerceCell: 文字の列は前後の空白を落として 2000 字まで', () => {
  assert.deepEqual(coerceCell(col('project'), '  試験工事  '), { project: '試験工事' })
  assert.equal((coerceCell(col('note'), 'a'.repeat(2500)) as { note: string }).note.length, 2000)
})

// ---- pastePatches -------------------------------------------------------------
test('pastePatches: 守る欄の列は飛ばし、飛ばした数を返す(書ける列だけ patch になる)', () => {
  const rows = [card('s_a1'), card('s_a2')]
  const c = cols('no', 'status', 'syncState', 'project')
  const grid = [
    ['R-9001', '完了', '送信待ち', '試験工事A'],
    ['R-9002', '取消', 'エラー', '試験工事B']
  ]
  const r = pastePatches(grid, { r: 0, c: 0 }, null, rows, c)
  assert.deepEqual(r.patches, [
    { id: 's_a1', patch: { project: '試験工事A' } },
    { id: 's_a2', patch: { project: '試験工事B' } }
  ])
  assert.equal(r.skipped, 6)
  for (const p of r.patches) for (const k of Object.keys(p.patch)) assert.ok(!(PROTECTED_CARD_FIELDS as readonly string[]).includes(k), k)
})

test('pastePatches: 守る欄だけを貼ると patch は空で、数は貼ったセルの数', () => {
  const r = pastePatches([['完了'], ['完了'], ['完了']], { r: 0, c: 0 }, null, [card('s_a1'), card('s_a2'), card('s_a3')], cols('status'))
  assert.deepEqual(r.patches, [])
  assert.equal(r.skipped, 3)
})

test('pastePatches: 1 つの値を範囲に貼ると全セルを埋めるが、守る欄のセルは飛ばして数える', () => {
  const rows = [card('s_a1'), card('s_a2')]
  const c = cols('status', 'project')
  const rect = rectOf({ anchor: { r: 0, c: 0 }, focus: { r: 1, c: 1 } })
  const r = pastePatches([['試験']], { r: 0, c: 0 }, rect, rows, c)
  assert.deepEqual(r.patches, [
    { id: 's_a1', patch: { project: '試験' } },
    { id: 's_a2', patch: { project: '試験' } }
  ])
  assert.equal(r.skipped, 2)
})

test('pastePatches: 書けない値(知らない優先度)も飛ばした数に入る。行・列が足りない分は数えない', () => {
  const rows = [card('s_a1')]
  const c = cols('priority', 'project')
  const r = pastePatches(
    [
      ['急ぎ', '工事X'],
      ['至急', '工事Y']
    ],
    { r: 0, c: 0 },
    null,
    rows,
    c
  )
  assert.deepEqual(r.patches, [{ id: 's_a1', patch: { project: '工事X' } }])
  assert.equal(r.skipped, 1)
})

test('pastePatches: 飛ばすものが無ければ 0', () => {
  const r = pastePatches([['試験工事', 'UT']], { r: 0, c: 0 }, null, [card('s_a1')], cols('project', 'inspMethod'))
  assert.equal(r.skipped, 0)
  assert.deepEqual(r.patches, [{ id: 's_a1', patch: { project: '試験工事', inspMethod: 'UT' } }])
})

// ---- 写しの出し入れ -------------------------------------------------------------
test('toTsv: 範囲の値をタブ区切りで出す(改行・タブは空白に)', () => {
  const recs = [toRequestRecord(card('s_a1', { project: '工事\nX', no: 'R-0001' }), 'B1')]
  const rect = rectOf({ anchor: { r: 0, c: 0 }, focus: { r: 0, c: 1 } })!
  assert.equal(toTsv(rect, recs, cols('no', 'project')), 'R-0001\t工事 X')
})

test('parseTsv: タブと改行で割り、末尾の空行は捨てる', () => {
  assert.deepEqual(parseTsv('a\tb\r\nc\td\r\n'), [['a', 'b'], ['c', 'd']])
})

// ---- dueState -----------------------------------------------------------------
test('dueState: 完了・取消と納期なしは none', () => {
  assert.equal(dueState({ dueDate: '2026-01-01', status: '完了' }, '2026-02-01'), 'none')
  assert.equal(dueState({ dueDate: '2026-01-01', status: '取消' }, '2026-02-01'), 'none')
  assert.equal(dueState({ dueDate: '', status: '受付' }, '2026-02-01'), 'none')
  assert.equal(dueState({ dueDate: '2026-01-01', status: '準備中' }, '2026-02-01'), 'overdue')
})

// ---- summaryStats --------------------------------------------------------------
test('summaryStats: 状態別は 7 つの表示すべてを、0 件も含めて DISPLAY_STATES の順に数える', () => {
  const cards = [card('s1', { status: '受付' }), card('s2', { status: '受付' }), card('s3', { status: '準備中' }), card('s4', { status: '実施中' }), card('s5', { status: '取消' })]
  const s = summaryStats(cards, '2026-02-01')
  assert.deepEqual(
    s.byStatus.map(([k]) => k),
    [...DISPLAY_STATES]
  )
  assert.deepEqual(Object.fromEntries(s.byStatus), { 受付: 2, 準備中: 1, 実施中: 1, 完了: 0, 保留: 0, 差戻し: 0, 取消: 1 })
})

test('summaryStats: 検査結果の集計は持たない(結果が入っていても数えない)', () => {
  const s = summaryStats([card('s1', { result: '不合格' }), card('s2', { result: '合格' })], '2026-02-01') as unknown as Record<string, unknown>
  for (const k of ['results', 'ng', 'failed', 'passed']) assert.ok(!(k in s), k)
})

test('summaryStats: 対応中は完了・取消を除く。納期超過・至急は対応中だけ', () => {
  const cards = [
    card('s1', { status: '受付', dueDate: '2026-01-01', priority: '至急' }),
    card('s2', { status: '完了', dueDate: '2026-01-01', priority: '至急' }),
    card('s3', { status: '保留', dueDate: '2026-02-02' }),
    card('s4', { status: '取消' })
  ]
  const s = summaryStats(cards, '2026-02-01')
  assert.equal(s.open.length, 2)
  assert.deepEqual(s.overdue.map((c) => c.id), ['s1'])
  assert.deepEqual(s.soon.map((c) => c.id), ['s3'])
  assert.deepEqual(s.urgent.map((c) => c.id), ['s1'])
})

test('summaryStats: 平均リードタイムは完了だけを、依頼日から完了になった日(closedAt のローカル日付)で測る。完了後に直しても延びない(③-A62)', () => {
  const day = 86400_000
  // ローカル時刻の正午(どのタイムゾーンでも日付が動かない)
  const at = (y: number, m: number, d: number): number => new Date(y, m - 1, d, 12).getTime()
  const cards = [
    card('s1', { status: '完了', requestedAt: '2026-01-01', closedAt: at(2026, 1, 5), updatedAt: at(2026, 1, 5) }),
    // 完了のあとに担当などを直した(updatedAt だけ進む): 日数は変わらない
    card('s2', { status: '完了', requestedAt: '2026-01-01', closedAt: at(2026, 1, 11), updatedAt: at(2026, 1, 11) + 30 * day }),
    card('s3', { status: '実施中', requestedAt: '2026-01-01', updatedAt: at(2026, 1, 21), closedAt: 0 }),
    card('s4', { status: '完了', requestedAt: '', closedAt: at(2026, 1, 5) }),
    // judgedAt は見ない。完了の時刻が分からない(closedAt が 0)完了は、測れないので入れない
    card('s5', { status: '完了', requestedAt: '2026-01-01', judgedAt: '2026-01-05', closedAt: 0, updatedAt: at(2026, 1, 9) })
  ]
  const s = summaryStats(cards, '2026-02-01')
  assert.deepEqual(s.leadDays, [4, 10])
  assert.equal(s.avgLead, 7)
})

test('summaryStats: 完了の日はローカルの日付で数える(日本時間の早朝に完了しても UTC の前日にならない)(③-A62)', () => {
  // ローカル 00:30 は、日本時間(UTC+9)では UTC の前日になる時刻。new Date(y, m, d, 0, 30) はローカルで組むので、どの環境でもローカル日付は 1/05
  const early = new Date(2026, 0, 5, 0, 30).getTime()
  const s = summaryStats([card('s1', { status: '完了', requestedAt: '2026-01-05', closedAt: early })], '2026-02-01')
  assert.deepEqual(s.leadDays, [0], '同じ日に完了 = 0 日(UTC 日付だと負になって除外される)')
})

test('summaryStats: 完了が無ければ平均リードタイムは null', () => {
  assert.equal(summaryStats([card('s1')], '2026-02-01').avgLead, null)
})

// ---- 仕分け済みの受付(両方向の欄は読むだけ) -----------------------------------------
test('pastePatches: 仕分け済みの受付のカードには、両方向の欄(工事名・品番など)を貼らずに飛ばす。ボードだけの欄(件名・担当)は貼れる', () => {
  const rows = [card('s_sorted', { sortedAt: '2026-11-16T09:00:00+09:00' }), card('s_open')]
  const r = pastePatches(
    [
      ['工事X', 'Z9-M0009', '件名X', '担当X'],
      ['工事Y', 'Z9-M0010', '件名Y', '担当Y']
    ],
    { r: 0, c: 0 },
    null,
    rows,
    cols('project', 'partNo', 'title', 'assignee')
  )
  assert.deepEqual(r.patches, [
    { id: 's_sorted', patch: { title: '件名X', assignee: '担当X' } },
    { id: 's_open', patch: { project: '工事Y', partNo: 'Z9-M0010', title: '件名Y', assignee: '担当Y' } }
  ])
  assert.equal(r.skipped, 2)
})

test('summaryStats: 完了なのに完了の時刻(closedAt)が無いカードの数を unknownLead で返す(平均には入れない)(③-A62 follow-up)', () => {
  const at = (d: number): number => new Date(2026, 0, d, 12).getTime()
  const s = summaryStats(
    [
      card('s1', { status: '完了', requestedAt: '2026-01-01', closedAt: at(5) }),
      card('s2', { status: '完了', requestedAt: '2026-01-01', closedAt: 0 }),
      card('s3', { status: '完了', requestedAt: '', closedAt: 0 }),
      card('s4', { status: '実施中', closedAt: 0 })
    ],
    '2026-02-01'
  )
  assert.equal(s.unknownLead, 2)
  assert.deepEqual(s.leadDays, [4])
})

test('leadTimeNote: 測れなかった完了があれば「ほか M 件は時刻不明」を添える(③-A62 follow-up)', async () => {
  const { leadTimeNote } = await import('../../client/src/panel/summaryStats')
  assert.equal(leadTimeNote(3, 0), '完了 3 件から')
  assert.equal(leadTimeNote(3, 2), '完了 3 件から · ほか 2 件は時刻不明')
})

// ---- bulkPatches(③-A148) ---------------------------------------------------------
test('bulkPatches: 仕分け済みの受付のカードは、両方向の欄(優先度)の一括変更から飛ばして数える。ボードだけの欄(担当・アーカイブ)は通る', () => {
  const cards = [
    { id: 'a', sortedAt: '' },
    { id: 'b', sortedAt: '2026-11-20T01:00:00.000Z' },
    { id: 'c', sortedAt: '' }
  ]
  const pri = bulkPatches(cards, { priority: '至急' })
  assert.deepEqual(pri.patches.map((p) => p.id), ['a', 'c'])
  assert.equal(pri.skipped, 1)
  assert.deepEqual(pri.patches[0]!.patch, { priority: '至急' })
  const assignee = bulkPatches(cards, { assignee: '試験者' })
  assert.equal(assignee.patches.length, 3)
  assert.equal(assignee.skipped, 0)
  assert.equal(bulkPatches(cards, { archived: true }).skipped, 0)
  assert.equal(bulkPatches([], { priority: '通常' }).skipped, 0)
})

test('bulkSkipNote: 飛ばした枚数と理由・行き先を言う。0 枚なら空', () => {
  assert.equal(bulkSkipNote(0), '')
  assert.match(bulkSkipNote(2), /^一括変更: 仕分け済みの受付のカード 2 枚は飛ばしました/)
  assert.match(bulkSkipNote(2), /朝の画面/)
})
