// 中继的滥用止损开关：按来源 IP 的连接上限、IP 黑名单、/healthz 计数。
// 跑法：cd pilot/pilot-connector && npm test
// 这三个用例是 RESPONSIBLE_USE.md「技术护栏」表里运营方可操作的部分，改动 server.mjs
// 的 upgrade 处理时要让它们继续通过。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import net from 'node:net'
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

/** 依次尝试建连接，返回成功数；连接全部保留到断言之后由调用方关掉 */
function tryConnect(url, count) {
  const sockets = []
  return Promise.all(
    Array.from({ length: count }, () =>
      new Promise((resolve) => {
        const ws = new WebSocket(url)
        let settled = false
        const done = (ok) => {
          if (settled) return
          settled = true
          if (ok) sockets.push(ws)
          else ws.terminate()
          resolve(ok)
        }
        ws.on('open', () => done(true))
        ws.on('error', () => done(false))
        setTimeout(() => done(false), 3000).unref()
      })
    )
  ).then((results) => ({ opened: results.filter(Boolean).length, sockets }))
}

function closeAll(sockets) {
  for (const ws of sockets) {
    try {
      ws.terminate()
    } catch {
      // ignore
    }
  }
}

test('MAX_CONNECTIONS_PER_IP：超出来源上限时释放最久未用的连接，而不是直接拒绝', async () => {
  const child = await startRelay({ PORT: '18989', MAX_CONNECTIONS_PER_IP: '2' })
  try {
    const url = 'ws://127.0.0.1:18989/connector'
    const first = new WebSocket(url)
    await once(first, 'open')
    await new Promise((r) => setTimeout(r, 80))
    const second = new WebSocket(url)
    await once(second, 'open')
    await new Promise((r) => setTimeout(r, 80))

    // 第三条进来时上限已满：先释放最久未用的那条（first），自己照样进得来。
    const third = new WebSocket(url)
    await once(third, 'open')

    const health = await (await fetch('http://127.0.0.1:18989/healthz')).json()
    assert.ok(health.evicted.sockets >= 1, '满载时应释放最久未用的连接')
    assert.equal(health.sources, 1, 'healthz 应报告 1 个来源地址')
    assert.equal(third.readyState, WebSocket.OPEN, '新连接不应被拒在外面')
    closeAll([first, second, third])
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})

test('RELAY_BLOCK_IPS：名单内的来源一条都连不上，且 healthz 报告 blockedSources', async () => {
  const child = await startRelay({ PORT: '18990', RELAY_BLOCK_IPS: '127.0.0.1' })
  try {
    const { opened, sockets } = await tryConnect('ws://127.0.0.1:18990/connector', 3)
    assert.equal(opened, 0, '黑名单来源不应建立任何连接')
    closeAll(sockets)
    const health = await (await fetch('http://127.0.0.1:18990/healthz')).json()
    assert.equal(health.blockedSources, 1)
    assert.equal(health.sources, 0)
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})

test('握手失败不占用来源配额', async () => {
  const child = await startRelay({ PORT: '18992', MAX_CONNECTIONS_PER_IP: '2' })
  try {
    // 路径合法但没有 Sec-WebSocket-Version 之类的头：ws 在 upgrade 阶段 abort，
    // 裸 socket 被销毁且不会产生 WebSocket 对象，配额必须原样退回。
    const malformed = (port) =>
      new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1', () => {
          socket.write(
            'GET /connector HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
          )
        })
        socket.on('close', resolve)
        socket.on('error', resolve)
        socket.resume()
      })
    for (let i = 0; i < 4; i += 1) await malformed(18992)
    const health = await (await fetch('http://127.0.0.1:18992/healthz')).json()
    assert.equal(health.sources, 0, '非法握手被拒后不应留下来源计数')
    const { opened, sockets } = await tryConnect('ws://127.0.0.1:18992/connector', 2)
    assert.equal(opened, 2, '非法握手不应吃掉正常连接的配额')
    closeAll(sockets)
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})

test('MAX_CONNECTIONS_PER_IP=0：关闭上限后不再计数', async () => {
  const child = await startRelay({ PORT: '18991', MAX_CONNECTIONS_PER_IP: '0' })
  try {
    const { opened, sockets } = await tryConnect('ws://127.0.0.1:18991/connector', 4)
    assert.equal(opened, 4, '上限关闭时应全部放行')
    closeAll(sockets)
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})

/** 打开一条连接，发 relay.hello，返回可用于断言的句柄 */
function joinRoom(url, room) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url)
    const state = { ready: false, error: '', code: 0, ws }
    ws.on('open', () => {
      ws.send(
        JSON.stringify({ type: 'relay.hello', role: 'host', room, key: 'roomKeyForCapacityTest01234', protocol: 1 })
      )
    })
    ws.on('message', (raw) => {
      let frame
      try {
        frame = JSON.parse(String(raw))
      } catch {
        return
      }
      if (frame.type === 'relay.error') state.error = frame.message || ''
      if (frame.type === 'relay.ready') {
        state.ready = true
        resolve(state)
      }
    })
    ws.on('close', (code) => {
      state.code = code
    })
    ws.on('error', () => {})
    setTimeout(() => resolve(state), 4000).unref()
  })
}

test('通道满载时按最久未使用释放一个房间，再放新连接进来', async () => {
  const child = await startRelay({ PORT: '18993', MAX_ROOMS: '1' })
  try {
    const url = 'ws://127.0.0.1:18993/connector'
    const first = await joinRoom(url, 'roomForCapacityTestAAA1')
    assert.equal(first.ready, true, '第一个房间应建成功')
    await new Promise((r) => setTimeout(r, 200))

    const second = await joinRoom(url, 'roomForCapacityTestBBB1')
    assert.equal(second.ready, true, '满载时应腾出最久未用的房间，而不是直接拒绝')
    assert.equal(first.error.length > 0 || first.code === 4006, true, '被释放的一端应收到提示或 4006')

    const health = await (await fetch('http://127.0.0.1:18993/healthz')).json()
    assert.equal(health.rooms, 1, '释放后只应留下新房间')
    assert.equal(health.evicted.rooms, 1)
    assert.equal(health.capacity.maxRooms, 1)
    assert.equal(health.capacity.evictPolicy, 'lru')
    closeAll([first.ws, second.ws])
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})

test('来源地址满载时释放最久未用的连接，不直接拒绝新连接', async () => {
  const child = await startRelay({
    PORT: '18994',
    MAX_CONNECTIONS_PER_IP: '1',
  })
  try {
    const url = 'ws://127.0.0.1:18994/connector'
    const idle = new WebSocket(url)
    await once(idle, 'open')
    await new Promise((r) => setTimeout(r, 200))

    const fresh = await joinRoom(url, 'roomForCapacityTestCCC1')
    assert.equal(fresh.ready, true, '满载时该释放最久未用的连接，而不是把新连接拒在 upgrade 阶段')

    const health = await (await fetch('http://127.0.0.1:18994/healthz')).json()
    assert.ok(health.evicted.sockets >= 1, 'healthz 应记到释放数')
    closeAll([idle, fresh.ws])
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})
