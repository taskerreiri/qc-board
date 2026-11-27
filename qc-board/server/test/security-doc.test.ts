/**
 * docs/security.md(社内審査に出す文書)が指す物が、在ること(③-A130)。
 * - 表の「根拠」の欄の `ファイル` / `ファイル:名前` / `名前`(同じ欄の直前のファイルの中の名前)
 * - 本文の `…/ファイル.ts` などの道と、`ファイル:名前`
 * 名前を変えた・ファイルを移したら、文書も直す。文書の中身が正しいかまでは見ない(それは各機能の試験)。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
/** 道の書き方の起点(文書は `server/src/auth.ts` とも `auth.ts` とも書く) */
const BASES = ['', 'server/src']
/** ファイルの道らしい物(`*` は 1 つのフォルダの中の全部) */
const PATH = /^[\w./*-]+\.(?:ts|tsx|mjs|ps1|md|yml)$/

/** 道が指すファイル(在る物だけ)。起点は順に試し、最初に在った起点の物 */
function filesOf(path: string): string[] {
  for (const base of BASES) {
    const full = join(ROOT, base, path)
    if (!path.includes('*')) {
      if (existsSync(full)) return [full]
      continue
    }
    const dir = join(full, '..')
    const tail = path.slice(path.lastIndexOf('*') + 1)
    if (!existsSync(dir)) continue
    const hits = readdirSync(dir).filter((f) => f.endsWith(tail))
    if (hits.length > 0) return hits.map((f) => join(dir, f))
  }
  return []
}

/** そのファイルで name を定義している行があるか(関数・定数・型・クラス・メソッド)。呼んでいるだけの行は数えない */
function defines(file: string, name: string): boolean {
  if (!/^[A-Za-z_]\w*$/.test(name)) return false
  const source = readFileSync(file, 'utf8')
  const declared = new RegExp(`\\b(?:function|const|let|class|interface|type)\\s+${name}\\b`)
  const method = new RegExp(`^\\s*(?:(?:private|public|protected|static|readonly|async|get|set)\\s+)*${name}\\s*(?:<[^>]*>)?\\(.*\\{\\s*$`, 'm')
  return declared.test(source) || method.test(source)
}

const codes = (text: string): string[] => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]!)

/** 1 つの欄(根拠)の参照を順に確かめ、無い物を返す */
function missingInEvidence(cell: string): string[] {
  const missing: string[] = []
  let current: string[] = []
  const tokens = codes(cell)
  if (tokens.length === 0) return [`参照が無い: ${cell.trim()}`]
  for (const token of tokens) {
    const [head, symbol] = token.split(':') as [string, string?]
    if (PATH.test(head)) {
      current = filesOf(head)
      if (current.length === 0) missing.push(`ファイルが無い: ${token}`)
      else if (symbol !== undefined && !current.some((f) => defines(f, symbol))) missing.push(`名前が無い: ${token}`)
    } else if (!current.some((f) => defines(f, token))) {
      missing.push(`名前が無い: ${token}(直前のファイルの中)`)
    }
  }
  return missing
}

/** 見出しに「根拠」の欄がある表の、その欄の中身。見出しより多い欄を持つ行は、欄がずれて表示されないので誤りとして返す */
function evidenceCells(doc: string): { cells: string[]; malformed: string[] } {
  const cells: string[] = []
  const malformed: string[] = []
  let column = -1
  let width = 0
  for (const line of doc.split(/\r?\n/)) {
    if (!line.startsWith('|')) {
      width = 0
      continue
    }
    // コードの中の | は区切りではない
    const row = line.replace(/`[^`]*`/g, (c) => c.replaceAll('|', '\u0000')).split('|').slice(1, -1).map((c) => c.replaceAll('\u0000', '|'))
    if (width === 0) {
      width = row.length
      column = row.findIndex((c) => c.trim() === '根拠')
      continue
    }
    if (row.every((c) => /^[\s:-]*$/.test(c))) continue
    if (row.length !== width) malformed.push(line.slice(0, 60))
    else if (column >= 0) cells.push(row[column]!)
  }
  return { cells, malformed }
}

test('③-A130: security.md の表の行は、見出しと欄の数が同じ(多い欄は画面に出ない)', () => {
  assert.deepEqual(evidenceCells(readFileSync(join(ROOT, 'docs/security.md'), 'utf8')).malformed, [])
})

test('③-A130: security.md の「根拠」の欄のファイルと名前が在る', () => {
  const { cells } = evidenceCells(readFileSync(join(ROOT, 'docs/security.md'), 'utf8'))
  assert.ok(cells.length >= 20, `根拠の欄を読めていない(${cells.length} 件)`)
  assert.deepEqual(cells.flatMap(missingInEvidence), [])
})

test('③-A130: security.md の本文が指すファイルの道と「ファイル:名前」が在る', () => {
  const refs = codes(readFileSync(join(ROOT, 'docs/security.md'), 'utf8').replace(/```[\s\S]*?```/g, '')).filter((t) => PATH.test(t.split(':')[0]!))
  assert.ok(refs.length >= 30, `参照を読めていない(${refs.length} 件)`)
  assert.deepEqual(
    refs.filter((ref) => {
      const [path, symbol] = ref.split(':') as [string, string?]
      const files = filesOf(path)
      return files.length === 0 || (symbol !== undefined && !files.some((f) => defines(f, symbol)))
    }),
    []
  )
})

test('③-A130: 参照の確かめは、無いファイル・無い名前・呼んでいるだけの名前を見つける', () => {
  assert.deepEqual(missingInEvidence('`auth.ts:makeVerifier` / `verifyAccess`'), [])
  assert.deepEqual(missingInEvidence('`routes/*.ts` / `routes/body.ts`'), [])
  assert.equal(missingInEvidence('`no-such.ts`').length, 1)
  assert.equal(missingInEvidence('`auth.ts:noSuchName`').length, 1)
  assert.equal(missingInEvidence('`auth.ts:Auth` / `noSuchName`').length, 1)
  assert.equal(missingInEvidence('`routes/auth.ts:setHeader`').length, 1, '呼んでいるだけの名前')
  assert.equal(missingInEvidence('実装').length, 1)
})
