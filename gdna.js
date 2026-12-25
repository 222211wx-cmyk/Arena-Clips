// One account for Arena-Clips and GDNA Arena. GDNA is the source of truth for credentials; Arena-Clips keeps a local
// profile linked by users.gdna_id. Passwords only travel server to server (HTTPS), never in a URL.
// Automatic sign-in between the two domains uses random single-use codes (60 s) redeemed server to server.
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

// GDNA limits requests by IP. We tell it which visitor each call is for, signed with our own key
// (GDNA reads the public half at /sso/public-key), so our visitors are not all counted as this one server.
export const visitor = new AsyncLocalStorage();
let signingKey = null, loadKey = null;
export const useKeyStore = (fn) => { loadKey = fn; };
const key = () => (signingKey ??= loadKey().then((pem) => crypto.createPrivateKey(pem)).catch((e) => { signingKey = null; throw e; }));
export const publicKey = async () => crypto.createPublicKey(await key()).export({ type: 'spki', format: 'pem' });
async function visitorHeader() {
  const ip = visitor.getStore();
  if (!ip || !loadKey) return {};
  try {
    const msg = `v1|${ip}|${Date.now()}`;
    return { 'x-arena-client': `${msg}|${crypto.sign(null, Buffer.from(msg), await key()).toString('base64url')}` };
  } catch (e) { console.error('[gdna] cannot sign visitor address', e.message); return {}; }
}

const origin = (v) => { try { return new URL(v).origin; } catch { return null; } };
export const GDNA = origin(process.env.GDNA_URL || (process.env.RAILWAY_ENVIRONMENT ? 'https://gdnaarena.app' : ''));
export const DEVICE = 'gdev';   // this browser's "trusted device" token at GDNA, kept on our side

const cookiesOf = (r) => Object.fromEntries((r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).map((c) => [c.slice(0, c.indexOf('=')), c.slice(c.indexOf('=') + 1)]));
export async function call(path, body, cookie = {}) {
  const header = Object.entries(cookie).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
  let r;
  try {
    r = await fetch(GDNA + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(await visitorHeader()), ...(header && { cookie: header }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  } catch { return { status: 503, data: { code: 'NETWORK' }, cookies: {} }; }
  return { status: r.status, data: await r.json().catch(() => ({})), cookies: cookiesOf(r) };
}
// cached: GDNA rate-limits by IP and all our visitors reach it from this one server
let seen = { at: 0, ok: null };
export const up = () => {
  if (Date.now() - seen.at > 30000) seen = { at: Date.now(), ok: fetch(`${GDNA}/api/healthz`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false) };
  return seen.ok;
};

/** A finished GDNA sign-in gave us a session cookie: read who it is, then close that temporary session. */
export async function identityOf(cookies) {
  const sid = cookies['connect.sid'];
  if (!sid) return null;
  const who = await call('/api/sso/identity', undefined, { 'connect.sid': sid });
  await call('/api/auth/logout', {}, { 'connect.sid': sid });
  return who.status === 200 ? who.data : null;
}
