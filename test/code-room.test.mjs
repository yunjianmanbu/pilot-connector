// 9 位数字房间（桌面端「唯一码直连」的寻址方式）。
// 跑法：cd pilot/pilot-connector && npm test
//
// 规则：唯一码即房间名；电脑端用私有的 codeRoomKey 入房并听房；手机只持有
// 唯一码，可以用唯一码本身作 key 免房间密钥加入（真正的准入是电脑端校验
// 动态密码）。普通房间（非 9 位数字）的手机仍必须带对 roomKey。
// 改 handleHello / ROOM_RE / CODE_ROOM_RE 时必须继续通过。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs')

async function startRelay(env) {
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, BIND: '127.0.0.1', WS_PATH: '/connector', ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`relay did not start: ${output}`)), 10_000)
    const onData = (chunk) => {
      output += chunk.toString('utf8')
      if (output.includes('listening')) {
        clearTimeout(timer)
        resolve()
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`relay exited ${code}: ${output}`))
    })
  })
  await ready
  return child
}

async function stopRelay(child) {
  if (!child || child.exitCode !== null) return
  child.kill()
  await once(child, 'exit').catch(() => {})
}

function waitFor(socket, predicate, ms = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('message', onMessage)
      reject(new Error('timed out waiting for frame'))
    }, ms)
    const onMessage = (raw) => {
      let frame
      try {
        frame = JSON.parse(raw.toString('utf8'))
      } catch {
        return
      }
      if (!predicate(frame)) return
      clearTimeout(timer)
      socket.off('message', onMessage)
      resolve(frame)
    }
    socket.on('message', onMessage)
  })
}

