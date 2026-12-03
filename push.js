// 推送网关：解开设备发来的推送凭证，核对目标和发送方，交给 APNs 或 FCM。
// 只在官方部署配置了网关私钥时启用；自建中继没有密钥，运营者设 HUB_PUSH_GATEWAY=on 后用 createGatewayForwarder 转交官方网关。
// 不落盘、不写日志：凭证、令牌、密文都只在这一次调用里经过，内存里只有按令牌的限流计数。
const http2 = require('node:http2');
const crypto = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { openCredential, unb64, MAX_CHUNKS } = require('./push-crypto');

const ID = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 一片密封后 2620 字节，base64url 为 3494 字符；上限留一点余量，同时保证 APNs 载荷不超过 4096 字节。
const BODY = /^[A-Za-z0-9_-]{1,3500}$/;
// 系统推送令牌：APNs 为十六进制（现为 64 位，苹果说明可能变长），FCM 为 base64url 加冒号。
const TOKENS = { ios: /^[0-9a-f]{64,200}$/, android: /^[A-Za-z0-9_:-]{20,4096}$/ };
const BUNDLES = { ios: ['dev.openbullet.openBullet'], android: ['dev.openbullet.open_bullet', 'dev.openbullet.open_bullet.alpha'] };
const APNS_HOSTS = { sandbox: 'https://api.sandbox.push.apple.com', production: 'https://api.push.apple.com' };

// 结果码沿用 HTTP 语义，中继据此回 push.sent.result（见 resultOf）。
const status = code => ({ status: code });

function validRequest(request) {
  return request && typeof request === 'object' &&
    typeof request.credential === 'string' && request.credential.length <= 4096 &&
    typeof request.targetId === 'string' && ID.test(request.targetId) &&
    typeof request.senderId === 'string' && ID.test(request.senderId) &&
    typeof request.messageId === 'string' && UUID.test(request.messageId) &&
    Number.isInteger(request.total) && request.total >= 1 && request.total <= MAX_CHUNKS &&
    Number.isInteger(request.index) && request.index >= 0 && request.index < request.total &&
    typeof request.body === 'string' && BODY.test(request.body);
}

function createApnsSender({ teamId, keyId, keyFile, connect = http2.connect, now = Date.now }) {
  let jwt, signing;
  const sessions = new Map();
  async function bearer() {
    // 苹果要求令牌 20–60 分钟内刷新，这里 50 分钟。
    if (jwt && jwt.expiresAt > now()) return jwt.value;
    signing ??= (async () => {
      const key = crypto.createPrivateKey(await readFile(keyFile, 'utf8'));
      const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
      const unsigned = `${encode({ alg: 'ES256', kid: keyId })}.${encode({ iss: teamId, iat: Math.floor(now() / 1000) })}`;
      const signature = crypto.sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      jwt = { value: `${unsigned}.${signature}`, expiresAt: now() + 50 * 60_000 };
      return jwt.value;
    })().finally(() => { signing = undefined; });
    return signing;
  }
  function session(env) {
    let current = sessions.get(env);
    if (current && !current.closed && !current.destroyed) return current;
    current = connect(APNS_HOSTS[env]);
    current.on('error', () => {}); current.on('goaway', () => current.close());
    current.unref?.();
    sessions.set(env, current);
    return current;
  }
  async function send({ env, bundle, token, collapseId, payload }) {
    const authorization = `bearer ${await bearer()}`;
    return new Promise(resolve => {
      let request;
      try {
        request = session(env).request({
          ':method': 'POST', ':path': `/3/device/${token}`, authorization,
          'apns-topic': bundle, 'apns-push-type': 'alert', 'apns-priority': '10',
          'apns-expiration': String(Math.floor(now() / 1000) + 7 * 24 * 3600), 'apns-collapse-id': collapseId,
          'content-type': 'application/json',
        });
      } catch (_) { return resolve(503); }
      const timer = setTimeout(() => { request.close(); resolve(503); }, 10_000);
      let code = 0, text = '';
      request.on('response', headers => { code = headers[':status']; });
      request.on('data', chunk => { if (text.length < 1024) text += chunk; });
      request.on('end', () => {
        clearTimeout(timer);
        if (code === 200) return resolve(202);
        let reason = '';
        try { reason = JSON.parse(text).reason; } catch (_) {}
        // 令牌失效或环境不对：让发送方删掉这份凭证。
        if (code === 410 || ['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered'].includes(reason)) return resolve(410);
        if (code === 429) return resolve(429);
        resolve(503);
      });
      request.on('error', () => { clearTimeout(timer); resolve(503); });
      request.end(JSON.stringify(payload));
    });
  }
  send.close = () => { for (const value of sessions.values()) value.close(); sessions.clear(); };
  return send;
}

