# Pullet 中继

[English](README.md) · 简体中文 · [繁體中文](README.zh-Hant.md)

在同一个网络里，Pullet 让设备直接互连。要跨互联网找到另一台设备，两边都要连到一个中继。Pullet 不替你运营中继：这个仓库就是中继本身，一个由你自己运行的小型 Node.js 服务。它在设备之间转发加密后的字节，自己读不到内容。

- **默认无状态：** 不往磁盘写任何东西，重启后内存里的一切都会清空。唯一的例外是你自己开启的群文件暂存（见第 7 节）。
- **小：** 服务端代码只有几个文件（`blobs.js` 是可选的文件暂存，`push.js` 转交离线推送，`fcm.js` 和 `push-crypto.js` 只给官方推送服务用），只依赖 `ws`。
- **MIT 许可：** 可以自由运行、修改和分享。

## 目录

1. [中继能看到和看不到的内容](#1-中继能看到和看不到的内容)
2. [准备条件](#2-准备条件)
3. [先在自己电脑上试运行](#3-先在自己电脑上试运行)
4. [安装到服务器](#4-安装到服务器)
5. [用反向代理提供 HTTPS](#5-用反向代理提供-https)
6. [在 App 里连上中继](#6-在-app-里连上中继)
7. [配置项](#7-配置项)
8. [日常运维](#8-日常运维)
9. [内置限制](#9-内置限制)
10. [排错](#10-排错)
11. [工作原理](#11-工作原理)
12. [安全与许可](#12-安全与许可)

## 1. 中继能看到和看不到的内容

消息和文件在两台设备之间的 TLS 1.3 连接里传输。中继只转发这些字节，没有能读取它们的密钥。

| 看不到 | 能看到 |
| --- | --- |
| 消息正文 | 设备 ID 和公钥 |
| 照片、视频和文件 | 设备名称、颜色、头像、平台和 App 版本 |
| 文件名 | 哪些设备之间互相连接 |
| | 设备是否在线，以及在线期间的 IP 地址 |
| | 谁在什么时候给谁发了多少字节 |
| | 打开离线推送转交时（见第 7 节）：谁推给谁、什么时候、分几段；推送内容和手机的推送令牌都加了密 |

中继不写磁盘，只在启动时记一行日志。运行期间，内存里只放连接设备所需的东西：在线设备、配对码（10 分钟后失效）和限流计数。打开离线推送转交时，推送一到就转走，不留在中继上（见第 7 节）。你是运营者，右边这些元数据会经过你自己控制的服务器。开启文件暂存（见第 7 节）后，中继还会保存在发送设备上加密过的群文件，到期删除；它读不到内容。

## 2. 准备条件

- 一台带 systemd、有公网 IP 的 Linux 服务器。小型云主机就够用，服务文件把中继的内存上限设为 768 MB。
- 一个域名，A 或 AAAA 记录指向这台服务器。App 只通过 `wss://` 连接，且证书必须是设备信任的，所以中继需要真实的域名和证书。免费的动态域名也可以。
- 公网能访问 80 和 443 端口（80 用于申请证书）。
- Node.js 22 LTS（Node.js 20 也能用）和 git。
- [Caddy](https://caddyserver.com/docs/install) 2，或者满足第 5 节要求的其他反向代理。

## 3. 先在自己电脑上试运行

```bash
git clone https://github.com/bloodkilory/Pullet-relay.git
cd Pullet-relay
npm ci --omit=dev --ignore-scripts
npm test
npm start
```

`npm start` 会输出 `Pullet Hub protocol 2 listening on 127.0.0.1:9000`。另开一个终端：

```bash
curl http://127.0.0.1:9000/health
# {"status":"ok","service":"openbullet-hub","protocol":2,"features":["stateless"]}
```

App 只对 `localhost`、`127.0.0.1` 和 `::1` 接受不加密的 `ws://`，所以同一台电脑上的 App 可以填 `ws://127.0.0.1:9000/v2/hub`。其他设备都需要按下面的步骤配好 HTTPS。

## 4. 安装到服务器

以下命令适用于 Debian 或 Ubuntu，用有 `sudo` 权限的账号执行。

**4.1 Node.js 和 git。** 发行版自带的 Node.js 往往太旧。请从 [nodejs.org](https://nodejs.org/zh-cn/download) 或 [NodeSource 软件源](https://github.com/nodesource/distributions)安装 Node.js 22，然后检查：

```bash
node -v          # v22.x（v20 及以上都可以）
command -v node  # 服务文件要用的路径，通常是 /usr/bin/node
```

**4.2 获取代码。**

```bash
sudo git clone https://github.com/bloodkilory/Pullet-relay.git /opt/openbullet-relay
cd /opt/openbullet-relay
sudo npm ci --omit=dev --ignore-scripts
```

**4.3 安装服务。** 如果 `command -v node` 输出的不是 `/usr/bin/node`，先把 `deploy/openbullet-relay.service` 里的 `ExecStart` 改成那个路径。

```bash
sudo cp deploy/openbullet-relay.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now openbullet-relay
systemctl status openbullet-relay --no-pager
curl http://127.0.0.1:9000/health
```

服务用一个临时系统账号运行，只能读代码，不能写任何文件；只监听 `127.0.0.1:9000`；停了会自动重启；JavaScript 堆上限 256 MB，总内存上限 768 MB。

## 5. 用反向代理提供 HTTPS

App 连接的地址是 `wss://<你的域名>/v2/hub`。中继前面放一个反向代理，由它持有证书，再把连接转给 `127.0.0.1:9000`。

**Caddy** 会自己申请和续期证书。装好 Caddy、且它没有在服务其他站点时：

```bash
sudo cp /opt/openbullet-relay/deploy/Caddyfile.example /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile        # 把 relay.example.com 换成你的域名
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl https://relay.example.com/health
```

如果 Caddy 已经在服务其他站点，就把 `deploy/Caddyfile.example` 里的站点块加进现有配置，不要整个替换。

**其他代理**（nginx、HAProxy、负载均衡器）必须做到：

- 把 `/v2/hub` 上的 WebSocket 升级请求通过 HTTP/1.1 转给 `127.0.0.1:9000`；
- 把 `X-Real-IP` 设成客户端的真实地址，并覆盖客户端自己带来的值；
- 空闲连接至少保持一分钟（中继每 30 秒发一次心跳），并且不缓冲数据流；
- 使用设备信任的证书；
- 仅在开启文件暂存时：把 `/v2/blobs` 上的普通 HTTP 请求转给 `127.0.0.1:9000`，请求体上限至少 2 MB，读写超时至少两分钟。

`X-Real-IP` 很重要，因为配对按来源地址限流。没有它，所有人在中继看来都是 `127.0.0.1`，共用一份额度，比如全体用户每分钟一共只能生成 20 个配对码。中继只在开启 `HUB_TRUST_PROXY_LOOPBACK=1`（服务文件里已经设好）时，读取来自本机的连接上的这个头。

**防火墙：** 放行 TCP 80 和 443（要用 HTTP/3 的话再放行 UDP 443），不要对外开放 9000 端口。

## 6. 在 App 里连上中继

在每台要通过这个中继互连的设备上：

1. 打开 **添加设备**。
2. 点底部的 **中继服务器**，填入带路径的完整地址，例如 `wss://relay.example.com/v2/hub`，再点 **重新连接**。**互联网连接** 会打开，并显示 **中继已连接**。
3. 中继开了文件暂存（见第 7 节）时，在地址下方的 **接入码（选填）** 里填入接入码，再点 **保存**；也可以把带码的地址 `wss://relay.example.com/v2/hub#code=接入码` 直接粘贴进地址框，App 会自动拆开。标题旁显示 **接入码有效** 就好了。你已配对的其他设备会自动同步这个码。
4. 要互相连通的设备，都填同一个中继地址。
5. 配对时，一台设备显示六位配对码，在另一台设备上 10 分钟内输入，然后点 **配对**。

知道地址的人都能在你的中继上登记设备。他们依然读不到任何内容，你的设备也只接受已配对的设备；但还是请只把地址告诉信任的人。

## 7. 配置项

配置用环境变量，写在服务文件里的 `Environment=` 行。改完后执行 `sudo systemctl daemon-reload && sudo systemctl restart openbullet-relay`。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址。放在反向代理后面时保持本机回环地址。 |
| `PORT` | `9000` | 监听端口。 |
| `HUB_TRUST_PROXY_LOOPBACK` | 关闭 | 设为 `1` 时，对来自 `127.0.0.1` 或 `::1` 的连接，用 `X-Real-IP` 作为客户端地址。代理和中继在同一台机器上时需要开启。 |
| `HUB_MAX_CONNECTIONS_PER_ADDRESS` | `64` | 同一个客户端地址同时最多几条连接。一台电脑上 App 占一条、每个 AI 助手各占一条；手机运营商的 NAT 下很多人共用一个地址，不要设得太小。 |
| `HUB_PUSH_GATEWAY` | 不设置 | 设为 `on` 时把离线推送转交 Pullet 推送服务（见下文）。除 `http(s)://` 地址外，其他值都按关闭处理。 |

内存上限在服务文件里：`ExecStart` 中的 `--max-old-space-size`（JavaScript 堆，单位 MB），以及 `MemoryMax`。

### 文件暂存（可选）

`HUB_BLOB_DIR` 和 `HUB_BLOB_ACCESS_CODE` 都设了才开启。开启后，有人往群里发文件时，只把**加密后的文件**上传一次，群成员的每台设备有空时各自下载；发送方传完就可以离线。不开启时，群文件照旧在设备之间直接发送。

- 每个文件一把随机钥匙，在发送设备上按 1 MiB 分块用 AES-256-GCM 加密后才上传。钥匙和下载令牌只写在发送设备签名的群消息里，经设备之间的加密会话传给群成员，**中继拿不到钥匙，读不到文件**。
- 文件被改、少块、换序或截断，接收设备解密时都会发现，解密后还会核对签名消息里的 SHA-256。中继只保存下载令牌的 SHA-256。
- 中继能看到：哪台设备上传、密文大小、上传和到期时间、下载次数和下载方 IP；看不到文件名、内容、类型和群成员名单。运营者能删除或拒绝提供文件，这会让人下载不到，但影响不了保密和完整。

开启方法：先生成一个接入码：

```bash
openssl rand -hex 8 | sed 's/..../&-/g; s/-$//'
```

会输出类似 `3f9a-0c1d-7b42-e815` 的码。然后给服务一个可以写入的私有目录，并设置变量：

```bash
sudo systemctl edit openbullet-relay
```

```ini
[Service]
StateDirectory=openbullet-relay
StateDirectoryMode=0700
Environment=HUB_BLOB_DIR=/var/lib/openbullet-relay/blobs
Environment=HUB_BLOB_ACCESS_CODE=<刚才生成的接入码>
```

然后给反向代理加上 `/v2/blobs` 这一段（在 `deploy/Caddyfile.example` 里，默认注释掉了），重新加载代理并重启中继。`/health` 的 `features` 里会多出 `"blobs"`。没加这条路由时，上传会失败，App 自动改为直接发送。

以后要查接入码（比如给新来的人）：

```bash
sudo systemctl cat openbullet-relay | grep HUB_BLOB_ACCESS_CODE
```

如果是写在 `EnvironmentFile=` 指定的文件里，就在那个文件里。要换码：再运行一次 `sudo systemctl edit openbullet-relay`，改掉这一行，重启中继，再在每台设备上填新码；还拿着旧码的设备在换上新码之前，群文件改为直接发送。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `HUB_BLOB_DIR` | 不设置 | 暂存目录；不设置就不开启暂存。 |
| `HUB_BLOB_RETENTION_HOURS` | `72` | 提交后保存多久，1–168 小时。 |
| `HUB_BLOB_MAX_BYTES` | `2147483648` | 单个文件上限（2 GB）。 |
| `HUB_BLOB_DEVICE_QUOTA_BYTES` | `5368709120` | 每台设备未到期文件合计上限（5 GB）。 |
| `HUB_BLOB_TOTAL_BYTES` | `42949672960` | 全部文件合计上限（40 GB）。 |
| `HUB_BLOB_DISK_WATERMARK` | `0.85` | 暂存目录所在磁盘用到这个比例就拒收新文件。 |
| `HUB_BLOB_ACCESS_CODE` | 不设置 | 接入码，**开暂存必须设**。设了 `HUB_BLOB_DIR` 却没设它，暂存不会开启，中继在日志里说明原因。App 要在中继设置的 **接入码** 里填同一个码才能上传；下载不需要。 |

能连上中继的设备都能登记，设备身份随手就能生成，每台设备的上限挡不住不断换身份的人。所以暂存必须设接入码：不设的话，任何找到你中继的人都能把磁盘占满。接入码只告诉自己人：把地址写成 `wss://relay.example.com/v2/hub#code=接入码` 发给对方，粘贴到 App 的中继地址框即可（App 里也能复制带接入码的地址），他自己的其他设备会自动同步。超限、磁盘满或接入码不对时，中继明确拒收，App 改为直接发送。到期文件和 6 小时内没提交完的上传每 10 分钟清理一次；重启后中继按暂存目录重建索引。

- 磁盘按“总量上限 ÷ 水位”规划：默认 40 GB 上限至少要留 50 GB 可用空间。
- **不要备份暂存目录**：里面只有密文，备份只会让过期文件留得更久。
- 磁盘使用与合规由运营者负责。文件是端到端加密的，你无法也无需查看内容。

### 离线推送（可选）

不设 `HUB_PUSH_GATEWAY=on` 就不开。手机在 App 里打开“离线推送”后，会给联系人一份加密的推送凭证；别的设备在这部手机离线时给它发消息，就请自己的中继推送。给 Pullet 应用发推送要用开发者的苹果和谷歌密钥，这些密钥不能放进本仓库，所以中继把推送交给 Pullet 推送服务（`https://openbullet-sg.duckdns.org/v2/push`），再由它交给苹果或谷歌。

- 消息在发送设备上加密，只有收件手机能解开；中继、推送服务、苹果和谷歌都读不到。推送凭证是给推送服务加密的，中继拿不到手机的推送令牌。
- 推送服务能看到收件手机的推送令牌和应用、两台设备的 ID、消息编号和第几段、时间，以及你中继的地址。它不写磁盘，也不记日志。
- 不打开时，经你中继发消息的设备不能给离线的手机推送，App 里显示“中继未开启”；手机仍能收到经别的中继推来的消息。
- 反向代理不用加路由：中继只往外发 HTTPS 请求。打开后 `/health` 的 `features` 里多一项 `"push"`。

```ini
Environment=HUB_PUSH_GATEWAY=on
```

## 8. 日常运维

```bash
systemctl status openbullet-relay --no-pager   # 是否在运行
journalctl -u openbullet-relay -n 50           # 日志：每次启动一行，不按连接记录
curl https://relay.example.com/health          # 在线监控应检查这个地址（HTTP 200）
```

**升级。** 先记下当前版本，方便回退：

```bash
cd /opt/openbullet-relay
git rev-parse --short HEAD                     # 记下这个版本号
sudo git pull --ff-only
sudo npm ci --omit=dev --ignore-scripts
sudo systemctl restart openbullet-relay
curl http://127.0.0.1:9000/health
```

重启会断开所有连接，App 会自动重连；正在等待使用的配对码会失效，需要重新生成。

从 0.3 及更早的版本升级：文件暂存现在必须设 `HUB_BLOB_ACCESS_CODE`。原来开着暂存却没设接入码的中继，升级后暂存会关掉（日志里有说明），设好接入码之前 App 改为直接发送群文件。

**回退**到记下的版本：

```bash
cd /opt/openbullet-relay
sudo git checkout <版本号>
sudo npm ci --omit=dev --ignore-scripts
sudo systemctl restart openbullet-relay
```

**卸载：**

```bash
sudo systemctl disable --now openbullet-relay
sudo rm /etc/systemd/system/openbullet-relay.service
sudo systemctl daemon-reload
sudo rm -r /opt/openbullet-relay
```

然后从反向代理里删掉中继的站点配置，再重载代理。

## 9. 内置限制

以下数值写死在 `index.js` 中。

| 项目 | 限制 |
| --- | --- |
| 配对码 | 6 位数字，只能用一次，10 分钟内有效 |
| 生成配对码 | 每个地址每分钟 20 个，每台设备每分钟 5 个 |
| 尝试配对码 | 每个地址每分钟 30 次，每台设备每分钟 10 次；同一地址试错 5 次，这个地址 10 分钟内不能再试；整个中继 10 分钟内一共试错 300 次，到这 10 分钟结束前所有人都不能再试 |
| 数据流 | 按发起方分开计：一台设备自己发起最多 32 个，一台设备连另一台最多 8 个，一台设备最多被连 64 个（其中来自同一地址的最多 16 个），整个中继 2048 个，每台设备每分钟新建 600 个 |
| 空闲的数据流 | 两个方向 60 秒都没有数据、额度或结束帧就关闭（App 每 10 秒发一次心跳） |
| 连接 | 每个客户端地址同时 64 条（`HUB_MAX_CONNECTIONS_PER_ADDRESS`），超过时返回 HTTP 429 |
| 在线查询与心跳 | 每台设备每分钟 `peer.query` 120 次；`hub.ping` 120 次，超过就断开这台设备 |
| 流控 | 每个流每个方向 8 MiB 窗口，每个数据帧 64 KiB，慢速接收端最多缓冲 64 MiB |
| 控制消息 | 每条 WebSocket 消息最大 512 KiB |
| 登记 | 连上后 10 秒内必须完成 |
| 心跳 | 每 30 秒一次；同一设备再次登记时，旧连接 4 秒内没有回应就会被替换 |
| 设备资料 | 名称最多 20 个字符，头像最大 256 KiB |
| 离线推送 | 每台设备每分钟 `push.send` 600 次，同一对设备每分钟 60 次；推送服务每部手机每分钟 120 次，每个中继地址每分钟 3000 次 |

数据流按发起方分开计，陌生人只能占满一台设备“被连”的那份额度，这台设备照样能主动连出去找联系人。一对设备正常最多同时用会话 1 个、上传 4 个，加上重连时的短暂重叠，所以每个方向给 8 个。输错的配对码对应不到具体哪个码，所以按地址和整个中继计数。一个码的有效期正好是 10 分钟，每个码一生最多被猜 300 次左右（命中率约 0.03%），猜中了两边还要各自确认。代价是：有人从很多地址猜码时，你的中继会暂停配对，直到这 10 分钟结束。

## 10. 排错

**App 连不上。**

- 地址必须以 `wss://` 开头、以 `/v2/hub` 结尾。
- 在另一个网络里执行 `curl https://relay.example.com/health`，应返回上面那段 JSON。如果报证书错误，说明代理还没拿到有效证书：检查 80、443 端口是否放行，域名解析是否指向这台服务器。
- 检查经过代理的 WebSocket 升级，应返回 `HTTP/1.1 101 Switching Protocols`（按 Ctrl-C 结束）：

  ```bash
  curl -i --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://relay.example.com/v2/hub
  ```

**代理返回 502。** 中继没在运行，查看 `systemctl status openbullet-relay` 和 `journalctl -u openbullet-relay`。

**所有人配对时都提示尝试次数过多，或者连接被拒绝（429）。** 中继把所有用户看成了同一个地址：代理没有设置 `X-Real-IP`，或者 `HUB_TRUST_PROXY_LOOPBACK` 不是 `1`。

**文件暂存没有开启。** 日志里有 `File storage stays off`：在 `HUB_BLOB_DIR` 旁边设上 `HUB_BLOB_ACCESS_CODE`，然后重启。

**配对码被拒绝。** 配对码 10 分钟后失效、只能用一次，而且两台设备必须填同一个中继地址。

**连接大约每分钟断一次。** 代理、负载均衡器或 CDN 过早关闭了空闲连接。把空闲超时调到一分钟以上；如果用了 Cloudflare，确认已开启 WebSocket。

**负载高时服务反复重启。** 达到了内存上限。调大服务文件里的 `--max-old-space-size` 和 `MemoryMax`。

## 11. 工作原理

- `GET /health` 返回 `{"status":"ok","service":"openbullet-hub","protocol":2,"features":["stateless"]}`；开启文件暂存时，`features` 里多一项 `"blobs"`；打开离线推送转交时多一项 `"push"`。
- `/v2/hub` 是 WebSocket。设备用自己的 Ed25519 私钥签名中继给出的挑战来证明身份，设备 ID 是公钥的 SHA-256。之后中继负责发放和兑换配对码、告知哪些设备在线，并按额度流控转发数据流的字节。
- 每个数据流里，两台设备之间跑的是 TLS 1.3，使用固定的自签名证书指纹，并互相校验设备签名。中继始终拿不到这些密钥。

- 开启文件暂存时，`/v2/blobs` 接收已登记设备分块上传的密文，提交后凭下载令牌提供下载，到期删除（`blobs.js`）。
- 打开离线推送转交时，已登记设备发来的 `push.send` 经核对、限流，附上发送设备 ID 交给推送服务，结果回给发送方（`push.js`）。

协议以 `index.js`、`blobs.js`、`push.js` 和 `test/` 里的测试为准。

## 12. 安全与许可

发现安全问题，请发邮件到 openbullet.official@gmail.com 私下报告，不要公开提 issue。

中继以 [MIT 许可证](LICENSE)发布。Pullet App 是单独的软件，不在此许可范围内。
