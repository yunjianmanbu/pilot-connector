// 中继的流量闸门：单帧上限、房间/来源每分钟字节数、握手超时、离线暂存字节数、越界封禁。
// 跑法：cd pilot/pilot-connector && npm test
// 这几条守的是「不能靠中继搬大文件把同机其它服务挤挂」，改动 server.mjs 的
// handleMessage / chargeBandwidth / authTimer 时必须让它们继续通过。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs')
const KEY = 'roomKeyForCapacityTest01234'

async function startRelay(env, port) {
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, BIND: '127.0.0.1', WS_PATH: '/connector', PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    out += chunk
  })
  child.stderr.on('data', (chunk) => {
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

function healthz(port) {
  return fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())
}

/** 打开一条 ws，收集收到的帧与关闭码 */
function connect(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connector`)
  const state = { ws, frames: [], code: 0, error: '', reason: '' }
  ws.on('message', (raw) => {
    let frame
    try {
      frame = JSON.parse(String(raw))
    } catch {
      return
    }
    state.frames.push(frame)
    if (frame.type === 'relay.error') state.error = frame.message || ''
  })
  ws.on('close', (code, reason) => {
    state.code = code
    state.reason = String(reason || '')
  })
  ws.on('error', () => {})
  return state
}

async function hello(state, role, room) {
  await once(state.ws, 'open', { signal: AbortSignal.timeout(4000) })
  state.ws.send(JSON.stringify({ type: 'relay.hello', role, room, key: KEY, protocol: 1 }))
  const deadline = Date.now() + 4000
  while (!state.frames.some((f) => f.type === 'relay.ready') && !state.error) {
    if (Date.now() > deadline) throw new Error(`握手没有结果：${JSON.stringify(state.frames)}`)
    await new Promise((r) => setTimeout(r, 20))
  }
  return state
}

// 注意不要用 events.once(ws, 'close')：它对 'error' 也会 reject，而被封来源
// 在 upgrade 阶段就是 socket hang up，会把预期路径误报成测试失败。
function waitClose(state, timeoutMs = 4000) {
  if (state.code) return Promise.resolve(state.code)
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const timer = setInterval(() => {
      if (state.code || Date.now() - startedAt > timeoutMs) {
        clearInterval(timer)
        resolve(state.code || 0)
      }
    }, 40)
    timer.unref?.()
  })
}

test('单帧上限：超过 RELAY_MAX_FRAME_BYTES 的帧被 ws 层拒收并以 1009 关闭', async () => {
  const child = await startRelay({ RELAY_MAX_FRAME_BYTES: String(128 * 1024) }, 19001)
  try {
    const phone = await hello(connect(19001), 'phone', 'roomForFrameLimitTestA1')
    assert.equal(phone.error, '', '正常握手不应报错')
    // 200 KiB > 128 KiB 上限：ws 直接以 1009（message too big）关掉这条连接。
    phone.ws.send(JSON.stringify({ type: 'relay.frame', data: { type: 'blob', pad: 'x'.repeat(200 * 1024) } }))
    const code = await waitClose(phone)
    assert.equal(code, 1009, '超限帧应导致 1009 关闭，而不是被静默转发')
    const health = await healthz(19001)
    assert.equal(health.policy.maxFrameBytes, 128 * 1024)
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})

test('房间流量闸门：一分钟内超过 RELAY_ROOM_MB_PER_MIN 的字节被 4010 断开', async () => {
  // 1 MiB/窗口：每次 300 KiB，第 4 帧必然越界。
  const child = await startRelay({ RELAY_ROOM_MB_PER_MIN: '1' }, 19002)
  try {
    const host = await hello(connect(19002), 'host', 'roomForRoomBandwidthTest')
    const phone = await hello(connect(19002), 'phone', 'roomForRoomBandwidthTest')
    const chunk = 'y'.repeat(300 * 1024)
    for (let i = 0; i < 6 && !phone.code; i += 1) {
      phone.ws.send(JSON.stringify({ type: 'relay.frame', data: { type: 'blob', seq: i, pad: chunk } }))
      await new Promise((r) => setTimeout(r, 60))
    }
    const code = await waitClose(phone)
    assert.equal(code, 4010, `越界应以 4010 关闭，实际 ${code}`)
    assert.match(phone.error, /每分钟 1 MiB/, '错误文案要说明被限的是每分钟字节数')
    // 限速按分钟窗口算，下一分钟就恢复：标成 fatal 会让桌面端 stopped 后不再重连。
    assert.equal(
      phone.frames.find((f) => f.type === 'relay.error')?.fatal,
      false,
      '4010 必须是可重连的拒绝，不能是 fatal'
    )
    const health = await healthz(19002)
    assert.ok(health.abuse.bandwidth >= 1, 'healthz 应记到越界次数')
    assert.equal(health.policy.roomMiBPerMinute, 1)
    host.ws.terminate()
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})

test('来源流量闸门：同一地址多个房间累计超限，先断后来的那条', async () => {
  // 来源 1 MiB/窗口；房间闸门关掉（0），只让来源维度生效。
  const child = await startRelay({ RELAY_ROOM_MB_PER_MIN: '0', RELAY_IP_MB_PER_MIN: '1' }, 19003)
  try {
    const roomA = 'roomForSourceBandwidthX1'
    const roomB = 'roomForSourceBandwidthY1'
    const hostA = await hello(connect(19003), 'host', roomA)
    const hostB = await hello(connect(19003), 'host', roomB)
    const phoneA = await hello(connect(19003), 'phone', roomA)
    const phoneB = await hello(connect(19003), 'phone', roomB)
    const chunk = 'z'.repeat(300 * 1024)
    const send = (state, seq) =>
      state.ws.send(JSON.stringify({ type: 'relay.frame', data: { type: 'blob', seq, pad: chunk } }))
    for (let i = 0; i < 3; i += 1) {
      send(phoneA, i)
      await new Promise((r) => setTimeout(r, 60))
    }
    for (let i = 0; i < 6 && !phoneB.code; i += 1) {
      send(phoneB, i)
      await new Promise((r) => setTimeout(r, 60))
    }
    const code = await waitClose(phoneB)
    assert.equal(code, 4010, `来源累计越界应以 4010 关闭，实际 ${code}`)
    assert.match(phoneB.error, /这个网络地址/, '来源维度的文案要与房间维度区分')
    assert.equal(
      phoneB.frames.find((f) => f.type === 'relay.error')?.fatal,
      false,
      '来源越界同样要可重连'
    )
    const health = await healthz(19003)
    assert.equal(health.policy.roomMiBPerMinute, 0, '0 表示关闭房间维度')
    assert.equal(health.policy.sourceMiBPerMinute, 1)
    for (const s of [hostA, hostB, phoneA, phoneB]) s.ws.terminate()
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})

test('越界封禁：同一来源反复越界后，后续 upgrade 直接拒绝', async () => {
  const child = await startRelay(
    { RELAY_ROOM_MB_PER_MIN: '0', RELAY_IP_MB_PER_MIN: '1', RELAY_AUTH_TIMEOUT_MS: '0' },
    19004
  )
  try {
    const chunk = 'w'.repeat(600 * 1024)
    // 一个窗口内累计越界 5 次即进 30 分钟冷静期。越界后同来源的新连接也可能在
    // 发 hello 时就被 4010 拒（累计字节还没过窗口），同样算一次越界——这正是要验的行为。
    for (let round = 0; round < 8; round += 1) {
      const phone = connect(19004)
      // 不依赖握手结果：被封的连接会在 upgrade 阶段 socket hang up，这里只要保证
      // 有流量打进去并等到它断开，越界计数就会累加。
      await new Promise((r) => setTimeout(r, 120))
      if (phone.ws.readyState === WebSocket.OPEN) {
        phone.ws.send(
          JSON.stringify({
            type: 'relay.hello',
            role: 'phone',
            room: `roomForBanTest${String(round).padStart(4, '0')}`,
            key: KEY,
            protocol: 1,
          })
        )
        await new Promise((r) => setTimeout(r, 80))
      }
      for (let i = 0; i < 3; i += 1) {
        if (phone.ws.readyState !== WebSocket.OPEN) break
        phone.ws.send(JSON.stringify({ type: 'relay.frame', data: { type: 'blob', pad: chunk } }))
        await new Promise((r) => setTimeout(r, 80))
      }
      await waitClose(phone, 2000)
      phone.ws.terminate()
      const health = await healthz(19004)
      if (health.abuse.banned >= 1) break
    }
    const after = await healthz(19004)
    assert.ok(after.abuse.banned >= 1, `应累计到封禁，实际 ${JSON.stringify(after.abuse)}`)
    assert.ok(after.abuse.bannedSources >= 1, 'healthz 应报告当前被封禁的来源数')
    // 封禁生效后，连 upgrade 都过不去。
    const blocked = connect(19004)
    const code = await waitClose(blocked, 3000)
    assert.equal(blocked.frames.length, 0, '被封来源不应收到任何帧')
    assert.notEqual(code, 1000, '被封来源的连接不应正常关闭')
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})

test('握手超时：连上却不发 relay.hello 的连接在 RELAY_AUTH_TIMEOUT_MS 后被 4008 断开', async () => {
  const child = await startRelay({ RELAY_AUTH_TIMEOUT_MS: '200', MAX_CONNECTIONS_PER_IP: '2' }, 19005)
  try {
    const idle = connect(19005)
    await once(idle.ws, 'open', { signal: AbortSignal.timeout(4000) })
    const code = await waitClose(idle, 3000)
    assert.equal(code, 4008, `未握手的连接应被 4008 断开，实际 ${code}`)
    const health = await healthz(19005)
    assert.ok(health.abuse.authTimeout >= 1, 'healthz 应记到握手超时次数')
    // 超时断开后要归还来源槽位，否则反复连会把配额吃满。
    assert.equal(health.sources, 0, '超时连接不应留下来源计数')
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})

test('满载释放：房间上限用尽时释放最久未用的房间，新房间照样能进，其余房间照常转发', async () => {
  // 满载不是把新连接拒在外面：先释放最久未用的房间（A 最早建立），腾出位置给新房间，
  // 其余在用房间不受牵连，也不能把进程拖垮。被释放的一端拿到 4006，客户端会退避重连。
  const child = await startRelay({ MAX_ROOMS: '2', MAX_CONNECTIONS_PER_IP: '0' }, 19007)
  try {
    const aHost = await hello(connect(19007), 'host', 'roomForFullCapacityA1')
    const aPhone = await hello(connect(19007), 'phone', 'roomForFullCapacityA1')
    const bHost = await hello(connect(19007), 'host', 'roomForFullCapacityB1')
    const bPhone = await hello(connect(19007), 'phone', 'roomForFullCapacityB1')
    assert.equal((await healthz(19007)).rooms, 2)

    const cHost = await hello(connect(19007), 'host', 'roomForFullCapacityC1')
    assert.equal(cHost.error, '', '满载时应腾出位置，新房间不该被拒')
    const afterEvict = await healthz(19007)
    assert.equal(afterEvict.rooms, 2, '释放一个、接入一个，总数仍在上限内')
    assert.equal(afterEvict.evicted.rooms, 1, 'healthz 应记到释放数')
    assert.equal(afterEvict.capacity.evictPolicy, 'lru')

    // 被释放的是 A：两端都收到 relay.error（说明原因）并以 4006 关闭。
    assert.equal(await waitClose(aHost, 3000), 4006, '最久未用的房间应以 4006 释放')
    assert.match(aHost.error, /最久未使用/, '释放原因要看得出是最久未用')
    assert.equal(await waitClose(aPhone, 3000), 4006, '同一房间的手机端也应释放')

    // 释放 A 不能牵连 B：B 房间照常转发。
    const forwarded = new Promise((resolve) => {
      bHost.ws.on('message', (raw) => {
        const frame = JSON.parse(String(raw))
        if (frame.type === 'relay.frame' && frame.data?.ping === 1) resolve(true)
      })
    })
    bPhone.ws.send(JSON.stringify({ type: 'relay.frame', data: { type: 'ping', ping: 1 } }))
    const relayed = await Promise.race([forwarded, new Promise((r) => setTimeout(() => r(false), 3000))])
    assert.equal(relayed, true, '释放别的房间时已有房间必须还能转发')

    // 两端都断开后房间归还，新房间能进来。
    cHost.ws.close()
    bHost.ws.close()
    bPhone.ws.close()
    await new Promise((r) => setTimeout(r, 300))
    assert.equal((await healthz(19007)).rooms, 0, '两端断开后房间应被回收')
    const rejoin = await hello(connect(19007), 'host', 'roomForFullCapacityD1')
    assert.equal(rejoin.error, '', '回收位置后新房间应能进来')
    rejoin.ws.close()
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})

test('帧率闸门：超过 RELAY_MAX_MESSAGES_PER_MINUTE 的连接以 4008 断开，设 0 关闭', async () => {
  const child = await startRelay(
    { RELAY_MAX_MESSAGES_PER_MINUTE: '3', RELAY_ROOM_MB_PER_MIN: '0', RELAY_IP_MB_PER_MIN: '0' },
    19040
  )
  try {
    const room = 'roomForRateLimitTestA1'
    const host = await hello(connect(19040), 'host', room)
    const phone = await hello(connect(19040), 'phone', room)
    assert.equal(host.error, '')
    assert.equal((await healthz(19040)).policy.messagesPerMinute, 3)
    for (let i = 0; i < 8 && !phone.code; i += 1) {
      phone.ws.send(JSON.stringify({ type: 'relay.frame', data: { type: 'ping', seq: i } }))
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(await waitClose(phone, 3000), 4008, '超过帧率应以 4008 断开')
    assert.match(phone.reason, /rate limit/)
    host.ws.close()
  } finally {
    child.kill()
    await once(child, 'exit')
  }

  // 0 = 关闭这一道：同样的连发不能被断。
  const open = await startRelay(
    { RELAY_MAX_MESSAGES_PER_MINUTE: '0', RELAY_ROOM_MB_PER_MIN: '0', RELAY_IP_MB_PER_MIN: '0' },
    19041
  )
  try {
    const room = 'roomForRateLimitOffA1'
    const host = await hello(connect(19041), 'host', room)
    const phone = await hello(connect(19041), 'phone', room)
    for (let i = 0; i < 12; i += 1) {
      phone.ws.send(JSON.stringify({ type: 'relay.frame', data: { type: 'ping', seq: i } }))
      await new Promise((r) => setTimeout(r, 10))
    }
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(phone.code, 0, '关闭帧率闸门后不应因此断开')
    assert.equal((await healthz(19041)).policy.messagesPerMinute, 0)
    host.ws.close()
    phone.ws.close()
  } finally {
    open.kill()
    await once(open, 'exit')
  }
})

test('离线暂存：host 不在时控制帧受条数与字节双重上限约束', async () => {
  const child = await startRelay({ RELAY_ROOM_MB_PER_MIN: '0', RELAY_IP_MB_PER_MIN: '0' }, 19006)
  try {
    const room = 'roomForPendingBytesTest1'
    const phone = await hello(connect(19006), 'phone', room)
    assert.equal(phone.error, '', '电脑离线时手机应能挂住，不立即报错')
    // pair.join 会被暂存；每帧 ~40 KiB，超过 256 KiB 预算后必须丢帧而不是无限吃内存。
    const pad = 'p'.repeat(40 * 1024)
    for (let i = 0; i < 12; i += 1) {
      phone.ws.send(JSON.stringify({ type: 'relay.frame', data: { type: 'pair.join', seq: i, pad } }))
      await new Promise((r) => setTimeout(r, 20))
    }
    await new Promise((r) => setTimeout(r, 200))
    const health = await healthz(19006)
    assert.ok(
      health.abuse.pendingDropped >= 1,
      `暂存字节超预算后应记到丢帧，实际 ${JSON.stringify(health.abuse)}`
    )
    assert.equal(health.policy.pendingBytes, 256 * 1024)
    phone.ws.terminate()
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})
