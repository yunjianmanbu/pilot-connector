# Pilot Connector

[English](README.md) | **中文**

[![CI](https://github.com/yunjianmanbu/pilot-connector/actions/workflows/ci.yml/badge.svg)](https://github.com/yunjianmanbu/pilot-connector/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/yunjianmanbu/pilot-connector?color=blue)](https://github.com/yunjianmanbu/pilot-connector/releases)
[![Discussions](https://img.shields.io/badge/discussions-open-2ea44f.svg)](https://github.com/yunjianmanbu/pilot/discussions)

**官网与下载：** <https://pilot.medpilot.cc/zh.html#connector-download> —— 截图、演示视频与各平台安装包。

**更新记录：** [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md) —— 每个版本改了什么，最新的在最上面。

Pilot 手机连接的云端盲中继。它只按房间转发 WebSocket 帧，不保存消息，也不持有端到端密钥。
**官方只开放一条共享中继供试用**（`wss://pilot.medpilot.cc/connector`，与官网共用一台服务器、资源有限、
不承诺稳定性）；长期使用请按下面的步骤自建。

> **运营方与用户：** 只给自己拥有或已获授权的设备用。项目政策、禁止用途、
> 滥用举报渠道（`[ABUSE]`）与运营方可用的断流开关见 [`RESPONSIBLE_USE.md`](../community/RESPONSIBLE_USE.md)。

![Pilot Connector 动起来：盲中继，以及三种跑法](docs/social/zh/demo.gif)

## 下载

- Linux：<https://download.medpilot.cc/pilot/connector/pilot-connector-0.2.3-linux.tar.gz>
- Windows：<https://download.medpilot.cc/pilot/connector/pilot-connector-0.2.3-windows.zip>
- 一键安装脚本：<https://download.medpilot.cc/pilot/connector/install.sh>

两个包都包含 `server.mjs`、`ws` 依赖、systemd / nginx 示例，以及文档里引用的 `LICENSE` /
`NOTICE` / `RESPONSIBLE_USE.md`；需要 Node.js >= 22.12。
安装包旁提供同名 `.sha256`，下载后可自行校验。

## 云服务器一键安装（Ubuntu / Debian）

在云服务器上以 root 执行（域名需已解析到该服务器，并开放 80/443）：

```bash
curl -fsSL https://download.medpilot.cc/pilot/connector/install.sh \
  | sudo bash -s -- --domain relay.example.com --email you@example.com
```

脚本会：

1. 缺少 Node.js 22.12+ 时自动安装；
2. 下载中继器并校验 SHA-256；
3. 创建 `pilot` 系统用户、`/opt/pilot-connector` 与 systemd 服务；
4. 生成一条随机 WebSocket 路径与一条准入码，配置 nginx 把这条路径反向代理到 `127.0.0.1:8789`；
5. 用 certbot 申请 HTTPS 证书，最后输出整条连接串 `wss://relay.example.com/c/<随机值>#k=<准入码>`。

把输出的**整条**连接串（包括 `#k=` 之后的部分）填到 Pilot 的「手机连接 → 自建中继器 → 中继地址」。
屏幕上只显示不含准入码的地址，码存在设置里，不会随截图或日志外泄。

默认 `RELAY_ACCESS_STRICT=0`：码先只记录不拦截，等其他设备都升级完再改成 1。

没有域名时可以只在本机启动：

```bash
curl -fsSL https://download.medpilot.cc/pilot/connector/install.sh | sudo bash
```

之后自行用 nginx / Caddy 配置 TLS，再填写脚本输出的整条 `wss://.../c/<随机值>#k=<准入码>`。

## 手动启动

![中继的三种跑法](docs/diagrams/zh/deploy.png)

```bash
npm install --omit=dev
PORT=8789 BIND=127.0.0.1 WS_PATH=/c/9f3a2c7e18b46d05af3c72e95d1406b8 \
  RELAY_ACCESS_KEYS=home:7d1c9e04aa0b4f1e8c2d5b6a7f8091c3 node server.mjs
  # 配了 coturn 的中继：/turn-credentials 发临时账号
  TURN_SHARED_SECRET=$(openssl rand -hex 32) TURN_HOST=relay.example.com node server.mjs
```

健康检查：`curl http://127.0.0.1:8789/healthz`

滥用止损开关的回归（需要先 `npm install`）：

```bash
npm test    # 12 个用例：按来源 IP 连接上限 / IP 黑名单 / 握手失败不占额 / 上限关闭 / 准入码与随机路径
```

环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口（安装脚本默认 `8789`） |
| `BIND` | `127.0.0.1` | 监听地址，建议只监听回环并由 nginx 反代 |
| `WS_PATH` | `/connector` | WebSocket 升级路径。安装脚本默认生成 `/c/<32 位十六进制>`，让扫描器找不到入口 |
| `HOST_GRACE_MS` | `30000` | 电脑端断开后保留手机连接的宽限期 |
| `MAX_CONNECTIONS_PER_IP` | 按机型算（64–512） | 同一来源地址并发连接上限（`0` 关闭）。默认值由本机资源推出，见下文「通道容量」 |
| `MAX_ROOMS` | 按机型算 | 同时存在的房间（通道）上限。显式指定只能往下调，超出预算会被夹回预算值 |
| `RELAY_MEMORY_BUDGET_MB` | 自动（≤512） | 通道内存预算上限，默认取空闲内存的 20% 且不超过 512 MiB；先扣 64 MiB 进程基线再折算房间数 |
| `RELAY_BLOCK_IPS` | 空 | 在 upgrade 阶段直接拒给的来源地址，逗号分隔 |
| `RELAY_ACCESS_KEYS` | 空 | L1 准入码，`id:secret` 形式（secret 至少 16 字符），多条用逗号分隔。带 id 才能单独吊销一台设备 |
| `RELAY_ACCESS_STRICT` | `0` | `0` 只把无码连接计入 `/healthz.access.anonymous` 并在日志里记一行；`1` 直接以 `4009` 拒绝。开了它却没配 `RELAY_ACCESS_KEYS` 时中继拒绝启动 |
| `TURN_SHARED_SECRET` | 空 | TURN 临时凭据的共享密钥（coturn 的 `static-auth-secret` 同一个值）。空 = 不提供 TURN，`/turn-credentials` 回 404 |
| `TURN_HOST` | 空 | 中继机的公网地址或域名，用来拼默认的 `stun:<host>:3478` 与 `turn:<host>:3478?transport=udp` |
| `TURN_URLS` | 由 `TURN_HOST` 派生 | 逗号分隔的 ICE 服务器列表，填了就忽略 `TURN_HOST` |
| `TURN_TTL_SECONDS` | `600` | 临时账号有效期，夹在 60–3600 |
| `TURN_CREDENTIALS_PER_MINUTE` | `20` | 同一来源每分钟能领几次 TURN 账号（公开端点，不设闸门等于把转发带宽敞开）；`0` 关闭 |

### TURN 临时凭据（WebRTC 远程桌面）

`GET /turn-credentials` 发一次性账号，算法与 coturn 的 `use-auth-secret` 一致：
`username = "<过期 unix 秒>:<12 位随机 hex>"`，`credential = base64(HMAC-SHA1(secret, username))`。
中继自己不存账号，过期由 coturn 按 username 里的时间戳校验。返回：

```json
{ "ok": true, "urls": ["stun:relay.example.com:3478"], "username": "1790000000:a1b2c3d4e5f6", "credential": "…", "ttl": 600 }
```

没配 `TURN_SHARED_SECRET` 回 404，配了密钥但既没 `TURN_URLS` 也没 `TURN_HOST` 回 503。
同机 coturn 的配置要点：`use-auth-secret`、`static-auth-secret` 取同一个密钥、
`external-ip` 写公网地址（NAT 后面的机器必填）、relay 端口段收窄（`min-port` / `max-port`）。

### 通道容量

能开多少条通道不照抄默认值，而是启动时按**本机资源**算出来（`capacity.mjs`）：

| 约束 | 算法 | medpilot.cc 实测（2 核 / 3.6 G，2026-11-30） |
| --- | --- | --- |
| 内存 | 空闲内存的 20%，封顶 512 MiB；先扣掉 64 MiB 进程基线，剩下的按每房间 24 KiB 算（实测 24,027 B） | 显式给 256 MiB → 扣基线后 192 MiB → 8192 房间 |
| fd | 单进程 `nofile` 的一半，每房间 3 个 | systemd 默认 soft limit 1024 → 只剩 170 房间；unit 里 `LimitNOFILE=65535` 后 → 10922 |
| CPU | 每核 5000 房间（常驻连接近乎不耗 CPU，转发才是开销） | 2 核 → 10000 房间 |

生产机上线时显式给中继 256 MiB 内存硬顶（`RELAY_MEMORY_BUDGET_MB=256`，约为可用内存 2.6 GB
的 10%），三项取最小值，于是 **`MAX_ROOMS=8192`、`MAX_CONNECTIONS_PER_IP=104`**：

```
capacity rooms=8192 perIp=104 evict=lru memory=256MiB fd=32767 (limits: memoryRooms=8192 fdRooms=10922 cpuRooms=10000)
```

三个约束各自的依据：

- **内存**：这台机器 swap 只剩 63 MiB，所以预算不交给 `os.freemem()` 的瞬时值决定，而是写死
  256 MiB。8192 条通道按实测约 197 MiB，加 67 MiB 基线仍在 256 MiB 上下，同机的 nginx 与站点
  不受影响。
- **fd**：systemd 默认 soft limit 是 1024，不显式设置时中继只能开 170 条通道——`install.sh`
  生成的 unit 因此带 `LimitNOFILE=65535`（每进程限制，不占 nginx / SSH 的额度）。Node 没有
  `process.getrlimit`，中继改从 `/proc/self/limits` 读，所以这里报的是真实生效值 32767 而不是默认 8192。
- **CPU**：2 核 → 10000，先于内存到顶之前放宽，实际卡住容量的是内存那一项。

unit 里还有一道 cgroup 闸门：`MemoryHigh=256M`、`MemoryMax=384M`。预算算的是中继自己切分的
房间内存，这一层兜的是「万一有泄漏」——到时被杀的只有中继进程，不会把这台机只剩 63 MiB
swap 而把 nginx 与站点一起拖进 OOM 黑洞。

反向代理那一侧的开销也要算进来（同机 nginx 没有 `limit_conn`，`worker_connections 51200` × 2
worker）：8192 条通道在 nginx 上是 16384 条客户端连接 + 16384 条上游连接，约占连接总额度的
32%，额外内存约 260 MiB。与中继自己的 256 MiB 相加，仍在这台机 2.5 GB 可用内存之内，
所以「开发通道」没有牺牲同机的站点访问。

`MAX_ROOMS` / `MAX_CONNECTIONS_PER_IP` 显式指定时**只能往下调**：超过预算会被夹回并在启动
日志与 `capacity.clamped` 里标出。要真正开更多，只能换机器或加大 `RELAY_MEMORY_BUDGET_MB`
（只调内存这一项，仍然不会挤占同机其他服务）。`MAX_CONNECTIONS_PER_IP=0` 保留旧语义，关闭按来源的上限。

### 满载时按最久未使用释放，不按天断连

一条通道挂多久都不会因为时间被清掉：中继里没有「闲置超过 N 天」的定时器，也没有这个环境变量。
只有真的没有空位（房间数到 `MAX_ROOMS`，或某个出口 IP 到 `MAX_CONNECTIONS_PER_IP`）时才释放：

- 先释放**最久没有业务往来**的那条（`lastActiveAt` 最早的先走），刚建立、刚转发过帧的排在后面。
- 业务往来按**应用层帧**算（`relay.frame` / `relay.send` / 手机侧的 `ping`）；ws 心跳只证明
  socket 还活着，不刷新使用时间，所以挂着一周没转发过一帧的通道算最久未用。
- 房间满：释放最久未用的房间，给两端发 `relay.error` 并以 `4006` 关闭；房间全被占着才拒绝新房间
  （`4009 连接器繁忙`）。
- 单 IP 满：先释放这个地址下最久未用的 socket，仍然满才在 upgrade 阶段丢弃。
- 回收只在**满载时**发生，平时不会主动赶人；`/healthz.evicted` 给出累计释放数（`rooms` /
  `sockets`），`capacity.evictPolicy` 固定是 `lru`，`capacity.oldestIdleMs` 只是最久空闲时长，
  供观察，不参与任何判断。

### 流量闸门：不允许借中继搬大文件

中继是给配对后同步消息、传照片与备份用的，不是免费网盘。0.4.0 起有四道闸门，默认值都偏保守，**自建者可
以放大或关闭**（环境变量，写进 unit 或直接启动时给）：

| 闸门 | 默认 | 变量 | 越界后的行为 |
| --- | --- | --- | --- |
| 单帧大小 | 1 MiB | `RELAY_MAX_FRAME_BYTES` | ws 层 `maxPayload` 直接以 `1009` 断开 |
| 每房间字节 | 64 MiB/分钟 | `RELAY_ROOM_MB_PER_MIN` | `relay.error` + `4010` 断开该连接 |
| 每来源字节 | 128 MiB/分钟 | `RELAY_IP_MB_PER_MIN` | 同上，按客户端 IP（反代取 `X-Forwarded-For` 最后一项） |
| 握手时限 | 15 秒 | `RELAY_AUTH_TIMEOUT_MS` | 连上却不发 `relay.hello` 的以 `4008` 断开 |
| 每连接帧数 | 900 帧/分钟 | `RELAY_MAX_MESSAGES_PER_MINUTE` | `close 4008`（`rate limit`）；0 = 关闭这一道，字节闸门仍生效 |

几点设计取向：

- **限的是速率，不是总量**。手机端文件传输按 128 KiB 分片（`pilot-link/lib/files.js`），base64 后约
  175 KiB，所以 1 MiB 单帧对正常业务是宽松的。真正需要挡住的是「把大文件切成一万个小帧持续往外推」。
  64 MiB/分钟约等于 1 MiB/s，100 MB 的文件传一分半，但一个恶意源最多只能吃 2 MiB/s，
  抢不走同机 nginx 与站点的带宽。
- **同一来源一个窗口内越界 5 次就暂停接入 30 分钟**，在 upgrade 阶段直接丢 socket，不建 WebSocket。
  脚本反复重连调参只会把自己锁在外面；正常用户最多等一个计费窗口。
- **host 离线时的暂存也有字节上限**（256 KiB）。否则 32 帧 × 1 MiB 就是单房间 32 MiB 的内存开口。
- 设 `0` 关闭对应维度（自建且只给自己用时合理）。关闭后 `/healthz.policy` 里那一项会显示 0。
- `/healthz` 新增两段：`policy`（当前生效的闸门值）与 `abuse`（`bandwidth` / `banned` /
  `authTimeout` / `pendingDropped` / `bannedSources` 计数），用来判断是不是正在被人当带宽用。

```bash
# 自建自用、想完整传大文件：把速率闸门放得很宽（仍保留单帧上限）
RELAY_ROOM_MB_PER_MIN=2048 RELAY_IP_MB_PER_MIN=4096 node server.mjs
```

客户端表现：收到 `4010` 时 `relay.error` 会带原因（「这条通道的中继流量已超过每分钟 64 MiB，
大文件请走局域网直连」），手机端按网络中断处理并退避重连，不会无限重试打满闸门。

## 准入码与随机路径

公网中继被贴进博客、群聊之后，最现实的风险不是有入侵者，而是地址变成了
免费带宽。中继 0.2.3 加了一道 **L1 准入码**，刻意做得很轻：

- 连接串形如 `wss://relay.example.com/c/9f3a…#k=home:7d1c9e04…`。`#k=` 之后是
  准入码，安装脚本（`install.sh` / `install.ps1`）默认自动生成一条随机路径和
  一条随机码并直接打印整串。
- 码放在 `relay.hello` 的 `access` 字段里，不进 URL 路径，不进 E2E 层。中继
  在**建房间之前**校验它，所以码不对的连接连一个空房间都不会留下。
- 它不加密内容（E2E 负责），也挡不住有人把整条连接串转发出去。它挡的是
  “扫到地址就能用”。要更强就意味着账号与设备注册，那是另一个量级的东西，
  自建中继的定位用不上。
- 灰度靠 `RELAY_ACCESS_STRICT`：先配码不强制，`/healthz` 会给出
  `access.anonymous` 计数（表示还有多少连接没带码），确认各端都已升级后再
  把它改成 `1`。

```bash
# 一次配两条，之后想只吊销 desk 这台就删掉那一条
RELAY_ACCESS_KEYS="home:$(openssl rand -hex 24),desk:$(openssl rand -hex 24)" \
RELAY_ACCESS_STRICT=1 PORT=8789 node server.mjs
```

轮换：改 `RELAY_ACCESS_KEYS` 后重启中继，再把新连接串重新填进电脑端的「中继
地址」。旧码立刻失效，手机的旧配对会在下一次重连时拿到 `4009` 并按提示重新
扫码。

| `relay.hello`：每个字段都由客户端自己选 | 拒绝发生在分配资源之前 |
| --- | --- |
| ![hello 字段](docs/diagrams/zh/relay-admission-open.png) | ![拒绝顺序](docs/diagrams/zh/relay-admission-order.png) |

| 一张票：四个字段 + 一个 HMAC | 密钥藏在 URL 片段里 |
| --- | --- |
| ![票据](docs/diagrams/zh/relay-admission-ticket.png) | ![URL](docs/diagrams/zh/relay-admission-url.png) |

## 连接恢复

电脑端的中继套接字短暂断开时，中继器不会立刻踢掉手机：宽限期内保留手机
WebSocket，替电脑回应手机的心跳，等电脑端重新连回同一个房间。电脑端可在
`relay.hello` 中带上稳定的 `hostInstance`；值相同表示同一进程重连，手机连接
无缝续接，值不同（电脑重启）则中继器让手机重新握手，避免留下假在线连接。
宽限期内的业务帧会被丢弃，只缓冲 `hello` / `hello.proof` / `pair.join`，
避免手机已经超时后指令才被执行。

## Windows

解压后在该目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

脚本会：

1. 检查 Node.js 22.12+；
2. 生成 `run-connector.cmd`；
3. 创建当前用户登录时自动启动的计划任务 `PilotConnector`；
4. 健康检查 `http://127.0.0.1:8789/healthz`。

Windows 同样需要反向代理提供 `wss://`（nginx / Caddy / IIS 均可），再把
`wss://你的域名/connector` 填到 Pilot。卸载：

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

## systemd

```bash
useradd --system --home /opt/pilot-connector --shell /usr/sbin/nologin pilot
mkdir -p /opt/pilot-connector
cp server.mjs package.json /opt/pilot-connector/
cd /opt/pilot-connector && npm install --omit=dev
cp deploy/pilot-connector.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now pilot-connector
```

服务默认以 `www` 用户运行、监听 `127.0.0.1:8789`。如使用其他用户或路径，请同步修改 service 文件。
一键安装脚本会生成使用 `pilot` 用户的版本。

## nginx

在 HTTPS server 中加入（完整示例见 `deploy/nginx-connector.conf`）：

```nginx
location = /connector {
    proxy_pass http://127.0.0.1:8789;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    proxy_buffering off;
    access_log off;
}
```

## 在 Pilot 中配置

打开电脑端「手机连接」，在「自建中继器」中填写 `wss://你的域名/connector` 并保存。
保存后会断开旧中继房间，下一次生成配对二维码时使用新地址。留空则只在同一局域网内连接。

也可以用环境变量覆盖（优先级高于设置）：

```bash
PILOT_RELAY_URL=wss://relay.example.com/connector
```

## 安全边界

- 连接器只转发密文，配对 token 与手机会话密钥不会以明文经过服务器。
- 不记录帧内容；只保留连接数等运行状态。
- 每房间最多 4 台手机；单帧上限 1 MiB，每房间 64 MiB/分钟、每来源 128 MiB/分钟，超出以 `4010` 断开；
  连上 15 秒不握手以 `4008` 断开；同一来源一个窗口内越界 5 次暂停接入 30 分钟（见上文「流量闸门」）。
- 房间密钥由桌面端生成，经一次性二维码传递；连接器只做房间隔离。

## 运营方怎么处理滥用

中继看不到房间在传什么，盲转发的代价就是：**运营方的手段只能是"按来源断流"，而不是"看内容判断"**。

1. 看 `/healthz`：除了 `rooms` / `hosts` / `phones`，还会报 `sources`（当前在用地址数）。
   同一个地址占了很多房间却没有手机、或 `sources` 持续上涨而 `phones` 不动，基本就是滥用签名。
2. `MAX_CONNECTIONS_PER_IP` 挡住单机开上千个套接字。反代后面计数取 `X-Forwarded-For` 的**最后一项**
   （两份示例配置都已经会转发）。直连且非回环的连接按自身地址计数。
3. 要切断某个地址：把它加进 `RELAY_BLOCK_IPS` 并重启，`/healthz` 会多报一个 `blockedSources`。
   名单写在部署配置里，不要只存在临时 shell 变量里。
4. **不用人工介入的那一半已经内置**：`/healthz.abuse` 里 `bandwidth` 持续上涨说明有人超速率上限
   （已自动断开），`banned` / `bannedSources` 说明有来源在反复越界、已被暂停接入 30 分钟，
   `authTimeout` 说明有人在只连不握手里刷 fd。这三项非零就值得看一眼来源地址。
5. 保留你定位来源所必需的访问日志，但 **不要**为了排查而开始记录帧内容：
   这会让那台中继对所有其他用户失信，也会把自己变成"持有用户数据"的一方。
6. 做不到的事：拦不住别人自己搭中继或自己编译客户端。项目的政策、举报渠道与响应承诺见
   [`RESPONSIBLE_USE.md`](../community/RESPONSIBLE_USE.md)。

## License

[Apache License 2.0](LICENSE)。自建或对外提供中继服务无需额外授权，也无需公开改造后的
源码，保留 [`NOTICE`](NOTICE) 即可。
