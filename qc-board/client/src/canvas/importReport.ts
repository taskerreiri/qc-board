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

export interface ImportReport {
  /** ボードに置けた枚数 */
  placed: number
  /** 画像でも PDF でもないので、取り込まなかったファイルの名前 */
  skipped: string[]
  failures: ImportFailure[]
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
  if (r.skipped.length > 0) lines.push(`画像・PDF 以外は取り込めません: ${listed(r.skipped)}`)
  return lines
}

/** ログインが切れていて(401)、入り直せば直るか */
export function needsLogin(r: ImportReport): boolean {
  return r.failures.some((f) => f.status === 401)
}
