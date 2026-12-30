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

## [0.7.4] - 2026-12-30

### 新增

- **公网访问域名由部署者自己指定**：新环境变量 `TUNNEL_PUBLIC_HOST`（逗号或空格分隔可多个，容忍 `https://…/`
  和带端口的写法）填你自己的公网域名。自签证书的 SAN 自动带上这些域名，控制台策略行显示「公网访问域名」，
  端口号上悬停能看到拼好的公网访问地址。不设时控制台回退到页面主机名，证书 SAN 只有本机名与内网 IP。
  中继器与插件都不写死任何域名。

### 修复

- **显式指定的证书读不到时不再退回自签证书**：设了 `TUNNEL_TLS_CERT_FILE` / `TUNNEL_TLS_KEY_FILE`
  却读不到或不是合法 PEM 时，该端口报 `tls-cert-failed:…` 错误，不会悄悄生成自签证书顶替，
  也不会往你指定的路径写东西。
- **证书续期后已监听的 https 端口自动换新证书**：每 `TUNNEL_TLS_RELOAD_MS`（默认 60 秒）比较证书文件的
  mtime+size，变了就重读并对正在监听的端口 `setSecureContext`，不用重启中继器。
- `tls-cert` 错误改为心跳重试：证书同步到位后，下一次心跳自动重新绑定端口，不必手动点「重连」。

### 变更

- 自签证书的 SAN 除本机名与 IPv4 外，还带上 `TUNNEL_PUBLIC_HOST` 与 `TUNNEL_TLS_DNS` 里的域名。

## [0.7.3] - 2026-12-29

### 新增

- **穿透端口可选 http 或 https**：客户端在 `tunnel.hello` 的端口条目里带上 `tls`（`https` / `http`），
  中继器为 `https` 端口用 TLS 终结，`http` 端口仍是明文 TCP。证书不用自己准备：首次有 https
  端口要监听时自动生成一张自签名证书（RSA 2048、SHA-256，SAN 含 `localhost` / 主机名 / 本机 IPv4）
  并落在状态文件旁的 `tunnel-tls/self-signed.crt|key`，重启复用同一张；想用自己的证书用
  `TUNNEL_TLS_CERT_FILE` / `TUNNEL_TLS_KEY_FILE`，改 SAN 用 `TUNNEL_TLS_DNS` / `TUNNEL_TLS_IP`。
  同一公网端口在 http ↔ https 之间切换会重开监听，不用重启中继器。老客户端不带 `tls` 按 `http` 处理。
- **内置插件「内网穿透」的设置新增「开启 https」开关**：勾上后所有穿透地址以 `https://` 提供；
  单个端口想单独指定，在那一项末尾加 `@https` 或 `@http` 覆盖全局开关，可与 `@独立` 叠加，
  多个标记用空格隔开（例如 `21083=22@独立 https`）。
- **控制台的「待授权」与「端口」两张表各加一列「协议」**；桌面端穿透状态面板在每个端口旁标出
  http / https，有 https 端口时提示自签名证书不受信任。
- 老中继器不认识 `tls` 字段时，插件在状态里直接说明「中继器不支持 https（需要升级中继器）」，
  不会让人以为正在走加密。

## [0.7.2] - 2026-12-28

### 修复

- **中继器在没有网卡地址的环境里启动即崩溃**：`os.networkInterfaces()` 在部分容器 / 云主机上会直接抛
  `uv_interface_addresses returned Unknown system error`，0.7.1 把它放在模块顶层调用，进程一起来就退出。
  现在取不到网卡地址只留空，不再影响启动。
- **公网 IP 探测在境内主机上一直为空**：默认探测端点从 `api.ipify.org`（境内常连不上）改成
  按可达性依次尝试 `ip.3322.net`、`myip.ipip.net`、`ifconfig.me`，`api.ipify.org` 只作海外兜底；
  `RELAY_PUBLIC_IP_PROBE_URL` 仍可指定单一端点。

## [0.7.1] - 2026-12-28

### 新增

- **控制台 `/console` 的每条连接都显示设备型号、地址 IP、什么时候创建的连接、总连接时长**：
  客户端在 `relay.hello` 里带 `device: { model, platform, system, app }` —— Pilot Link 报品牌机型、
  系统版本与 App 版本，桌面端报主机名、系统与 Pilot 版本；旧客户端不带时，中继从 WebSocket 的
  `User-Agent` 里取机型（Android WebView / iPhone）。这些字段只用于展示、不参与鉴权，并且会先去掉
  控制字符再显示。
- **控制台新增「中继器主机」卡片**：公网 IP（含来源）、版本号、已运行时间，以及所在主机的系统 /
  内核 / 架构 / CPU / 总内存 / Node 版本。在 systemd 配置里写 `RELAY_PUBLIC_IP` 可固定公网地址，
  否则启动时出网探测一次，探测不到就用网卡地址。
- 穿透通道视图新增来源地址、连接创建时间与总连接时长。

## [0.7.0] - 2026-12-28

### 新增

- **中继器自带 TLS 终结（`tls.mjs`）**：设了 `TLS_CERT_FILE` / `TLS_KEY_FILE`（或内联 `TLS_CERT` / `TLS_KEY`）
  就由中继器自己监听 443 提供 https / wss://，默认 `BIND=0.0.0.0`、`PORT=443`，**不再需要另装 nginx**。
  没设证书时行为不变（明文 `127.0.0.1:8787`，继续放在反向代理后面）。只给一半会直接拒绝启动。
- `SIGHUP`（`systemctl reload pilot-connector`）重新读证书并热替换，续期不断已建立的连接。
- `install.sh`：`--domain` + `--email` 改为只装 certbot、用 HTTP-01 申请证书后交给中继器自己终结 TLS，
  不再安装 nginx；新增 `--tls-cert` / `--tls-key` / `--tls-ca` 用已有证书。续期由
  `/etc/letsencrypt/renewal-hooks/deploy/pilot-connector.sh` 拷新证书并 `systemctl reload`。
  `--no-nginx` 仍接受（现在默认就不装 nginx），供旧命令兼容。
- `install.ps1`：新增 `-TlsCert` / `-TlsKey`，传了证书就默认监听 443 并改用 https 做健康检查。
- 打包脚本补齐 `tunnel.mjs`、`console.html`、`tls.mjs`：前两个被 `server.mjs` 直接 import 却没进包，
  装出来的中继会启动即崩。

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
