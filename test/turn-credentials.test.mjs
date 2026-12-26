// TURN 临时凭据端点：`GET /turn-credentials` 给 WebRTC 远程桌面发一次性账号。
// 算法必须与 coturn 的 `use-auth-secret` 一致——username 是「过期秒:随机 id」，
// credential 是 HMAC-SHA1(secret, username) 的 base64。没配密钥的老部署要回 404，
// 不能因为这次改动让任何现存中继改变行为。
// 跑法：cd pilot/pilot-connector && npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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

function get(port, pathname, headers = {}) {
  return fetch(`http://127.0.0.1:${port}${pathname}`, { headers }).then(async (response) => ({
    status: response.status,
    origin: response.headers.get('access-control-allow-origin'),
    cache: response.headers.get('cache-control'),
    body: await response.json(),
  }))
}

const PORT_UNCONFIGURED = 19061
const PORT_CONFIGURED = 19062
const PORT_LIMITED = 19063
const SECRET = 'test-turn-shared-secret-0123456789'

test('/turn-credentials：没配密钥的中继回 404，/capacity 不受影响', async () => {
  const relay = await startRelay({ PORT: String(PORT_UNCONFIGURED) })
  try {
    const answer = await get(PORT_UNCONFIGURED, '/turn-credentials')
    assert.equal(answer.status, 404)
    assert.equal(answer.body.ok, false)
    const capacity = await get(PORT_UNCONFIGURED, '/capacity')
    assert.equal(capacity.status, 200)
    assert.equal(capacity.body.ok, true)
  } finally {
    relay.kill()
  }
})

test('/turn-credentials：发出 coturn use-auth-secret 能复算的临时账号', async () => {
  const relay = await startRelay({
    PORT: String(PORT_CONFIGURED),
    TURN_SHARED_SECRET: SECRET,
    TURN_HOST: 'turn.example.com',
  })
  try {
    const before = Math.floor(Date.now() / 1000)
    const answer = await get(PORT_CONFIGURED, '/turn-credentials')
    assert.equal(answer.status, 200)
    assert.equal(answer.origin, '*')
    assert.equal(answer.cache, 'no-store')
    const { urls, username, credential, ttl } = answer.body
    assert.deepEqual(urls, ['stun:turn.example.com:3478', 'turn:turn.example.com:3478?transport=udp'])
    assert.equal(ttl, 600)

    // username 的第一段就是过期时间，落在 [现在+ttl-5, 现在+ttl+5] 里
    const [expiry, id] = username.split(':')
    const expiresAt = Number(expiry)
    assert.ok(Number.isFinite(expiresAt), `username 第一段应为数字：${username}`)
    assert.ok(expiresAt >= before + ttl - 5 && expiresAt <= before + ttl + 5, `过期时间不对：${username}`)
    assert.match(id, /^[0-9a-f]{12}$/)

    // coturn 那一侧会这么算：base64(HMAC-SHA1(secret, username))
    const expected = createHmac('sha1', SECRET).update(username).digest('base64')
    assert.equal(credential, expected)

    // 每次领的账号都不同，不能出现可复用的固定账号
    const second = await get(PORT_CONFIGURED, '/turn-credentials')
    assert.notEqual(second.body.username, username)
  } finally {
    relay.kill()
  }
})

test('/turn-credentials：同一个来源超出每分钟配额回 429', async () => {
  const relay = await startRelay({
    PORT: String(PORT_LIMITED),
    TURN_SHARED_SECRET: SECRET,
    TURN_URLS: 'turn:turn.example.com:3478?transport=udp',
    TURN_CREDENTIALS_PER_MINUTE: '3',
  })
  try {
    const statuses = []
    for (let index = 0; index < 4; index += 1) {
      const answer = await get(PORT_LIMITED, '/turn-credentials')
      statuses.push(answer.status)
    }
    assert.deepEqual(statuses, [200, 200, 200, 429])
  } finally {
    relay.kill()
  }
})
