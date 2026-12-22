// 满载时按「最久未使用」释放通道，不使用任何时间阈值。
// 跑法：cd pilot/pilot-connector && npm test
//
// 这组用例守的是两条线：
//   1. 没有「挂了多少天就自动断」——闲置的通道一直保留，只有真没空位时才动它；
//   2. 腾位置时先挑最久没有业务往来的那条，刚建立、刚转发过帧的排在后面。
// 改 evictLeastRecentlyUsedRooms / evictLeastRecentlyUsedSocketsForIp /
// touchRoom 的调用点时必须继续通过。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs')
const ROOM_KEY = 'roomKeyForLruEvictionTest01'

async function startRelay(env) {
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, BIND: '127.0.0.1', WS_PATH: '/connector', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => (out += chunk))
  child.stderr.on('data', (chunk) => (out += chunk))
  const deadline = Date.now() + 8000
  while (!out.includes('listening on')) {
    if (child.exitCode !== null) throw new Error(`中继没起来：${out}`)
    if (Date.now() > deadline) {
      child.kill()
      throw new Error(`中继没起来：${out}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  return { child, out: () => out }
}

async function stopRelay(handle) {
  if (handle.child.exitCode === null) {
    handle.child.kill()
    await once(handle.child, 'exit')
  }
}

/** 连上并完成 relay.hello，返回 { ws, events }，events 记录收到的帧与关闭码。 */
function connect(port, room, role = 'host') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/connector`)
    const events = { frames: [], code: 0, reason: '' }
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'relay.hello', role, room, key: ROOM_KEY, protocol: 1 }))
    )
    ws.on('message', (raw) => {
      const parsed = JSON.parse(String(raw))
      events.frames.push(parsed)
      if (parsed.type === 'relay.ready' || parsed.type === 'relay.error') {
        if (parsed.type === 'relay.ready') resolve({ ws, events })
        else reject(Object.assign(new Error(parsed.message), { events }))
      }
    })
    ws.on('close', (code, reason) => {
      events.code = code
      events.reason = String(reason)
    })
    ws.on('error', () => {})
    setTimeout(() => reject(new Error('连接超时')), 4000).unref()
  })
}

const health = async (port) => (await fetch(`http://127.0.0.1:${port}/healthz`)).json()
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('闲置不会因为时间被断开：没有定时清理，通道一直保留', async () => {
  const port = '19019'
  const relay = await startRelay({ PORT: port })
  try {
    const idle = await connect(port, 'lruIdleRoomAAAAAAAAAAA1')
    await wait(1200)
    assert.equal(idle.ws.readyState, WebSocket.OPEN, '没有业务往来也不该被时间清掉')
    assert.equal(idle.events.code, 0, '不应收到任何关闭帧')
    const report = await health(port)
    assert.equal(report.rooms, 1)
    assert.equal(report.evicted.rooms, 0)
    assert.equal(report.evicted.sockets, 0)
    assert.equal(report.capacity.evictPolicy, 'lru')
    assert.equal('staleDays' in report.capacity, false, 'healthz 不再暴露时间阈值')
    assert.equal('staleMs' in report.capacity, false, 'healthz 不再暴露时间阈值')
    assert.doesNotMatch(relay.out(), /idle for over/, '日志里不该再出现「闲置超过多少天」')
    idle.ws.terminate()
  } finally {
    await stopRelay(relay)
  }
})

test('房间满时释放最久未使用的那条，新房间能连上', async () => {
  const port = '19020'
  const relay = await startRelay({ PORT: port, MAX_ROOMS: '1' })
  try {
    const first = await connect(port, 'lruRoomAAAAAAAAAAAAAAAA1')
    await wait(150)
    const second = await connect(port, 'lruRoomBBBBBBBBBBBBBBBB2')

    assert.equal(second.events.frames.at(0).type, 'relay.ready', '满载时应腾位置而不是拒绝')
    await wait(200)
    assert.equal(first.events.code, 4006, '最久未用的通道应按容量释放关闭')
    assert.match(first.events.reason, /最久未使用/, '原因要说清是资源不够，不是超时')

    const report = await health(port)
    assert.equal(report.rooms, 1)
    assert.equal(report.evicted.rooms, 1)
    assert.match(relay.out(), /released 1 least-recently-used channel\(s\)/)
    second.ws.terminate()
  } finally {
    await stopRelay(relay)
  }
})

