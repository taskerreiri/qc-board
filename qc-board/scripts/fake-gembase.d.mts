/** scripts/fake-gembase.mjs の型。server/test/fake-gembase.test.ts が読む(typecheck を通すため) */
export interface FakeTokenDef {
  /** 記録(calls の who・created_by)に出す名前 */
  label: string
  /** 使えるアプリ。省略は両方 */
  apps?: Array<'intake' | 'request'>
  /** 書込を許すか。省略は true */
  write?: boolean
}

export interface FakeRecord {
  app: 'intake' | 'request'
  id: string
  revision: string
  clientKey: string | null
  createdBy: string
  /** 受付だけ。YYYYMMDD-NNN */
  receiptNo: string
  /** 欄コード → { value } */
  fields: Record<string, { value: unknown }>
}

export interface FakeCall {
  method: string
  path: string
  app: string
  /** `bearer:<username>` か `token:<label>`。認証前に断ったときは空 */
  who: string
  /** 応答の状態。通信を切ったときは 0 */
  status: number
  id?: string
  /** create: 既にあった受付を返した */
  existing?: boolean
  /** update: 書いた欄コード・送られた版(無ければ null) */
  codes?: string[]
  sentRevision?: string | null
  /** list: 検索の文字列・返した件数 */
  query?: string
  returned?: number
  /** 書込のあと応答を返さず通信を切った */
  dropped?: boolean
}

export interface FakeGembase {
  url: string
  records: FakeRecord[]
  calls: FakeCall[]
  setDown(v: boolean): void
  readonly isDown: boolean
  find(app: 'intake' | 'request', id: string | number): FakeRecord | null
  valueOf(rec: FakeRecord | null, code: string): unknown
  intakes(): FakeRecord[]
  requests(): FakeRecord[]
  addRequest(intakeId: string, status: string): FakeRecord
  setRequestStatus(requestId: string, status: string): void
  changeIntake(id: string, fields: Record<string, unknown>): void
  removeIntake(id: string): void
  lockNextPut(id: string, app?: 'intake' | 'request'): void
  loseNextResponse(method?: 'POST' | 'PUT'): void
  close(): Promise<void>
}

export function startFakeGembase(options?: { down?: boolean; tokens?: Record<string, FakeTokenDef> | null; now?: () => number }): Promise<FakeGembase>
