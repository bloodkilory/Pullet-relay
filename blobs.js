// 中继暂存（2026-11-27，协议见 docs/中继暂存转发/05中继暂存协议.md）：群文件由发送方加密后上传一次，成员按需下载。
// 中继只存密文和下载令牌的 SHA-256，读不到文件内容；不配置存储目录就不开启。
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const CHUNK = 1024 * 1024;             // 明文分块
const CIPHER_CHUNK = CHUNK + 16;       // 密文分块（带 16 字节认证标签）
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UNCOMMITTED_MS = 6 * 3600_000;
const UPLOAD_TOKEN_MS = 10 * 60_000;

class BlobError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

function createBlobStore({ dir, retentionHours = 72, maxBytes = 2 * 1024 ** 3, deviceQuota = 5 * 1024 ** 3,
  totalBytes = 40 * 1024 ** 3, watermark = 0.85, accessCode = '', downloadsPerMinute = 1200, now = Date.now } = {}) {
  if (!dir) throw new Error('blob dir required');
  const retentionMs = Math.min(168, Math.max(1, Math.round(retentionHours))) * 3600_000;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const blobs = new Map();          // blobId → meta（内存索引，启动时扫描重建）
  const uploadTokens = new Map();   // 上传令牌 → { deviceId, expiresAt }（只在内存）
  const downloadRates = new Map();  // IP → { count, until }

  const metaFile = (id) => path.join(dir, id, 'meta.json');
  const chunkFile = (id, n) => path.join(dir, id, 'chunks', String(n));
  const usage = (owner) => { let sum = 0; for (const m of blobs.values()) if (!owner || m.owner === owner) sum += m.ciphertextBytes; return sum; };
  const chunkLength = (meta, n) => n < meta.chunkCount - 1 ? CIPHER_CHUNK : meta.ciphertextBytes - (meta.chunkCount - 1) * CIPHER_CHUNK;

  // 启动时重建索引：坏目录直接删掉（没有 meta.json 的上传无法续传，也不可能被下载）。
  for (const id of fs.readdirSync(dir)) {
    try {
      if (!UUID.test(id)) continue;
      const meta = JSON.parse(fs.readFileSync(metaFile(id), 'utf8'));
      meta.received = new Set();
      const chunks = path.join(dir, id, 'chunks');
      if (fs.existsSync(chunks)) {
        for (const name of fs.readdirSync(chunks)) {
          const n = Number(name);
          if (Number.isInteger(n) && n >= 0 && n < meta.chunkCount && fs.statSync(path.join(chunks, name)).size === chunkLength(meta, n)) meta.received.add(n);
        }
      }
      blobs.set(id, meta);
    } catch (_) {
      fs.rmSync(path.join(dir, id), { recursive: true, force: true });
    }
  }

  function persist(meta) {
    const { received, ...stored } = meta;
    const file = metaFile(meta.blobId);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(stored), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  function remove(id) {
    blobs.delete(id);
    fs.rmSync(path.join(dir, id), { recursive: true, force: true });
  }

  function sweep() {
    const t = now();
    // 一个目录删不掉（还有上传在写、权限问题）不能让定时器抛出未捕获异常、带走整个中继进程；下次清理再试（2026-11-29 审查）。
    for (const [id, meta] of blobs) {
      if (meta.expiresAt > t) continue;
      try { remove(id); } catch (error) { console.error(`blob sweep: could not remove ${id}: ${error.code || error.message}`); }
    }
    for (const [token, info] of uploadTokens) if (info.expiresAt <= t) uploadTokens.delete(token);
    for (const [ip, rate] of downloadRates) if (rate.until <= t) downloadRates.delete(ip);
  }
  const timer = setInterval(sweep, 10 * 60_000);
  timer.unref();

  function diskFull() {
    try {
      const stat = fs.statfsSync(dir);
      return stat.blocks > 0 && (stat.blocks - stat.bavail) / stat.blocks > watermark;
    } catch (_) { return false; }
  }

  function capabilities() {
    return { path: '/v2/blobs', retentionHours: retentionMs / 3600_000, maxBytes, chunkBytes: CHUNK, accessCode: Boolean(accessCode) };
  }

  /** 已登记的设备申请上传令牌；设了接入码就必须一致。 */
  function issueToken(deviceId, code) {
    if (accessCode) {
      const given = Buffer.from(typeof code === 'string' ? code : '');
      const expected = Buffer.from(accessCode);
      if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) throw new BlobError(403, 'BLOB_ACCESS_DENIED');
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const expiresAt = now() + UPLOAD_TOKEN_MS;
    uploadTokens.set(token, { deviceId, expiresAt });
    return { token, expiresAt };
  }

  function owner(req) {
    const header = req.headers.authorization;
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
    const info = TOKEN.test(token) ? uploadTokens.get(token) : null;
    if (!info || info.expiresAt <= now()) throw new BlobError(401, 'UNAUTHENTICATED');
    return info.deviceId;
  }

  function own(id, deviceId) {
    const meta = blobs.get(id);
    if (!meta || meta.owner !== deviceId || meta.expiresAt <= now()) throw new BlobError(404, 'BLOB_NOT_FOUND');
    return meta;
  }

  async function readJson(req) {
    const parts = []; let size = 0;
    for await (const part of req) {
      size += part.length;
      if (size > 4096) throw new BlobError(400, 'INVALID_ARGUMENT');
      parts.push(part);
    }
    try { return JSON.parse(Buffer.concat(parts).toString('utf8')); } catch (_) { throw new BlobError(400, 'INVALID_ARGUMENT'); }
  }

  function json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  }

  async function create(req, res) {
    const deviceId = owner(req);
    const body = await readJson(req);
    const { ciphertextBytes, chunkCount, readTokenHash } = body || {};
    if (!Number.isSafeInteger(chunkCount) || chunkCount < 1 || !Number.isSafeInteger(ciphertextBytes) ||
        typeof readTokenHash !== 'string' || !HEX64.test(readTokenHash)) throw new BlobError(400, 'INVALID_ARGUMENT');
    const last = ciphertextBytes - (chunkCount - 1) * CIPHER_CHUNK;
    if (last < 16 || last > CIPHER_CHUNK) throw new BlobError(400, 'INVALID_ARGUMENT');
    if (ciphertextBytes - 16 * chunkCount > maxBytes) throw new BlobError(413, 'BLOB_TOO_LARGE');
    sweep();
    if (usage(deviceId) + ciphertextBytes > deviceQuota) throw new BlobError(507, 'BLOB_QUOTA');
    if (usage() + ciphertextBytes > totalBytes || diskFull()) throw new BlobError(507, 'BLOB_STORAGE_FULL');
    const blobId = crypto.randomUUID();
    const meta = { blobId, owner: deviceId, ciphertextBytes, chunkCount, readTokenHash, createdAt: now(),
      committedAt: null, expiresAt: now() + UNCOMMITTED_MS, received: new Set() };
    fs.mkdirSync(path.join(dir, blobId, 'chunks'), { recursive: true, mode: 0o700 });
    persist(meta);
    blobs.set(blobId, meta);
    json(res, 201, { blobId, expiresAt: meta.expiresAt });
  }

  async function putChunk(req, res, id, n) {
    const meta = own(id, owner(req));
    if (meta.committedAt) throw new BlobError(409, 'BLOB_COMMITTED');
    if (n >= meta.chunkCount) throw new BlobError(400, 'INVALID_ARGUMENT');
    const expected = chunkLength(meta, n);
    const target = chunkFile(id, n), temporary = `${target}.${crypto.randomBytes(4).toString('hex')}.part`;
    let size = 0;
    const out = fs.createWriteStream(temporary, { mode: 0o600 });
    // 写盘出错（磁盘满、目录被删）时流会发 error 事件，没人接就会让整个中继进程退出：记下来，在下面按失败处理。
    let failed = null;
    out.on('error', (error) => { failed = failed || error; });
    try {
      for await (const part of req) {
        size += part.length;
        if (size > expected) throw new BlobError(400, 'INVALID_ARGUMENT');
        if (failed) throw failed;
        // 等写盘时挂的两个监听用完就摘掉：原来每次背压都多留一个 error 监听，一个分块就能攒出十几个（Node 报 MaxListeners）。
        if (!out.write(part)) {
          await new Promise((resolve) => {
            const done = () => { out.off('drain', done); out.off('error', done); resolve(); };
            out.once('drain', done); out.once('error', done);
          });
        }
      }
      if (failed) throw failed;
      await new Promise((resolve, reject) => { out.once('error', reject); out.end(() => failed ? reject(failed) : resolve()); });
      if (size !== expected) throw new BlobError(400, 'INVALID_ARGUMENT');
      if (!blobs.has(id)) throw new BlobError(404, 'BLOB_NOT_FOUND');
      await fsp.rename(temporary, target);
    } catch (error) {
      out.destroy();
      await fsp.rm(temporary, { force: true });
      throw error;
    }
    meta.received.add(n);
    json(res, 204);
  }

  function status(req, res, id) {
    const meta = own(id, owner(req));
    json(res, 200, { chunkCount: meta.chunkCount, received: [...meta.received].sort((a, b) => a - b),
      committed: Boolean(meta.committedAt), expiresAt: meta.expiresAt });
  }

  async function commit(req, res, id) {
    const meta = own(id, owner(req));
    const { ciphertextDigest } = (await readJson(req)) || {};
    if (typeof ciphertextDigest !== 'string' || !HEX64.test(ciphertextDigest)) throw new BlobError(400, 'INVALID_ARGUMENT');
    if (meta.committedAt) return json(res, 200, { expiresAt: meta.expiresAt });
    if (meta.received.size !== meta.chunkCount) throw new BlobError(409, 'BLOB_INCOMPLETE');
    const hash = crypto.createHash('sha256');
    for (let n = 0; n < meta.chunkCount; n++) {
      for await (const part of fs.createReadStream(chunkFile(id, n))) hash.update(part);
    }
    if (hash.digest('hex') !== ciphertextDigest) throw new BlobError(422, 'BLOB_DIGEST_MISMATCH');
    meta.committedAt = now();
    meta.expiresAt = meta.committedAt + retentionMs;
    persist(meta);
    json(res, 200, { expiresAt: meta.expiresAt });
  }

  function download(req, res, id, n, address) {
    const t = now();
    let rate = downloadRates.get(address);
    if (!rate || rate.until <= t) { rate = { count: 0, until: t + 60_000 }; downloadRates.set(address, rate); }
    if (++rate.count > downloadsPerMinute) throw new BlobError(429, 'RATE_LIMITED');
    const meta = blobs.get(id);
    // 不存在、未提交、已到期、已删除一律 404，不暴露区别。
    if (!meta || !meta.committedAt || meta.expiresAt <= t || n >= meta.chunkCount) throw new BlobError(404, 'BLOB_NOT_FOUND');
    const token = req.headers['x-openbullet-blob-token'];
    const hash = typeof token === 'string' && TOKEN.test(token) ? crypto.createHash('sha256').update(Buffer.from(token, 'base64url')).digest() : null;
    if (!hash || !crypto.timingSafeEqual(hash, Buffer.from(meta.readTokenHash, 'hex'))) throw new BlobError(403, 'BLOB_TOKEN');
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': chunkLength(meta, n), 'Cache-Control': 'no-store' });
    const stream = fs.createReadStream(chunkFile(id, n));
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  function destroy(req, res, id) {
    own(id, owner(req));
    remove(id);
    json(res, 204);
  }

  /** 处理 `/v2/blobs` 下的请求；不是这个前缀返回 false。[address] 是限流用的来源地址。 */
  function handle(req, res, address) {
    const url = new URL(req.url, 'http://relay');
    if (url.pathname !== '/v2/blobs' && !url.pathname.startsWith('/v2/blobs/')) return false;
    const parts = url.pathname.split('/').slice(3);
    const route = async () => {
      if (parts.length === 0 && req.method === 'POST') return create(req, res);
      const id = parts[0];
      if (!UUID.test(id || '')) throw new BlobError(404, 'BLOB_NOT_FOUND');
      if (parts.length === 1 && req.method === 'GET') return status(req, res, id);
      if (parts.length === 1 && req.method === 'DELETE') return destroy(req, res, id);
      if (parts.length === 2 && parts[1] === 'commit' && req.method === 'POST') return commit(req, res, id);
      if (parts.length === 3 && parts[1] === 'chunks' && /^\d{1,9}$/.test(parts[2])) {
        const n = Number(parts[2]);
        if (req.method === 'PUT') return putChunk(req, res, id, n);
        if (req.method === 'GET') return download(req, res, id, n, address);
      }
      throw new BlobError(404, 'NOT_FOUND');
    };
    route().catch((error) => {
      if (res.headersSent) { res.destroy(); return; }
      const known = error instanceof BlobError;
      json(res, known ? error.status : 500, { code: known ? error.code : 'INTERNAL' });
      if (known && error.status < 500) req.resume();
    });
    return true;
  }

  return { handle, issueToken, capabilities, sweep, close: () => clearInterval(timer), BlobError };
}

/** 从环境变量创建；没设 `HUB_BLOB_DIR` 返回 undefined（不开启暂存）。 */
function blobStoreFromEnv(env = process.env, log = console.error) {
  if (!env.HUB_BLOB_DIR) return undefined;
  // 2026-11-29（项目审查待确认事项 R3）：不设接入码就不开暂存。设备身份可以随手生成，没有接入码时
  // 任何知道中继地址的人都能往上存文件，直到占满总量上限。
  if (!env.HUB_BLOB_ACCESS_CODE) {
    log('File storage stays off: HUB_BLOB_DIR is set but HUB_BLOB_ACCESS_CODE is not. Set an access code to turn storage on.');
    return undefined;
  }
  const number = (name, fallback) => env[name] === undefined || env[name] === '' ? fallback : Number(env[name]);
  return createBlobStore({
    dir: env.HUB_BLOB_DIR,
    retentionHours: number('HUB_BLOB_RETENTION_HOURS', 72),
    maxBytes: number('HUB_BLOB_MAX_BYTES', 2 * 1024 ** 3),
    deviceQuota: number('HUB_BLOB_DEVICE_QUOTA_BYTES', 5 * 1024 ** 3),
    totalBytes: number('HUB_BLOB_TOTAL_BYTES', 40 * 1024 ** 3),
    watermark: number('HUB_BLOB_DISK_WATERMARK', 0.85),
    accessCode: env.HUB_BLOB_ACCESS_CODE,
  });
}

module.exports = { createBlobStore, blobStoreFromEnv, CHUNK, CIPHER_CHUNK };
