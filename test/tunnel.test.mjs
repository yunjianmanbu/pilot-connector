// 内网穿透通道与中继器控制台：未授权不放行、授权后真实转发、重启后授权仍在、
// 独立通道隔离、撤销即停、控制台三类通道的视图与鉴权。
// 跑法：cd pilot/pilot-connector && npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import net from 'node:net'
import tls from 'node:tls'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { generateSelfSignedCertificate } from '../self-signed.mjs'

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs')
const ADMIN_TOKEN = 'relay-console-test-token-0123'
const PORT_RANGE = '21050-21059'

/** 起一个中继，等到它打印 listening 再返回 */
async function startRelay(env) {
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      BIND: '127.0.0.1',
      WS_PATH: '/connector',
      RELAY_ADMIN_TOKEN: ADMIN_TOKEN,
      TUNNEL_PORT_RANGE: PORT_RANGE,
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
  const deadline = Date.now() + 8000
  while (!out.includes('listening on')) {
    if (Date.now() > deadline) {
      child.kill()
      throw new Error(`中继没起来：${out}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  return child
}

async function stopRelay(child) {
  if (!child || child.exitCode !== null) return
  child.kill()
  await Promise.race([
    once(child, 'exit'),
    new Promise((resolve) => setTimeout(resolve, 2000)),
  ])
}

async function startEcho() {
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => socket.write(chunk))
    socket.on('error', () => {})
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

/** 连公网端口做一次 TLS 握手，返回服务器出示的证书（用 CN 判断当前用的是哪张证书）。 */
function tlsPeerCert(port) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false })
    let settled = false
    const done = (error, cert) => {
      if (settled) return
      settled = true
      try {
        socket.destroy()
      } catch {
        // ignore
      }
      if (error) reject(error)
      else resolve(cert)
    }
    socket.setTimeout(4000, () => done(new Error('TLS 握手超时')))
    socket.on('secureConnect', () => done(null, socket.getPeerCertificate()))
    socket.on('error', (error) => done(error))
  })
}

/**
 * 穿透客户端的最小实现：连上穿透通道（/tunnel），发 tunnel.hello，并按 relay 的
 * tunnel.open 去拨本机端口。与 Pilot 内置插件走的是同一套线协议。
 */
function tunnelClient(url, hello) {
  const ws = new WebSocket(url)
  const queue = []
  const waiters = []
  const targets = new Map(hello.ports.map((port) => [port.publicPort, port]))
  const sockets = new Map()
  const send = (frame) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame))
  }
  const deliver = (frame) => {
    const index = waiters.findIndex((waiter) => waiter.match(frame))
    if (index >= 0) {
      const waiter = waiters.splice(index, 1)[0]
      clearTimeout(waiter.timer)
      waiter.resolve(frame)
      return
    }
    queue.push(frame)
  }
  const next = (type, timeoutMs = 4000) => {
    const match = (frame) => frame.type === type
    const index = queue.findIndex(match)
    if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`等 ${type} 超时，已收到 ${JSON.stringify(queue)}`))
      }, timeoutMs)
      waiters.push({ match, timer, resolve: (frame) => { clearTimeout(timer); resolve(frame) } })
    })
  }
  ws.on('open', () => send({ type: 'tunnel.hello', ...hello }))
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString())
    if (frame.type === 'tunnel.open') {
      const target = targets.get(frame.publicPort)
      const tcp = net.connect({
        host: target?.localHost || '127.0.0.1',
        port: target?.localPort || 0,
        allowHalfOpen: true,
      })
      sockets.set(frame.sid, tcp)
      tcp.on('connect', () => send({ type: 'tunnel.open.result', sid: frame.sid, ok: true }))
      tcp.on('data', (buffer) => send({ type: 'tunnel.data', sid: frame.sid, d: buffer.toString('base64') }))
      tcp.on('end', () => send({ type: 'tunnel.eof', sid: frame.sid }))
      tcp.on('close', () => send({ type: 'tunnel.close', sid: frame.sid }))
      tcp.on('error', (error) => {
        send({ type: 'tunnel.open.result', sid: frame.sid, ok: false, error: error.code || 'dial-failed' })
      })
    } else if (frame.type === 'tunnel.data') {
      sockets.get(frame.sid)?.write(Buffer.from(frame.d, 'base64'))
    } else if (frame.type === 'tunnel.eof') {
      sockets.get(frame.sid)?.end()
    } else if (frame.type === 'tunnel.close') {
      sockets.get(frame.sid)?.destroy()
      sockets.delete(frame.sid)
    }
    deliver(frame)
  })
  ws.on('error', () => {})
  return {
    ws,
    next,
    send,
    close() {
      for (const tcp of sockets.values()) tcp.destroy()
      try {
        ws.terminate()
      } catch {
        // ignore
      }
    },
  }
}

async function admin(base, methodPath, body, token = ADMIN_TOKEN) {
  const response = await fetch(`${base}${methodPath}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  return { status: response.status, body: parsed, text }
}

/** 对某个端口发起一次真实 TCP 往返，返回收到的字节；连不上返回 null。 */
function probeTcp(port, payload = 'hello-tunnel') {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    let replied = ''
    const finish = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(2500, () => finish(null))
    socket.on('error', () => finish(null))
    socket.on('connect', () => socket.write(payload))
    socket.on('data', (chunk) => {
      replied += chunk.toString('utf8')
      if (replied.length >= payload.length) finish(replied)
    })
  })
}

test('穿透端口：未授权时中继不监听，控制台授权后才转发，撤销即停', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tunnel-'))
  const stateFile = path.join(dir, 'tunnel-state.json')
  const child = await startRelay({ PORT: '19110', TUNNEL_STATE_FILE: stateFile })
  const echo = await startEcho()
  let client = null
  try {
    const url = 'ws://127.0.0.1:19110/tunnel'
    client = tunnelClient(url, {
      clientId: 'port-forward-test-01',
      deviceName: '测试机',
      ports: [{ publicPort: 21051, localPort: echo.port }],
    })
    const ready = await client.next('tunnel.ready')
    assert.equal(ready.ports[0].state, 'pending')
    assert.equal(ready.scope, 'default')
    assert.equal(ready.policy.portRange[0], 21050)

    // 待授权：公网端口没有监听，TCP 连不上
    assert.equal(await probeTcp(21051), null)

    const base = 'http://127.0.0.1:19110'
    // 控制台接口必须带令牌
    assert.equal((await admin(base, '/admin/api/overview', undefined, '')).status, 401)
    assert.equal((await admin(base, '/admin/api/overview', undefined, 'wrong-token')).status, 401)

    const before = await admin(base, '/admin/api/overview')
    assert.equal(before.status, 200)
    assert.equal(before.body.tunnels.summary.pending, 1)
    assert.equal(before.body.tunnels.summary.listeners, 0)
    assert.equal(before.body.tunnels.ports[0].status, 'pending')
    assert.equal(before.body.tunnels.ports[0].online, true)

    // 授权：客户端收到推送，端口开始监听，真实往返成功
    const approved = await admin(base, '/admin/api/tunnels/decide', {
      action: 'approve',
      clientId: 'port-forward-test-01',
      publicPort: 21051,
    })
    assert.equal(approved.status, 200)
    const approvedFrame = await client.next('tunnel.approved')
    assert.equal(approvedFrame.publicPort, 21051)
    assert.equal(await probeTcp(21051), 'hello-tunnel')

    const active = await admin(base, '/admin/api/overview')
    assert.equal(active.body.tunnels.summary.listeners, 1)
    assert.equal(active.body.tunnels.channels.length, 1)
    assert.equal(active.body.tunnels.channels[0].scope, 'default')
    assert.equal(active.body.tunnels.channels[0].deviceName, '测试机')
    // 控制台穿透通道表：来源地址、连接创建时间、总连接时长
    assert.equal(active.body.tunnels.channels[0].ip, '127.0.0.1')
    assert.equal(active.body.tunnels.channels[0].connectedAt > 0, true)
    assert.equal(active.body.tunnels.channels[0].connectedMs >= 0, true)
    assert.ok(active.body.tunnels.channels[0].connections >= 1)
    assert.ok(active.body.tunnels.channels[0].bytesDownlink >= Buffer.byteLength('hello-tunnel'))

    // 撤销：监听关掉、客户端收到推送、TCP 再次连不上
    const revoked = await admin(base, '/admin/api/tunnels/decide', {
      action: 'revoke',
      clientId: 'port-forward-test-01',
      publicPort: 21051,
    })
    assert.equal(revoked.status, 200)
    const revokedFrame = await client.next('tunnel.revoked')
    assert.equal(revokedFrame.publicPort, 21051)
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(await probeTcp(21051), null)
    const after = await admin(base, '/admin/api/overview')
    assert.equal(after.body.tunnels.summary.listeners, 0)
    assert.equal(after.body.tunnels.ports[0].status, 'revoked')
  } finally {
    client?.close()
    echo.server.close()
    await stopRelay(child)
    await rm(dir, { recursive: true, force: true })
  }
})

