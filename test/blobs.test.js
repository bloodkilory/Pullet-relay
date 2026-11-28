// 中继暂存（docs/中继暂存转发/05中继暂存协议.md）：令牌、接入码、上限、分块上传与续传、提交校验、下载令牌、到期与删除。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');
const { createHub } = require('../index');
const { createBlobStore, blobStoreFromEnv, CIPHER_CHUNK } = require('../blobs');

function identity(name = 'Blob device') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const id = crypto.createHash('sha256').update(raw).digest('hex');
  return { id, privateKey, publicKey: raw.toString('base64url'), profile: { id, name, color: 0xff5577bb, avatar: null, version: 1 } };
}

async function start(t, storeOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-blobs-'));
  let clock = Date.now();
  // 水位设 1：不受本机磁盘实际使用率影响。
  const store = createBlobStore({ dir, now: () => clock, watermark: 1, ...storeOptions });
  const server = createHub({ blobs: store });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const sockets = new Set();
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = server.address().port;
  return { dir, store, sockets, base: `http://127.0.0.1:${port}`, url: `ws://127.0.0.1:${port}/v2/hub`,
    advance: (ms) => { clock += ms; }, now: () => clock };
}

async function connect(hub, person = identity()) {
  const ws = new WebSocket(hub.url);
  hub.sockets.add(ws);
  const queue = [], waiters = [];
  ws.on('message', (data) => {
    const message = JSON.parse(data.toString());
    const index = waiters.findIndex((entry) => entry.predicate(message));
    if (index < 0) queue.push(message); else waiters.splice(index, 1)[0].resolve(message);
  });
  const next = (predicate = () => true) => {
    const index = queue.findIndex(predicate);
    if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const entry = { predicate, resolve: (value) => { clearTimeout(timer); resolve(value); } };
      const timer = setTimeout(() => reject(new Error('message timeout')), 2000);
      waiters.push(entry);
    });
  };
  const challenge = await next((m) => m.type === 'hub.challenge');
  ws.send(JSON.stringify({ type: 'client.register', deviceId: person.id, publicKey: person.publicKey,
    signature: crypto.sign(null, Buffer.from(`openBullet/hub/2\n${challenge.nonce}\n${person.id}`), person.privateKey).toString('base64url'),
    profile: person.profile, platform: 'test' }));
  const registered = await next((m) => m.type === 'hub.registered');
  const send = (m) => ws.send(JSON.stringify(m));
  const token = async (accessCode) => {
    send({ type: 'blob.token', requestId: 'r1', ...(accessCode === undefined ? {} : { accessCode }) });
    return next((m) => m.type === 'blob.token.ok' || m.type === 'hub.error');
  };
  return { ws, registered, next, send, token, person };
}

const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const readToken = () => crypto.randomBytes(32).toString('base64url');
const auth = (token) => ({ Authorization: `Bearer ${token}` });

/** 造一份 [chunkCount] 块、末块 [last] 字节的“密文”（中继不解密，内容任意）。 */
function cipherChunks(chunkCount, last) {
  return Array.from({ length: chunkCount }, (_, n) => crypto.randomBytes(n < chunkCount - 1 ? CIPHER_CHUNK : last));
}

async function createBlob(hub, token, chunks, read = readToken()) {
  const response = await fetch(`${hub.base}/v2/blobs`, { method: 'POST', headers: { ...auth(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ ciphertextBytes: chunks.reduce((n, c) => n + c.length, 0), chunkCount: chunks.length,
      readTokenHash: sha(Buffer.from(read, 'base64url')) }) });
  return { response, body: await response.json().catch(() => null), read };
}

const put = (hub, token, id, n, data) => fetch(`${hub.base}/v2/blobs/${id}/chunks/${n}`, { method: 'PUT', headers: auth(token), body: data });
const commit = (hub, token, id, digest) => fetch(`${hub.base}/v2/blobs/${id}/commit`, { method: 'POST',
  headers: { ...auth(token), 'Content-Type': 'application/json' }, body: JSON.stringify({ ciphertextDigest: digest }) });
const get = (hub, id, n, read) => fetch(`${hub.base}/v2/blobs/${id}/chunks/${n}`, { headers: read ? { 'X-OpenBullet-Blob-Token': read } : {} });

