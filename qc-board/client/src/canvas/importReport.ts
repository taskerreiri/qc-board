/**
 * 画像・PDF の取り込み結果の知らせ(③-A64)。DOM に触れない純関数で、server/test から試験する。
 * ドロップ・貼り付けの取り込みは黙って失敗していたので、取り込めなかったファイルと理由を、画面の上に出す。
 */
export interface ImportFailure {
  name: string
  /** 画面に出す理由(サーバーの文、または通信・変換の失敗の文) */
  reason: string
  /** サーバーが返した HTTP の状態(通信の失敗・変換の失敗は無し) */
  status?: number
}

/** PDF から画像にするページ数の上限(1 つの PDF あたり)。超えた分は取り込まない */
export const MAX_PDF_PAGES = 10

/** ページ数 total の PDF のうち、画像にするページ数と、切り捨てがあるか */
export function pagesToImport(total: number, max = MAX_PDF_PAGES): { count: number; total: number; truncated: boolean } {
  return { count: Math.min(total, max), total, truncated: total > max }
}

/** 上限で切り捨てた PDF */
export interface TruncatedPdf {
  name: string
  imported: number
  total: number
}

export interface ImportReport {
  /** ボードに置けた枚数 */
  placed: number
  /** 画像でも PDF でもないので、取り込まなかったファイルの名前 */
  skipped: string[]
  failures: ImportFailure[]
  /** ページ数の上限で、先頭だけ取り込んだ PDF */
  truncated?: TruncatedPdf[]
}

export const emptyReport = (): ImportReport => ({ placed: 0, skipped: [], failures: [] })

/** 一度に並べるファイル名の数(あとは「ほか N 件」) */
const LISTED = 5

function listed(names: string[]): string {
  const head = names.slice(0, LISTED).map((n) => `「${n}」`).join('、')
  return names.length > LISTED ? `${head} ほか ${names.length - LISTED} 件` : head
}

/** 知らせの行。何も言うことが無ければ空 */
export function importNoteLines(r: ImportReport): string[] {
  const lines: string[] = []
  if (r.failures.length > 0) {
    lines.push(`${r.failures.length} 件のファイルを取り込めませんでした${r.placed > 0 ? `(${r.placed} 件は取り込めました)` : ''}`)
    for (const f of r.failures.slice(0, LISTED)) lines.push(`「${f.name}」: ${f.reason}`)
    if (r.failures.length > LISTED) lines.push(`ほか ${r.failures.length - LISTED} 件`)
  }
  for (const t of r.truncated ?? []) lines.push(`「${t.name}」は全 ${t.total} ページのうち先頭 ${t.imported} ページだけ取り込みました`)
  if (r.skipped.length > 0) lines.push(`画像・PDF 以外は取り込めません: ${listed(r.skipped)}`)
  return lines
}

/** ログインが切れていて(401)、入り直せば直るか */
export function needsLogin(r: ImportReport): boolean {
  return r.failures.some((f) => f.status === 401)
}
