// 通道预算：能开多少条通道由本机资源算出来，不是照抄一个默认值。
// 跑法：cd pilot/pilot-connector && npm test
//
// 这组用例守的是「开放通道不能以挤占同机 nginx / 站点 / SSH 为代价」这条线：
// 改 capacity.mjs 的系数、硬顶或夹紧逻辑时必须继续通过。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planCapacity, describeCapacity } from '../capacity.mjs'

const MB = 1024 * 1024
const GB = 1024 * MB

test('小机器上预算跟着缩，不会按大机器的默认值开通道', () => {
  const plan = planCapacity({ cpus: 1, freeMemBytes: 256 * MB, nofile: 1024 })
  assert.ok(plan.maxRooms < 2000, `1 核 256M 不该开 ${plan.maxRooms} 条通道`)
  assert.ok(plan.memoryBudgetMiB <= 65, '内存预算应压到 64 MiB 起')
  assert.ok(plan.maxPerIp >= 64 && plan.maxPerIp <= 512)
})

test('2 核 3.6G 的机型：CPU 与 fd 先到顶，每 IP 放到 128', () => {
  const plan = planCapacity({ cpus: 2, freeMemBytes: 2.4 * GB, nofile: 65535 })
  assert.equal(plan.maxRooms, 10000)
  assert.equal(plan.maxPerIp, 128)
  assert.ok(plan.memoryBudgetMiB <= 512, '内存预算不超过 512 MiB')
})

test('fd 紧张时 fd 成为上限，而不是内存', () => {
  const plan = planCapacity({ cpus: 8, freeMemBytes: 32 * GB, nofile: 4096 })
  assert.equal(plan.maxRooms, Math.floor(2048 / 3))
  assert.ok(plan.cpuRooms > plan.maxRooms)
  assert.ok(plan.memoryRooms > plan.maxRooms)
})

test('把上限调超预算时夹回预算，并标记 clamped', () => {
  const plan = planCapacity({
    cpus: 2,
    freeMemBytes: 2.4 * GB,
    nofile: 65535,
    requestedRooms: 999999,
    requestedPerIp: 100000,
  })
  assert.equal(plan.maxRooms, 10000, '调大不能突破本机预算')
  assert.equal(plan.clamped.rooms, true)
  assert.equal(plan.maxPerIp, plan.maxRooms, '每 IP 上限不会超过房间总数')
  assert.equal(plan.clamped.perIp, true)
})

test('往下调照办，0 仍是「关闭每 IP 上限」的老语义', () => {
  const small = planCapacity({
    cpus: 2,
    freeMemBytes: 2.4 * GB,
    nofile: 65535,
    requestedRooms: 300,
    requestedPerIp: 8,
  })
  assert.equal(small.maxRooms, 300)
  assert.equal(small.maxPerIp, 8)
  assert.equal(small.clamped.rooms, false)

  const off = planCapacity({ cpus: 2, freeMemBytes: 2.4 * GB, nofile: 65535, requestedPerIp: 0 })
  assert.equal(off.maxPerIp, 0, 'MAX_CONNECTIONS_PER_IP=0 必须关闭上限')
})

test('预算里没有时间阀值：通道不会因为挂了多少天被清掉', () => {
  const plan = planCapacity({ cpus: 2, freeMemBytes: 2.4 * GB, nofile: 65535 })
  assert.equal('staleDays' in plan, false, '满载只按最久未使用释放，不存在天数阀值')
})

test('启动日志带上每一项的依据，方便在服务器上核对', () => {
  const text = describeCapacity(planCapacity({ cpus: 2, freeMemBytes: 2.4 * GB, nofile: 65535 }))
  assert.match(text, /rooms=10000/)
  assert.match(text, /perIp=128/)
  assert.match(text, /evict=lru/)
  assert.match(text, /memoryRooms=\d+ fdRooms=\d+ cpuRooms=\d+/)
})
