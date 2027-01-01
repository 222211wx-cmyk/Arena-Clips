// zenith-royal.net shows GDNA Arena's shared tabs (C&M, SRV, STR) itself: this server passes those requests to GDNA,
// so the visitor never changes domain. The two sign-ins live side by side on this domain and are kept in step:
// `sid` is ours, `connect.sid` is GDNA's.
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import * as gdna from './gdna.js';
import * as db from './db.js';

const PAGES = /^\/(services|shop|market|souk|messages|mes|messagerie|message-calle|messages\.call|messages-calls|missed-calls|login|register|recover[-\w]*|recovery[-\w]*)(\/|$)/;
const ALWAYS = /^\/(assets\/|api\/citizen-profiles\/|section-pwa\.js$)/;
const SIGN_IN = /^\/api\/auth\/(login|register|v2\/(login|register|google|device\/verify))$/;
const HOP = ['connection', 'keep-alive', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'cookie'];

const cookie = (req, name) => (new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(req.headers.cookie || '') || [])[1];
const secure = (req) => req.headers['x-forwarded-proto'] === 'https';
const pageOptions = (req) => ({ path: '/', httpOnly: true, sameSite: 'lax', secure: secure(req) });

/** Give this browser a GDNA session cookie received server to server. */
export const keepGdnaSession = (req, res, value) => res.cookie('connect.sid', value, { ...pageOptions(req), maxAge: 365 * 864e5, encode: (v) => v });

/** Who the browser's GDNA session belongs to, or null. */
export async function gdnaIdentity(req) {
  const value = cookie(req, 'connect.sid');
  if (!value || !gdna.GDNA) return null;
  const r = await gdna.call('/api/sso/identity', undefined, { 'connect.sid': value });
  return r.status === 200 ? r.data : null;
}

// The Referer of a request from one of our own pages (a path), '' otherwise.
function refererPath(req) {
  try { const u = new URL(req.headers.referer); return u.host === req.headers.host ? u.pathname : ''; } catch { return ''; }
}

async function upstreamHeaders(req) {
  const target = new URL(gdna.GDNA);
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.includes(k) && !/^(x-forwarded-|x-arena-|x-sid)/.test(k)) headers[k] = v;
  headers.host = target.host;
  headers['x-forwarded-proto'] = secure(req) || target.protocol === 'https:' ? 'https' : 'http';
  Object.assign(headers, await gdna.visitorHeader(), { 'x-arena-proxy': '1' });
  // GDNA's cookies only: our own session stays here.
  const jar = String(req.headers.cookie || '').split(';').map((c) => c.trim()).filter((c) => /^(connect\.sid|gdna_[\w]+)=/.test(c));
  if (cookie(req, 'gdev') && !cookie(req, 'gdna_device')) jar.push(`gdna_device=${cookie(req, 'gdev')}`);
  if (jar.length) headers.cookie = jar.join('; ');
  // Our own origin is GDNA's "same origin" here. Any other origin is passed untouched, so GDNA can still refuse it.
  for (const name of ['origin', 'referer']) {
    try { const u = new URL(req.headers[name]); if (u.host === req.headers.host) headers[name] = name === 'origin' ? target.origin : target.origin + u.pathname + u.search; } catch { /* absent or "null" */ }
  }
  return { target, headers };
}

function responseHeaders(req, source) {
  const headers = { ...source.headers };
  for (const k of ['connection', 'keep-alive', 'transfer-encoding']) delete headers[k];
  // host-only on this domain
  if (headers['set-cookie']) headers['set-cookie'] = headers['set-cookie'].map((c) => c.replace(/;\s*Domain=[^;]*/i, ''));
  if (headers.location?.startsWith(gdna.GDNA)) headers.location = headers.location.slice(gdna.GDNA.length) || '/';
  // a redirect of a shared tab (e.g. /messages -> /messages/) stays under /z
  if (/^\/z(\/|$)/.test(req.originalUrl) && /^\/(?![\/]|z\/|api\/)/.test(headers.location || '')) headers.location = `/z${headers.location}`;
  // the Referer is how we tell these pages' requests from our own
  if (/text\/html/.test(headers['content-type'] || '')) Object.assign(headers, { 'referrer-policy': 'same-origin', 'cache-control': 'no-store' });
  return headers;
}

// Signing in or out inside a shared tab: end our session, /api/me then takes over GDNA's.
async function followSignIn(req, path, source, headers) {
  const out = (req.method === 'POST' && path === '/api/auth/logout') || (req.method === 'DELETE' && path === '/api/auth/me');
  const inn = req.method === 'POST' && SIGN_IN.test(path) && (source.headers['set-cookie'] || []).some((c) => c.startsWith('connect.sid='));
  if ((!out && !inn) || source.statusCode >= 300) return;
  const ours = cookie(req, 'sid');
  if (ours) await db.endSession(ours);
  const flags = `Path=/; HttpOnly; SameSite=Lax${secure(req) ? '; Secure' : ''}`;
  headers['set-cookie'] = [...(headers['set-cookie'] || []), `sid=; Max-Age=0; ${flags}`,
    out ? `sso_off=${Date.now()}; Max-Age=31536000; ${flags}` : `sso_off=; Max-Age=0; ${flags}`];
}

