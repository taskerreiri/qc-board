// E2E テスト(scripts/e2e-sync.mjs)から機能一覧 docs/functional-coverage.md を生成する。
// 使い方: npm run docs:coverage
//
// なぜ生成にするか: 機能表を手で書くと、コードが変わったときに必ずずれる。
// 「テストが通っている＝その機能が動く」という関係を保つため、唯一の出どころをテストにする。
import { readFileSync, writeFileSync } from 'node:fs'

const SRC = 'scripts/e2e-sync.mjs'
const OUT = 'docs/functional-coverage.md'

const lines = readFileSync(SRC, 'utf8').split('\n')
const items = []
let section = 'その他'

for (const [i, line] of lines.entries()) {
  // ok('ラベル', 条件) を拾う。テンプレートリテラル・シングル・ダブルのいずれも。ok( で行が終わるときは、ラベルは次の行
  const target = /\bok\(\s*$/.test(line) ? `ok(${lines[i + 1] ?? ''}` : line
  // 閉じるのは、開きと同じ引用符だけ(ラベルの中の別の引用符で切らない)
  const hit = /\bok\(\s*([`'"])((?:\\.|(?!\1).)+)\1/.exec(target)
  if (hit) {
    items.push({ section, label: hit[2] })
    continue
  }
  // 直前のコメント行を見出しとして使う。実行時の注意書きは見出しにしない
  const comment = /^\s*\/\/\s*-*\s*(.+?)\s*-*\s*$/.exec(line)
  if (comment) {
    const text = comment[1]
    const isNote = text.length > 58 || /^[a-z]/.test(text) || text.includes('http')
    if (!isNote) section = text
  }
}

// 見出しごとにまとめる(出現順を保つ)
const groups = new Map()
for (const it of items) {
  if (!groups.has(it.section)) groups.set(it.section, [])
  groups.get(it.section).push(it.label)
}

const today = new Date().toISOString().slice(0, 10)
const out = []
out.push('# QC Board 機能一覧（自動生成）')
out.push('')
out.push(`生成日: ${today} / 対象: \`${SRC}\``)
out.push('')
out.push('この表は E2E テストから機械的に生成している。**1 行 = 実際に毎回検証されている 1 つの振る舞い**であり、')
out.push('「実装したつもり」の機能は載らない。更新は `npm run docs:coverage`。')
out.push('')
out.push('検証方法: ブラウザ 2 つ(A / B)を同時に起動し、A の操作が B に反映されることを確認する。')
out.push('つまり**多人数同時編集を含めて**検証している。CI でも毎回実行される。')
out.push('ログインと gembase は作り物(scripts/fake-cognito.mjs・scripts/fake-gembase.mjs)に対して動かすので、本物の Cognito・gembase には触れない。')
out.push('')
out.push(`**合計 ${items.length} 項目 / ${groups.size} 分類**`)
out.push('')

let n = 0
for (const [sec, labels] of groups) {
  out.push(`## ${sec}`)
  out.push('')
  out.push('| # | 検証している振る舞い |')
  out.push('|---:|---|')
  for (const l of labels) out.push(`| ${++n} | ${l.replace(/\|/g, '\\|')} |`)
  out.push('')
}

writeFileSync(OUT, out.join('\n'))
console.log(`${OUT} を生成しました (${items.length} 項目 / ${groups.size} 分類)`)
