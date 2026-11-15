import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as shapesModule from '../../shared/shapes'
import { CLOSED_STATUSES, PROTECTED_CARD_FIELDS, REQUEST_RECORD_COLUMNS, TWO_WAY_CARD_FIELDS, defaultsFor, sortedLocked, normalizeDate, normalizeShape, toCsv, toRequestRecord, type RequestCardShape } from '../../shared/shapes'
import { DESK_URL_PREFIX, DISPLAY_STATES, INSP_METHODS, INTAKE_STATES, LEGACY_STATUS, SYNC_STATES } from '../../shared/vocab'

function norm(raw: Record<string, unknown>): RequestCardShape {
  const s = normalizeShape({ type: 'request-card', id: 's_old1', ...raw })
  assert.ok(s, 'normalizeShape が null を返した')
  assert.equal(s.type, 'request-card')
  return s as RequestCardShape
}

test('vocab: 語彙の定数は設計どおり', () => {
  assert.deepEqual([...DISPLAY_STATES], ['受付', '準備中', '実施中', '完了', '保留', '差戻し', '取消'])
  assert.deepEqual([...INTAKE_STATES], ['要確認', '確定', '差戻し', '取消'])
  assert.deepEqual([...INSP_METHODS], ['外観', 'UT', 'RT', 'PT', 'MT', 'LT', '寸法', '塗装', '機能', 'その他'])
  assert.deepEqual({ ...LEGACY_STATUS }, { 未受付: '受付', 検査中: '実施中' })
  assert.deepEqual([...SYNC_STATES], ['', '下書き', '送信待ち', '更新待ち', '旧番号', 'エラー'])
  assert.equal(DESK_URL_PREFIX, 'pdfdesk://open?page_key=')
  for (const to of Object.values(LEGACY_STATUS)) assert.ok((DISPLAY_STATES as readonly string[]).includes(to), to)
  for (const s of CLOSED_STATUSES) assert.ok((DISPLAY_STATES as readonly string[]).includes(s), s)
})

test('normalizeShape: 古い 未受付 は 受付、検査中 は 実施中に読み替える', () => {
  assert.equal(norm({ status: '未受付' }).status, '受付')
  assert.equal(norm({ status: '検査中' }).status, '実施中')
})

test('normalizeShape: 新しい状態はそのまま', () => {
  for (const s of DISPLAY_STATES) assert.equal(norm({ status: s }).status, s)
})

test('normalizeShape: 状態が無い古い図形は 受付', () => {
  assert.equal(norm({}).status, '受付')
})

test('normalizeShape: QC- 番号で gembaseId が空なら 旧番号', () => {
  assert.equal(norm({ no: 'QC-2026-0001' }).syncState, '旧番号')
  assert.equal(norm({ no: 'QC-2026-0001', gembaseId: '' }).syncState, '旧番号')
  // 保存済みの syncState がエラーでも、旧番号に直す(gembase へは送らない)
  assert.equal(norm({ no: 'QC-2026-0001', syncState: 'エラー' }).syncState, '旧番号')
})

test('normalizeShape: 旧番号にならない場合', () => {
  assert.equal(norm({ no: 'QC-2026-0001', gembaseId: '55' }).syncState, '')
  assert.equal(norm({ no: 'R-0007' }).syncState, '')
  assert.equal(norm({ no: '' }).syncState, '')
  assert.equal(norm({}).syncState, '')
  assert.equal(norm({ no: 'R-0007', syncState: '送信待ち' }).syncState, '送信待ち')
})

test('normalizeShape: kintoneRecordId の入った古い図形が落ちない', () => {
  const s = norm({ status: '検査中', no: 'QC-2026-0002', partNo: 'Z9-M0001', kintoneRecordId: '123', dept: '試験部' })
  assert.equal(s.id, 's_old1')
  assert.equal(s.status, '実施中')
  assert.equal(s.partNo, 'Z9-M0001')
  assert.equal(s.dept, '試験部')
  assert.equal(s.syncState, '旧番号')
})

test('normalizeShape: 欠けた新しい欄は既定値で補う', () => {
  const s = norm({ no: 'R-0007' })
  for (const k of ['project', 'inspMethod', 'weldNo', 'deskUrl', 'gembaseId', 'gembaseRevision', 'intakeState', 'syncError'] as const) {
    assert.equal(s[k], '', k)
  }
})

test('normalizeShape: 依頼カード以外は状態の読み替えに触られない', () => {
  const s = normalizeShape({ type: 'note', id: 's_n1', status: '検査中', no: 'QC-2026-0001' })
  assert.ok(s)
  assert.equal(s.type, 'note')
  assert.ok(!('syncState' in s))
  assert.equal((s as unknown as Record<string, unknown>)['status'], '検査中')
})