test('穿透授权：写进状态文件，中继器重启后不用重新授权', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tunnel-'))
  const stateFile = path.join(dir, 'tunnel-state.json')
  const echo = await startEcho()
  const base = 'http://127.0.0.1:19111'
  const url = 'ws://127.0.0.1:19111/tunnel'
  const hello = {
    clientId: 'port-forward-test-02',
    deviceName: '重启验证',
    ports: [{ publicPort: 21052, localPort: echo.port }],
  }
  let first = await startRelay({ PORT: '19111', TUNNEL_STATE_FILE: stateFile })
  let client = null
  try {
    client = tunnelClient(url, hello)
    const ready = await client.next('tunnel.ready')
    assert.equal(ready.ports[0].state, 'pending')
    await admin(base, '/admin/api/tunnels/decide', {
      action: 'approve',
      clientId: 'port-forward-test-02',
      publicPort: 21052,
    })
    await client.next('tunnel.approved')
    assert.equal(await probeTcp(21052, 'first'), 'first')
    client.close()
    client = null
    await stopRelay(first)
    first = null

    // 重启后再看：状态文件还在，授权直接生效
    first = await startRelay({ PORT: '19111', TUNNEL_STATE_FILE: stateFile })
    client = tunnelClient(url, hello)
    const again = await client.next('tunnel.ready')
    assert.equal(again.ports[0].state, 'approved')
    assert.equal(await probeTcp(21052, 'second'), 'second')
    const overview = await admin(base, '/admin/api/overview')
    assert.equal(overview.body.tunnels.summary.approved, 1)
    assert.equal(overview.body.tunnels.summary.pending, 0)
  } finally {
    client?.close()
    echo.server.close()
    await stopRelay(first)
    await rm(dir, { recursive: true, force: true })
  }
})

