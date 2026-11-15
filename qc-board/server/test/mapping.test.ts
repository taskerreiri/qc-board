import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import {
  boardUrl,
  boardUrlUpdate,
  cardToIntake,
  cardToIntakeUpdate,
  changedFields,
  clientKeyFor,
  deskHref,
  displayState,
  intakeIdOf,
  intakesByIdQuery,
  intakeToCardPatch,
  intakeUpdateFor,
  itemRowsOf,
  requestIntakeIdOf,
  requestsByIntakeQuery,
  TWO_WAY_FIELDS,
  twoWayOf,
  validateCard,
  type GembaseRecord
} from '../src/gembase/mapping'
import { TWO_WAY_CARD_FIELDS, defaultsFor, type RequestCardShape } from '../../shared/shapes'

/** 送ってよいカード(validateCard が空)を作る。値は作り物 */
function card(over: Partial<RequestCardShape> = {}): RequestCardShape {
  return {
    ...defaultsFor('request-card'),
    id: 's_test1',
    x: 0,
    y: 0,
    z: 0,
    by: '',
    updatedAt: 0,
    project: '試験工事',
    requester: '試験者',
    dueDate: '2026-11-20',
    partNo: 'Z9-M0001',
    inspMethod: '外観',
    ...over
  } as RequestCardShape
}

// ---- displayState ---------------------------------------------------------
const DISPLAY_CASES: Array<[string, string, string[], string]> = [
  ['受付が取消なら依頼が生きていても取消', '取消', ['実施中'], '取消'],
  ['受付が差戻しなら依頼が完了でも差戻し', '差戻し', ['完了'], '差戻し'],
  ['依頼 0 件(未仕分け)は受付', '確定', [], '受付'],
  ['依頼が全部取消なら取消', '確定', ['取消', '取消'], '取消'],
  ['完了と取消だけなら完了(取消は数えない)', '確定', ['完了', '取消'], '完了'],
  ['完了と配布済が混ざれば実施中', '確定', ['完了', '配布済'], '実施中'],
  ['実施中と保留なら保留', '確定', ['実施中', '保留'], '保留'],
  ['差戻しと保留なら差戻し', '確定', ['差戻し', '保留'], '差戻し'],
  ['仕分け済と割当済は準備中', '確定', ['仕分け済', '割当済'], '準備中'],
  ['記録済だけでも実施中', '確定', ['記録済'], '実施中'],
  ['要確認でも依頼 0 件なら受付', '要確認', [], '受付'],
  ['実施中と差戻しなら差戻し', '確定', ['実施中', '差戻し'], '差戻し'],
  ['保留と完了なら保留(全部完了ではない)', '確定', ['保留', '完了'], '保留'],
  ['完了だけなら完了', '確定', ['完了'], '完了'],
  ['完了が複数でも完了', '確定', ['完了', '完了'], '完了'],
  ['実施中だけなら実施中', '確定', ['実施中'], '実施中'],
  ['配布済だけなら準備中', '確定', ['配布済'], '準備中'],
  ['取消と差戻しなら差戻し(取消は数えない)', '確定', ['取消', '差戻し'], '差戻し'],
  ['取消と仕分け済なら準備中', '確定', ['取消', '仕分け済'], '準備中'],
  ['取消と保留なら保留', '確定', ['取消', '保留'], '保留']
]
for (const [name, intake, reqs, want] of DISPLAY_CASES) {
  test(`displayState: ${name}`, () => {
    assert.equal(displayState(intake, reqs), want)
  })
}

// ---- validateCard ---------------------------------------------------------
test('validateCard: 送ってよいカードは空', () => {
  assert.deepEqual(validateCard(card()), [])
})

test('validateCard: 必須 5 つが空なら 5 つの文が出て、それぞれ欄名を含む', () => {
  const errs = validateCard(card({ project: '', requester: '', dueDate: '', partNo: '', inspMethod: '' }))
  assert.equal(errs.length, 5)
  for (const label of ['工事名', '依頼者', '希望納期', '品番', '検査方法']) {
    assert.equal(errs.filter((e) => e.includes(label)).length, 1, `${label} の文が 1 つだけ出る: ${errs.join(' / ')}`)
  }
})

