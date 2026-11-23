/** 日本時間(UTC+9)の日付。端末の時間帯に依らない。mapping.ts の jstDate と同じ決め */
const JST_OFFSET_MS = 9 * 3600_000

/** その時刻の日本時間の日付(YYYY-MM-DD) */
export function jstToday(nowMs: number = Date.now()): string {
  return new Date(nowMs + JST_OFFSET_MS).toISOString().slice(0, 10)
}