test('穿透通道：独立通道一次只能注册一个端口，默认与独立分开计通道', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tunnel-'))
  const stateFile = path.join(dir, 'tunnel-state.json')
  const child = await startRelay({ PORT: '19112', TUNNEL_STATE_FILE: stateFile })
  const echo = await startEcho()
  const base = 'http://127.0.0.1:19112'
  let mixed = null
  let dedicated = null
  let shared = null
  try {
    const url = 'ws://127.0.0.1:19112/tunnel'
    mixed = tunnelClient(url, {
      clientId: 'port-forward-test-03',
      ports: [
        { publicPort: 21053, localPort: echo.port, mode: 'default' },
        { publicPort: 21054, localPort: echo.port, mode: 'dedicated' },
      ],
    })
    const error = await mixed.next('tunnel.error')
    assert.match(error.message, /独立穿透通道一次只能注册一个端口/)

    shared = tunnelClient(url, {
      clientId: 'port-forward-test-03',
      ports: [{ publicPort: 21053, localPort: echo.port, mode: 'default' }],
    })
    await shared.next('tunnel.ready')
    dedicated = tunnelClient(url, {
      clientId: 'port-forward-test-03',
      ports: [{ publicPort: 21054, localPort: echo.port, mode: 'dedicated' }],
    })
    const ready = await dedicated.next('tunnel.ready')
    assert.equal(ready.scope, 'dedicated')

    for (const publicPort of [21053, 21054]) {
      await admin(base, '/admin/api/tunnels/decide', {
        action: 'approve',
        clientId: 'port-forward-test-03',
        publicPort,
      })
    }
    await shared.next('tunnel.approved')
    await dedicated.next('tunnel.approved')
    assert.equal(await probeTcp(21053, 'shared'), 'shared')
    assert.equal(await probeTcp(21054, 'dedicated'), 'dedicated')

    const overview = await admin(base, '/admin/api/overview')
    const scopes = overview.body.tunnels.channels.map((channel) => channel.scope).sort()
    assert.deepEqual(scopes, ['dedicated', 'default'])
    const modes = overview.body.tunnels.ports
      .map((port) => `${port.publicPort}:${port.mode}`)
      .sort()
    assert.deepEqual(modes, ['21053:default', '21054:dedicated'])
    // 超出允许端口段与编号不合法的门户申请直接拒绝
    const outOfRange = tunnelClient(url, {
      clientId: 'port-forward-test-03',
      ports: [{ publicPort: 22000, localPort: echo.port }],
    })
    const refused = await outOfRange.next('tunnel.error')
    assert.match(refused.message, /21050-21059/)
    outOfRange.close()
  } finally {
    mixed?.close()
    shared?.close()
    dedicated?.close()
    echo.server.close()
    await stopRelay(child)
    await rm(dir, { recursive: true, force: true })
  }
})