test('多个房间时只释放最久未用的一个，其余连接保留', async () => {
  const port = '19021'
  const relay = await startRelay({ PORT: port, MAX_ROOMS: '2' })
  try {
    const first = await connect(port, 'lruRoomCCCCCCCCCCCCCCCC1')
    await wait(120)
    const second = await connect(port, 'lruRoomDDDDDDDDDDDDDDDD2')
    await wait(120)
    const third = await connect(port, 'lruRoomEEEEEEEEEEEEEEEE3')

    assert.equal(third.events.frames.at(0).type, 'relay.ready')
    await wait(200)
    assert.equal(first.events.code, 4006, '最早的连接被释放')
    assert.equal(second.events.code, 0, '第二早的连接应保留，不能连带清空')
    assert.equal(second.ws.readyState, WebSocket.OPEN)

    const report = await health(port)
    assert.equal(report.rooms, 2)
    assert.equal(report.evicted.rooms, 1, '只释放腾出位置所需的那一条')
    second.ws.terminate()
    third.ws.terminate()
  } finally {
    await stopRelay(relay)
  }
})

test('有业务往来的通道会比闲置的晚被释放', async () => {
  const port = '19023'
  const relay = await startRelay({ PORT: port, MAX_ROOMS: '2' })
  try {
    const first = await connect(port, 'lruRoomFFFFFFFFFFFFFFF1')
    const phone = await connect(port, 'lruRoomFFFFFFFFFFFFFFF1', 'phone')
    await wait(120)
    const second = await connect(port, 'lruRoomGGGGGGGGGGGGGGG2')

    // first 创建更早，但它一直在转发帧，使用时间应被刷新到 second 之后。
    for (let i = 0; i < 4; i += 1) {
      phone.ws.send(JSON.stringify({ type: 'relay.frame', data: { type: 'ping', i } }))
      await wait(80)
    }

    const third = await connect(port, 'lruRoomHHHHHHHHHHHHHHH3')
    assert.equal(third.events.frames.at(0).type, 'relay.ready')
    await wait(200)
    assert.equal(second.events.code, 4006, '闲置的 second 应先被释放')
    assert.equal(first.ws.readyState, WebSocket.OPEN, '仍在转发业务的 first 不该被拆')
    first.ws.terminate()
    phone.ws.terminate()
    third.ws.terminate()
  } finally {
    await stopRelay(relay)
  }
})

test('来源地址满载时释放它最久未用的连接，不直接拒绝新连接', async () => {
  const port = '19024'
  // 每 IP 上限最低 64，所以要先把这个地址的连接占满。
  const relay = await startRelay({ PORT: port, MAX_CONNECTIONS_PER_IP: '64' })
  const sockets = []
  try {
    for (let i = 0; i < 64; i += 1) {
      sockets.push(await connect(port, `lruIpRoom${String(i).padStart(7, '0')}`))
    }
    await wait(200)
    const oldest = sockets[0]
    const fresh = await connect(port, 'lruIpRoomZZZZZZZ')

    assert.equal(fresh.events.frames.at(0).type, 'relay.ready', '应腾位置而不是拒绝')
    await wait(250)
    assert.equal(oldest.events.code, 1006, '最久未用的那条连接被终止')
    assert.equal(fresh.ws.readyState, WebSocket.OPEN)

    const report = await health(port)
    assert.ok(report.evicted.sockets >= 1, 'healthz 应记到来源侧的释放数')
    assert.match(relay.out(), /least-recently-used socket\(s\)/)
    fresh.ws.terminate()
  } finally {
    for (const item of sockets) {
      try {
        item.ws.terminate()
      } catch {
        // ignore
      }
    }
    await stopRelay(relay)
  }
})
