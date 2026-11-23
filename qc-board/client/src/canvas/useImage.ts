import { useEffect, useState } from 'react'

/** 読み込んだ画像を覚えておく枚数の上限(常駐の画面で、1600px 幅の画像が増え続けないように)。古い物から捨てる(③-A150) */
export const IMAGE_CACHE_MAX = 60

/** 最近使った物を残す入れ物(Map の挿入順を使う)。上限を超えたら一番古い物を捨てる */
export class LruCache<V> {
  private readonly map = new Map<string, V>()
  constructor(private readonly max: number) {}
  get(key: string): V | undefined {
    const v = this.map.get(key)
    if (v !== undefined) {
      this.map.delete(key)
      this.map.set(key, v)
    }
    return v
  }
  set(key: string, value: V): void {
    this.map.delete(key)
    this.map.set(key, value)
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string)
  }
  get size(): number {
    return this.map.size
  }
}

/** 失敗したときの再試行の間(ミリ秒)。ログイン切れ・一時的な 5xx から戻るのを待つ。3 回まで(最初と合わせて 4 回) */
export const IMAGE_RETRY_DELAYS_MS = [1000, 3000, 8000]

export interface ImageLike {
  onload: ((ev: Event) => unknown) | null
  onerror: ((ev: Event | string) => unknown) | null
  src: string
}
export interface ImageLoadDeps<T extends ImageLike> {
  create(): T
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

/** 画像を読み込む。失敗したら IMAGE_RETRY_DELAYS_MS の間隔で再試行し、使い切ったら onFail。返り値は中止する関数 */
export function loadImageWithRetry<T extends ImageLike>(src: string, deps: ImageLoadDeps<T>, cb: { onLoad(el: T): void; onFail(): void }): () => void {
  let cancelled = false
  let timer: unknown
  const attempt = (n: number) => {
    const el = deps.create()
    el.onload = () => {
      if (!cancelled) cb.onLoad(el)
    }
    el.onerror = () => {
      if (cancelled) return
      const wait = IMAGE_RETRY_DELAYS_MS[n]
      if (wait === undefined) {
        cb.onFail()
        return
      }
      timer = deps.setTimeout(() => attempt(n + 1), wait)
    }
    el.src = src
  }
  attempt(0)
  return () => {
    cancelled = true
    if (timer !== undefined) deps.clearTimeout(timer)
  }
}

const cache = new LruCache<HTMLImageElement>(IMAGE_CACHE_MAX)

/** 画像を読み込む(同一オリジンの /api/uploads を想定。Cookie で認可される) */
export function useImage(src: string): HTMLImageElement | null {
  const [img, setImg] = useState<HTMLImageElement | null>(() => cache.get(src) ?? null)
  useEffect(() => {
    if (!src) return
    const cached = cache.get(src)
    if (cached) {
      setImg(cached)
      return
    }
    return loadImageWithRetry<HTMLImageElement>(
      src,
      { create: () => new Image(), setTimeout: (fn, ms) => window.setTimeout(fn, ms), clearTimeout: (h) => window.clearTimeout(h as number) },
      {
        onLoad: (el) => {
          cache.set(src, el)
          setImg(el)
        },
        onFail: () => setImg(null)
      }
    )
  }, [src])
  return img
}

export function loadImageSize(src: string): Promise<{ w: number; h: number }> {
  return new Promise((resolve, reject) => {
    const el = new Image()
    el.onload = () => resolve({ w: el.naturalWidth, h: el.naturalHeight })
    el.onerror = reject
    el.src = src
  })
}