test('控制台：/console 可打开，远程桌面通道由被控端声明并在概览里可见', async () => {
  const child = await startRelay({ PORT: '19113' })
  const base = 'http://127.0.0.1:19113'
  let host = null
  try {
    const page = await fetch(`${base}/console`)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /Pilot 中继器控制台/)
    assert.match(html, /中继通道/)
    assert.match(html, /远程桌面通道/)
    assert.match(html, /内网穿透通道/)
    assert.match(html, /中继器进程/)
    assert.match(html, /手机明细/)
    // 中继器自身：公网 IP、版本、已运行时间、所在主机信息
    assert.match(html, /中继器主机/)
    assert.match(html, /公网 IP/)
    assert.match(html, /连接创建时间/)

    host = new WebSocket('ws://127.0.0.1:19113/connector')
    await once(host, 'open')
    host.send(
      JSON.stringify({
        type: 'relay.hello',
        role: 'host',
        room: 'room-for-console-0123456789',
        key: 'secret-key-for-console-0123456789',
        hostInstance: 'host-instance-0001',
        device: { model: 'LENOVO-PC', platform: 'win32', system: 'Windows 10.0.22631', app: 'Pilot 2.7.9' },
      })
    )
    const ready = await once(host, 'message')
    assert.equal(JSON.parse(ready[0].toString()).type, 'relay.ready')

    // 手机 A：hello 不报设备，中继从 WebView 的 User-Agent 里取机型
    const phoneFromUa = new WebSocket('ws://127.0.0.1:19113/connector', {
      headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 13; V2241A; wv) AppleWebKit/537.36 Mobile Safari/537.36' },
    })
    phoneFromUa.on('error', () => {})
    await once(phoneFromUa, 'open')
    phoneFromUa.send(
      JSON.stringify({
        type: 'relay.hello',
        role: 'phone',
        room: 'room-for-console-0123456789',
        key: 'secret-key-for-console-0123456789',
        protocol: 1,
      })
    )
    await once(phoneFromUa, 'message')

    // 手机 B：新版 Pilot Link 在 relay.hello 里直接报设备型号、系统与 App 版本
    const phoneWithDevice = new WebSocket('ws://127.0.0.1:19113/connector')
    phoneWithDevice.on('error', () => {})
    await once(phoneWithDevice, 'open')
    phoneWithDevice.send(
      JSON.stringify({
        type: 'relay.hello',
        role: 'phone',
        room: 'room-for-console-0123456789',
        key: 'secret-key-for-console-0123456789',
        protocol: 1,
        device: { model: 'vivo V2241A', platform: 'android', system: 'Android 13', app: 'Pilot Link 1.0.78' },
      })
    )
    await once(phoneWithDevice, 'message')

    host.send(JSON.stringify({ type: 'relay.channel', channel: 'remote-desktop', active: true }))
    await new Promise((resolve) => setTimeout(resolve, 120))
    const overview = await admin(base, '/admin/api/overview')
    assert.equal(overview.status, 200)
    assert.equal(overview.body.relay.rooms, 1)
    assert.equal(overview.body.relay.hosts, 1)
    assert.equal(overview.body.relay.phones, 2)
    assert.equal(overview.body.relay.items[0].host, true)
    // 控制台细节：房间类型、主机来源与已连时长、手机明细、进程信息
    assert.equal(overview.body.relay.items[0].kind, 'key')
    assert.equal(overview.body.relay.items[0].ageMs >= 0, true)
    assert.equal(overview.body.relay.items[0].hostInfo.ip, '127.0.0.1')
    assert.equal(overview.body.relay.items[0].hostInfo.connectedMs >= 0, true)
    // 每条连接都带：设备型号、连接创建时间、总连接时长
    assert.equal(overview.body.relay.items[0].hostInfo.device, 'LENOVO-PC · Windows 10.0.22631 · Pilot 2.7.9')
    assert.equal(overview.body.relay.items[0].hostInfo.deviceModel, 'LENOVO-PC')
    assert.equal(overview.body.relay.items[0].hostInfo.app, 'Pilot 2.7.9')
    assert.equal(overview.body.relay.items[0].hostInfo.connectedAt > 0, true)
    assert.equal(overview.body.relay.items[0].createdAt > 0, true)
    assert.equal(Array.isArray(overview.body.relay.items[0].phoneItems), true)
    const phones = overview.body.relay.items[0].phoneItems
    const fromUa = phones.find((item) => item.deviceModel === 'V2241A')
    assert.ok(fromUa)
    assert.equal(fromUa.device, 'V2241A · Android 13')
    assert.equal(fromUa.ip, '127.0.0.1')
    assert.equal(fromUa.connectedAt > 0, true)
    assert.equal(fromUa.connectedMs >= 0, true)
    const withDevice = phones.find((item) => item.deviceModel === 'vivo V2241A')
    assert.ok(withDevice)
    assert.equal(withDevice.device, 'vivo V2241A · Android 13 · Pilot Link 1.0.78')
    assert.equal(withDevice.platform, 'android')
    assert.equal(typeof overview.body.relay.totals.bytes, 'number')
    assert.equal(typeof overview.body.server.version, 'string')
    assert.equal(overview.body.server.uptimeMs >= 0, true)
    // 中继器自身：公网 IP（含来源）、已运行时间、版本、所在系统
    assert.equal(typeof overview.body.server.publicIp, 'string')
    assert.ok(['env', 'probe', 'interface'].includes(overview.body.server.publicIpSource))
    assert.equal(typeof overview.body.server.startedAt, 'number')
    assert.equal(typeof overview.body.server.host, 'object')
    assert.equal(overview.body.server.host.nodeVersion, process.version)
    assert.equal(overview.body.server.host.osType, os.type())
    assert.equal(overview.body.server.host.cpuCount > 0, true)
    assert.equal(overview.body.server.host.totalMemMiB > 0, true)
    assert.equal(typeof overview.body.server.host.osName, 'string')
    assert.equal(overview.body.server.tls, false)
    assert.equal(overview.body.server.connections >= 1, true)
    assert.equal(overview.body.server.limits.maxRooms > 0, true)
    assert.equal(overview.body.remoteDesktop.active, 1)
    assert.equal(overview.body.remoteDesktop.items[0].sinceMs >= 0, true)
    // 这条桌面会话是房间通道上的旧式声明，没有 /desktop 的对端信息
    assert.equal(overview.body.remoteDesktop.items[0].hostInfo, undefined)

    // 断开：手机跟着房间一起断开，主机被踢后房间立刻消失
    const kicked = await admin(base, '/admin/api/relay/kick', { key: overview.body.relay.items[0].key })
    assert.equal(kicked.status, 200)
    await new Promise((resolve) => setTimeout(resolve, 150))
    const after = await admin(base, '/admin/api/overview')
    assert.equal(after.body.relay.rooms, 0)
    assert.equal(after.body.remoteDesktop.active, 0)
    phoneFromUa.close()
    phoneWithDevice.close()
  } finally {
    host?.terminate()
    await stopRelay(child)
  }
})

