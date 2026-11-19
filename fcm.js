const { readFile } = require('node:fs/promises');
const { createPrivateKey, sign } = require('node:crypto');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const failure = code => Object.assign(new Error(code), { code });

function createFcmSender({ projectId, credentialFile, fetch = globalThis.fetch, now = Date.now } = {}) {
  let cached, authenticating;
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

  async function authenticate() {
    try {
      if (typeof projectId !== 'string' || !projectId.trim()) throw new Error('INVALID_CONFIG');
      const account = JSON.parse(await readFile(credentialFile, 'utf8'));
      if (account.type !== 'service_account' || typeof account.client_email !== 'string' || !account.client_email) {
        throw new Error('INVALID_CREDENTIAL');
      }
      const key = createPrivateKey(account.private_key);
      if (key.asymmetricKeyType !== 'rsa') throw new Error('INVALID_CREDENTIAL');
      const issuedAt = Math.floor(now() / 1000);
      const header = encode({ alg: 'RS256', typ: 'JWT',
        ...(typeof account.private_key_id === 'string' ? { kid: account.private_key_id } : {}) });
      const claims = encode({ iss: account.client_email, scope: SCOPE, aud: TOKEN_URL,
        iat: issuedAt, exp: issuedAt + 3600 });
      const unsigned = `${header}.${claims}`;
      const assertion = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), key).toString('base64url')}`;
      const response = await fetch(TOKEN_URL, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        await response.body?.cancel(); throw new Error('AUTH_REJECTED');
      }
      const result = await response.json();
      if (typeof result.access_token !== 'string' || !result.access_token ||
          typeof result.expires_in !== 'number' || !Number.isFinite(result.expires_in) || result.expires_in <= 0) {
        throw new Error('INVALID_ACCESS_TOKEN');
      }
      cached = { value: result.access_token, expiresAt: now() + result.expires_in * 1000 };
      return cached.value;
    } catch (_) { throw failure('FCM_AUTH_FAILED'); }
  }

  function accessToken() {
    // 提前一分钟刷新，并发唤醒共用同一次认证；凭据只在刷新时从文件读取。
    if (cached && cached.expiresAt > now() + 60000) return Promise.resolve(cached.value);
    authenticating ??= authenticate().finally(() => { authenticating = undefined; });
    return authenticating;
  }

  return async function sendWake(token) {
    if (typeof token !== 'string' || !token.trim()) throw failure('FCM_SEND_FAILED');
    const access = await accessToken();
    try {
      const response = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`, {
        method: 'POST', headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: { token, data: { type: 'openbullet.wake' }, android: { priority: 'HIGH' } } }),
        signal: AbortSignal.timeout(10000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('SEND_REJECTED');
    } catch (_) { throw failure('FCM_SEND_FAILED'); }
  };
}

module.exports = { createFcmSender };
