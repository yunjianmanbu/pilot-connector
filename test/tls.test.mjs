// 中继器自带 TLS：配了证书就自己终结 https / wss://，不再要求先装 nginx。
// 覆盖：文件证书、内联 PEM（systemd 一行写法）、缺一半就拒绝启动、SIGHUP 热加载新证书。
// 跑法：cd pilot/pilot-connector && npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { loadTls } from '../tls.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const serverPath = path.join(here, '..', 'server.mjs')
const CERT = path.join(here, 'fixtures', 'localhost-cert.pem')
const KEY = path.join(here, 'fixtures', 'localhost-key.pem')

/** 起一个中继，等到它打印 listening（或提前退出）再返回 */
async function startRelay(env) {
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      BIND: '127.0.0.1',
      WS_PATH: '/connector',
      TUNNEL_PORT_RANGE: '21065-21074',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    out += chunk
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    out += chunk
  })
  const deadline = Date.now() + 15000
  while (!out.includes('listening on')) {
    if (child.exitCode !== null) break
    if (Date.now() > deadline) {
      child.kill()
      throw new Error(`中继没起来：${out}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  return { child, output: () => out, exited: child.exitCode !== null }
}

/** 收尾：已经退出的子进程再等 exit 会永远挂着，先看一眼 exitCode */
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill()
  await once(child, 'exit').catch(() => {})
}

function httpsJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const request = https.get(
      { host: '127.0.0.1', port, path: pathname, rejectUnauthorized: false },
      (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          body += chunk
        })
        response.on('end', () => resolve({ status: response.statusCode, body }))
      },
    )
    request.on('error', reject)
  })
}

test('loadTls：没配证书返回 null，只给一半直接报错', () => {
  assert.equal(loadTls({}), null)
  assert.throws(() => loadTls({ TLS_CERT_FILE: CERT }), /没有私钥/)
  assert.throws(() => loadTls({ TLS_KEY_FILE: KEY }), /没有证书/)
  assert.throws(
    () => loadTls({ TLS_CERT_FILE: CERT, TLS_KEY_FILE: path.join(here, 'no-such-key.pem') }),
    /读不到私钥文件/,
  )
  const tls = loadTls({ TLS_CERT_FILE: CERT, TLS_KEY_FILE: KEY })
  assert.match(tls.source, /TLS_CERT_FILE=/) 
})

test('证书文件：https 提供 /capacity，wss 走 /connector 能升级', async () => {
  const relay = await startRelay({
    PORT: '19071',
    TLS_CERT_FILE: CERT,
    TLS_KEY_FILE: KEY,
  })
  try {
    assert.equal(relay.exited, false, '配了证书应该正常起来')
    assert.match(relay.output(), /tls enabled source=/)
    assert.match(relay.output(), /listening on 127\.0\.0\.1:19071\/connector \(tls\)/)

    const capacity = await httpsJson(19071, '/capacity')
    assert.equal(capacity.status, 200)
    assert.equal(JSON.parse(capacity.body).ok, true)

    const socket = new WebSocket('wss://127.0.0.1:19071/connector', { rejectUnauthorized: false })
    // 全量 npm test 并发跑时握手会慢一拍，给个硬超时，不然失败信息只有 cancelledByParent。
    await Promise.race([
      once(socket, 'open'),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('wss 握手超时')), 10000)
        timer.unref?.()
      }),
      once(socket, 'error').then(([error]) => {
        throw error
      }),
    ])
    assert.equal(socket.readyState, WebSocket.OPEN)
    socket.close()
  } finally {
    await stop(relay.child)
  }
})

test('内联 PEM：systemd 一行里的字面量 \\n 会被还原，照样能起', async () => {
  const cert = (await readFile(CERT, 'utf8')).trim().replace(/\n/g, '\\n')
  const key = (await readFile(KEY, 'utf8')).trim().replace(/\n/g, '\\n')
  const relay = await startRelay({
    PORT: '19072',
    TLS_CERT_FILE: '',
    TLS_KEY_FILE: '',
    TLS_CERT: cert,
    TLS_KEY: key,
  })
  try {
    assert.equal(relay.exited, false, relay.output())
    const capacity = await httpsJson(19072, '/capacity')
    assert.equal(capacity.status, 200)
  } finally {
    await stop(relay.child)
  }
})

test('只配了证书没有私钥：拒绝启动并说明原因', async () => {
  const relay = await startRelay({ PORT: '19073', TLS_CERT_FILE: CERT, TLS_KEY_FILE: '' })
  assert.equal(relay.exited, true)
  assert.match(relay.output(), /没有私钥/)
  assert.doesNotMatch(relay.output(), /listening on/)
})

test('SIGHUP：换掉证书文件后热加载，不用重启进程', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tls-'))
    const certFile = path.join(dir, 'cert.pem')

  const keyFile = path.join(dir, 'key.pem')
  await copyFile(CERT, certFile)
  await copyFile(KEY, keyFile)
  const relay = await startRelay({
    PORT: '19074',
    TLS_CERT_FILE: certFile,
    TLS_KEY_FILE: keyFile,
  })
  try {
    assert.equal(relay.exited, false, relay.output())
    await copyFile(CERT, certFile)
    relay.child.kill('SIGHUP')
    const deadline = Date.now() + 5000
    while (!relay.output().includes('tls certificate reloaded')) {
      if (Date.now() > deadline) throw new Error(`没看到热加载日志：${relay.output()}`)
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    const capacity = await httpsJson(19074, '/capacity')
    assert.equal(capacity.status, 200)
  } finally {
    await stop(relay.child)
    await rm(dir, { recursive: true, force: true })
  }
})