function createPushGateway({ privateKey, bundles = BUNDLES, apns, fcm, now = Date.now,
  perTokenPerMinute = 120 } = {}) {
  if (!Buffer.isBuffer(privateKey) || privateKey.length !== 32) throw new Error('INVALID_GATEWAY_KEY');
  const counters = new Map();
  const sweep = setInterval(() => {
    const cutoff = now();
    for (const [key, counter] of counters) if (counter.until <= cutoff) counters.delete(key);
  }, 60_000);
  sweep.unref();

  async function deliver(request) {
    if (!validRequest(request)) return status(400);
    let fields;
    try { fields = openCredential(privateKey, request.credential); } catch (_) { return status(403); }
    if (!fields || fields.v !== 1 || fields.deviceId !== request.targetId || fields.senderId !== request.senderId ||
        !Object.hasOwn(TOKENS, fields.platform) || !(bundles[fields.platform] ?? []).includes(fields.bundle)) {
      return status(403);
    }
    const token = typeof fields.token === 'string' && fields.platform === 'ios' ? fields.token.toLowerCase() : fields.token;
    if (typeof token !== 'string' || !TOKENS[fields.platform].test(token)) return status(403);
    if (!Number.isInteger(fields.exp) || fields.exp * 1000 <= now()) return status(410);
    const key = crypto.createHash('sha256').update(`${fields.platform}:${token}`).digest('hex');
    const counter = counters.get(key);
    if (counter && counter.until > now()) {
      if (++counter.count > perTokenPerMinute) return status(429);
    } else counters.set(key, { count: 1, until: now() + 60_000 });
    // 同一条消息的各片共用一个折叠标识：手机在线时后到的片替换先到的通知（扩展会拼好全文再显示）。
    const collapseId = crypto.createHash('sha256').update(request.messageId).digest('hex').slice(0, 32);
    const data = { m: request.messageId, i: request.index, n: request.total, b: request.body };
    if (fields.platform === 'ios' && apns && (fields.env === 'sandbox' || fields.env === 'production')) {
      const payload = { aps: { alert: { 'loc-key': 'PUSH_NEW_MESSAGE' }, 'mutable-content': 1, sound: 'default' }, ...data };
      return status(await apns({ env: fields.env, bundle: fields.bundle, token, collapseId, payload }));
    }
    if (fields.platform === 'android' && fcm) return status(await fcm(token, data));
    return status(503);
  }
  deliver.close = () => { clearInterval(sweep); apns?.close?.(); };
  return deliver;
}

// 自建中继：把请求原样转交官方网关。默认不转交；HUB_PUSH_GATEWAY=on 转交官方网关，设为 http(s) 地址转交该地址。
function createGatewayForwarder(url, { fetch = globalThis.fetch } = {}) {
  return async function deliver(request) {
    try {
      const response = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request), signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      return status(response.status);
    } catch (_) { return status(503); }
  };
}

const OFFICIAL_GATEWAY = 'https://openbullet-sg.duckdns.org/v2/push';

const resultOf = code => code === 202 ? 'accepted' : code === 403 || code === 410 ? 'invalid' : code === 429 ? 'limited' : 'unavailable';

// 网关私钥：HUB_PUSH_GATEWAY_KEY_FILE（推荐，文件权限 0600）或 HUB_PUSH_GATEWAY_KEY。
function pushGatewayFromEnv(env = process.env, { readKey = file => require('node:fs').readFileSync(file, 'utf8'), warn = console.warn } = {}) {
  const keyText = (env.HUB_PUSH_GATEWAY_KEY_FILE ? readKey(env.HUB_PUSH_GATEWAY_KEY_FILE) : env.HUB_PUSH_GATEWAY_KEY)?.trim();
  if (keyText) {
    const projectId = env.OPENBULLET_FCM_PROJECT_ID, credentialFile = env.OPENBULLET_FCM_CREDENTIALS;
    const fcm = projectId && credentialFile ? require('./fcm').createFcmSender({ projectId, credentialFile }) : undefined;
    const apns = env.APNS_TEAM_ID && env.APNS_KEY_ID && env.APNS_KEY_FILE
      ? createApnsSender({ teamId: env.APNS_TEAM_ID, keyId: env.APNS_KEY_ID, keyFile: env.APNS_KEY_FILE }) : undefined;
    return { deliver: createPushGateway({ privateKey: unb64(keyText), apns, fcm }), local: true };
  }
  const setting = env.HUB_PUSH_GATEWAY?.trim();
  const url = setting === 'on' ? OFFICIAL_GATEWAY : /^https?:\/\//.test(setting ?? '') ? setting : undefined;
  if (!url && setting && setting !== 'off') warn(`HUB_PUSH_GATEWAY=${JSON.stringify(setting)} is not "on", "off" or an http(s) URL; push forwarding stays off`);
  return url ? { deliver: createGatewayForwarder(url), local: false } : undefined;
}

module.exports = { BUNDLES, createPushGateway, createApnsSender, createGatewayForwarder, pushGatewayFromEnv, resultOf, validRequest };
