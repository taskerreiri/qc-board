/**
 * 起動を待つ道具(boot-helper.ts)の試験。時間切れは固まりを止めるための物で、速さの確かめではない(③-A183)。
 */
import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as boot from './boot-helper'

/** まだ動いている子プロセスの代わり */
const running = { exitCode: null } as unknown as ChildProcess

test('起動の待ちの上限は 300 秒の 1 つの定数。60 秒を超えて出た起動の表示も待てて、300 秒で投げる(③-A183 R6-119)', async () => {
  let now = 0
  const clock = mock.method(Date, 'now', () => now)
  try {
    const logs: string[] = []
    const slow = boot.waitFor(running, logs, 'ready')
    now = 299_999
    logs.push('ready')
    await slow

    now = 0
    const stuck = boot.waitFor(running, [], 'ready')
    now = 300_000
    await assert.rejects(stuck, /起動の表示が出なかった/)
    assert.equal(boot.SERVER_START_GUARD_MS, 300_000)
  } finally {
    clock.mock.restore()
  }
})

test('サーバーを起動して待つ試験の spawnSync の時間切れは、どれも同じ定数(③-A183 R6-119)', () => {
  for (const file of ['startup.test.ts', 'routes-access.test.ts']) {
    const source = readFileSync(join(import.meta.dirname, file), 'utf8')
    const timeouts = [...source.matchAll(/\btimeout:\s*([\w.]+)/g)].map((m) => m[1])
    assert.ok(timeouts.length > 0, `${file} に spawnSync の時間切れが無い`)
    assert.deepEqual(timeouts.filter((v) => v !== 'SERVER_START_GUARD_MS'), [], file)
  }
})
