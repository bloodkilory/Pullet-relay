# openBullet 中繼

[English](README.md) · [简体中文](README.zh-Hans.md) · 繁體中文

在同一個網路裡，openBullet 讓裝置直接互連。要跨網際網路找到另一台裝置，兩邊都要連到一個中繼。openBullet 不替你營運中繼：這個儲存庫就是中繼本身，一個由你自己執行的小型 Node.js 服務。它在裝置之間轉送加密後的位元組，自己讀不到內容。

- **無狀態：** 不往磁碟寫入任何東西，重新啟動後記憶體裡的一切都會清空。
- **小：** 伺服器程式碼只有一個檔案，只依賴 `ws`。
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
| | 推播權杖（僅在設定了推播喚醒時，見第 7 節） |

中繼不寫入磁碟，只在啟動時記一行日誌。執行期間，記憶體裡只放連接裝置所需的東西：線上裝置、配對碼（10 分鐘後失效）、限流計數；使用推播喚醒時，還有推播權杖和封鎖名單。你是營運者，右邊這些中繼資料會經過你自己控制的伺服器。

## 2. 準備條件

- 一台有 systemd、有公開 IP 的 Linux 伺服器。小型雲端主機就夠用，服務檔把中繼的記憶體上限設為 768 MB。
- 一個網域名稱，A 或 AAAA 紀錄指向這台伺服器。App 只透過 `wss://` 連線，且憑證必須是裝置信任的，所以中繼需要真正的網域和憑證。免費的動態 DNS 名稱也可以。
- 網際網路能連到 80 和 443 埠（80 用來申請憑證）。
- Node.js 22 LTS（Node.js 20 也能用）和 git。
- [Caddy](https://caddyserver.com/docs/install) 2，或符合第 5 節要求的其他反向代理。

## 3. 先在自己的電腦上試跑

```bash
git clone https://github.com/bloodkilory/openBullet-relay.git
cd openBullet-relay
npm ci --omit=dev --ignore-scripts
npm test
npm start
```

`npm start` 會輸出 `openBullet Hub protocol 2 listening on 127.0.0.1:9000`。另開一個終端機：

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
sudo git clone https://github.com/bloodkilory/openBullet-relay.git /opt/openbullet-relay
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
- 使用裝置信任的憑證。

`X-Real-IP` 很重要，因為配對依來源位址限流。沒有它，所有人在中繼看來都是 `127.0.0.1`，共用同一份額度，例如全體使用者每分鐘總共只能產生 20 個配對碼。中繼只在開啟 `HUB_TRUST_PROXY_LOOPBACK=1`（服務檔裡已經設好）時，讀取來自本機的連線上的這個標頭。

**防火牆：** 開放 TCP 80 和 443（要用 HTTP/3 的話再開放 UDP 443），不要對外開放 9000 埠。

## 6. 在 App 裡連上中繼

在每台要透過這個中繼互連的裝置上：

1. 開啟 **新增裝置**。
2. 點底部的 **中繼伺服器**，填入含路徑的完整位址，例如 `wss://relay.example.com/v2/hub`，再點 **重新連線**。**網際網路連線** 會開啟，並顯示 **中繼已連線**。
3. 要彼此連通的裝置，都填同一個中繼位址。
4. 配對時，一台裝置顯示六位數配對碼，在另一台裝置上 10 分鐘內輸入，然後點 **配對**。

知道位址的人都能在你的中繼上登記裝置。他們依然讀不到任何內容，你的裝置也只接受已配對的裝置；但還是請只把位址告訴信任的人。

## 7. 設定項目

設定使用環境變數，寫在服務檔裡的 `Environment=` 行。修改後執行 `sudo systemctl daemon-reload && sudo systemctl restart openbullet-relay`。

| 變數 | 預設值 | 作用 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 監聽位址。放在反向代理後面時保持本機迴路位址。 |
| `PORT` | `9000` | 監聽埠。 |
| `HUB_TRUST_PROXY_LOOPBACK` | 關閉 | 設為 `1` 時，對來自 `127.0.0.1` 或 `::1` 的連線，以 `X-Real-IP` 作為用戶端位址。代理和中繼在同一台機器上時需要開啟。 |
| `OPENBULLET_FCM_PROJECT_ID`、`OPENBULLET_FCM_CREDENTIALS` | 不設定 | 透過 Firebase 雲端通訊喚醒 Android 裝置。只對用同一個 Firebase 專案建置的 App 有效，官方 openBullet App 無法被自架中繼喚醒。請兩項都不要設定。 |

記憶體上限在服務檔裡：`ExecStart` 中的 `--max-old-space-size`（JavaScript 堆積，單位 MB），以及 `MemoryMax`。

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
| 嘗試配對碼 | 每個位址每分鐘 30 次，每台裝置每分鐘 10 次 |
| 資料流 | 每台裝置同時 16 個，整個中繼 1024 個，每台裝置每分鐘新建 600 個 |
| 流量控制 | 每個流每個方向 8 MiB 視窗，每個資料框 64 KiB，慢速接收端最多緩衝 64 MiB |
| 控制訊息 | 每則 WebSocket 訊息最大 512 KiB |
| 登記 | 連上後 10 秒內必須完成 |
| 心跳 | 每 30 秒一次；同一裝置再次登記時，舊連線 4 秒內沒有回應就會被取代 |
| 裝置資料 | 名稱最多 20 個字元，頭像最大 256 KiB |
| 推播喚醒 | 每台裝置每分鐘 60 次，同一目標每 10 秒一次 |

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

**所有人配對時都顯示嘗試次數過多。** 中繼把所有使用者看成同一個位址：代理沒有設定 `X-Real-IP`，或者 `HUB_TRUST_PROXY_LOOPBACK` 不是 `1`。

**配對碼被拒絕。** 配對碼 10 分鐘後失效、只能用一次，而且兩台裝置必須填同一個中繼位址。

**連線大約每分鐘斷一次。** 代理、負載平衡器或 CDN 太早關閉閒置連線。把閒置逾時調到一分鐘以上；如果用了 Cloudflare，確認已開啟 WebSocket。

**負載高時服務反覆重新啟動。** 達到了記憶體上限。調高服務檔裡的 `--max-old-space-size` 和 `MemoryMax`。

## 11. 運作原理

- `GET /health` 回傳 `{"status":"ok","service":"openbullet-hub","protocol":2,"features":["stateless"]}`。
- `/v2/hub` 是 WebSocket。裝置用自己的 Ed25519 私鑰簽署中繼給出的挑戰來證明身分，裝置 ID 是公鑰的 SHA-256。之後中繼負責發放和兌換配對碼、告知哪些裝置在線上，並依額度流量控制轉送資料流的位元組。
- 每個資料流裡，兩台裝置之間跑的是 TLS 1.3，使用固定的自簽憑證指紋，並互相驗證裝置簽章。中繼始終拿不到這些金鑰。

協定以 `index.js` 和 `test/` 裡的測試為準。

## 12. 安全與授權

發現安全問題，請寄信到 openbullet.official@gmail.com 私下回報，不要公開提出 issue。

中繼以 [MIT 授權條款](LICENSE)發布。openBullet App 是獨立的軟體，不在此授權範圍內。
