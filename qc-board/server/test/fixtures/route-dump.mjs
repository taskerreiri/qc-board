// 試験専用の読み込み口(node --import。server/test/routes-access.test.ts が使う)。server/src は変えずに、
// 起動した本物のサーバー(server/src/index.ts)に登録された入口の一覧を、待ち受けを始めた時点で QC_TEST_ROUTE_DUMP のファイルへ書く。
import http from 'node:http'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { renameSync, writeFileSync } from 'node:fs'

const Router = createRequire(import.meta.url)('router')

// Express 5 の層は、use に渡した道の文字列を持たない。登録のときに覚える(app.use も中で router.use を呼ぶ)
const use = Router.prototype.use
Router.prototype.use = function (...args) {
  const before = this.stack.length
  const out = use.apply(this, args)
  let first = args[0]
  while (Array.isArray(first) && first.length > 0) first = first[0]
  const mount = typeof first === 'function' ? '/' : String(args[0])
  for (const layer of this.stack.slice(before)) layer.qcMount = mount
  return out
}

/** 前の道に続きの道を足す。続きは文字列(正規表現・配列は文字にする) */
const joinPath = (base, tail) => {
  const head = base.replace(/\/$/, '')
  return String(tail) === '/' ? head || '/' : `${head}${tail}`
}

/** 登録の順に、道(route)と、道でない処理(use)を並べる。中にルーターがあれば潜る */
function walk(stack, base, out) {
  for (const layer of stack) {
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods)) {
        out.push({ kind: 'route', method: method === '_all' ? 'ALL' : method.toUpperCase(), path: joinPath(base, layer.route.path) })
      }
    } else if (Array.isArray(layer.handle?.stack)) {
      walk(layer.handle.stack, joinPath(base, layer.qcMount), out)
    } else {
      out.push({ kind: 'use', path: joinPath(base, layer.qcMount), name: layer.handle.name })
    }
  }
  return out
}

const createServer = http.createServer
let servers = 0
http.createServer = function (...args) {
  const server = createServer.apply(this, args)
  const app = args.find((a) => typeof a === 'function')
  servers++
  server.once('listening', () => {
    const file = process.env.QC_TEST_ROUTE_DUMP
    const dump = {
      servers,
      requestListeners: server.listenerCount('request'),
      upgradeListeners: server.listenerCount('upgrade'),
      entries: walk(app?.router?.stack ?? [], '', [])
    }
    writeFileSync(`${file}.tmp`, JSON.stringify(dump))
    renameSync(`${file}.tmp`, file)
  })
  return server
}
syncBuiltinESMExports()
