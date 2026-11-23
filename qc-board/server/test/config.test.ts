/**
 * server/src/config.ts の、環境変数から決める値(QC_HOST・QC_PUBLIC_URL)。
 * 待ち受け先は既定で 127.0.0.1(同じ端末の中だけ)。公開 URL の既定は http://127.0.0.1:<PORT>。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_HOST, checkNumericEnv, resolveHost, resolvePublicUrl } from '../src/config'

test('QC_HOST: 無い・空なら 127.0.0.1(端末の外には開けない)', () => {
  assert.equal(DEFAULT_HOST, '127.0.0.1')
  assert.equal(resolveHost({}), '127.0.0.1')
  assert.equal(resolveHost({ QC_HOST: '' }), '127.0.0.1')
  assert.equal(resolveHost({ QC_HOST: '   ' }), '127.0.0.1')
})

test('QC_HOST: 書いてあればその待ち受け先(前後の空白は落とす)。IP・ホスト名・IPv6 を読める', () => {
  assert.equal(resolveHost({ QC_HOST: '0.0.0.0' }), '0.0.0.0')
  assert.equal(resolveHost({ QC_HOST: ' 127.0.0.2 ' }), '127.0.0.2')
  assert.equal(resolveHost({ QC_HOST: 'localhost' }), 'localhost')
  assert.equal(resolveHost({ QC_HOST: '::1' }), '::1')
  assert.equal(resolveHost({ QC_HOST: 'board-pc.example' }), 'board-pc.example')
})

test('QC_HOST: 待ち受け先として読めない値は投げる(黙って全部の口で待ち受けにしない)。値は文に入れず、変数名を出す', () => {
  for (const bad of ['not a host', 'http://127.0.0.1', '127.0.0.1:3000', '/x', 'a;b', '127.0.0.1\n0.0.0.0']) {
    assert.throws(
      () => resolveHost({ QC_HOST: bad }),
      (e: unknown) => e instanceof Error && e.message.includes('QC_HOST') && !e.message.includes(bad.trim()),
      JSON.stringify(bad)
    )
  }
})

test('QC_PUBLIC_URL が無ければ http://127.0.0.1:<PORT>(QC_HOST を変えても公開 URL の既定は変わらない)', () => {
  assert.equal(resolvePublicUrl({}, {}, 6003), 'http://127.0.0.1:6003')
  assert.equal(resolvePublicUrl({ QC_HOST: '0.0.0.0' }, {}, 6003), 'http://127.0.0.1:6003')
  assert.equal(resolvePublicUrl({ QC_PUBLIC_URL: ' ' }, {}, 6003), 'http://127.0.0.1:6003')
})

test('数の環境変数: 無い・空・正しい値は通す。QC_BACKUP_KEEP は 1 以上の整数、INTERVAL・DAYS は 0 以上の有限の数(③-A127)', () => {
  assert.equal(checkNumericEnv({}), null)
  assert.equal(checkNumericEnv({ QC_BACKUP_KEEP: '', QC_BACKUP_INTERVAL_HOURS: ' ', QC_AUTO_ARCHIVE_DAYS: '' }), null, '空は既定値(0 にしない)')
  assert.equal(checkNumericEnv({ QC_BACKUP_KEEP: '1', QC_BACKUP_INTERVAL_HOURS: '0', QC_AUTO_ARCHIVE_DAYS: '0.5' }), null)
  assert.equal(checkNumericEnv({ QC_BACKUP_KEEP: '30', QC_BACKUP_INTERVAL_HOURS: '12', QC_AUTO_ARCHIVE_DAYS: '14' }), null)
  for (const [name, bad] of [
    ['QC_BACKUP_KEEP', '0'],
    ['QC_BACKUP_KEEP', '-1'],
    ['QC_BACKUP_KEEP', '2.5'],
    ['QC_BACKUP_KEEP', 'abc'],
    ['QC_BACKUP_KEEP', 'Infinity'],
    ['QC_BACKUP_INTERVAL_HOURS', 'abc'],
    ['QC_BACKUP_INTERVAL_HOURS', '-1'],
    ['QC_BACKUP_INTERVAL_HOURS', 'Infinity'],
    ['QC_AUTO_ARCHIVE_DAYS', '14d'],
    ['QC_AUTO_ARCHIVE_DAYS', '-1']
  ] as const) {
    const msg = checkNumericEnv({ [name]: bad })
    assert.ok(msg !== null && msg.includes(name) && !msg.includes(bad), `${name}=${bad}: ${msg}`)
  }
})

test('依頼者の上限・孤児の掃除の環境変数: 無い・空は既定値で通す。回数は 1 以上の整数、容量は 0 より大きい数、掃除は 1 以上(③-A51)', () => {
  assert.equal(checkNumericEnv({ QC_REQUESTER_UPLOADS_PER_HOUR: '5', QC_REQUESTER_UPLOAD_MB_PER_HOUR: '0.5', QC_REQUESTER_REQUESTS_PER_HOUR: '1', QC_UPLOAD_ORPHAN_HOURS: '1.5' }), null)
  assert.equal(checkNumericEnv({ QC_REQUESTER_UPLOADS_PER_HOUR: '', QC_UPLOAD_ORPHAN_HOURS: ' ' }), null)
  for (const [name, bad] of [
    ['QC_REQUESTER_UPLOADS_PER_HOUR', '0'],
    ['QC_REQUESTER_UPLOADS_PER_HOUR', '1.5'],
    ['QC_REQUESTER_UPLOADS_PER_HOUR', 'lots'],
    ['QC_REQUESTER_UPLOAD_MB_PER_HOUR', '0'],
    ['QC_REQUESTER_UPLOAD_MB_PER_HOUR', '-5'],
    ['QC_REQUESTER_UPLOAD_MB_PER_HOUR', 'Infinity'],
    ['QC_REQUESTER_REQUESTS_PER_HOUR', '0'],
    ['QC_REQUESTER_REQUESTS_PER_HOUR', 'x'],
    ['QC_UPLOAD_ORPHAN_HOURS', '0'],
    ['QC_UPLOAD_ORPHAN_HOURS', 'day']
  ] as const) {
    const msg = checkNumericEnv({ [name]: bad })
    assert.ok(msg !== null && msg.includes(name), `${name}=${bad}: ${msg}`)
  }
})