test('validateCard: 空白だけの欄は空と同じ', () => {
  const errs = validateCard(card({ project: '  ', partNo: '\u3000' }))
  assert.equal(errs.length, 2)
  assert.ok(errs.some((e) => e.includes('工事名')))
  assert.ok(errs.some((e) => e.includes('品番')))
})

test('validateCard: UT は溶接線が要る。ほかの検査方法は要らない', () => {
  const ut = validateCard(card({ inspMethod: 'UT', weldNo: '' }))
  assert.equal(ut.length, 1)
  assert.ok(ut[0]!.includes('溶接線'))
  assert.deepEqual(validateCard(card({ inspMethod: 'UT', weldNo: 'W-01' })), [])
  assert.deepEqual(validateCard(card({ inspMethod: 'RT', weldNo: '' })), [])
  assert.deepEqual(validateCard(card({ inspMethod: '外観', weldNo: '' })), [])
})

test('validateCard: 数量は空か数。3本 は断る', () => {
  const bad = validateCard(card({ qty: '3本' }))
  assert.equal(bad.length, 1)
  assert.ok(bad[0]!.includes('数量'))
  assert.deepEqual(validateCard(card({ qty: '' })), [])
  assert.deepEqual(validateCard(card({ qty: '3' })), [])
  assert.deepEqual(validateCard(card({ qty: '2.5' })), [])
  assert.equal(validateCard(card({ qty: '-1' })).length, 1)
  assert.equal(validateCard(card({ qty: '0x10' })).length, 1)
})

test('validateCard: 日付でない納期と一覧にない検査方法も断る', () => {
  for (const d of ['2026/11/20', '2026-02-30', '来週']) {
    const errs = validateCard(card({ dueDate: d }))
    assert.equal(errs.length, 1, d)
    assert.ok(errs[0]!.includes('希望納期'), d)
  }
  const m = validateCard(card({ inspMethod: 'XX' }))
  assert.equal(m.length, 1)
  assert.ok(m[0]!.includes('検査方法'))
})

// ---- cardToIntake / cardToIntakeUpdate ------------------------------------
const FULL = () =>
  card({
    priority: '至急',
    dept: '試験部',
    inspMethod: 'UT',
    weldNo: 'W-01',
    lot: 'L-9',
    qty: '3',
    note: '試験用の備考'
  })
const BOARD_URL = 'http://127.0.0.1:4100/b/room1?card=s_test1'

test('cardToIntake: 欄の写しと作成時だけの欄', () => {
  const { record } = cardToIntake(FULL(), { boardUrl: BOARD_URL })
  assert.deepEqual(record['project'], { value: '試験工事' })
  assert.deepEqual(record['priority'], { value: '至急' })
  assert.deepEqual(record['requester_dept'], { value: '試験部' })
  assert.deepEqual(record['requester_name'], { value: '試験者' })
  assert.deepEqual(record['desired_at'], { value: '2026-11-20T00:00:00+09:00' })
  assert.deepEqual(record['note'], { value: '試験用の備考' })
  assert.deepEqual(record['source'], { value: 'board' })
  assert.deepEqual(record['intake_state'], { value: '確定' })
  assert.deepEqual(record['board_url'], { value: BOARD_URL })
  // サーバーが振る・別経路の欄は送らない
  for (const k of ['receipt_no', 'attachments', 'doc_sha256', 'return_reason']) assert.ok(!(k in record), k)
})

test('cardToIntake: items は 1 行で、品番が target_id に入る', () => {
  const { record } = cardToIntake(FULL(), { boardUrl: BOARD_URL })
  const rows = (record['items'] as { value: Array<{ value: Record<string, { value: unknown }> }> }).value
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0]!.value, {
    target_id: { value: 'Z9-M0001' },
    insp_method: { value: 'UT' },
    weld_no: { value: 'W-01' },
    lot: { value: 'L-9' },
    qty: { value: '3' }
  })
})

test('cardToIntake: 数量は数の文字列に直し、空・読めない値は空で送る', () => {
  const qty = (q: string) => {
    const rows = (cardToIntake(card({ qty: q }), { boardUrl: BOARD_URL }).record['items'] as { value: Array<{ value: { qty: { value: unknown } } }> }).value
    return rows[0]!.value.qty.value
  }
  assert.equal(qty('3'), '3')
  assert.equal(qty(' 12 '), '12')
  assert.equal(qty('3.0'), '3')
  assert.equal(qty('2.5'), '2.5')
  assert.equal(qty(''), '')
  assert.equal(qty('3本'), '')
})

