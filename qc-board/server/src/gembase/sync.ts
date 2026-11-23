/**
 * ボードのカード ⇔ gembase の受付(intake)の同期の入り口。契機(クライアントの更新・定期・版の復元)と巡回を束ねる。
 * 中身は別のファイル: create.ts(受付を作る)/ push.ts(変更を送る)/ pull.ts(読み戻す)/ board-url.ts(ボードから外した受付の board_url)。
 * カードごとの覚えと共通の道具は sync-context.ts(SyncContext)。
 *
 * 部屋ごとに同時に 1 本の巡回(作成・board_url・送り直し・読み戻し)だけが走る(実行中に来た契機は、終わったあとにもう一巡する)。
 * サーバー起点の書込(番号・gembaseId・状態・読み戻し)は契機にならない(Room.onClientUpdate はクライアント起点だけ)。
 */
import type { SessionUser } from '../auth'
import type { Room } from '../rooms'
import { noteServerWrites, reconcileUrls } from './board-url'
import { sweepCreates } from './create'
import { pullCard, pullRoom, seedRoom } from './pull'
import { noteClientEdit, retryUpdates } from './push'
import { SyncContext, errName, type BoardSyncDeps, type SetTimer, type SyncHealth } from './sync-context'

export type { BoardSyncConfig, BoardSyncDeps, SetTimer, SyncHealth } from './sync-context'

/** 本番の setTimer。プロセスを止めない(unref) */
export const realSetTimer: SetTimer = (fn, ms) => {
  const t = setTimeout(() => {
    void Promise.resolve(fn()).catch(() => undefined)
  }, ms)
  t.unref()
  return () => clearTimeout(t)
}

export interface BoardSync {
  /** 契機の登録(クライアントの更新・定期)を始め、全部屋を一巡して読み戻す。終わると解決する */
  start(): Promise<void>
  /** 契機を止め、走っている巡回・送信が終わるのを待つ */
  stop(): Promise<void>
  /** その部屋を巡回する(受付の作成・board_url)。クライアントの更新が来たとき。巡回が落ち着くと解決する */
  kick(roomId: string): Promise<void>
  /** その部屋のカードを gembase から読み戻す。終わると解決する */
  pull(roomId: string): Promise<void>
  /** そのカード 1 枚を読み戻す(受付の確定・差戻し・取消のあと)。読めたら true。止まっている・読めない・部屋が無いときは false */
  pullCard(roomId: string, shapeId: string): Promise<boolean>
  /** 読み戻しの状態(最後に読めた時刻・失敗中の印)。/api/health と画面の知らせに使う。失敗が数分続くと ok:false */
  health(): SyncHealth
}

interface RoomLoop {
  /** 実行中に来た契機。巡回の最後に見て、立っていればもう一巡する */
  sweep: boolean
  /** 定期の契機(送れなかった物の待ちを無視して送り直す) */
  force: boolean
  /** 読み戻しの契機 */
  pull: boolean
  promise: Promise<void> | null
}