test('a relay without a blob dir does not announce or accept storage', async (t) => {
  const server = createHub();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual((await (await fetch(`${base}/health`)).json()).features, ['stateless']);
  assert.equal((await fetch(`${base}/v2/blobs`, { method: 'POST' })).status, 404);
});

test('announces storage, uploads in chunks with resume, commits after checking the digest, and serves only with the read token', async (t) => {
  const hub = await start(t);
  assert.deepEqual((await (await fetch(`${hub.base}/health`)).json()).features, ['stateless', 'blobs']);
  const sender = await connect(hub);
  assert.deepEqual(sender.registered.blobs, { path: '/v2/blobs', retentionHours: 72, maxBytes: 2 * 1024 ** 3, chunkBytes: 1024 * 1024, accessCode: false });
  const { token } = await sender.token();
  const chunks = cipherChunks(2, 100);
  const { response, body, read } = await createBlob(hub, token, chunks);
  assert.equal(response.status, 201);
  const id = body.blobId;
  // 长度不对的块被拒绝；只传了第一块时查询能看出从哪续传。
  assert.equal((await put(hub, token, id, 1, Buffer.alloc(99))).status, 400);
  assert.equal((await put(hub, token, id, 0, chunks[0])).status, 204);
  assert.deepEqual((await (await fetch(`${hub.base}/v2/blobs/${id}`, { headers: auth(token) })).json()).received, [0]);
  assert.equal((await commit(hub, token, id, sha(Buffer.concat(chunks)))).status, 409);
  assert.equal((await put(hub, token, id, 1, chunks[1])).status, 204);
  assert.equal((await commit(hub, token, id, sha(Buffer.from('wrong')))).status, 422);
  // 提交前别人拿令牌也下不到。
  assert.equal((await get(hub, id, 0, read)).status, 404);
  const committed = await commit(hub, token, id, sha(Buffer.concat(chunks)));
  assert.equal(committed.status, 200);
  assert.equal((await committed.json()).expiresAt, hub.now() + 72 * 3600_000);
  assert.equal((await put(hub, token, id, 1, chunks[1])).status, 409);

  assert.equal((await get(hub, id, 1)).status, 403);
  assert.equal((await get(hub, id, 1, readToken())).status, 403);
  const downloaded = await get(hub, id, 1, read);
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), chunks[1]);
  // 中继盘上只有令牌摘要，没有令牌本身。
  const meta = fs.readFileSync(path.join(hub.dir, id, 'meta.json'), 'utf8');
  assert.equal(meta.includes(read), false);
});

test('only the uploader can touch an upload; uploads without a token are refused', async (t) => {
  const hub = await start(t);
  const sender = await connect(hub), other = await connect(hub, identity('Other'));
  const { token } = await sender.token();
  const { token: otherToken } = await other.token();
  const chunks = cipherChunks(1, 50);
  assert.equal((await createBlob(hub, 'x'.repeat(43), chunks)).response.status, 401);
  const { body } = await createBlob(hub, token, chunks);
  assert.equal((await put(hub, otherToken, body.blobId, 0, chunks[0])).status, 404);
  assert.equal((await fetch(`${hub.base}/v2/blobs/${body.blobId}`, { method: 'DELETE', headers: auth(otherToken) })).status, 404);
  assert.equal((await fetch(`${hub.base}/v2/blobs/${body.blobId}`, { method: 'DELETE', headers: auth(token) })).status, 204);
  assert.equal(fs.existsSync(path.join(hub.dir, body.blobId)), false);
});

// 2026-11-28 审查：试错原来按连接和设备身份计，重连或换一个自生成的身份就清零。改为按来源地址计。
test('an access code is required when set, and ten wrong codes lock the address out whatever the identity', async (t) => {
  const hub = await start(t, { accessCode: 'team-only' });
  const sender = await connect(hub);
  assert.equal(sender.registered.blobs.accessCode, true);
  assert.equal((await sender.token()).error, 'BLOB_ACCESS_DENIED');
  assert.equal((await sender.token('team-only')).type, 'blob.token.ok', 'a few wrong tries do not lock a real user out');
  for (let i = 0; i < 9; i++) assert.equal((await sender.token('guess')).error, 'BLOB_ACCESS_DENIED');
  assert.equal((await sender.token('team-only')).error, 'BLOB_ACCESS_DENIED', 'locked: even the right code is refused');
  const other = await connect(hub, identity('B'));
  assert.equal((await other.token('team-only')).error, 'BLOB_ACCESS_DENIED', 'a new connection and identity from the same address stay locked');
  assert.equal(sender.ws.readyState, 1, 'the relay connection itself stays up for messages');
});