test('cardToIntake: 納期が日付でなければ空で送る', () => {
  assert.deepEqual(cardToIntake(card({ dueDate: '' }), { boardUrl: BOARD_URL }).record['desired_at'], { value: '' })
  assert.deepEqual(cardToIntake(card({ dueDate: '来週' }), { boardUrl: BOARD_URL }).record['desired_at'], { value: '' })
})

test('cardToIntakeUpdate: 作成との差は intake_state・source・board_url だけ', () => {
  const create = cardToIntake(FULL(), { boardUrl: BOARD_URL }).record
  const update = cardToIntakeUpdate(FULL()).record
  for (const k of ['intake_state', 'source', 'board_url', 'receipt_no']) assert.ok(!(k in update), `update に ${k} が無い`)
  assert.deepEqual(
    Object.keys(create)
      .filter((k) => !(k in update))
      .sort(),
    ['board_url', 'intake_state', 'source']
  )
  for (const k of Object.keys(update)) assert.deepEqual(update[k], create[k], k)
  assert.deepEqual(update['desired_at'], { value: '2026-11-20T00:00:00+09:00' })
})

// ---- intakeToCardPatch ----------------------------------------------------
const v = (value: unknown) => ({ value })
function intake(over: Record<string, { value: unknown }> = {}): GembaseRecord {
  return {
    $id: v('12'),
    $revision: v('5'),
    receipt_no: v('R-0007'),
    intake_state: v('確定'),
    priority: v('至急'),
    project: v('試験工事'),
    requester_dept: v('試験部'),
    requester_name: v('試験者'),
    desired_at: v('2026-11-19T15:00:00Z'),
    note: v('備考です'),
    items: v([
      { id: '1', value: { target_id: v('Z9-M0001'), insp_method: v('UT'), weld_no: v('W-01'), lot: v('L-9'), qty: v('3') } },
      { id: '2', value: { target_id: v('Z9-M0002'), insp_method: v('RT'), weld_no: v(''), lot: v('L-8'), qty: v('7') } }
    ]),
    ...over
  } as GembaseRecord
}
const req = (state: string): GembaseRecord => ({ $id: v('1'), $revision: v('1'), ステータス: v(state) }) as GembaseRecord

test('intakeToCardPatch: 欄・受付番号・状態・版を写す(1 行目だけ)', () => {
  const patch = intakeToCardPatch(intake(), [req('実施中'), req('取消')])
  assert.deepEqual(patch, {
    no: 'R-0007',
    intakeState: '確定',
    status: '実施中',
    gembaseRevision: '5',
    sortedAt: '',
    priority: '至急',
    project: '試験工事',
    dept: '試験部',
    requester: '試験者',
    dueDate: '2026-11-20',
    partNo: 'Z9-M0001',
    inspMethod: 'UT',
    weldNo: 'W-01',
    lot: 'L-9',
    qty: '3',
    note: '備考です'
  })
})

test('intakeToCardPatch: 希望納期は日本時間の日付(境目)', () => {
  const due = (iso: string) => intakeToCardPatch(intake({ desired_at: v(iso) }), []).dueDate
  assert.equal(due('2026-11-19T15:00:00Z'), '2026-11-20')
  assert.equal(due('2026-11-19T14:59:59Z'), '2026-11-19')
  assert.equal(due('2026-11-20T00:00:00+09:00'), '2026-11-20')
  assert.equal(due('2026-12-31T15:00:00Z'), '2027-01-01')
  // 時間帯の無い日時は日本時間、日付だけの値はその日付(端末の時間帯に依らない)
  assert.equal(due('2026-11-20T20:00:00'), '2026-11-20')
  assert.equal(due('2026-11-20T00:00'), '2026-11-20')
  assert.equal(due('2026-11-20'), '2026-11-20')
  assert.equal(due('2026-02-30'), '')
  assert.equal(due(''), '')
  assert.equal(due('壊れた値'), '')
})

