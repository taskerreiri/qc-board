import type { JSX } from 'react'

/**
 * T のうち値が**ちょうど** string の欄だけを取り出す。
 *
 * `T[K] extends string` ではなく `string extends T[K]` を条件にしているのは、
 * 前者だと `status: RequestStatus`('受付'|'検査中'|…)や `type: 'inspection-slip'` まで通ってしまい、
 * 自由入力欄として状態遷移(canTransition)や図形の種別を上書きできてしまうため。
 * この向きなら literal union は弾かれ、素の string 欄だけが残る。
 */
export type StringKeys<T> = { [K in keyof T]: string extends T[K] ? (T[K] extends string ? K : never) : never }[keyof T]

export interface FieldOptions {
  placeholder?: string
  /** 'text'(既定) / 'date' / 'time' */
  type?: 'text' | 'date' | 'time'
  /** 指定すると textarea になる */
  rows?: number
}

/**
 * サイドバーの入力欄を作る。`.field > span + input` という DOM は
 * styles.css(`.editor .field`)と E2E の `[data-field=...]` の両方が前提にしているので変えない。
 *
 * 依頼カード・連絡票・明細行で同じ形の欄を 3 回書くとズレるため、ここに 1 つだけ置く。
 * キーは StringKeys で絞ってあるので、`d_CR`(number)のような欄を渡すと型エラーになる。
 */
export function makeField<T>(p: T, readonly: boolean, update: (patch: Partial<T>) => void) {
  return function field(label: string, key: StringKeys<T>, opts: FieldOptions = {}): JSX.Element {
    const value = String(p[key] ?? '')
    const onChange = (v: string) => update({ [key]: v } as unknown as Partial<T>)
    return (
      <label className="field">
        <span>{label}</span>
        {opts.rows ? (
          <textarea
            rows={opts.rows}
            value={value}
            placeholder={opts.placeholder}
            disabled={readonly}
            onChange={(e) => onChange(e.target.value)}
            data-field={String(key)}
          />
        ) : (
          <input
            type={opts.type ?? 'text'}
            value={value}
            placeholder={opts.placeholder}
            disabled={readonly}
            onChange={(e) => onChange(e.target.value)}
            data-field={String(key)}
          />
        )}
      </label>
    )
  }
}
