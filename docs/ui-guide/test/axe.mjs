// axe-core（アクセシビリティ自動検査・devDependency）をページに注入して違反を記録する共通部品。verify.mjs から使う。
//   import { runAxe } from './axe.mjs';   …   const r = await runAxe(page, '10-accessibility');
// - 既定は記録モード: 件数と内訳（impact 別・rule 別・要素のセレクタ）を docs/ui-guide/test/axe-out/<label>.json に書くだけ（.gitignore 済み）。
//   置き場は AXE_OUT_DIR で変えられる。
// - AXE_STRICT=1 で serious 以上の違反があれば { failed: true } を返す（呼び出し側が ok(…, false) にする）。AXE_STRICT=critical／moderate で閾値を変えられる。
// - 画面の文字は書き出さない（html の断片は入れない。要素のセレクタと failureSummary だけ）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// axe を注入する。まず <script> として足し（addScriptTag）、ページの CSP（script-src 'self' 等）に止められたら、
// 同じソースを page.evaluate で流す（CDP の Runtime.evaluate は CSP の対象外。qc-board で実測・2026-11-03）
async function inject(page, file) {
  try {
    await page.addScriptTag({ path: file });
  } catch (err) {
    if (!/Content Security Policy/i.test(String(err && err.message))) throw err;
    await page.evaluate(fs.readFileSync(file, 'utf8'));
  }
}

const LEVEL = { minor: 1, moderate: 2, serious: 3, critical: 4 };
const NAMES = ['', 'minor', 'moderate', 'serious', 'critical'];
export const strictLevel = (v = process.env.AXE_STRICT) => (!v || v === '0' || v === 'false') ? 0 : (v === '1' || v === 'true') ? LEVEL.serious : (LEVEL[String(v).toLowerCase()] || LEVEL.serious);
const defaultOut = () => process.env.AXE_OUT_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), 'axe-out');

export async function runAxe(page, label, opts = {}) {
  const has = await page.evaluate(() => typeof window.axe?.run === 'function').catch(() => false);
  if (!has) await inject(page, require.resolve(process.env.AXE_CORE_MODULE || 'axe-core'));
  const runOptions = { resultTypes: ['violations'], ...(opts.runOptions || {}) };
  const t0 = Date.now();
  const raw = await page.evaluate((ro) => window.axe.run(document, ro).then((r) => ({
    engine: r.testEngine?.version, url: location.pathname.split('/').pop() + location.hash,
    violations: r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, tags: v.tags, nodes: v.nodes.map((n) => ({ target: n.target, failureSummary: n.failureSummary })) })),
  })), runOptions);
  const byImpact = { critical: 0, serious: 0, moderate: 0, minor: 0 }; const byRule = {};
  for (const v of raw.violations) { byImpact[v.impact in byImpact ? v.impact : 'minor'] += v.nodes.length; byRule[v.id] = (byRule[v.id] || 0) + v.nodes.length; }
  const summary = { rules: raw.violations.length, nodes: Object.values(byImpact).reduce((a, b) => a + b, 0), byImpact, byRule };
  const level = opts.strict === undefined ? strictLevel() : strictLevel(opts.strict);
  const dir = opts.outDir || defaultOut(); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, String(label).replace(/[^\w.-]+/g, '_') + '.json');
  fs.writeFileSync(file, JSON.stringify({ label, at: new Date().toISOString(), url: raw.url, engine: raw.engine || null, ms: Date.now() - t0, strictLevel: level, summary, violations: raw.violations }, null, 1));
  const over = raw.violations.filter((v) => (LEVEL[v.impact] || 0) >= level);
  const failed = level > 0 && over.length > 0;
  const detail = failed ? `${NAMES[level]} 以上: ` + over.map((v) => `${v.id}(${v.impact})×${v.nodes.length}`).join(', ') : `違反 ${summary.nodes} 件（critical ${byImpact.critical} / serious ${byImpact.serious} / moderate ${byImpact.moderate} / minor ${byImpact.minor}）`;
  return { violations: raw.violations, summary, file, strictLevel: level, failed, detail };
}
