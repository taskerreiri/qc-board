// axe-core(アクセシビリティ自動検査・devDependency)をボード画面に注入して違反を記録する。e2e-sync.mjs から 1 回呼ぶ。
// - 既定は記録モード: 件数と内訳(impact 別・rule 別・要素のセレクタ)を SHOT_DIR(無ければ outDir)の axe-<label>.json に書くだけで、E2E は落とさない。
// - AXE_STRICT=1 で serious 以上の違反があれば failed: true を返す(e2e-sync.mjs の ok() が落とす)。AXE_STRICT=critical / moderate で閾値を変えられる。
// - 画面の文字は書き出さない(html の断片は入れない。要素のセレクタと failureSummary だけ)。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

// axe を注入する。まず <script> として足し（addScriptTag）、ページの CSP（script-src 'self' 等）に止められたら、
// 同じソースを page.evaluate で流す（CDP の Runtime.evaluate は CSP の対象外。qc-board で実測・2026-11-03）
async function inject(page, file) {
  try {
    await page.addScriptTag({ path: file })
  } catch (err) {
    if (!/Content Security Policy/i.test(String(err && err.message))) throw err
    await page.evaluate(readFileSync(file, 'utf8'))
  }
}

const LEVEL = { minor: 1, moderate: 2, serious: 3, critical: 4 }
const NAMES = ['', 'minor', 'moderate', 'serious', 'critical']
export const strictLevel = (v = process.env.AXE_STRICT) => (!v || v === '0' || v === 'false') ? 0 : (v === '1' || v === 'true') ? LEVEL.serious : (LEVEL[String(v).toLowerCase()] || LEVEL.serious)

export async function runAxe(page, label, outDir, opts = {}) {
  const has = await page.evaluate(() => typeof window.axe?.run === 'function').catch(() => false)
  if (!has) await inject(page, require.resolve('axe-core'))
  const t0 = Date.now()
  const raw = await page.evaluate((ro) => window.axe.run(document, ro).then((r) => ({
    engine: r.testEngine?.version,
    violations: r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, tags: v.tags, nodes: v.nodes.map((n) => ({ target: n.target, failureSummary: n.failureSummary })) }))
  })), { resultTypes: ['violations'], ...(opts.runOptions || {}) })
  const byImpact = { critical: 0, serious: 0, moderate: 0, minor: 0 }
  const byRule = {}
  for (const v of raw.violations) { byImpact[v.impact in byImpact ? v.impact : 'minor'] += v.nodes.length; byRule[v.id] = (byRule[v.id] || 0) + v.nodes.length }
  const summary = { rules: raw.violations.length, nodes: Object.values(byImpact).reduce((a, b) => a + b, 0), byImpact, byRule }
  const level = opts.strict === undefined ? strictLevel() : strictLevel(opts.strict)
  mkdirSync(outDir, { recursive: true })
  const file = join(outDir, `axe-${String(label).replace(/[^\w.-]+/g, '_')}.json`)
  writeFileSync(file, JSON.stringify({ label, at: new Date().toISOString(), engine: raw.engine || null, ms: Date.now() - t0, strictLevel: level, summary, violations: raw.violations }, null, 1))
  const over = raw.violations.filter((v) => (LEVEL[v.impact] || 0) >= level)
  const failed = level > 0 && over.length > 0
  const detail = failed ? `${NAMES[level]} 以上: ` + over.map((v) => `${v.id}(${v.impact})×${v.nodes.length}`).join(', ') : `違反 ${summary.nodes} 件(critical ${byImpact.critical} / serious ${byImpact.serious} / moderate ${byImpact.moderate} / minor ${byImpact.minor})`
  return { violations: raw.violations, summary, file, strictLevel: level, failed, detail }
}
