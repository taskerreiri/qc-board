/**
 * 参考構成の CloudFormation(deploy/cloudformation.yml)の UserData の順序(③-A158)。
 * compose は ../config/gembase.json をファイルとして bind mount する。元のファイルが無い状態で up すると、Docker が同名の「ディレクトリ」を作り、
 * 設定を読めずに落ち続ける。トークンも空のうちは起動しても意味が無いので、up は設定を入れたあと(GembaseSetup の手順)に置く。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const cfn = readFileSync(resolve(import.meta.dirname, '..', '..', 'deploy', 'cloudformation.yml'), 'utf8').replace(/\r\n/g, '\n')
// 初期設定の部分(あとで手で流す更新用スクリプト qc-board-update は含めない。そちらは値を入れたあとの起動)
const userData = cfn.slice(cfn.indexOf('UserData:'), cfn.indexOf('# 更新用の小さなスクリプト'))

test('CloudFormation UserData: compose を up する前に config/gembase.json をファイルとして作り、up は GembaseSetup の手順まで待つ', () => {
  const placeholder = userData.indexOf('config/gembase.example.json')
  assert.ok(placeholder >= 0, 'gembase.json のひな型を作っていない')
  assert.match(userData.slice(placeholder - 80, placeholder + 120), /cp /)
  // UserData は up -d を流さない(流すなら、ひな型の作成より後でなければならないが、トークンが空のまま起動しても落ち続けるだけなので流さない)
  assert.equal(/docker compose[^\n]* up /.test(userData), false, 'UserData で compose up している')
  const setup = cfn.slice(cfn.indexOf('  GembaseSetup:'))
  assert.match(setup, /docker compose[^\n]* up -d/)
  assert.match(setup, /config\/gembase\.json/)
})