test('limits: single file, per device and total, with clear errors', async (t) => {
  const hub = await start(t, { maxBytes: CIPHER_CHUNK * 2, deviceQuota: CIPHER_CHUNK * 3, totalBytes: CIPHER_CHUNK * 4 });
  const a = await connect(hub), b = await connect(hub, identity('B'));
  const { token } = await a.token();
  const { token: tokenB } = await b.token();
  assert.equal((await createBlob(hub, token, cipherChunks(3, CIPHER_CHUNK))).response.status, 413);
  assert.equal((await createBlob(hub, token, cipherChunks(2, CIPHER_CHUNK))).response.status, 201);
  const quota = await createBlob(hub, token, cipherChunks(2, CIPHER_CHUNK));
  assert.equal(quota.response.status, 507);
  assert.equal(quota.body.code, 'BLOB_QUOTA');
  assert.equal((await createBlob(hub, tokenB, cipherChunks(2, CIPHER_CHUNK))).response.status, 201);
  const full = await createBlob(hub, tokenB, cipherChunks(1, CIPHER_CHUNK));
  assert.equal(full.body.code, 'BLOB_STORAGE_FULL');
});

test('expired and unfinished uploads are swept, and a restarted relay rebuilds its index from disk', async (t) => {
  const hub = await start(t, { retentionHours: 1 });
  const sender = await connect(hub);
  const { token } = await sender.token();
  const chunks = cipherChunks(1, 64);
  const done = await createBlob(hub, token, chunks);
  await put(hub, token, done.body.blobId, 0, chunks[0]);
  await commit(hub, token, done.body.blobId, sha(chunks[0]));
  const unfinished = await createBlob(hub, token, chunks);

  // 换一个读同一目录的存储（模拟重启）：提交过的照样能下，未提交的照样能续传。
  const restarted = createBlobStore({ dir: hub.dir, now: hub.now });
  t.after(() => restarted.close());
  hub.advance(30 * 60_000);
  assert.equal((await get(hub, done.body.blobId, 0, done.read)).status, 200);
  hub.advance(31 * 60_000);
  hub.store.sweep();
  assert.equal((await get(hub, done.body.blobId, 0, done.read)).status, 404);
  assert.equal(fs.existsSync(path.join(hub.dir, done.body.blobId)), false);
  assert.equal(fs.existsSync(path.join(hub.dir, unfinished.body.blobId)), true);
  hub.advance(5 * 3600_000);
  hub.store.sweep();
  assert.equal(fs.existsSync(path.join(hub.dir, unfinished.body.blobId)), false);
});

// 2026-11-29（项目审查待确认事项 R3）：开暂存必须设接入码，否则中继不开暂存并说明原因。
test('file storage only turns on from the environment when an access code is set', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbullet-blob-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logged = [];
  assert.equal(blobStoreFromEnv({}, logged.push.bind(logged)), undefined);
  assert.deepEqual(logged, [], 'no storage asked for, nothing to say');
  assert.equal(blobStoreFromEnv({ HUB_BLOB_DIR: dir }, logged.push.bind(logged)), undefined);
  assert.equal(blobStoreFromEnv({ HUB_BLOB_DIR: dir, HUB_BLOB_ACCESS_CODE: '' }, logged.push.bind(logged)), undefined);
  assert.equal(logged.length, 2);
  assert.match(logged[0], /HUB_BLOB_ACCESS_CODE/);
  const store = blobStoreFromEnv({ HUB_BLOB_DIR: dir, HUB_BLOB_ACCESS_CODE: 'our-team-code' }, logged.push.bind(logged));
  t.after(() => store.close());
  assert.equal(store.capabilities().accessCode, true);
  assert.equal(logged.length, 2);
});