test('defaultsFor: 依頼カードの既定値', () => {
  const d = defaultsFor('request-card') as RequestCardShape
  assert.equal(d.dept, '')
  assert.equal(d.status, '受付')
  for (const k of ['project', 'inspMethod', 'weldNo', 'deskUrl', 'gembaseId', 'gembaseRevision', 'intakeState', 'syncState', 'syncError'] as const) {
    assert.equal(d[k], '', k)
  }
  assert.ok(!('kintoneRecordId' in d))
})

// ---- 一覧・CSV の列 -------------------------------------------------------------
const colKeys = () => REQUEST_RECORD_COLUMNS.map((c) => c.key as string)
const BOM = String.fromCharCode(0xfeff)
const cardOf = (o: Partial<RequestCardShape>): RequestCardShape =>
  ({ ...(defaultsFor('request-card') as RequestCardShape), id: 's_c1', x: 0, y: 0, z: 0, by: '', updatedAt: 0, ...o }) as RequestCardShape
/** CSV の 1 行を、引用符を外したセルの配列にする(セルの中に ", が無い値だけ) */
const cellsOf = (line: string) => line.split('","').map((c, i, a) => (i === 0 ? c.slice(1) : i === a.length - 1 ? c.slice(0, -1) : c))

test('REQUEST_RECORD_COLUMNS: kintoneRecordId は無く、同期・工事名・検査方法・溶接線がある', () => {
  const keys = colKeys()
  assert.ok(!keys.includes('kintoneRecordId'))
  for (const k of ['syncState', 'project', 'inspMethod', 'weldNo', 'no', 'status']) assert.ok(keys.includes(k), k)
  assert.equal(new Set(keys).size, keys.length, 'key が重複している')
  assert.equal(new Set(REQUEST_RECORD_COLUMNS.map((c) => c.label)).size, keys.length, '見出しが重複している')
  assert.equal(REQUEST_RECORD_COLUMNS.find((c) => c.key === 'syncState')?.label, '同期')
  assert.ok(REQUEST_RECORD_COLUMNS.every((c) => c.label !== 'kintone'))
})

test('REQUEST_RECORD_COLUMNS: 検査結果の列(結果・所見・判定者・判定日)は無い', () => {
  for (const k of ['result', 'resultNote', 'judgedBy', 'judgedAt']) assert.ok(!colKeys().includes(k), k)
})

test('toRequestRecord: 新しい欄を写し、kintoneRecordId は持たない', () => {
  const r = toRequestRecord(cardOf({ id: 's_r1', no: 'R-0007', project: '試験工事', inspMethod: 'UT', weldNo: 'W-1', syncState: '送信待ち' }), 'ボード1')
  assert.equal(r.shapeId, 's_r1')
  assert.equal(r.boardName, 'ボード1')
  assert.equal(r.project, '試験工事')
  assert.equal(r.inspMethod, 'UT')
  assert.equal(r.weldNo, 'W-1')
  assert.equal(r.syncState, '送信待ち')
  assert.ok(!('kintoneRecordId' in r))
})

test('toCsv: 新しい列の見出しと値が出る(BOM・CRLF・全部引用符つき)', () => {
  const rec = toRequestRecord(cardOf({ no: 'R-0007', status: '準備中', project: '試験工事', inspMethod: 'UT', weldNo: 'W-1', syncState: '更新待ち', archived: true }), 'ボード1')
  const csv = toCsv([rec])
  assert.ok(csv.startsWith(BOM), 'BOM 付き')
  assert.ok(csv.endsWith('\r\n'))
  const [head, row] = csv.slice(1).split('\r\n')
  const heads = cellsOf(head!)
  assert.deepEqual(heads, REQUEST_RECORD_COLUMNS.map((c) => c.label))
  assert.ok(heads.includes('同期') && heads.includes('工事名') && heads.includes('検査方法'))
  const cells = cellsOf(row!)
  const at = (key: string) => cells[colKeys().indexOf(key)]
  assert.equal(at('no'), 'R-0007')
  assert.equal(at('status'), '準備中')
  assert.equal(at('project'), '試験工事')
  assert.equal(at('inspMethod'), 'UT')
  assert.equal(at('weldNo'), 'W-1')
  assert.equal(at('syncState'), '更新待ち')
  assert.equal(at('archived'), '1')
})

test('toCsv: 同期済み(空)は空のセル、引用符は二重にして囲む、何も無いときは見出しだけ', () => {
  const rec = toRequestRecord(cardOf({ note: '寸法 "A" を確認', syncState: '' }), 'ボード1')
  const row = toCsv([rec]).slice(1).split('\r\n')[1]!
  assert.ok(row.includes('"寸法 ""A"" を確認"'))
  assert.equal(cellsOf(row)[colKeys().indexOf('syncState')], '')
  assert.equal(toCsv([]).slice(1).split('\r\n').length, 2, '見出し行 + 末尾の改行')
})

