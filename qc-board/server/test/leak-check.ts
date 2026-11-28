/**
 * 閉じ忘れの見張り(③-A183 R6-119)。test:unit は固まりを残さないために --test-force-exit で走るので、
 * 閉じ忘れたタイマー・サーバー・ソケット・子プロセスがあっても緑になる。package.json の test:unit が --import でこれを読み、
 * 試験ファイルごとに、終わりの時点で読み込んだ時より増えたままの物があれば、そのファイルを失敗にする。
 * 数えられるのはプロセスを生かしている物だけ(unref した物は出ない)。
 */
import { AsyncResource } from 'node:async_hooks'
import { after } from 'node:test'

/** 見張る物(process.getActiveResourcesInfo の名前)。実行中の読み書きの要求(FSReqCallback・WriteWrap など)は数えない */
const WATCHED = new Set(['Timeout', 'Immediate', 'TCPServerWrap', 'TCPSocketWrap', 'PipeWrap', 'TTYWrap', 'UDPWrap', 'TLSWrap', 'ProcessWrap'])
/**
 * 閉じている途中の物(kill した子・close したサーバー)が消えるのを待つ上限。きれいに閉じていれば、その場で抜ける(待つのは残っている間だけ)。
 * 重い Windows では kill した子や fetch の keep-alive のソケット(約 4 秒残る)が消えきらないことがあるので、長めに取る(③-A183 R6-121)
 */
export const SETTLE_MS = 30_000

function countWatched(): Map<string, number> {
  const counts = new Map<string, number>()
  for (const name of process.getActiveResourcesInfo()) if (WATCHED.has(name)) counts.set(name, (counts.get(name) ?? 0) + 1)
  return counts
}

// --test の親(試験ファイルを子プロセスで流す側)では見張らない
if (!process.execArgv.includes('--test')) {
  // 標準出力・標準エラーは最初に使った時に作られるので、数える前に作っておく
  void process.stdout
  void process.stderr
  const baseline = countWatched()
  // 試験が時計を差し替えたままでも待てるよう、本物を持っておく
  const realSetTimeout = setTimeout
  const realNow = performance.now.bind(performance)

  const leftovers = (): string[] =>
    [...countWatched()].flatMap(([name, n]) => {
      const more = n - (baseline.get(name) ?? 0)
      return more > 0 ? [`${name} +${more}`] : []
    })

  const check = async (): Promise<void> => {
    const deadline = realNow() + SETTLE_MS
    let rest = leftovers()
    while (rest.length > 0 && realNow() < deadline) {
      await new Promise((resolve) => realSetTimeout(resolve, 50))
      rest = leftovers()
    }
    if (rest.length > 0) throw new Error(`閉じ忘れが残っている(読み込んだ時より増えた物): ${rest.join(', ')} / ${process.argv[1]}`)
  }

  // 根の after は登録した順に走る。ここで check をそのまま登録すると、試験ファイルの after(後始末)より先に数えてしまうので、
  // 最初の after が走った時に、列の最後へ check を足す。after の中から呼んでも根に付くよう、試験の外の非同期の文脈に結んでおく
  const addToRoot = AsyncResource.bind((fn: () => Promise<void>) => after(fn))
  after(() => {
    addToRoot(check)
  })
}
