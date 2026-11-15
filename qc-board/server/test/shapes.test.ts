import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CLOSED_STATUSES, defaultsFor, normalizeShape, type RequestCardShape } from '../../shared/shapes'
import { DESK_URL_SCHEMES, DISPLAY_STATES, INSP_METHODS, INTAKE_STATES, LEGACY_STATUS, SYNC_STATES } from '../../shared/vocab'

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
  assert.deepEqual([...DESK_URL_SCHEMES], ['http:', 'https:'])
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