test('intakeToCardPatch: 状態は displayState の結果(受付の差戻し・依頼なし)', () => {
  assert.equal(intakeToCardPatch(intake({ intake_state: v('差戻し') }), [req('完了')]).status, '差戻し')
  assert.equal(intakeToCardPatch(intake(), []).status, '受付')
  assert.equal(intakeToCardPatch(intake({ intake_state: v('要確認') }), []).intakeState, '要確認')
  assert.equal(intakeToCardPatch(intake(), [req('取消')]).status, '取消')
})

test('intakeToCardPatch: 明細が無い・数量が数値で来ても落ちない', () => {
  const none = intakeToCardPatch(intake({ items: v([]) }), [])
  assert.equal(none.partNo, '')
  assert.equal(none.inspMethod, '')
  assert.equal(none.weldNo, '')
  assert.equal(none.lot, '')
  assert.equal(none.qty, '')
  const num = intakeToCardPatch(intake({ items: v([{ id: '1', value: { target_id: v('Z9-M0001'), qty: v(4) } }]) }), [])
  assert.equal(num.qty, '4')
})

// ---- boardUrl / clientKeyFor ----------------------------------------------
test('boardUrl: <公開 URL>/b/<部屋>?card=<図形>', () => {
  assert.equal(boardUrl('http://127.0.0.1:4100', 'room1', 's_abc'), 'http://127.0.0.1:4100/b/room1?card=s_abc')
  assert.equal(boardUrl('http://127.0.0.1:4100/', 'room1', 's_abc'), 'http://127.0.0.1:4100/b/room1?card=s_abc')
  assert.equal(boardUrl('http://127.0.0.1:4100', 'r 1', 's&x'), 'http://127.0.0.1:4100/b/r%201?card=s%26x')
})

test('clientKeyFor: board: + HMAC-SHA256(secret, roomId \\n shapeId) の 16 進先頭 40 桁', () => {
  const secret = Buffer.from('test-secret-not-real')
  const key = clientKeyFor(secret, 'room1', 's_abc')
  assert.equal(key.length, 46)
  assert.match(key, /^board:[0-9a-f]{40}$/)
  assert.equal(key, 'board:' + createHmac('sha256', secret).update('room1\ns_abc').digest('hex').slice(0, 40))
  assert.equal(key, clientKeyFor(secret, 'room1', 's_abc'))
})

test('clientKeyFor: 部屋・図形・秘密のどれが違っても別の鍵', () => {
  const secret = Buffer.from('test-secret-not-real')
  const base = clientKeyFor(secret, 'room1', 's_abc')
  assert.notEqual(base, clientKeyFor(secret, 'room2', 's_abc'))
  assert.notEqual(base, clientKeyFor(secret, 'room1', 's_abd'))
  assert.notEqual(base, clientKeyFor(Buffer.from('another-secret'), 'room1', 's_abc'))
  assert.ok(!base.includes('s_abc'), 'shapeId をそのまま出さない')
})

// ---- deskHref -------------------------------------------------------------
test('deskHref: 机の contract(pdfdesk://open?page_key=<符号化した頁キー>)の URL だけ返す(詳しい例は desk-link.test.ts)', () => {
  const url = 'pdfdesk://open?page_key=Z9-N10-1.pdf%23p001%2343878f9d85f31217'
  assert.equal(deskHref(url), url)
})

test('deskHref: http(s)・javascript・相対・ほかの形式・壊れた値は null', () => {
  for (const bad of [
    'https://x/y',
    'http://127.0.0.1:5000/desk?a=1',
    '  https://x/y  ',
    ' pdfdesk://open?page_key=Z9-N10-1.pdf%23p001%2343878f9d85f31217',
    'pdfdesk://open?page_key=x',
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'java\tscript:alert(1)',
    'desk/x',
    '/desk/x',
    '//x/y',
    'data:text/html,<script>alert(1)</script>',
    'file:///c:/x',
    'ftp://x/y',
    'https:x',
    'https:\\\\x\\y',
    'https://',
    '',
    '   '
  ]) {
    assert.equal(deskHref(bad), null, JSON.stringify(bad))
  }
})