export async function proxy(req, res, url = req.originalUrl) {
  if (!gdna.GDNA) return res.status(503).type('text').send('Indisponible pour le moment');
  const { target, headers } = await upstreamHeaders(req);
  const path = url.split('?')[0];
  // the new profile photo is also the one shown on our pages
  const avatar = req.method === 'POST' && path === '/api/citizen-profiles/me/media' && /[?&]kind=avatar(&|$)/.test(url);
  if (avatar) delete headers['accept-encoding'];
  // pages opened under /z get our multi-send list for C&M (public/cm-forward.js): ask for them plain and whole
  const page = req.method === 'GET' && /^\/z(\/|$)/.test(req.originalUrl) && /text\/html/.test(req.headers.accept || '');
  if (page) for (const h of ['accept-encoding', 'if-none-match', 'if-modified-since', 'range']) delete headers[h];
  const out = (target.protocol === 'https:' ? https : http).request({ hostname: target.hostname, port: target.port, method: req.method, path: url, headers }, async (source) => {
    try {
      const head = responseHeaders(req, source);
      await followSignIn(req, path, source, head);
      if (avatar && source.statusCode === 200) {
        const chunks = []; for await (const c of source) chunks.push(c);
        const body = Buffer.concat(chunks);
        const who = await gdnaIdentity(req);
        if (who) await db.linkGdna(who);
        return res.writeHead(source.statusCode, head).end(body);
      }
      if (page && source.statusCode === 200 && /text\/html/.test(head['content-type'] || '')) {
        const chunks = []; for await (const c of source) chunks.push(c);
        const html = Buffer.concat(chunks).toString().replace('</body>', () => '<script defer src="/cm-forward.js"></script></body>');
        delete head['content-length']; delete head.etag; delete head['last-modified'];
        return res.writeHead(200, head).end(html);
      }
      res.writeHead(source.statusCode, head);
      source.pipe(res);
    } catch (e) { console.error('[shell]', e.message); source.destroy(); res.destroy(); }
  });
  out.setTimeout(10 * 60000, () => out.destroy(new Error('timeout')));
  out.on('error', (e) => { console.error('[shell]', req.method, path, e.message); if (!res.headersSent) res.status(502).type('text').send('Indisponible pour le moment'); else res.destroy(); });
  res.on('close', () => { if (!res.writableFinished) out.destroy(); });
  req.pipe(out);
}

// Signed in here but not at GDNA (e.g. since before the two shared a domain): hand the sign-in over, server to server.
async function handOver(req, res) {
  const user = await db.userBySession(cookie(req, 'sid'));
  if (!user?.gdna_id || (await gdnaIdentity(req))?.id === user.gdna_id) return;
  const code = await db.issueCode(user.id, 'login'), state = crypto.randomBytes(24).toString('base64url');
  const r = await fetch(`${gdna.GDNA}/api/sso/callback?code=${code}&state=${state}`, {
    redirect: 'manual', signal: AbortSignal.timeout(10000),
    headers: { ...(await gdna.visitorHeader()), cookie: `gdna_sso_state=${state}.${Buffer.from('/').toString('base64url')}` },
  });
  const value = (r.headers.getSetCookie().find((c) => c.startsWith('connect.sid=')) || '').split(';')[0].slice('connect.sid='.length);
  if (!value) return;
  keepGdnaSession(req, res, value);
  const others = String(req.headers.cookie || '').split(';').map((c) => c.trim()).filter((c) => c && !c.startsWith('connect.sid='));
  req.headers.cookie = [...others, `connect.sid=${value}`].join('; ');
}

/** Mounted before the body parsers: what belongs to the shared tabs goes to GDNA, the rest carries on. */
export async function route(req, res, next) {
  try {
    const path = req.path, navigation = req.headers['sec-fetch-mode'] === 'navigate';
    if (path === '/z' || path.startsWith('/z/')) {
      if (req.method === 'GET' && gdna.GDNA) await handOver(req, res).catch((e) => console.error('[shell] hand-over', e.message));
      return await proxy(req, res, req.originalUrl.slice(2).replace(/^(?!\/)/, '/'));
    }
    if (ALWAYS.test(path)) return await proxy(req, res);
    const from = refererPath(req);
    const fromShell = /^\/z(\/|$)/.test(from);
    if (navigation && !path.startsWith('/api/')) {
      // a full page load asked by a shared tab (e.g. to the sign-in screen) stays inside it
      return fromShell && req.method === 'GET' && PAGES.test(path) ? res.redirect(302, `/z${req.originalUrl}`) : next();
    }
    if ((fromShell || from.startsWith('/assets/')) && path !== '/sw.js' && path !== '/cm-forward.js') return await proxy(req, res);
    next();
  } catch (e) { next(e); }
}

/** Live messages and calls (WebSocket). */
export async function upgrade(req, socket, head) {
  if (!gdna.GDNA || !/^\/api\/ws(\?|$)/.test(req.url)) return socket.destroy();
  socket.on('error', () => {});
  const { target, headers } = await upstreamHeaders(req);
  Object.assign(headers, { connection: 'Upgrade', upgrade: 'websocket' });
  const out = (target.protocol === 'https:' ? https : http).request({ hostname: target.hostname, port: target.port, path: req.url, headers });
  out.on('upgrade', (res, peer, peerHead) => {
    const lines = []; for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`);
    if (peerHead.length) socket.write(peerHead);
    if (head.length) peer.write(head);
    peer.on('error', () => socket.destroy()); socket.on('close', () => peer.destroy()); peer.on('close', () => socket.destroy());
    peer.pipe(socket).pipe(peer);
  });
  out.on('response', () => socket.destroy());
  out.on('error', () => socket.destroy());
  out.end();
}