export function createBoardSync(deps: BoardSyncDeps): BoardSync {
  const ctx = new SyncContext(deps)
  const loops = new Map<string, RoomLoop>()
  let cancelTimer: (() => void) | null = null
  let cancelPullTimer: (() => void) | null = null

  async function sweepRoom(room: Room, force: boolean): Promise<void> {
    await sweepCreates(ctx, room, force)
    if (!ctx.running) return
    await reconcileUrls(ctx, room, force)
    if (force) await retryUpdates(ctx, room)
  }

  async function runLoop(roomId: string, loop: RoomLoop): Promise<void> {
    try {
      const room = await deps.rooms.get(roomId)
      if (!room) return
      while ((loop.sweep || loop.pull) && ctx.running) {
        const { sweep, force, pull } = loop
        loop.sweep = false
        loop.force = false
        loop.pull = false
        try {
          if (sweep) await sweepRoom(room, force)
          if (pull && ctx.running) await pullRoom(ctx, room)
        } catch (e) {
          console.error(`[sync] 部屋の巡回に失敗(${errName(e)})`)
        }
      }
    } catch (e) {
      console.error(`[sync] 部屋の巡回に失敗(${errName(e)})`)
    } finally {
      // await を挟まずに空ける(判定のあとに来た契機を取りこぼさない)
      loop.promise = null
    }
  }

  function request(roomId: string, what: { sweep?: boolean; force?: boolean; pull?: boolean }): Promise<void> {
    if (!ctx.running) return Promise.resolve()
    let loop = loops.get(roomId)
    if (!loop) {
      loop = { sweep: false, force: false, pull: false, promise: null }
      loops.set(roomId, loop)
    }
    if (what.sweep) loop.sweep = true
    if (what.force) loop.force = true
    if (what.pull) loop.pull = true
    const pass = loop.promise ?? runLoop(roomId, loop)
    loop.promise = pass
    return pass
  }

  async function sweepAll(what: { force?: boolean; pull?: boolean; sweep?: boolean }): Promise<void> {
    const metas = await deps.rooms.list()
    ctx.dropRoomsExcept(new Set(metas.map((m) => m.id)))
    await Promise.all(metas.map((m) => request(m.id, what)))
  }

  function arm(): void {
    if (!ctx.running) return
    cancelTimer = deps.setTimer(async () => {
      cancelTimer = null
      try {
        await sweepAll({ sweep: true, force: true })
      } catch (e) {
        console.error(`[sync] 定期の巡回に失敗(${errName(e)})`)
      } finally {
        arm()
      }
    }, ctx.retryMs)
  }

  function armPull(): void {
    if (!ctx.running) return
    cancelPullTimer = deps.setTimer(async () => {
      cancelPullTimer = null
      try {
        await sweepAll({ pull: true })
      } catch (e) {
        console.error(`[sync] 読み戻しの巡回に失敗(${errName(e)})`)
      } finally {
        armPull()
      }
    }, ctx.pullMs)
  }

  const onClientUpdate = (roomId: string, shapeIds: string[], user: SessionUser, room: Room): void => {
    if (!ctx.running) return
    for (const id of shapeIds) {
      try {
        noteClientEdit(ctx, room, id, user)
      } catch (e) {
        console.error(`[sync] カードの変更の確認に失敗(${errName(e)})`)
      }
    }
    void request(roomId, { sweep: true })
  }

  /** 版の復元のあと: 受付の作成と読み戻しをやり直す(復元で古い値に戻ったカードを gembase の値に直す) */
  const onRestored = (roomId: string): void => {
    void request(roomId, { sweep: true, pull: true })
  }

  /** サーバー起点で変わったカードの archived を見たことにする(自動アーカイブ・版の復元のあと、関係ない直しが board_url を書かないように) */
  const onServerChange = (_roomId: string, shapeIds: string[], room: Room): void => {
    if (ctx.running) noteServerWrites(ctx, room, shapeIds)
  }
  const onOpen = (room: Room): void => seedRoom(ctx, room)

  return {
    async start() {
      if (ctx.running) return
      ctx.running = true
      deps.rooms.onClientUpdate = onClientUpdate
      deps.rooms.onRestored = onRestored
      deps.rooms.onServerChange = onServerChange
      deps.rooms.onOpen = onOpen
      arm()
      armPull()
      await sweepAll({ sweep: true, force: true, pull: true })
    },
    async stop() {
      ctx.running = false
      cancelTimer?.()
      cancelTimer = null
      cancelPullTimer?.()
      cancelPullTimer = null
      ctx.cancelDebounces()
      if (deps.rooms.onClientUpdate === onClientUpdate) deps.rooms.onClientUpdate = null
      if (deps.rooms.onRestored === onRestored) deps.rooms.onRestored = null
      if (deps.rooms.onServerChange === onServerChange) deps.rooms.onServerChange = null
      if (deps.rooms.onOpen === onOpen) deps.rooms.onOpen = null
      await Promise.all([...loops.values()].map((l) => l.promise))
      for (let writes = ctx.pendingWrites(); writes.length > 0; writes = ctx.pendingWrites()) await Promise.all(writes)
    },
    kick(roomId) {
      return request(roomId, { sweep: true })
    },
    pull(roomId) {
      return request(roomId, { pull: true })
    },
    health() {
      return ctx.health()
    },
    async pullCard(roomId, shapeId) {
      if (!ctx.running) return false
      const room = await deps.rooms.get(roomId)
      return room ? pullCard(ctx, room, shapeId) : false
    }
  }
}
