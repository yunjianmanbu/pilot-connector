# 更新记录

Pilot Connector 是桌面端与手机之间的自建盲转发中继。它只按房间转发 WebSocket 帧：不存储消息，
也不持有端到端密钥。

**官方提供一条共享中继供试用**（`wss://pilot.medpilot.cc/connector`，资源有限、不承诺稳定性）。要长期跨网络连到手机，请自己部署。

本文件手工维护：发版时在顶部加一条。更早的历史见
[Releases 页](https://github.com/yunjianmanbu/pilot-connector/releases) 与官网更新记录
（<https://pilot.medpilot.cc/zh.html>）。

英文版：[CHANGELOG.md](CHANGELOG.md)

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循
[语义化版本](https://semver.org/lang/zh-CN/)。每个版本都需要 Node.js >= 22.12。

## [0.6.0] - 2026-12-24

### 新增

- **TURN 临时凭据端点** `GET /turn-credentials`：给 WebRTC 远程桌面发一次性账号，算法与
  coturn 的 `use-auth-secret` 一致（`username = "<过期秒>:<随机 id>"`，
  `credential = base64(HMAC-SHA1(secret, username))`）。由 `TURN_SHARED_SECRET` 开关，
  留空时回 404，老部署行为不变；同一来源每分钟 20 次上限（`TURN_CREDENTIALS_PER_MINUTE`）。
- `TURN_HOST` / `TURN_URLS` / `TURN_TTL_SECONDS` 三个环境变量，install.sh 与 systemd unit 同步。

### 文档

- README（中英）补 TURN 环境变量表与 coturn 配置要点；`deploy/nginx-connector.conf` 与
  install.sh 生成的 nginx 配置都加了 `/turn-credentials` 的 location。

## [0.5.0] - 2026-12-14

### 新增

- **9 位数字唯一码房间**：桌面端「远程连接」改为 9 位唯一码 + 每 5 分钟轮换的 6 位动态密码，
  唯一码即中继房间名，手机凭唯一码本身作密钥即可入房（普通房间仍要求房间密钥匹配）。
- **唯一码房间的电脑端保护**：同一个唯一码房间已有电脑在线时，只有同一桌面实例
  （`hostInstance` 一致）的 `relay-socket` 重连能替换旧连接；其他连接（包括只拿到唯一码
  的人用任意密钥自称 host）只收到非致命 `relay.error`，原电脑与手机通道不受影响，
  已建立的连接不会被打断。

### 变更

- **满载不再按天断连，改为按最久未使用（LRU）释放**：一条通道挂多久都保留，中继里没有
  「闲置超过 N 天」的定时器；只有房间数或单来源连接数真的用光时，才释放 `lastActiveAt`
  最早的那条（房间与每 IP 连接同一规则），刚建立、刚转发过帧的排在后面。
- **移除 `RELAY_STALE_DAYS`**：不再有按天阀值的环境变量，`capacity` 预算里也没有 `staleDays`，
  启动日志由 `stale=7d` 改为 `evict=lru`（`install.sh` 不再往 unit 写这项）。
- `/healthz` 固定报 `capacity.evictPolicy: 'lru'`，`evicted.rooms` / `evicted.sockets` 为累计
  释放数；`capacity.oldestIdleMs` 只用于观察，不参与判定。

## [0.4.0] - 2026-11-30

### 新增

- **流量闸门：不允许借中继搬大文件**。四道闸门都是可配的，默认为：单帧 1 MiB
  （`RELAY_MAX_FRAME_BYTES`，ws 层 `maxPayload` 以 `1009` 断开）、每房间 64 MiB/分钟
  （`RELAY_ROOM_MB_PER_MIN`）、每来源地址 128 MiB/分钟（`RELAY_IP_MB_PER_MIN`）、15 秒内
  不握手就断（`RELAY_AUTH_TIMEOUT_MS`，`4008`）。后三项越界都发 `relay.error` + `4010`，
  文案说明是哪个维度、多少 MiB/分钟，并提示大文件走局域网直连。限的是**速率**不是总量：
  手机端文件传输按 128 KiB 分片，1 MiB 单帧对正常业务是宽松的。
- **越界封禁**：同一来源在一个计费窗口内累计 5 次超出流量上限，就暂停接入 30 分钟；
  封禁在 upgrade 阶段直接丢 socket，不建 WebSocket，反复重连调参的脚本只会把自己锁在外面。
- **离线暂存按字节限额**：host 不在时暂存的控制帧除条数外还受 256 KiB 总字节限制，
  否则 32 帧 × 1 MiB 就是单房间 32 MiB 的内存开口。
- `/healthz` 新增 `policy`（当前生效的四个闸门值）与 `abuse`（`bandwidth` / `banned` /
  `authTimeout` / `pendingDropped` / `bannedSources`），启动日志多一行闸门依据。

### 变更

- `install.sh` 把四个闸门变量透传进 unit（留空则不写，由 `server.mjs` 用默认值并在启动日志打印），
  `--help` 里列出全部选项。
- 转发路径、盲中继承诺、房间隔离与协议不变；手机端与桌面端无需更新（`4010` 按普通网络中断退避）。

### 修复

- 环境变量读数的默认值写错过一次：`Number(undefined)` 得到 `NaN`，乘出来的 0 被当成「用户显式关闭」，
  闸门静默变成「任何帧都超限」。改为显式判空并区分 `0 = 关闭` 与「非法/未设 = 默认」。
- `flushPending` 在清空暂存队列时把要发送的数组一起清掉了，导致电脑重连后挂起的帧一帧都发不出去。

## [0.3.0] - 2026-11-30

### 新增

- **通道容量按本机资源算**：新增 `capacity.mjs`，启动时按 CPU 核数、空闲内存与单进程 fd
  上限算出房间上限与每来源地址上限，取三者最小值。2 核 / 3.6 G 的机器上（内存预算 256 MiB、
  先扣 64 MiB 进程基线）得到 `MAX_ROOMS=8192`、`MAX_CONNECTIONS_PER_IP=104`，不再是一个拍脑袋的
  默认值。Node 没有 `process.getrlimit`，fd 上限改从 `/proc/self/limits` 读，报出的是真实生效值。
- **满载时先清理七天不在线的连接**：房间满或单个 IP 满时，先回收「超过
  `RELAY_STALE_DAYS`（默认 7 天）没有任何业务往来」的连接，当天没有超期连接才拒绝新连接。
  计数依据是应用层帧，心跳不算业务。
- `/healthz` 新增 `capacity`（上限、预算、最久空闲时长、是否被夹紧）与 `evicted`
  （累计回收的房间/连接数），不含任何房间标识。

### 变更

- `MAX_ROOMS` / `MAX_CONNECTIONS_PER_IP` 显式指定时**只能往下调**；超过本机预算会被夹回，并在
  启动日志与 `capacity.clamped` 中标记。要真正开更多通道，只能换机器或调高
  `RELAY_MEMORY_BUDGET_MB`。`MAX_CONNECTIONS_PER_IP=0` 保留关闭上限的旧语义。
- `install.sh` 生成的 unit 新增 `LimitNOFILE=65535`（默认 soft limit 1024 只能开 170 条通道）
  与 `MemoryHigh=256M` / `MemoryMax=384M`：cgroup 层再上一道闸，万一有泄漏只会杀死中继自己，
  不会把同机的 nginx 与站点拖进 OOM。两项都只作用于中继进程，不占其它服务的额度。
- 启动日志多一行容量依据，运营商可以直接对照内存/fd/CPU 哪项先到顶。
- 转发路径、盲中继承诺与协议不变。

## [0.2.3] - 2026-11-20

### 新增

- **L1 准入码与随机连接路径。** 安装脚本自动生成 `home:<随机>` 准入码与 `/c/<随机>` 路径，并打印
  整条连接串。
- 中继在创建房间之前校验准入码，码不对以 `4009` 拒绝；`/healthz` 暴露 `anonymous` 与 `rejected`
  计数。

### 变更

- `RELAY_ACCESS_STRICT` 默认为 `0`：只记录不带码的连接，不拦截。确认各端都升级后再改成 `1`，
  避免升级过程中把自己锁在门外。
- 转发路径、盲中继承诺与协议不变。

## [0.2.2] - 2026-11-19

### 新增

- 按来源限制连接数：默认同一地址最多 64 个并发连接，超过就拒绝升级
  （`MAX_CONNECTIONS_PER_IP`，设为 `0` 关闭限制）。
- 来源切断开关：`RELAY_BLOCK_IPS` 里列出的地址在握手阶段直接丢弃。
- `/healthz` 报告 `sources` 与 `blockedSources`，运营方可以直接看出哪个来源值得切断。

### 变更

- 压缩包里现在带 `LICENSE`、`NOTICE` 与 `RESPONSIBLE_USE.md`，`README.md` 里的链接指向包内副本，
  不再指向仓库根目录。
- 不存储消息、不托管密钥、协议不变。

## [0.2.1] - 2026-11-19

### 新增

- 按房间转发，不存储消息、不托管密钥。
- systemd 单元、nginx 反向代理示例与一行安装脚本。
- 每个压缩包都有配套的 `.sha256`。