async function open(port) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/connector`)
  await once(socket, 'open')
  return socket
}

/** 握手并等到 ready / error，返回那一帧。 */
async function hello(port, payload) {
  const socket = await open(port)
  const verdict = waitFor(socket, (f) => f.type === 'relay.ready' || f.type === 'relay.error')
  socket.send(JSON.stringify({ type: 'relay.hello', protocol: 1, ...payload }))
  return { socket, verdict: await verdict }
}

const CODE = '908172635'
const CODE_ROOM_KEY = 'codeRoomKeyForUniqueCodeTest0123'
const HOST_INSTANCE = 'host-instance-0000-0000-0000-000000000001'
const HOST_HELLO = { role: 'host', room: CODE, key: CODE_ROOM_KEY, hostInstance: HOST_INSTANCE }

test('手机先到（用唯一码作 key），电脑端随后持私有密钥认领房间，手机重连后帧正常互通', async () => {
  const port = '19031'
  const relay = await startRelay({ PORT: port })
  try {
    const phone = await hello(port, { role: 'phone', room: CODE, key: CODE })
    assert.equal(phone.verdict.type, 'relay.ready')
    // 手机先到只创建了空密钥占位房间；电脑端持私有密钥后到，认领房间。
    const reset = waitFor(phone.socket, (f) => f.type === 'relay.error')
    const host = await hello(port, HOST_HELLO)
    assert.equal(host.verdict.type, 'relay.ready')
    // 电脑进程刚上线，中继会要求先到的手机重连一次以对新主通道认证。
    const error = await reset
    assert.match(String(error.message), /电脑已重新连接/)
    phone.socket.close()

    const again = await hello(port, { role: 'phone', room: CODE, key: CODE })
    assert.equal(again.verdict.type, 'relay.ready')
    const opened = await waitFor(host.socket, (f) => f.type === 'relay.peer-open')
    assert.ok(opened.cid)

    const toHost = waitFor(host.socket, (f) => f.type === 'relay.frame')
    again.socket.send(
      JSON.stringify({ type: 'relay.frame', data: { type: 'pair.join', lookup: 'x' } })
    )
    const forwarded = await toHost
    assert.deepEqual(forwarded.data, { type: 'pair.join', lookup: 'x' })

    const toPhone = once(again.socket, 'message').then(([raw]) => JSON.parse(raw.toString('utf8')))
    host.socket.send(
      JSON.stringify({
        type: 'relay.send',
        cid: forwarded.cid,
        data: { type: 'pair.accepted' }
      })
    )
    assert.deepEqual(await toPhone, { type: 'pair.accepted' })
    again.socket.close()
    host.socket.close()
  } finally {
    await stopRelay(relay)
  }
})

test('电脑端先到（持私有密钥），手机用唯一码本身作 key 免房间密钥入房', async () => {
  const port = '19032'
  const relay = await startRelay({ PORT: port })
  try {
    const host = await hello(port, HOST_HELLO)
    assert.equal(host.verdict.type, 'relay.ready')
    const phone = await hello(port, { role: 'phone', room: CODE, key: CODE })
    assert.equal(phone.verdict.type, 'relay.ready')
    const opened = await waitFor(host.socket, (f) => f.type === 'relay.peer-open')
    assert.ok(opened.cid)
    phone.socket.close()
    host.socket.close()
  } finally {
    await stopRelay(relay)
  }
})

test('9 位房间里的手机换成别的 key 仍被拒绝', async () => {
  const port = '19033'
  const relay = await startRelay({ PORT: port })
  try {
    const host = await hello(port, HOST_HELLO)
    assert.equal(host.verdict.type, 'relay.ready')
    const phone = await hello(port, {
      role: 'phone',
      room: CODE,
      key: 'notTheUniqueCode012345678901'
    })
    assert.equal(phone.verdict.type, 'relay.error')
    host.socket.close()
  } finally {
    await stopRelay(relay)
  }
})

test('另一个实例冒充 host 无法踢掉在线电脑，原连接继续转发', async () => {
  const port = '19035'
  const relay = await startRelay({ PORT: port })
  try {
    const host = await hello(port, HOST_HELLO)
    assert.equal(host.verdict.type, 'relay.ready')
    const phone = await hello(port, { role: 'phone', room: CODE, key: CODE })
    assert.equal(phone.verdict.type, 'relay.ready')
    const opened = await waitFor(host.socket, (f) => f.type === 'relay.peer-open')
    assert.ok(opened.cid)

    // 只知道唯一码的人另起一个 host 连接：既不该踢掉原电脑，也不该打断手机。
    const attacker = await hello(port, {
      role: 'host',
      room: CODE,
      key: 'attackerChosenRoomKey0123456789',
      hostInstance: 'attacker-instance-0000-0000-0000-000000000002'
    })
    assert.equal(attacker.verdict.type, 'relay.error')
    assert.equal(attacker.verdict.fatal, false)
    assert.match(String(attacker.verdict.message), /已有电脑在连接/)

    // 原电脑与手机通道都还在：手机发的帧仍由原电脑收到。
    const toHost = waitFor(host.socket, (f) => f.type === 'relay.frame')
    phone.socket.send(
      JSON.stringify({ type: 'relay.frame', data: { type: 'pair.join', lookup: 'y' } })
    )
    const forwarded = await toHost
    assert.deepEqual(forwarded.data, { type: 'pair.join', lookup: 'y' })
    host.socket.close()
    phone.socket.close()
  } finally {
    await stopRelay(relay)
  }
})

test('同一桌面实例的 relay-socket 重连可替换自己的旧连接', async () => {
  const port = '19036'
  const relay = await startRelay({ PORT: port })
  try {
    const first = await hello(port, HOST_HELLO)
    assert.equal(first.verdict.type, 'relay.ready')
    const replaced = waitFor(first.socket, (f) => f.type === 'relay.error')
    const second = await hello(port, HOST_HELLO)
    assert.equal(second.verdict.type, 'relay.ready')
    const error = await replaced
    assert.equal(error.fatal, true)
    assert.match(String(error.message), /新的主机通道/)
    second.socket.close()
  } finally {
    await stopRelay(relay)
  }
})

test('唯一码房间的 host 不带实例标识会被拒绝', async () => {
  const port = '19037'
  const relay = await startRelay({ PORT: port })
  try {
    const host = await hello(port, { role: 'host', room: CODE, key: CODE_ROOM_KEY })
    assert.equal(host.verdict.type, 'relay.error')
    assert.match(String(host.verdict.message), /主机标识/)
  } finally {
    await stopRelay(relay)
  }
})

test('普通房间的手机免密钥入房仍被拒绝（回归）', async () => {
  const port = '19034'
  const relay = await startRelay({ PORT: port })
  try {
    const room = 'roomForCodeRegressionTest01'
    const host = await hello(port, { role: 'host', room, key: CODE_ROOM_KEY })
    assert.equal(host.verdict.type, 'relay.ready')
    const phone = await hello(port, { role: 'phone', room, key: room })
    assert.equal(phone.verdict.type, 'relay.error')
    host.socket.close()
  } finally {
    await stopRelay(relay)
  }
})