// ---- 変更の送信(差分・明細の行) ---------------------------------------------
test('twoWayOf / changedFields: 前後の空白と不正な優先度は差にならず、備考の中身は削らない', () => {
  const a = twoWayOf(card({ project: ' 試験工事 ', priority: '通常', note: ' 余白あり ' }))
  const b = twoWayOf(card({ project: '試験工事', priority: 'ふつう' as never, note: ' 余白あり ' }))
  assert.deepEqual(changedFields(a, b), [])
  assert.deepEqual(changedFields(a, twoWayOf(card({ note: '余白あり', lot: 'L-1' }))), ['lot', 'note'])
})

test('intakeUpdateFor: 変えた欄だけ。明細は 0 行なら新しい行、1 行なら行の id と知らない列を残して重ね、2 行以上なら送らず印を立てる', () => {
  const c = card({ partNo: 'Z9-M0002', note: 'メモ', qty: '3' })
  assert.deepEqual(Object.keys(intakeUpdateFor(c, ['note'], []).record), ['note'])
  assert.deepEqual(intakeUpdateFor(c, ['dueDate', 'dept'], []).record['desired_at'], { value: '2026-11-20T00:00:00+09:00' })

  const none = intakeUpdateFor(c, ['partNo'], [])
  assert.equal(none.itemsBlocked, false)
  assert.deepEqual((none.record['items']!.value as Array<Record<string, unknown>>)[0]!['id'], undefined)

  const rows = itemRowsOf({ items: { value: [{ id: '55', value: { target_id: { type: 'SINGLE_LINE_TEXT', value: 'old' }, extra: { type: 'SINGLE_LINE_TEXT', value: 'X' } } }] } })
  const one = intakeUpdateFor(c, ['partNo'], rows)
  assert.deepEqual(one.record['items']!.value, [
    { id: '55', value: { target_id: { value: 'Z9-M0002' }, extra: { value: 'X' }, insp_method: { value: '外観' }, weld_no: { value: '' }, lot: { value: '' }, qty: { value: '3' } } }
  ])

  const two = intakeUpdateFor(c, ['partNo', 'note'], [...rows, { id: '56' }])
  assert.equal(two.itemsBlocked, true)
  assert.deepEqual(Object.keys(two.record), ['note'])
  // 明細の欄を変えていなければ、行が何行あっても関係ない
  assert.deepEqual(intakeUpdateFor(c, ['note'], [...rows, { id: '56' }]), { record: { note: { value: 'メモ' } }, itemsBlocked: false })
})

// ---- gembase の欄コード(検索・board_url) --------------------------------------
test('intakesByIdQuery / requestsByIntakeQuery: id は " と \\ を escape した文字列リテラルにして in (...) へ並べる', () => {
  assert.equal(intakesByIdQuery(['1', '22']), '$id in ("1","22")')
  assert.equal(requestsByIntakeQuery(['1', '22']), 'intake_id in ("1","22")')
  assert.equal(intakesByIdQuery(['a"b\\c']), '$id in ("a\\"b\\\\c")')
})

test('intakeIdOf / requestIntakeIdOf / boardUrlUpdate', () => {
  assert.equal(intakeIdOf({ $id: { value: '7' } }), '7')
  assert.equal(intakeIdOf({}), '')
  assert.equal(requestIntakeIdOf({ intake_id: { value: 12 } }), '12')
  assert.equal(requestIntakeIdOf({}), '')
  assert.deepEqual(boardUrlUpdate(''), { board_url: { value: '' } })
  assert.deepEqual(boardUrlUpdate('http://127.0.0.1:1/b/x?card=y'), { board_url: { value: 'http://127.0.0.1:1/b/x?card=y' } })
})

test('intakeToCardPatch: 仕分けた日時(sorted_at)を sortedAt に写す(前後の空白は落とす)。仕分け前は空', () => {
  assert.equal(intakeToCardPatch(intake({ sorted_at: v(' 2026-11-16T09:00:00+09:00 ') }), []).sortedAt, '2026-11-16T09:00:00+09:00')
  assert.equal(intakeToCardPatch(intake({ sorted_at: v('') }), []).sortedAt, '')
  assert.equal(intakeToCardPatch(intake(), []).sortedAt, '')
})

test('TWO_WAY_FIELDS は shared の TWO_WAY_CARD_FIELDS と同じ並び(画面の読むだけの判定と、送る欄の判定が食い違わない)', () => {
  assert.equal(TWO_WAY_FIELDS, TWO_WAY_CARD_FIELDS)
})