test('通道分离：房间通道不再接受穿透 / 远程桌面角色，两类连接必须走独立入口', async () => {
  const child = await startRelay({ PORT: '19115' })
  try {
    for (const role of ['tunnel', 'desktop']) {
      const status = await new Promise((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:19115/connector?role=${role}`)
        socket.on('open', () => {
          socket.close()
          resolve('open')
        })
        socket.on('unexpected-response', (_request, response) => resolve(response.statusCode))
        socket.on('error', () => resolve('error'))
      })
      assert.equal(status, 400)
    }
  } finally {
    await stopRelay(child)
  }
})

test('通道分离：/desktop 上光有被控端不算会话，控制端连上才显示，断开即消失', async () => {
  const child = await startRelay({ PORT: '19116' })
  const base = 'http://127.0.0.1:19116'
  const room = 'desktop-console-room-0001'
  const key = 'secret-key-for-console-0123456789'
  const hello = (role, roomId = room) =>
    JSON.stringify({
      type: 'relay.hello',
      role,
      room: roomId,
      key,
      protocol: 1,
      ...(role === 'host' ? { hostInstance: 'host-instance-0002' } : {}),
    })
  let host = null
  let controller = null
  let waiting = null
  try {
    // 只有控制端、被控端还没上线的房间：控制端会自动重连，不能算成一场会话。
    waiting = new WebSocket('ws://127.0.0.1:19116/desktop')
    await once(waiting, 'open')
    waiting.send(hello('phone', 'desktop-console-room-wait'))
    await once(waiting, 'message')
    await new Promise((resolve) => setTimeout(resolve, 120))
    const orphan = await admin(base, '/admin/api/overview')
    assert.equal(orphan.body.remoteDesktop.active, 0)
    assert.equal(orphan.body.remoteDesktop.items.length, 0)
    assert.equal(orphan.body.remoteDesktop.waiting, 1)
    waiting.close()
    await new Promise((resolve) => setTimeout(resolve, 150))

    host = new WebSocket('ws://127.0.0.1:19116/desktop')
    await once(host, 'open')
    host.send(hello('host'))
    await once(host, 'message')
    await new Promise((resolve) => setTimeout(resolve, 80))
    const idle = await admin(base, '/admin/api/overview')
    assert.equal(idle.body.remoteDesktop.active, 0)
    assert.equal(idle.body.relay.rooms, 0)

    controller = new WebSocket('ws://127.0.0.1:19116/desktop')
    await once(controller, 'open')
    controller.send(hello('phone'))
    await once(controller, 'message')
    await new Promise((resolve) => setTimeout(resolve, 120))
    const live = await admin(base, '/admin/api/overview')
    assert.equal(live.body.remoteDesktop.active, 1)
    assert.equal(live.body.remoteDesktop.items[0].controllers, 1)
    assert.equal(live.body.remoteDesktop.items[0].hostInfo.ip, '127.0.0.1')
    assert.equal(live.body.remoteDesktop.items[0].controllerItems.length, 1)
    assert.equal(live.body.remoteDesktop.items[0].controllerItems[0].ip, '127.0.0.1')
    assert.equal(live.body.relay.rooms, 0)

    controller.close()
    await new Promise((resolve) => setTimeout(resolve, 150))
    const after = await admin(base, '/admin/api/overview')
    assert.equal(after.body.remoteDesktop.active, 0)
  } finally {
    host?.terminate()
    controller?.terminate()
    waiting?.terminate()
    await stopRelay(child)
  }
})

test('穿透重连：旧通道晚一步断开，不会关掉新通道正在用的公网端口', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tunnel-'))
  const stateFile = path.join(dir, 'tunnel-state.json')
  const child = await startRelay({ PORT: '19115', TUNNEL_STATE_FILE: stateFile })
  const echo = await startEcho()
  const base = 'http://127.0.0.1:19115'
  const hello = {
    clientId: 'port-forward-reconnect-01',
    deviceName: '重连验证',
    ports: [{ publicPort: 21057, localPort: echo.port }],
  }
  let first = null
  let second = null
  try {
    const url = 'ws://127.0.0.1:19115/tunnel'
    first = tunnelClient(url, hello)
    assert.equal((await first.next('tunnel.ready')).ports[0].state, 'pending')
    await admin(base, '/admin/api/tunnels/decide', {
      action: 'approve',
      clientId: hello.clientId,
      publicPort: 21057,
    })
    await first.next('tunnel.approved')
    assert.equal(await probeTcp(21057, 'before'), 'before')

    // 设备重连：新通道先接上，旧通道要等心跳超时中继才发现它已断
    second = tunnelClient(url, hello)
    assert.equal((await second.next('tunnel.ready')).ports[0].state, 'approved')
    assert.equal(await probeTcp(21057, 'reconnected'), 'reconnected')

    first.close()
    first = null
    await new Promise((resolve) => setTimeout(resolve, 250))
    const overview = await admin(base, '/admin/api/overview')
    assert.equal(overview.body.tunnels.channels.length, 1)
    assert.equal(overview.body.tunnels.ports[0].online, true)
    assert.equal(overview.body.tunnels.ports[0].listener, true)
    assert.equal(await probeTcp(21057, 'after'), 'after')
  } finally {
    first?.close()
    second?.close()
    echo.server.close()
    await stopRelay(child)
    await rm(dir, { recursive: true, force: true })
  }
})

test('穿透重连：后接上的通道先退出，公网端口交还给还在线的旧通道', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tunnel-'))
  const stateFile = path.join(dir, 'tunnel-state.json')
  const child = await startRelay({ PORT: '19117', TUNNEL_STATE_FILE: stateFile })
  const echo = await startEcho()
  const base = 'http://127.0.0.1:19117'
  const hello = {
    clientId: 'port-forward-heir-01',
    deviceName: '交接验证',
    ports: [{ publicPort: 21058, localPort: echo.port }],
  }
  let first = null
  let second = null
  try {
    const url = 'ws://127.0.0.1:19117/tunnel'
    first = tunnelClient(url, hello)
    assert.equal((await first.next('tunnel.ready')).ports[0].state, 'pending')
    await admin(base, '/admin/api/tunnels/decide', {
      action: 'approve',
      clientId: hello.clientId,
      publicPort: 21058,
    })
    await first.next('tunnel.approved')
    assert.equal(await probeTcp(21058, 'before'), 'before')

    // 两条通道同时在线的重叠窗口：第二条（重连重叠、或一次临时探针）先退掉。
    second = tunnelClient(url, hello)
    assert.equal((await second.next('tunnel.ready')).ports[0].state, 'approved')
    assert.equal(await probeTcp(21058, 'overlap'), 'overlap')

    second.close()
    second = null
    await new Promise((resolve) => setTimeout(resolve, 250))
    const overview = await admin(base, '/admin/api/overview')
    assert.equal(overview.body.tunnels.channels.length, 1)
    assert.equal(overview.body.tunnels.ports[0].online, true)
    assert.equal(overview.body.tunnels.ports[0].listener, true)
    assert.equal(await probeTcp(21058, 'after'), 'after')
  } finally {
    first?.close()
    second?.close()
    echo.server.close()
    await stopRelay(child)
    await rm(dir, { recursive: true, force: true })
  }
})

test('穿透背压：公网侧发得慢时中继不丢字节，不会给浏览器发半截内容', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tunnel-'))
  const stateFile = path.join(dir, 'tunnel-state.json')
  const child = await startRelay({ PORT: '19116', TUNNEL_STATE_FILE: stateFile })
  const base = 'http://127.0.0.1:19116'
  const TOTAL = 24 * 1024 * 1024
  const clientId = 'port-forward-backpressure-01'
  // 收面客户端：只把中继发回来的 tunnel.data 字节数起来，不回包，也不拨本机端口。
  const ws = new WebSocket('ws://127.0.0.1:19116/tunnel')
  let received = 0
  let openSid = null
  let ready = false
  ws.on('open', () => {
    ws.send(
      JSON.stringify({
        type: 'tunnel.hello',
        clientId,
        deviceName: '背压验证',
        ports: [{ publicPort: 21058, localPort: 9 }],
      }),
    )
  })
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString())
    if (frame.type === 'tunnel.ready') {
      ready = true
    } else if (frame.type === 'tunnel.open') {
      openSid = frame.sid
      ws.send(JSON.stringify({ type: 'tunnel.open.result', sid: frame.sid, ok: true }))
    } else if (frame.type === 'tunnel.data') {
      received += Buffer.from(frame.d, 'base64').length
    }
  })
  ws.on('error', () => {})
  let writer = null
  try {
    const readyDeadline = Date.now() + 5000
    while (!ready && Date.now() < readyDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    assert.equal(ready, true)
    // 授权后中继才开始监听 21058
    await admin(base, '/admin/api/tunnels/decide', {
      action: 'approve',
      clientId,
      publicPort: 21058,
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    writer = net.connect({ host: '127.0.0.1', port: 21058 })
    writer.on('error', () => {})
    await once(writer, 'connect')
    // 先让中继收到 tunnel.open.result 并把公网连接 resume，再让客户端不收包
    const openDeadline = Date.now() + 5000
    while (!openSid && Date.now() < openDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.ok(openSid)
    await new Promise((resolve) => setTimeout(resolve, 50))
    // 客户端收慢（不读 ws）：中继的 ws 发送缓冲涨过 1 MiB，必须暂停读公网连接而不是丢字节
    ws._socket.pause()
    const chunk = Buffer.alloc(64 * 1024, 7)
    let sent = 0
    while (sent < TOTAL) {
      const piece = chunk.subarray(0, Math.min(chunk.length, TOTAL - sent))
      sent += piece.length
      writer.write(piece)
    }
    writer.end()
    await new Promise((resolve) => setTimeout(resolve, 1200))
    ws._socket.resume()
    const deadline = Date.now() + 20_000
    while (received < TOTAL && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(received, TOTAL)
  } finally {
    writer?.destroy()
    try {
      ws.terminate()
    } catch {
      // ignore
    }
    await stopRelay(child)
    await rm(dir, { recursive: true, force: true })
  }
})

test('穿透失败：本机端口连不上时，公网 HTTP 拿到 502 和原因，而不是空响应', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tunnel-'))
  const stateFile = path.join(dir, 'tunnel-state.json')
  const child = await startRelay({ PORT: '19119', TUNNEL_STATE_FILE: stateFile })
  // 拿一个确实没人在听的端口：先开一下再关掉它。
  const deadPort = await new Promise((resolve) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
  const base = 'http://127.0.0.1:19119'
  const hello = {
    clientId: 'port-forward-502-01',
    deviceName: '502 验证',
    ports: [{ publicPort: 21059, localPort: deadPort }],
  }
  let client = null
  try {
    client = tunnelClient('ws://127.0.0.1:19119/tunnel', hello)
    await client.next('tunnel.ready')
    await admin(base, '/admin/api/tunnels/decide', {
      action: 'approve',
      clientId: hello.clientId,
      publicPort: 21059,
    })
    await client.next('tunnel.approved')

    // 本机端口没人监听：公网 HTTP 访问得到 502 + 原因（以前是空响应，看起来像穿透坏了）。
    const response = await fetch('http://127.0.0.1:21059/')
    assert.equal(response.status, 502)
    const text = await response.text()
    assert.match(text, /ECONNREFUSED|连接本机端口失败|本机端口/)
  } finally {
    client?.close()
    await stopRelay(child)
    await rm(dir, { recursive: true, force: true })
  }
})

test('穿透 https：同一个公网端口上，明文 http 也能访问并转发', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tunnel-dualproto-'))
  const stateFile = path.join(dir, 'tunnel-state.json')
  const child = await startRelay({ PORT: '19123', TUNNEL_STATE_FILE: stateFile })
  const echo = await startEcho()
  let client = null
  try {
    const base = 'http://127.0.0.1:19123'
    client = tunnelClient('ws://127.0.0.1:19123/tunnel', {
      clientId: 'port-forward-dualproto-01',
      deviceName: '双协议测试机',
      ports: [{ publicPort: 21056, localPort: echo.port, tls: 'https' }],
    })
    await client.next('tunnel.ready')
    await admin(base, '/admin/api/tunnels/decide', {
      action: 'approve',
      clientId: 'port-forward-dualproto-01',
      publicPort: 21056,
    })
    await client.next('tunnel.approved')

    // 明文 http：端口声明的是 https，但明文连进来仍按原样转发到本机（echo 回显同样字节）
    const plain = await new Promise((resolve, reject) => {
      const sock = net.connect(21056, '127.0.0.1', () => sock.write('GET /plain HTTP/1.1\r\nHost: x\r\n\r\n'))
      let got = ''
      const timer = setTimeout(() => {
        sock.destroy()
        reject(new Error('明文连接没有回显'))
      }, 4000)
      sock.on('data', (chunk) => {
        got += chunk.toString('latin1')
        if (got.includes('Host: x')) {
          clearTimeout(timer)
          sock.end()
          resolve(got)
        }
      })
      sock.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    assert.match(plain, /GET \/plain HTTP\/1\.1/)

    // 同一个端口上 TLS 握手照旧，而且手后数据也能往返
    const cert = await tlsPeerCert(21056)
    assert.ok(cert.subject)
    await new Promise((resolve, reject) => {
      const sock = tls.connect({ host: '127.0.0.1', port: 21056, rejectUnauthorized: false }, () => {
        sock.write('tls-roundtrip')
      })
      let got = ''
      const timer = setTimeout(() => {
        sock.destroy()
        reject(new Error('TLS 连接没有回显'))
      }, 4000)
      sock.on('data', (chunk) => {
        got += chunk.toString('utf8')
        if (got.includes('tls-roundtrip')) {
          clearTimeout(timer)
          sock.end()
          resolve(got)
        }
      })
      sock.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
  } finally {
    client?.close()
    echo.server.close()
    await stopRelay(child)
    await rm(dir, { recursive: true, force: true })
  }
})

test('控制台：没配 RELAY_ADMIN_TOKEN 时管理接口整块关闭', async () => {
  const child = await startRelay({ PORT: '19114', RELAY_ADMIN_TOKEN: '' })
  try {
    const response = await admin('http://127.0.0.1:19114', '/admin/api/overview', undefined, ADMIN_TOKEN)
    assert.equal(response.status, 503)
    assert.match(response.body.error, /RELAY_ADMIN_TOKEN/)
  } finally {
    await stopRelay(child)
  }
})

test('穿透 https：端口声明 tls=https 时中继在公网端口终结 TLS，默认用自动生成的自签名证书', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tunnel-tls-'))
  const stateFile = path.join(dir, 'tunnel-state.json')
  const child = await startRelay({ PORT: '19118', TUNNEL_STATE_FILE: stateFile })
  const echo = await startEcho()
  let client = null
  try {
    const base = 'http://127.0.0.1:19118'
    client = tunnelClient('ws://127.0.0.1:19118/tunnel', {
      clientId: 'port-forward-tls-01',
      deviceName: 'https测试机',
      ports: [{ publicPort: 21059, localPort: echo.port, tls: 'https' }],
    })
    const ready = await client.next('tunnel.ready')
    assert.equal(ready.ports[0].tls, 'https')
    await admin(base, '/admin/api/tunnels/decide', {
      action: 'approve',
      clientId: 'port-forward-tls-01',
      publicPort: 21059,
    })
    await client.next('tunnel.approved')

    // 公网端口说 TLS：握手拿到证书，且字节经 TLS 解密后在穿透通道上原样往返
    const result = await new Promise((resolve) => {
      const socket = tls.connect({ host: '127.0.0.1', port: 21059, rejectUnauthorized: false })
      let replied = ''
      let cert = null
      const done = () => resolve({ replied, cert })
      socket.setTimeout(4000, () => { socket.destroy(); done() })
      socket.on('secureConnect', () => {
        cert = socket.getPeerCertificate()
        socket.write('tls-roundtrip')
      })
      socket.on('data', (chunk) => {
        replied += chunk.toString('utf8')
        if (replied.length >= 'tls-roundtrip'.length) socket.end()
      })
      socket.on('close', done)
      socket.on('error', done)
    })
    assert.equal(result.replied, 'tls-roundtrip')
    assert.ok(result.cert && result.cert.subject, '公网端口应出示证书')

    // 自签证书自动落盘：状态文件旁边的 tunnel-tls/，下次重启复用同一张
    const certFile = path.join(dir, 'tunnel-tls', 'self-signed.crt')
    assert.match(await readFile(certFile, 'utf8'), /-----BEGIN CERTIFICATE-----/)
    const keyFile = path.join(dir, 'tunnel-tls', 'self-signed.key')
    assert.match(await readFile(keyFile, 'utf8'), /-----BEGIN PRIVATE KEY-----/)

    const overview = await admin(base, '/admin/api/overview')
    assert.equal(overview.body.tunnels.ports[0].tls, 'https')
  } finally {
    client?.close()
    echo.server.close()
    await stopRelay(child)
    await rm(dir, { recursive: true, force: true })
  }
})

test('穿透 https：TUNNEL_PUBLIC_HOST 的域名由部署者自己指定，自签证书 SAN 与运维接口都带上它', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tunnel-pubhost-'))
  const stateFile = path.join(dir, 'tunnel-state.json')
  const child = await startRelay({
    PORT: '19124',
    TUNNEL_STATE_FILE: stateFile,
    TUNNEL_PUBLIC_HOST: 'tunnel.example.com',
  })
  const echo = await startEcho()
  let client = null
  try {
    const base = 'http://127.0.0.1:19124'
    client = tunnelClient('ws://127.0.0.1:19124/tunnel', {
      clientId: 'port-forward-pubhost-01',
      deviceName: '域名测试机',
      ports: [{ publicPort: 21055, localPort: echo.port, tls: 'https' }],
    })
    await client.next('tunnel.ready')
    await admin(base, '/admin/api/tunnels/decide', {
      action: 'approve',
      clientId: 'port-forward-pubhost-01',
      publicPort: 21055,
    })
    await client.next('tunnel.approved')

    // 自签证书的 SAN 带上部署者填的域名，不再只有本机名
    const cert = await tlsPeerCert(21055)
    assert.match(String(cert.subjectaltname || ''), /DNS:tunnel\.example\.com/)

    // 控制台读到的策略里也带着同一个域名，用来拼公网访问地址
    const overview = await admin(base, '/admin/api/overview')
    assert.equal(overview.body.tunnels.policy.publicHost, 'tunnel.example.com')
  } finally {
    client?.close()
    echo.server.close()
    await stopRelay(child)
    await rm(dir, { recursive: true, force: true })
  }
})

test('穿透 https：指定 TUNNEL_TLS_CERT_FILE / TUNNEL_TLS_KEY_FILE 时直接用这张证书，不生成自签证书', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tunnel-exttls-'))
  const stateFile = path.join(dir, 'tunnel-state.json')
  const certFile = path.join(dir, 'relay.crt')
  const keyFile = path.join(dir, 'relay.key')
  const issued = generateSelfSignedCertificate({ commonName: 'relay-cert-test', dnsNames: ['relay.test'] })
  await writeFile(certFile, issued.cert)
  await writeFile(keyFile, issued.key)
  const child = await startRelay({
    PORT: '19120',
    TUNNEL_STATE_FILE: stateFile,
    TUNNEL_TLS_CERT_FILE: certFile,
    TUNNEL_TLS_KEY_FILE: keyFile,
  })
  const echo = await startEcho()
  let client = null
  try {
    const base = 'http://127.0.0.1:19120'
    client = tunnelClient('ws://127.0.0.1:19120/tunnel', {
      clientId: 'port-forward-exttls-01',
      deviceName: '正式证书测试机',
      ports: [{ publicPort: 21059, localPort: echo.port, tls: 'https' }],
    })
    await client.next('tunnel.ready')
    await admin(base, '/admin/api/tunnels/decide', {
      action: 'approve',
      clientId: 'port-forward-exttls-01',
      publicPort: 21059,
    })
    await client.next('tunnel.approved')

    const cert = await tlsPeerCert(21059)
    assert.equal(cert.subject.CN, 'relay-cert-test')
    // 指定了现成证书时不应再往默认目录里生成自签证书
    await assert.rejects(readFile(path.join(dir, 'tunnel-tls', 'self-signed.crt'), 'utf8'))
  } finally {
    client?.close()
    echo.server.close()
    await stopRelay(child)
    await rm(dir, { recursive: true, force: true })
  }
})

test('穿透 https：显式指定的证书读不到时记 tls-cert 错误，不偷偷回退成自签证书', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tunnel-misscert-'))
  const stateFile = path.join(dir, 'tunnel-state.json')
  const missingCert = path.join(dir, 'missing.crt')
  const missingKey = path.join(dir, 'missing.key')
  const child = await startRelay({
    PORT: '19121',
    TUNNEL_STATE_FILE: stateFile,
    TUNNEL_TLS_CERT_FILE: missingCert,
    TUNNEL_TLS_KEY_FILE: missingKey,
  })
  const echo = await startEcho()
  let client = null
  try {
    const base = 'http://127.0.0.1:19121'
    client = tunnelClient('ws://127.0.0.1:19121/tunnel', {
      clientId: 'port-forward-misscert-01',
      deviceName: '缺证书测试机',
      ports: [{ publicPort: 21058, localPort: echo.port, tls: 'https' }],
    })
    await client.next('tunnel.ready')
    await admin(base, '/admin/api/tunnels/decide', {
      action: 'approve',
      clientId: 'port-forward-misscert-01',
      publicPort: 21058,
    })
    await client.next('tunnel.approved')

    const deadline = Date.now() + 3000
    let port = null
    while (Date.now() < deadline) {
      const overview = await admin(base, '/admin/api/overview')
      port = overview.body.tunnels.ports.find((item) => item.publicPort === 21058) || null
      if (port?.listenerError) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.match(port?.listenerError || '', /^tls-cert-failed/)
    assert.equal(port?.listener, false)
    // 公网端口没监听，连不上；默认目录和指定路径都没被写进自签证书
    await assert.rejects(tlsPeerCert(21058))
    await assert.rejects(readFile(path.join(dir, 'tunnel-tls', 'self-signed.crt'), 'utf8'))
    await assert.rejects(readFile(missingCert, 'utf8'))
  } finally {
    client?.close()
    echo.server.close()
    await stopRelay(child)
    await rm(dir, { recursive: true, force: true })
  }
})

test('穿透 https：证书文件换新后自动热更新，已监听的公网端口出示新证书', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pilot-tunnel-reloadtls-'))
  const stateFile = path.join(dir, 'tunnel-state.json')
  const certFile = path.join(dir, 'relay.crt')
  const keyFile = path.join(dir, 'relay.key')
  const first = generateSelfSignedCertificate({ commonName: 'relay-cert-old', dnsNames: ['relay.test'] })
  await writeFile(certFile, first.cert)
  await writeFile(keyFile, first.key)
  const child = await startRelay({
    PORT: '19122',
    TUNNEL_STATE_FILE: stateFile,
    TUNNEL_TLS_CERT_FILE: certFile,
    TUNNEL_TLS_KEY_FILE: keyFile,
    TUNNEL_TLS_RELOAD_MS: '200',
  })
  const echo = await startEcho()
  let client = null
  try {
    const base = 'http://127.0.0.1:19122'
    client = tunnelClient('ws://127.0.0.1:19122/tunnel', {
      clientId: 'port-forward-reloadtls-01',
      deviceName: '续期测试机',
      ports: [{ publicPort: 21057, localPort: echo.port, tls: 'https' }],
    })
    await client.next('tunnel.ready')
    await admin(base, '/admin/api/tunnels/decide', {
      action: 'approve',
      clientId: 'port-forward-reloadtls-01',
      publicPort: 21057,
    })
    await client.next('tunnel.approved')
    assert.equal((await tlsPeerCert(21057)).subject.CN, 'relay-cert-old')

    // 模拟续期：同一路径换成一张新证书（CN 更长，size 也跟着变，mtime+size 指纹一定变）
    const second = generateSelfSignedCertificate({ commonName: 'relay-cert-renewed', dnsNames: ['relay.test'] })
    await writeFile(certFile, second.cert)
    await writeFile(keyFile, second.key)

    const deadline = Date.now() + 5000
    let cn = ''
    while (Date.now() < deadline) {
      try {
        cn = (await tlsPeerCert(21057)).subject.CN
      } catch {
        cn = ''
      }
      if (cn === 'relay-cert-renewed') break
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    assert.equal(cn, 'relay-cert-renewed')
  } finally {
    client?.close()
    echo.server.close()
    await stopRelay(child)
    await rm(dir, { recursive: true, force: true })
  }
})