test("toCsv: セルの先頭が = + - @ タブ CR のとき、先頭に ' を付ける(表計算で式として実行させない)", () => {
  for (const lead of ['=', '+', '-', '@', '\t', '\r']) {
    const rec = toRequestRecord(cardOf({ note: `${lead}1+1` }), 'ボード1')
    assert.ok(toCsv([rec]).includes(`"'${lead}1+1"`), JSON.stringify(lead))
  }
  // 式の呼び出しや引用符つきでも、引用符は二重にして囲む(RFC 4180 の読み方は変わらない)
  const call = toRequestRecord(cardOf({ note: '=HYPERLINK("http://x","y")' }), 'ボード1')
  assert.ok(toCsv([call]).includes(`"'=HYPERLINK(""http://x"",""y"")"`))
  // 先頭以外の記号・日本語・日付は触らない
  const plain = toRequestRecord(cardOf({ note: 'a=b+c-d@e', project: '試験工事', dueDate: '2026-12-01', lot: '1-2' }), 'ボード1')
  const cells = cellsOf(toCsv([plain]).slice(1).split('\r\n')[1]!)
  assert.equal(cells[colKeys().indexOf('note')], 'a=b+c-d@e')
  assert.equal(cells[colKeys().indexOf('project')], '試験工事')
  assert.equal(cells[colKeys().indexOf('dueDate')], '2026-12-01')
  assert.equal(cells[colKeys().indexOf('lot')], '1-2')
})

test("toCsv: 見出し行には ' を付けない(セルだけ)。全部の文字のセルが対象で、真偽の列・空のセルは今までどおり", () => {
  const rec = toRequestRecord(cardOf({ no: '=cmd|x', title: '+t', project: '-p', dept: '@d', partNo: '\tx', lot: '\rl', requester: '=r', assignee: '=a', archived: true, syncState: '' }), 'ボード1')
  const [head, row] = toCsv([rec]).slice(1).split('\r\n')
  assert.deepEqual(cellsOf(head!), REQUEST_RECORD_COLUMNS.map((c) => c.label), '見出しが変わった')
  const cells = cellsOf(row!)
  const at = (key: string) => cells[colKeys().indexOf(key)]
  assert.equal(at('no'), "'=cmd|x")
  assert.equal(at('title'), "'+t")
  assert.equal(at('project'), "'-p")
  assert.equal(at('dept'), "'@d")
  assert.equal(at('partNo'), "'\tx")
  assert.equal(at('lot'), "'\rl")
  assert.equal(at('requester'), "'=r")
  assert.equal(at('assignee'), "'=a")
  assert.equal(at('archived'), '1')
  assert.equal(at('syncState'), '')
})

// ---- CSV 取込は無い、日付の読みは残る -------------------------------------------------
test('shared/shapes: CSV 取込(parseCsv・csvToRequests・IMPORT_ALIASES)は無い', () => {
  const names = Object.keys(shapesModule)
  for (const k of ['parseCsv', 'csvToRequests', 'IMPORT_ALIASES']) assert.ok(!names.includes(k), k)
})

test('normalizeDate: 2026/9/5・2026-09-05・9/5/2026 を YYYY-MM-DD にし、読めなければ空', () => {
  assert.equal(normalizeDate('2026/9/5'), '2026-09-05')
  assert.equal(normalizeDate('2026-09-05'), '2026-09-05')
  assert.equal(normalizeDate('2026.9.5'), '2026-09-05')
  assert.equal(normalizeDate('9/5/2026'), '2026-09-05')
  assert.equal(normalizeDate('2026-09-05T10:00:00'), '2026-09-05')
  assert.equal(normalizeDate('あした'), '')
  assert.equal(normalizeDate(''), '')
})

test('defaultsFor・normalizeShape: 新しい守る欄 sortedAt は空、closedAt は 0、sendHeld は false(古い保存データにも補う)', () => {
  const d = defaultsFor('request-card') as RequestCardShape
  assert.equal(d.sortedAt, '')
  assert.equal(d.closedAt, 0)
  assert.equal(d.sendHeld, false)
  const s = norm({ no: 'R-0007' })
  assert.equal(s.sortedAt, '')
  assert.equal(s.closedAt, 0)
  assert.equal(s.sendHeld, false)
  for (const k of ['sortedAt', 'closedAt', 'sendHeld']) assert.ok((PROTECTED_CARD_FIELDS as readonly string[]).includes(k), k)
})

test('sortedLocked: 仕分け済み(sortedAt が空でない)のカードの両方向の欄だけ。ボードだけの欄と、仕分け前のカードは直せる', () => {
  for (const k of TWO_WAY_CARD_FIELDS) {
    assert.equal(sortedLocked({ sortedAt: '2026-11-16T09:00:00+09:00' }, k), true, k)
    assert.equal(sortedLocked({ sortedAt: '' }, k), false, k)
  }
  for (const k of ['title', 'assignee', 'deskUrl', 'linkedShapeIds', 'x']) assert.equal(sortedLocked({ sortedAt: '2026-11-16' }, k), false, k)
})
