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

// ---- ③-A159: アクセスを許す IP に既定を置かない(全開放は、明示して入れたときだけ) ----
const deployText = (name: string): string => readFileSync(resolve(import.meta.dirname, '..', '..', 'deploy', name), 'utf8').replace(/\r\n/g, '\n')

test('③-A159 CloudFormation: AllowIps は必須(既定が無く、空・空白だけは入れられない)', () => {
  const start = cfn.indexOf('\n  AllowIps:\n')
  assert.ok(start >= 0)
  const block = cfn.slice(start + 1, cfn.indexOf('\n  AdminCidr:', start))
  assert.equal(/^\s+Default:/m.test(block), false, 'AllowIps に既定がある')
  assert.match(block, /^\s+MinLength: 1$/m)
  const pattern = /^\s+AllowedPattern: '(.*)'$/m.exec(block)?.[1]
  assert.ok(pattern, '空白だけの値を断る型が無い')
  // CloudFormation の AllowedPattern は値の全体に合う必要がある
  const allowed = new RegExp(`^(?:${pattern})$`)
  for (const bad of ['', ' ', '   ']) assert.equal(allowed.test(bad), false, JSON.stringify(bad))
  for (const good of ['203.0.113.10/32', '203.0.113.10/32 198.51.100.0/24', '0.0.0.0/0 ::/0']) assert.equal(allowed.test(good), true, good)
  assert.match(userData, /QC_ALLOW_IPS=\$\{AllowIps\}/)
})

test('③-A159 compose と .env.example: QC_ALLOW_IPS は必須で、全開放を既定にしない', () => {
  const compose = deployText('docker-compose.yml')
  const line = /^\s+QC_ALLOW_IPS: (.*)$/m.exec(compose)?.[1] ?? ''
  assert.match(line, /^"\$\{QC_ALLOW_IPS:\?[^}"]+\}"$/, '未設定・空で compose が止まる書き方(:?)になっていない')
  assert.equal(compose.includes('${QC_ALLOW_IPS:-'), false)
  const example = deployText('.env.example')
  assert.match(example, /^# [^\n]*必須[^\n]*\nQC_ALLOW_IPS=$/m)
})
