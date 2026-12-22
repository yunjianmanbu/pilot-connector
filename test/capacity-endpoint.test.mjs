// 公开容量端点：`GET /capacity` 只回答「这台中继还能开多少条通道」。
// 桌面端的中继选择、官网状态页都靠它显示空闲位数，所以它必须不鉴权、
// 允许跨域，而且不能顺手把 /healthz 里的运营数据（rss / abuse / access）带出来。
// 跑法：cd pilot/pilot-connector && npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs')

/** 起一个中继，等到它打印 listening 再返回 */
async function startRelay(env) {
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, BIND: '127.0.0.1', WS_PATH: '/connector', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    out += chunk
  })
  const deadline = Date.now() + 8000
  while (!out.includes('listening on')) {
    if (Date.now() > deadline) {
      child.kill()
      throw new Error(`中继没起来：${out}`)
    }
    await new Promise((r) => setTimeout(r, 40))
  }
  return child
}

/** 建一条 host 通道并等到 relay.ready，返回这条 ws 供调用方关闭 */
function openHostRoom(url, room) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const timer = setTimeout(() => reject(new Error('host 通道没有收到 relay.ready')), 4000)
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'relay.hello', role: 'host', room, key: 'k'.repeat(24), protocol: 2 }))
    })
    ws.on('message', (raw) => {
      const frame = JSON.parse(String(raw))
      if (frame.type === 'relay.ready') {
        clearTimeout(timer)
        resolve(ws)
      } else if (frame.type === 'relay.error') {
        clearTimeout(timer)
        reject(new Error(frame.message))
      }
    })
    ws.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function capacity(port) {
  return fetch(`http://127.0.0.1:${port}/capacity`).then(async (response) => ({
    status: response.status,
    origin: response.headers.get('access-control-allow-origin'),
    body: await response.json(),
  }))
}

test('/capacity：空载时 free = maxRooms，且不泄露 /healthz 的运营数据', async () => {
  const child = await startRelay({ PORT: '19021', MAX_ROOMS: '64' })
  try {
    const { status, origin, body } = await capacity(19021)
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.app, 'pilot-connector')
    assert.equal(body.maxRooms, 64, 'MAX_ROOMS 应被容量预算接受')
    assert.equal(body.rooms, 0, '空载时没有房间')
    assert.equal(body.free, 64, 'free 应等于 maxRooms - rooms')
    assert.equal(origin, '*', '容量端点允许跨域，官网状态页才能读')
    for (const hidden of ['rssMiB', 'heapUsedMiB', 'abuse', 'access', 'evicted', 'policy', 'blockedSources']) {
      assert.equal(hidden in body, false, `/capacity 不应返回运维字段 ${hidden}`)
    }
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})

test('/capacity：一条 host 通道占一位，free 随之减一', async () => {
  const child = await startRelay({ PORT: '19022', MAX_ROOMS: '64' })
  let host = null
  try {
    host = await openHostRoom('ws://127.0.0.1:19022/connector', 'capacity-room-0001')
    const { body } = await capacity(19022)
    assert.equal(body.rooms, 1, '已建成的房间应被计数')
    assert.equal(body.free, 63, '空闲位应实时减一，而不是只报 maxRooms')
  } finally {
    host?.close()
    child.kill()
    await once(child, 'exit')
  }
})
