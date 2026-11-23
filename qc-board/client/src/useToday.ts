import { useEffect, useState } from 'react'
import { todayString } from '@shared/shapes'

/** 次の 0 時までのミリ秒(1 秒の余裕つき。ちょうど 0 時なら 1 日分) */
export function msUntilNextDay(now: Date): number {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  return next.getTime() - now.getTime() + 1000
}

export interface DayClock {
  now(): Date
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}
const realClock: DayClock = { now: () => new Date(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }

/** 日付が変わるたびに onChange(新しい日付)を呼ぶ。止める関数を返す(③-A147) */
export function watchToday(onChange: (today: string) => void, clock: DayClock = realClock): () => void {
  let stopped = false
  let timer: unknown
  const arm = () => {
    timer = clock.setTimeout(() => {
      if (stopped) return
      onChange(todayString(clock.now()))
      arm()
    }, msUntilNextDay(clock.now()))
  }
  arm()
  return () => {
    stopped = true
    clock.clearTimeout(timer)
  }
}

/** 今日の日付(YYYY-MM-DD)。常駐の画面を日付をまたいで開いたままにしても、0 時に変わって再描画される */
export function useToday(): string {
  const [today, setToday] = useState(() => todayString())
  useEffect(() => watchToday(setToday), [])
  return today
}
