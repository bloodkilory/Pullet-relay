# Pullet 中繼

[English](README.md) · [简体中文](README.zh-Hans.md) · 繁體中文

在同一個網路裡，Pullet 讓裝置直接互連。要跨網際網路找到另一台裝置，兩邊都要連到一個中繼。Pullet 不替你營運中繼：這個儲存庫就是中繼本身，一個由你自己執行的小型 Node.js 服務。它在裝置之間轉送加密後的位元組，自己讀不到內容。

- **預設無狀態：** 不往磁碟寫入任何東西，重新啟動後記憶體裡的一切都會清空。唯一的例外是你自己開啟的群組檔案暫存（見第 7 節）。
- **小：** 伺服器程式碼只有幾個檔案（`blobs.js` 是選用的檔案暫存，`push.js` 轉交離線推播，`fcm.js` 和 `push-crypto.js` 只給官方推播服務用），只依賴 `ws`。
- **MIT 授權：** 可以自由執行、修改和分享。

## 目錄

1. [中繼看得到和看不到的內容](#1-中繼看得到和看不到的內容)
2. [準備條件](#2-準備條件)
3. [先在自己的電腦上試跑](#3-先在自己的電腦上試跑)
4. [安裝到伺服器](#4-安裝到伺服器)
5. [用反向代理提供 HTTPS](#5-用反向代理提供-https)
6. [在 App 裡連上中繼](#6-在-app-裡連上中繼)
7. [設定項目](#7-設定項目)
8. [日常維運](#8-日常維運)
9. [內建限制](#9-內建限制)
10. [疑難排解](#10-疑難排解)
11. [運作原理](#11-運作原理)
12. [安全與授權](#12-安全與授權)

## 1. 中繼看得到和看不到的內容

訊息和檔案在兩台裝置之間的 TLS 1.3 連線裡傳輸。中繼只轉送這些位元組，沒有能讀取它們的金鑰。

| 看不到 | 看得到 |
| --- | --- |
| 訊息內文 | 裝置 ID 和公鑰 |
| 照片、影片和檔案 | 裝置名稱、顏色、頭像、平台和 App 版本 |
| 檔名 | 哪些裝置彼此連線 |
| | 裝置是否在線上，以及在線期間的 IP 位址 |
| | 誰在什麼時候傳給誰多少位元組 |
| | 開啟離線推播轉交時（見第 7 節）：誰推給誰、什麼時候、分幾段；推播內容和手機的推播權杖都經過加密 |

中繼不寫入磁碟，只在啟動時記一行日誌。執行期間，記憶體裡只放連接裝置所需的東西：線上裝置、配對碼（10 分鐘後失效）和限流計數。開啟離線推播轉交時，推播一到就轉走，不留在中繼上（見第 7 節）。你是營運者，右邊這些中繼資料會經過你自己控制的伺服器。開啟檔案暫存（見第 7 節）後，中繼還會保存在傳送裝置上加密過的群組檔案，到期刪除；它讀不到內容。

## 2. 準備條件

- 一台有 systemd、有公開 IP 的 Linux 伺服器。小型雲端主機就夠用，服務檔把中繼的記憶體上限設為 768 MB。
- 一個網域名稱，A 或 AAAA 紀錄指向這台伺服器。App 只透過 `wss://` 連線，且憑證必須是裝置信任的，所以中繼需要真正的網域和憑證。免費的動態 DNS 名稱也可以。
- 網際網路能連到 80 和 443 埠（80 用來申請憑證）。
- Node.js 22 LTS（Node.js 20 也能用）和 git。
- [Caddy](https://caddyserver.com/docs/install) 2，或符合第 5 節要求的其他反向代理。

## 3. 先在自己的電腦上試跑

```bash
git clone https://github.com/bloodkilory/Pullet-relay.git
cd Pullet-relay
npm ci --omit=dev --ignore-scripts
npm test
npm start
```

`npm start` 會輸出 `Pullet Hub protocol 2 listening on 127.0.0.1:9000`。另開一個終端機：

```bash
curl http://127.0.0.1:9000/health
# {"status":"ok","service":"openbullet-hub","protocol":2,"features":["stateless"]}
```

App 只對 `localhost`、`127.0.0.1` 和 `::1` 接受未加密的 `ws://`，所以同一台電腦上的 App 可以填 `ws://127.0.0.1:9000/v2/hub`。其他裝置都需要照下面的步驟設定好 HTTPS。

## 4. 安裝到伺服器

以下指令適用於 Debian 或 Ubuntu，用有 `sudo` 權限的帳號執行。

**4.1 Node.js 和 git。** 發行版內建的 Node.js 往往太舊。請從 [nodejs.org](https://nodejs.org/zh-tw/download) 或 [NodeSource 套件來源](https://github.com/nodesource/distributions)安裝 Node.js 22，然後檢查：

```bash
node -v          # v22.x（v20 以上都可以）
command -v node  # 服務檔要用的路徑，通常是 /usr/bin/node
```

**4.2 取得程式碼。**

```bash
sudo git clone https://github.com/bloodkilory/Pullet-relay.git /opt/openbullet-relay
cd /opt/openbullet-relay
sudo npm ci --omit=dev --ignore-scripts
```

**4.3 安裝服務。** 如果 `command -v node` 輸出的不是 `/usr/bin/node`，先把 `deploy/openbullet-relay.service` 裡的 `ExecStart` 改成那個路徑。

```bash
sudo cp deploy/openbullet-relay.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now openbullet-relay
systemctl status openbullet-relay --no-pager
curl http://127.0.0.1:9000/health
```

服務用一個臨時系統帳號執行，只能讀取程式碼，不能寫入任何檔案；只監聽 `127.0.0.1:9000`；停止時會自動重新啟動；JavaScript 堆積上限 256 MB，總記憶體上限 768 MB。

## 5. 用反向代理提供 HTTPS

App 連線的位址是 `wss://<你的網域>/v2/hub`。中繼前面放一個反向代理，由它持有憑證，再把連線轉給 `127.0.0.1:9000`。

**Caddy** 會自己申請和續期憑證。裝好 Caddy、而且它沒有在服務其他網站時：

```bash
sudo cp /opt/openbullet-relay/deploy/Caddyfile.example /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile        # 把 relay.example.com 換成你的網域
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl https://relay.example.com/health
```

如果 Caddy 已經在服務其他網站，就把 `deploy/Caddyfile.example` 裡的網站區塊加進現有設定，不要整個取代。

**其他代理**（nginx、HAProxy、負載平衡器）必須做到：

- 把 `/v2/hub` 上的 WebSocket 升級請求透過 HTTP/1.1 轉給 `127.0.0.1:9000`；
- 把 `X-Real-IP` 設成用戶端的真實位址，並覆蓋用戶端自己帶來的值；
- 閒置連線至少保持一分鐘（中繼每 30 秒送一次心跳），而且不緩衝資料流；
- 使用裝置信任的憑證；
- 僅在開啟檔案暫存時：把 `/v2/blobs` 上的一般 HTTP 請求轉給 `127.0.0.1:9000`，請求本文上限至少 2 MB，讀寫逾時至少兩分鐘。

`X-Real-IP` 很重要，因為配對依來源位址限流。沒有它，所有人在中繼看來都是 `127.0.0.1`，共用同一份額度，例如全體使用者每分鐘總共只能產生 20 個配對碼。中繼只在開啟 `HUB_TRUST_PROXY_LOOPBACK=1`（服務檔裡已經設好）時，讀取來自本機的連線上的這個標頭。

**防火牆：** 開放 TCP 80 和 443（要用 HTTP/3 的話再開放 UDP 443），不要對外開放 9000 埠。

## 6. 在 App 裡連上中繼

在每台要透過這個中繼互連的裝置上：

1. 開啟 **新增裝置**。
2. 點底部的 **中繼伺服器**，填入含路徑的完整位址，例如 `wss://relay.example.com/v2/hub`，再點 **重新連線**。**網際網路連線** 會開啟，並顯示 **中繼已連線**。
3. 中繼開了檔案暫存（見第 7 節）時，在位址下方的 **存取碼（選填）** 裡填入存取碼，再點 **儲存**；也可以把帶碼的位址 `wss://relay.example.com/v2/hub#code=存取碼` 直接貼進位址欄，App 會自動拆開。標題旁顯示 **存取碼有效** 就好了。你已配對的其他裝置會自動同步這個碼。
4. 要彼此連通的裝置，都填同一個中繼位址。
5. 配對時，一台裝置顯示六位數配對碼，在另一台裝置上 10 分鐘內輸入，然後點 **配對**。

知道位址的人都能在你的中繼上登記裝置。他們依然讀不到任何內容，你的裝置也只接受已配對的裝置；但還是請只把位址告訴信任的人。

## 7. 設定項目

設定使用環境變數，寫在服務檔裡的 `Environment=` 行。修改後執行 `sudo systemctl daemon-reload && sudo systemctl restart openbullet-relay`。

| 變數 | 預設值 | 作用 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 監聽位址。放在反向代理後面時保持本機迴路位址。 |
| `PORT` | `9000` | 監聽埠。 |
| `HUB_TRUST_PROXY_LOOPBACK` | 關閉 | 設為 `1` 時，對來自 `127.0.0.1` 或 `::1` 的連線，以 `X-Real-IP` 作為用戶端位址。代理和中繼在同一台機器上時需要開啟。 |
| `HUB_MAX_CONNECTIONS_PER_ADDRESS` | `64` | 同一個用戶端位址同時最多幾條連線。一台電腦上 App 佔一條、每個 AI 助理各佔一條；行動網路業者的 NAT 下很多人共用一個位址，不要設得太小。 |
| `HUB_PUSH_GATEWAY` | 不設定 | 設為 `on` 時把離線推播轉交 Pullet 推播服務（見下文）。除 `http(s)://` 位址外，其他值都視為關閉。 |

記憶體上限在服務檔裡：`ExecStart` 中的 `--max-old-space-size`（JavaScript 堆積，單位 MB），以及 `MemoryMax`。

### 檔案暫存（選用）

`HUB_BLOB_DIR` 和 `HUB_BLOB_ACCESS_CODE` 都設定了才開啟。開啟後，有人在群組裡傳檔案時，只把**加密後的檔案**上傳一次，群組成員的每台裝置有空時各自下載；傳送方傳完就可以離線。不開啟時，群組檔案照舊在裝置之間直接傳送。

- 每個檔案一把隨機金鑰，在傳送裝置上以 1 MiB 分塊用 AES-256-GCM 加密後才上傳。金鑰和下載權杖只寫在傳送裝置簽署的群組訊息裡，經裝置之間的加密連線傳給群組成員，**中繼拿不到金鑰，讀不到檔案**。
- 檔案被竄改、缺塊、換序或截斷，接收裝置解密時都會發現，解密後還會核對簽署訊息裡的 SHA-256。中繼只保存下載權杖的 SHA-256。
- 中繼看得到：哪台裝置上傳、密文大小、上傳和到期時間、下載次數和下載方 IP；看不到檔名、內容、類型和群組成員名單。營運者能刪除或拒絕提供檔案，這會讓人下載不到，但影響不了保密和完整。

開啟方法：先產生一個存取碼：

```bash
openssl rand -hex 8 | sed 's/..../&-/g; s/-$//'
```

會輸出類似 `3f9a-0c1d-7b42-e815` 的碼。然後給服務一個可以寫入的私有目錄，並設定變數：

```bash
sudo systemctl edit openbullet-relay
```

```ini
[Service]
StateDirectory=openbullet-relay
StateDirectoryMode=0700
Environment=HUB_BLOB_DIR=/var/lib/openbullet-relay/blobs
Environment=HUB_BLOB_ACCESS_CODE=<剛才產生的存取碼>
```

然後在反向代理加上 `/v2/blobs` 這一段（在 `deploy/Caddyfile.example` 裡，預設註解掉了），重新載入代理並重新啟動中繼。`/health` 的 `features` 裡會多出 `"blobs"`。沒加這條路由時，上傳會失敗，App 自動改為直接傳送。

以後要查存取碼（例如給新加入的人）：

```bash
sudo systemctl cat openbullet-relay | grep HUB_BLOB_ACCESS_CODE
```

如果是寫在 `EnvironmentFile=` 指定的檔案裡，就在那個檔案裡。要換碼：再執行一次 `sudo systemctl edit openbullet-relay`，改掉這一行，重新啟動中繼，再在每台裝置上填新碼；還拿著舊碼的裝置在換上新碼之前，群組檔案改為直接傳送。

| 變數 | 預設值 | 作用 |
| --- | --- | --- |
| `HUB_BLOB_DIR` | 不設定 | 暫存目錄；不設定就不開啟暫存。 |
| `HUB_BLOB_RETENTION_HOURS` | `72` | 提交後保存多久，1–168 小時。 |
| `HUB_BLOB_MAX_BYTES` | `2147483648` | 單一檔案上限（2 GB）。 |
| `HUB_BLOB_DEVICE_QUOTA_BYTES` | `5368709120` | 每台裝置未到期檔案合計上限（5 GB）。 |
| `HUB_BLOB_TOTAL_BYTES` | `42949672960` | 全部檔案合計上限（40 GB）。 |
| `HUB_BLOB_DISK_WATERMARK` | `0.85` | 暫存目錄所在磁碟用到這個比例就拒收新檔案。 |
| `HUB_BLOB_ACCESS_CODE` | 不設定 | 存取碼，**開啟暫存必須設定**。設定了 `HUB_BLOB_DIR` 卻沒設定它，暫存不會開啟，中繼在日誌裡說明原因。App 要在中繼設定的 **存取碼** 裡填同一個碼才能上傳；下載不需要。 |

能連上中繼的裝置都能登記，裝置身分隨手就能產生，每台裝置的上限擋不住不斷換身分的人。所以暫存必須設定存取碼：不設的話，任何找到你中繼的人都能把磁碟佔滿。存取碼只告訴自己人：把位址寫成 `wss://relay.example.com/v2/hub#code=存取碼` 傳給對方，貼到 App 的中繼位址欄即可（App 裡也能複製帶存取碼的位址），他自己的其他裝置會自動同步。超過上限、磁碟滿或存取碼不對時，中繼明確拒收，App 改為直接傳送。到期檔案和 6 小時內沒提交完的上傳每 10 分鐘清理一次；重新啟動後中繼依暫存目錄重建索引。

- 磁碟依「總量上限 ÷ 水位」規劃：預設 40 GB 上限至少要留 50 GB 可用空間。
- **不要備份暫存目錄**：裡面只有密文，備份只會讓過期檔案留得更久。
- 磁碟使用與合規由營運者負責。檔案是端對端加密的，你無法也無需查看內容。

### 離線推播（選用）

不設 `HUB_PUSH_GATEWAY=on` 就不開啟。手機在 App 裡開啟「離線推播」後，會給聯絡人一份加密的推播憑證；其他裝置在這支手機離線時傳訊息給它，就請自己的中繼推播。發推播給 Pullet App 要用開發者的 Apple 和 Google 金鑰，這些金鑰不能放進本儲存庫，所以中繼把推播交給 Pullet 推播服務（`https://openbullet-sg.duckdns.org/v2/push`），再由它交給 Apple 或 Google。

- 訊息在傳送裝置上加密，只有收件手機能解開；中繼、推播服務、Apple 和 Google 都讀不到。推播憑證是給推播服務加密的，中繼拿不到手機的推播權杖。
- 推播服務看得到收件手機的推播權杖和 App、兩台裝置的 ID、訊息編號和第幾段、時間，以及你中繼的位址。它不寫入磁碟，也不記日誌。
- 不開啟時，經你的中繼傳訊息的裝置無法推播給離線的手機，App 裡顯示「中繼未開啟」；手機仍能收到經其他中繼推來的訊息。
- 反向代理不用加路由：中繼只往外發 HTTPS 請求。開啟後 `/health` 的 `features` 裡多一項 `"push"`。

```ini
Environment=HUB_PUSH_GATEWAY=on
```

## 8. 日常維運

```bash
systemctl status openbullet-relay --no-pager   # 是否在執行
journalctl -u openbullet-relay -n 50           # 日誌：每次啟動一行，不依連線記錄
curl https://relay.example.com/health          # 線上監控應檢查這個位址（HTTP 200）
```

**升級。** 先記下目前版本，方便退回：

```bash
cd /opt/openbullet-relay
git rev-parse --short HEAD                     # 記下這個版本號
sudo git pull --ff-only
sudo npm ci --omit=dev --ignore-scripts
sudo systemctl restart openbullet-relay
curl http://127.0.0.1:9000/health
```

重新啟動會中斷所有連線，App 會自動重新連線；正在等待使用的配對碼會失效，需要重新產生。

從 0.3 及更早的版本升級：檔案暫存現在必須設定 `HUB_BLOB_ACCESS_CODE`。原本開著暫存卻沒設定存取碼的中繼，升級後暫存會關閉（日誌裡有說明），設定好存取碼之前 App 改為直接傳送群組檔案。

**退回**到記下的版本：

```bash
cd /opt/openbullet-relay
sudo git checkout <版本號>
sudo npm ci --omit=dev --ignore-scripts
sudo systemctl restart openbullet-relay
```

**解除安裝：**

```bash
sudo systemctl disable --now openbullet-relay
sudo rm /etc/systemd/system/openbullet-relay.service
sudo systemctl daemon-reload
sudo rm -r /opt/openbullet-relay
```

然後從反向代理裡刪掉中繼的網站設定，再重新載入代理。

## 9. 內建限制

以下數值寫死在 `index.js` 中。

| 項目 | 限制 |
| --- | --- |
| 配對碼 | 6 位數字，只能用一次，10 分鐘內有效 |
| 產生配對碼 | 每個位址每分鐘 20 個，每台裝置每分鐘 5 個 |
| 嘗試配對碼 | 每個位址每分鐘 30 次，每台裝置每分鐘 10 次；同一位址試錯 5 次，這個位址 10 分鐘內不能再試；整個中繼 10 分鐘內一共試錯 300 次，到這 10 分鐘結束前所有人都不能再試 |
| 資料流 | 依發起方分開計：一台裝置自己發起最多 32 個，一台裝置連另一台最多 8 個，一台裝置最多被連 64 個（其中來自同一位址的最多 16 個），整個中繼 2048 個，每台裝置每分鐘新建 600 個 |
| 閒置的資料流 | 兩個方向 60 秒都沒有資料、額度或結束訊框就關閉（App 每 10 秒送一次心跳） |
| 連線 | 每個用戶端位址同時 64 條（`HUB_MAX_CONNECTIONS_PER_ADDRESS`），超過時回傳 HTTP 429 |
| 線上查詢與心跳 | 每台裝置每分鐘 `peer.query` 120 次；`hub.ping` 120 次，超過就中斷這台裝置 |
| 流量控制 | 每個流每個方向 8 MiB 視窗，每個資料框 64 KiB，慢速接收端最多緩衝 64 MiB |
| 控制訊息 | 每則 WebSocket 訊息最大 512 KiB |
| 登記 | 連上後 10 秒內必須完成 |
| 心跳 | 每 30 秒一次；同一裝置再次登記時，舊連線 4 秒內沒有回應就會被取代 |
| 裝置資料 | 名稱最多 20 個字元，頭像最大 256 KiB |
| 離線推播 | 每台裝置每分鐘 `push.send` 600 次，同一對裝置每分鐘 60 次；推播服務每支手機每分鐘 120 次，每個中繼位址每分鐘 3000 次 |

資料流依發起方分開計，陌生人只能佔滿一台裝置「被連」的那份額度，這台裝置照樣能主動連出去找聯絡人。一對裝置正常最多同時用工作階段 1 個、上傳 4 個，加上重新連線時的短暫重疊，所以每個方向給 8 個。輸錯的配對碼對應不到具體哪個碼，所以依位址和整個中繼計數。一個碼的有效期正好是 10 分鐘，每個碼一生最多被猜 300 次左右（命中率約 0.03%），猜中了兩邊還要各自確認。代價是：有人從很多位址猜碼時，你的中繼會暫停配對，直到這 10 分鐘結束。

## 10. 疑難排解

**App 連不上。**

- 位址必須以 `wss://` 開頭、以 `/v2/hub` 結尾。
- 在另一個網路裡執行 `curl https://relay.example.com/health`，應回傳上面那段 JSON。如果出現憑證錯誤，表示代理還沒拿到有效憑證：檢查 80、443 埠是否開放，網域是否解析到這台伺服器。
- 檢查經過代理的 WebSocket 升級，應回傳 `HTTP/1.1 101 Switching Protocols`（按 Ctrl-C 結束）：

  ```bash
  curl -i --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://relay.example.com/v2/hub
  ```

**代理回傳 502。** 中繼沒有在執行，查看 `systemctl status openbullet-relay` 和 `journalctl -u openbullet-relay`。

**所有人配對時都顯示嘗試次數過多，或者連線被拒絕（429）。** 中繼把所有使用者看成同一個位址：代理沒有設定 `X-Real-IP`，或者 `HUB_TRUST_PROXY_LOOPBACK` 不是 `1`。

**檔案暫存沒有開啟。** 日誌裡有 `File storage stays off`：在 `HUB_BLOB_DIR` 旁邊設定 `HUB_BLOB_ACCESS_CODE`，然後重新啟動。

**配對碼被拒絕。** 配對碼 10 分鐘後失效、只能用一次，而且兩台裝置必須填同一個中繼位址。

**連線大約每分鐘斷一次。** 代理、負載平衡器或 CDN 太早關閉閒置連線。把閒置逾時調到一分鐘以上；如果用了 Cloudflare，確認已開啟 WebSocket。

**負載高時服務反覆重新啟動。** 達到了記憶體上限。調高服務檔裡的 `--max-old-space-size` 和 `MemoryMax`。

## 11. 運作原理

- `GET /health` 回傳 `{"status":"ok","service":"openbullet-hub","protocol":2,"features":["stateless"]}`；開啟檔案暫存時，`features` 裡多一項 `"blobs"`；開啟離線推播轉交時多一項 `"push"`。
- `/v2/hub` 是 WebSocket。裝置用自己的 Ed25519 私鑰簽署中繼給出的挑戰來證明身分，裝置 ID 是公鑰的 SHA-256。之後中繼負責發放和兌換配對碼、告知哪些裝置在線上，並依額度流量控制轉送資料流的位元組。
- 每個資料流裡，兩台裝置之間跑的是 TLS 1.3，使用固定的自簽憑證指紋，並互相驗證裝置簽章。中繼始終拿不到這些金鑰。

- 開啟檔案暫存時，`/v2/blobs` 接收已登記裝置分塊上傳的密文，提交後憑下載權杖提供下載，到期刪除（`blobs.js`）。
- 開啟離線推播轉交時，已登記裝置傳來的 `push.send` 經核對、限流，附上傳送裝置 ID 交給推播服務，結果回給傳送方（`push.js`）。

協定以 `index.js`、`blobs.js`、`push.js` 和 `test/` 裡的測試為準。

## 12. 安全與授權

發現安全問題，請寄信到 openbullet.official@gmail.com 私下回報，不要公開提出 issue。

中繼以 [MIT 授權條款](LICENSE)發布。Pullet App 是獨立的軟體，不在此授權範圍內。
