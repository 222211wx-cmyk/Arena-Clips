import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  S3Client, CreateMultipartUploadCommand, UploadPartCommand, ListPartsCommand,
  CompleteMultipartUploadCommand, AbortMultipartUploadCommand, HeadBucketCommand, PutBucketCorsCommand, ListObjectsV2Command, GetObjectCommand, PutObjectCommand, HeadObjectCommand, DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import fs from 'node:fs';
import { BRAND_NAME, TAB_LABEL, CANONICAL_URL } from './brand.js';
import { search as searchMusic, byId as musicById, coverSvg } from './music.js';
import { ask as askAI, askClip } from './ai.js';
import { transcode, FILTERS } from './transcode.js';
import * as aud from './audio.js';
import { extractArchive, pieceSize, ARCHIVE_EXTS } from './extract.js';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { firstRefusal, refuseTitle, refuseUsername } from './moderate.js';
import * as db from './db.js';
import * as gdna from './gdna.js';
import * as shell from './gdna-shell.js';
import * as titan from './titan.js';
import { Readable } from 'node:stream';
import { Upload } from '@aws-sdk/lib-storage';
import { clientIp } from './client-ip.js';
import { dbConfigured, migrate, getDefaultUserId, feed as dbFeed, clipById, upsertClip, knownKeys } from './db.js';

// One build id per deployment: injected in the HTML and in asset URLs (?v=) so a new deploy is never mixed with an old cache.
const BUILD_ID = (process.env.RAILWAY_GIT_COMMIT_SHA || process.env.RAILWAY_DEPLOYMENT_ID || String(Date.now())).slice(0, 12);
// Public CDN base for R2 (r2.dev or a custom domain). Objects are immutable, so browsers/CDN cache them for a year.
const CDN = (process.env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, '');
const IMMUTABLE = 'public, max-age=31536000, immutable';
const POSTER_EXT = 'jpg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nm = (p) => path.join(__dirname, 'node_modules', p);
const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;
// Tolerate misconfigured vars: bucket must be a bare name, endpoint a bare origin.
const rawBucket = (process.env.R2_BUCKET_NAME || process.env.R2_BUCKET || '').trim();
let R2_ENDPOINT = (process.env.R2_ENDPOINT || '').trim();
let R2_BUCKET = rawBucket;
if (/[/:]/.test(rawBucket)) {
  let name = '';
  try {
    const u = new URL(/^https?:\/\//i.test(rawBucket) ? rawBucket : `https://${rawBucket}`);
    name = u.pathname.split('/').filter(Boolean)[0] || '';
    if (!R2_ENDPOINT && /^https?:\/\//i.test(rawBucket)) R2_ENDPOINT = u.origin;
  } catch { name = rawBucket.split('/').filter(Boolean).pop() || ''; }
  console.warn(`[r2] R2_BUCKET_NAME contained a URL or '/': using bucket "${name || '(none)'}". Set it to the bucket name only (e.g. arena-clips).`);
  R2_BUCKET = name;
}
if (/^https?:\/\//i.test(R2_ENDPOINT)) {
  try { const o = new URL(R2_ENDPOINT); if (o.pathname !== '/' ) { console.warn('[r2] R2_ENDPOINT had a path; using origin only.'); R2_ENDPOINT = o.origin; } } catch {}
}
const endpoint = R2_ENDPOINT || (R2_ACCOUNT_ID ? `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : '');
const configured = !!(endpoint && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET);
const s3 = configured && new S3Client({
  region: 'auto', endpoint, forcePathStyle: !!R2_ENDPOINT,
  credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
});

const MiB = 1024 * 1024;
const R2_MAX = 5 * 1024 ** 4;                // R2's own hard object limit (5 TiB).
// Storage protection (override with env vars): there is no per-file ceiling; only the total a single account may store.
const envBytes = (name, mib) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? Math.floor(v) : mib * MiB; };
const USER_QUOTA_BYTES = envBytes('USER_QUOTA_BYTES', 5 * 1024);     // total per account
const MAX_EXTRACT_BYTES = envBytes('MAX_EXTRACT_BYTES', 4096);       // an archive once unpacked
const MAX_EXTRACT_FILES = 200;
const mb = (n) => `${Math.round(n / MiB)} Mo`;
// Every common video / photo format is accepted at upload; ffmpeg converts it to MP4 afterwards (transcode.js). Nothing is refused for its technical type.
const TYPES = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', hevc: 'video/mp4', h265: 'video/mp4', m4v: 'video/mp4', '3gp': 'video/3gpp', avi: 'video/x-msvideo', ts: 'video/mp2t', mts: 'video/mp2t', mpg: 'video/mpeg', mpeg: 'video/mpeg', wmv: 'video/x-ms-wmv', flv: 'video/x-flv', ogv: 'video/ogg',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', bmp: 'image/bmp' };
const keyOk = (k) => typeof k === 'string' && new RegExp(`^clips/[\\w.-]+\\.(${Object.keys(TYPES).join('|')})$`).test(k);
// uploader keys: a video (clips/) or an archive waiting to be unpacked (uploads/)
const upKeyOk = (k) => keyOk(k) || (typeof k === 'string' && new RegExp(`^uploads/[\\w.-]+\\.(${ARCHIVE_EXTS.join('|')})$`).test(k));
const idOf = (k) => k.slice(6, k.lastIndexOf('.'));
const metaKey = (k) => `meta/${idOf(k)}.json`;
const posterKey = (k) => `posters/${idOf(k)}.jpg`;

// Bucket health (cached) + best-effort CORS so browsers may PUT straight to R2.
let health = { at: 0, ok: false, error: 'not checked' };
async function checkBucket(force = false) {
  if (!configured) return { ok: false, error: 'R2 non configuré' };
  if (!force && Date.now() - health.at < 30000) return health;
  try { await s3.send(new HeadBucketCommand({ Bucket: R2_BUCKET })); health = { at: Date.now(), ok: true }; }
  catch (e) {
    const code = e.$metadata?.httpStatusCode;
    health = { at: Date.now(), ok: false, error: code === 404 ? `Bucket "${R2_BUCKET}" introuvable sur ${new URL(endpoint).host}: le compte (Account ID / R2_ENDPOINT) ou R2_BUCKET_NAME ne correspond pas aux clés R2` : code === 403 || code === 401 ? 'Clés R2 refusées (R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY)' : e.message };
  }
  return health;
}
// Browsers may PUT straight to R2 only from the site's own origins (never '*'). Extra origins: CORS_ORIGINS="https://a.com,https://b.com".
function corsOrigins() {
  const own = [CANONICAL_URL, process.env.MAIN_SITE_URL, process.env.RAILWAY_PUBLIC_DOMAIN && `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`, process.env.RAILWAY_STATIC_URL && `https://${process.env.RAILWAY_STATIC_URL}`,
    ...String(process.env.CORS_ORIGINS || '').split(',')];
  const set = new Set(['https://gdnaarena.app', 'https://www.gdnaarena.app']);
  for (const o of own) { try { if (o && o.trim()) set.add(new URL(o.trim()).origin); } catch { /* ignore */ } }
  return [...set];
}
async function ensureCors() {
  if (!configured) return;
  try {
    await s3.send(new PutBucketCorsCommand({ Bucket: R2_BUCKET, CORSConfiguration: { CORSRules: [{ AllowedOrigins: corsOrigins(), AllowedMethods: ['GET', 'HEAD', 'PUT'], AllowedHeaders: ['*'], ExposeHeaders: ['ETag'], MaxAgeSeconds: 3600 }] } }));
    console.log('[r2] CORS set');
  } catch (e) { console.warn('[r2] could not set CORS (set it in Cloudflare: allow PUT/GET from your origin):', e.message); }
}
checkBucket(true).then((h) => { console.log(h.ok ? `[r2] bucket ${R2_BUCKET} OK` : `[r2] ${h.error}`); if (h.ok) ensureCors(); });

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error(e); res.status(500).json({ error: e.message }); });

// An object key may only be used by the account that opened its upload (or that owns the clip).
const ownsKey = async (userId, key) => {
  if (await db.uploadOf(key, userId)) return true;
  const owner = await db.clipOwner(idOf(key));
  return !!owner && owner === userId;
};

const app = express();
app.get('/health', (req, res) => { res.json({ ok: true }); });
app.set('trust proxy', 1);   // exactly one proxy (Railway's edge): X-Forwarded-For cannot be forged to dodge the login throttle
// One domain, one link: www -> apex, http -> https (301), before anything else.
app.use((req, res, next) => {
  if (req.path === '/health') return next();
  const host = String(req.headers.host || '').toLowerCase().split(':')[0];
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0];
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host.endsWith('.railway.app') || host.endsWith('.up.railway.app');
  if (host.startsWith('www.') || (!isLocal && proto === 'http')) {
    return res.redirect(301, `https://${host.replace(/^www\./, '')}${req.originalUrl}`);
  }
  next();
});
app.use((req, res, next) => {
  Object.defineProperty(req, 'ip', { value: clientIp(req), configurable: true });
  gdna.visitor.run(req.ip, next);
});
gdna.useKeyStore(db.serverKey);
app.use(shell.route);
app.use(express.json({ limit: '4mb' }));
// the body parser loses the async context of the visitor's address
app.use((req, res, next) => gdna.visitor.run(req.ip, next));

// Music playlist + AI (work without R2)
app.get('/api/music', (req, res) => res.json({ tracks: searchMusic(String(req.query.q || '')) }));
app.get('/api/music/:id/cover.svg', (req, res) => { const t = musicById(req.params.id); if (!t) return res.sendStatus(404); res.type('image/svg+xml').set('cache-control', 'public,max-age=86400').send(coverSvg(t)); });
app.get('/api/music/:id/audio', wrap(async (req, res) => {
  const t = musicById(req.params.id); if (!t) return res.sendStatus(404);
  const r = await fetch(t.src); if (!r.ok) return res.sendStatus(502);
  res.type('audio/mpeg').set('cache-control', 'public,max-age=86400').send(Buffer.from(await r.arrayBuffer()));
}));
app.post('/api/ask', wrap(async (req, res) => res.json(await askClip(String(req.body.prompt || '').slice(0, 500), req.body.clip || {}))));
app.post('/api/ai', wrap(async (req, res) => res.json(await askAI(String(req.body.prompt || '').slice(0, 500), req.body.context || {}))));
// ---- Audio studio: sound effects, user sounds (upload / voice take / pasted link) ----
app.get('/api/sfx', (req, res) => res.json({ effects: aud.SFX.map((x) => ({ id: x.id, name: x.name, tags: x.tags, ref: 'fx:' + x.id, audio: `/api/sfx/${x.id}.mp3` })) }));
app.get('/api/sfx/:id.mp3', wrap(async (req, res) => { try { res.type('audio/mpeg').set('cache-control', 'public,max-age=86400').sendFile(await aud.sfxFile(req.params.id)); } catch (e) { res.sendStatus(e.status || 500); } }));
const audioUser = wrapMw2(async (req, res) => { if (!req.user) throw Object.assign(new Error('Connexion requise'), { status: 401 }); });
app.use('/api/audio', wrapMw(async (req) => { req.user = req.user || (dbConfigured ? await db.userBySession(sidOf(req)) : null); }));
app.get('/api/audio/up/:id', audioUser, (req, res) => { const f = aud.upFile(req.params.id, req.user.id); if (!f) return res.sendStatus(404); res.type('audio/mpeg').sendFile(f); });
app.post('/api/audio/upload', audioUser, wrap(async (req, res) => {
  try { res.json(await aud.saveUpload(req, req.user.id, String(req.query.name || 'Mon son').replace(/[^\p{L}\p{N} ._()-]/gu, '').slice(0, 60) || 'Mon son')); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
app.post('/api/audio/fetch', audioUser, wrap(async (req, res) => { try { res.json(await aud.saveFromUrl(req.body?.url, req.user.id)); } catch (e) { res.status(e.status || 500).json({ error: e.message }); } }));
const api = express.Router();
api.use(['/upload-url', '/poster-url', '/upload', '/upload-complete', '/extract', '/publish', '/titan'], (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Connexion requise', code: 'auth' })));
api.use((req, res, next) => configured ? next()
  : res.status(503).json({ error: 'R2 non configuré: R2_ACCOUNT_ID (ou R2_ENDPOINT), R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET' }));

// Step 1: open the upload. Every file (any size) is a multipart upload of equal pieces; the browser sends the pieces straight to R2.
api.post('/upload-url', wrap(async (req, res) => {
  const size = Number(req.body.size);
  let ext = String(req.body.ext || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!TYPES[ext] && !ARCHIVE_EXTS.includes(ext)) ext = 'mp4';   // unknown extension: ffmpeg reads the real content, the name does not matter
  const isVideo = !!TYPES[ext];
  if (!Number.isSafeInteger(size) || size <= 0 || size > R2_MAX) return res.status(400).json({ error: 'taille invalide' });
  if (!dbConfigured) return res.status(503).json({ error: 'Base de données non configurée (DATABASE_URL)' });
  const used = await db.usedBytes(req.user.id);
  if (used + size > USER_QUOTA_BYTES) return res.status(413).json({ error: `Quota de stockage dépassé : ${mb(used)} utilisés sur ${mb(USER_QUOTA_BYTES)}. Supprimez d’anciens clips.`, code: 'quota' });
  const h = await checkBucket();
  if (!h.ok) return res.status(503).json({ error: h.error });
  const key = `${isVideo ? 'clips' : 'uploads'}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const ContentType = TYPES[ext] || 'application/octet-stream';
  const r = await s3.send(new CreateMultipartUploadCommand({ Bucket: R2_BUCKET, Key: key, ContentType, CacheControl: IMMUTABLE }));
  const partSize = pieceSize(size);
  const totalParts = Math.ceil(size / partSize);
  await db.registerUpload({ key, uploadId: r.UploadId, userId: req.user.id, size, totalParts });
  res.json({ key, uploadId: r.UploadId, partSize, totalParts });
}));

// Public videos only: a permit to send one file to TITAN, then a copy of the result into our storage (titan.js).
const titanQuota = async (userId, size) => (await db.usedBytes(userId)) + size > USER_QUOTA_BYTES;
api.post('/titan/permit', wrap(async (req, res) => {
  if (!titan.titanReady() || !dbConfigured) return res.status(503).json({ error: 'TITAN indisponible' });
  const size = Number(req.body.size);
  const ext = String(req.body.ext || '').toLowerCase();
  if (!titan.TITAN_EXTS.includes(ext) || !Number.isSafeInteger(size) || size <= 0 || size > titan.TITAN_MAX) return res.status(415).json({ error: 'Fichier hors TITAN' });
  if (await titanQuota(req.user.id, size)) return res.status(413).json({ error: 'Quota de stockage dépassé', code: 'quota' });
  res.json(titan.issuePermit(req.user.id, size, ext));
}));
api.post('/titan/import', wrap(async (req, res) => {
  const src = titan.titanReady() && dbConfigured ? titan.titanSource(req.body.url, req.user.id) : null;
  if (!src) return res.status(400).json({ error: 'Lien TITAN non reconnu' });
  const key = `clips/${src.stamp}-${src.id.slice(0, 8)}.${src.ext}`;   // fixed per upload: a retry returns the same clip
  if (await db.uploadOf(key, req.user.id)) return res.json({ key });
  const r = await fetch(src.url, { redirect: 'error', signal: AbortSignal.timeout(30 * 60_000) });
  const declared = Number(r.headers.get('content-length'));
  if (!r.ok || !r.body) return res.status(502).json({ error: 'Fichier TITAN introuvable' });
  if (declared > titan.TITAN_MAX || await titanQuota(req.user.id, declared || 0)) { await r.body.cancel(); return res.status(413).json({ error: 'Quota de stockage dépassé', code: 'quota' }); }
  const counted = titan.meter(titan.TITAN_MAX);
  const source = Readable.fromWeb(r.body);
  source.on('error', (e) => counted.stream.destroy(e));
  await new Upload({ client: s3, params: { Bucket: R2_BUCKET, Key: key, Body: source.pipe(counted.stream), ContentType: TYPES[src.ext], CacheControl: IMMUTABLE } }).done();
  await db.registerUpload({ key, userId: req.user.id, size: counted.size(), status: 'done' });
  res.json({ key });
}));

// Poster (first-frame jpg) uploaded straight to R2 next to the clip.
api.post('/poster-url', wrap(async (req, res) => {
  if (!keyOk(req.body.key)) return res.status(400).json({ error: 'bad request' });
  if (!(await ownsKey(req.user.id, req.body.key))) return res.status(403).json({ error: 'Cet envoi ne vous appartient pas' });
  const key = posterKey(req.body.key);
  const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, ContentType: 'image/jpeg', CacheControl: IMMUTABLE }), { expiresIn: 3600 });
  res.json({ key, url, contentType: 'image/jpeg', cacheControl: IMMUTABLE });
}));

api.post('/upload/part-url', wrap(async (req, res) => {
  const { key, uploadId, partNumber } = req.body;
  if (!upKeyOk(key) || !uploadId || !(partNumber >= 1 && partNumber <= 10000)) return res.status(400).json({ error: 'bad request' });
  const up = await db.uploadOf(key, req.user.id, uploadId);
  if (!up || up.status !== 'open') return res.status(403).json({ error: 'Cet envoi ne vous appartient pas' });
  if (up.total_parts && partNumber > up.total_parts) return res.status(400).json({ error: 'partie hors limite' });
  const url = await getSignedUrl(s3, new UploadPartCommand({ Bucket: R2_BUCKET, Key: key, UploadId: uploadId, PartNumber: partNumber }), { expiresIn: 24 * 3600 });
  res.json({ url });
}));

async function listAllParts(key, uploadId) {
  const parts = []; let marker;
  for (;;) {
    const r = await s3.send(new ListPartsCommand({ Bucket: R2_BUCKET, Key: key, UploadId: uploadId, PartNumberMarker: marker }));
    parts.push(...(r.Parts || []).map((p) => ({ PartNumber: p.PartNumber, ETag: p.ETag, Size: p.Size })));
    if (!r.IsTruncated) return parts;
    marker = r.NextPartNumberMarker;
  }
}
const headSize = (key) => s3.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: key })).then((h) => h.ContentLength).catch(() => null);

// Resume: R2 is the truth. Which pieces R2 already holds for this upload (or: the upload already finished).
api.get('/upload/parts', wrap(async (req, res) => {
  const { key, uploadId } = req.query;
  if (!upKeyOk(key) || !uploadId) return res.status(400).json({ error: 'bad request' });
  if (!(await db.uploadOf(key, req.user.id, String(uploadId)))) return res.status(403).json({ error: 'Cet envoi ne vous appartient pas' });
  try { res.json({ parts: (await listAllParts(key, uploadId)).map((p) => ({ partNumber: p.PartNumber, size: p.Size })) }); }
  catch (e) {
    if (e.name !== 'NoSuchUpload') throw e;
    const size = await headSize(key);
    res.json(size ? { complete: true, size, parts: [] } : { gone: true, parts: [] });
  }
}));

// Last step: R2 glues the pieces into one object.
api.post(['/upload-complete', '/upload/complete'], wrap(async (req, res) => {
  const { key, uploadId, totalParts } = req.body;
  if (!upKeyOk(key) || !uploadId) return res.status(400).json({ error: 'bad request' });
  const up = await db.uploadOf(key, req.user.id, String(uploadId));
  if (!up) return res.status(403).json({ error: 'Cet envoi ne vous appartient pas' });
  let parts;
  try { parts = await listAllParts(key, uploadId); }
  catch (e) { if (e.name !== 'NoSuchUpload') throw e; const size = await headSize(key); if (size) { await db.setUploadStatus(key, 'done'); return res.json({ key, size }); } return res.status(404).json({ error: 'envoi introuvable dans R2' }); }
  if (parts.length !== totalParts) return res.status(409).json({ error: `parties manquantes: ${parts.length}/${totalParts}` });
  // The size announced at the start is what the quota and the limits were checked against: refuse anything bigger.
  const sent = parts.reduce((n, p) => n + (p.Size || 0), 0);
  if (sent > Number(up.size)) {
    await s3.send(new AbortMultipartUploadCommand({ Bucket: R2_BUCKET, Key: key, UploadId: uploadId })).catch(() => {});
    await db.setUploadStatus(key, 'aborted');
    return res.status(413).json({ error: 'Le fichier envoyé dépasse la taille annoncée' });
  }
  await s3.send(new CompleteMultipartUploadCommand({
    Bucket: R2_BUCKET, Key: key, UploadId: uploadId,
    MultipartUpload: { Parts: parts.map(({ PartNumber, ETag }) => ({ PartNumber, ETag })) },
  }));
  await db.setUploadStatus(key, 'done');
  res.json({ key, size: await headSize(key) });
}));

// Archives (zip, 7z, rar, tar, gz): unpacked in the background, one job at a time; the client polls the job.
const jobs = new Map(); let jobChain = Promise.resolve();
api.post('/extract', wrap(async (req, res) => {
  const { key } = req.body;
  if (!upKeyOk(key) || keyOk(key)) return res.status(400).json({ error: 'bad request' });
  const upl = await db.uploadOf(key, req.user.id);
  if (!upl || upl.status !== 'done') return res.status(403).json({ error: 'Cet envoi ne vous appartient pas' });
  const quotaLeft = Math.max(0, USER_QUOTA_BYTES - (await db.usedBytes(req.user.id)) + Number(upl.size));   // the archive itself is replaced by its videos
  const id = crypto.randomBytes(8).toString('hex');
  const job = { id, userId: req.user.id, step: 'queued', pct: 0 };
  jobs.set(id, job); setTimeout(() => jobs.delete(id), 6 * 3600 * 1000).unref();
  const run = () => extractArchive({ s3, bucket: R2_BUCKET, key, onProgress: (p) => Object.assign(job, p), limits: { maxEntries: MAX_EXTRACT_FILES, maxTotal: MAX_EXTRACT_BYTES, maxFile: MAX_EXTRACT_BYTES, quotaLeft } })
    .then(async (clips) => {
      await db.setUploadStatus(key, 'deleted');
      for (const c of clips) await db.registerUpload({ key: c.key, userId: req.user.id, size: c.size, status: 'done' });
      Object.assign(job, { step: 'done', pct: 100, clips });
    }).catch((e) => { console.error('[extract]', e.message); Object.assign(job, { step: 'error', error: e.message.slice(0, 200) }); });
  jobChain = jobChain.then(run);
  res.json({ id });
}));
api.get(['/extract/:id', '/publish/:id'], (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j || j.userId !== req.user?.id) return res.status(404).json({ error: 'tâche introuvable (le serveur a redémarré ? réessayez)' });
  res.json(j);
});

// Clip URLs: CDN when R2_PUBLIC_URL is set, otherwise short-lived signed R2 URLs.
// a photo set on GDNA is already an address (served through this domain)
const mediaUrl = async (key, ver) => /^(https:\/\/|\/api\/)/.test(key) ? key : CDN ? `${CDN}/${key}${ver ? `?v=${ver}` : ''}` : getSignedUrl(s3, new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }), { expiresIn: 3600 });
const ver = (row) => Math.floor(new Date(row.created_at).getTime() / 1000);
const present = async (row, vs = {}) => ({
  id: row.id, key: row.key,
  // the feed never serves the original: 720p, and a 360p fallback (legacy clips without renditions keep the original until backfilled)
  url: await mediaUrl(row.v720_key || row.key, ver(row)), url360: row.v360_key ? await mediaUrl(row.v360_key, ver(row)) : null,
  poster: row.poster_key ? await mediaUrl(row.poster_key, ver(row)) : null,
  privacy: row.privacy, team: row.team_slug || null, category: row.category || null, official: !!row.is_official, title: row.title, description: row.description, comment: row.comment,
  music: row.music_name ? { id: row.music_id, name: row.music_name, artist: row.music_artist } : null,
  author: { handle: row.handle, name: row.display_name, avatar: row.avatar_key ? await mediaUrl(row.avatar_key) : null },
  tags: row.tags ? row.tags.split(' ') : [],
  likes: row.likes, comments: row.comments, saves: row.saves, shares: row.shares, views: row.views, allowDownload: row.allow_download !== false, trimStart: row.trim_start, trimEnd: row.trim_end, accessories: row.accessories ? row.accessories.split(' ') : [], overlayText: row.overlay_text || '', filter: row.fx_filter || '', watermark: !!row.watermark, createdAt: row.created_at,
  viewer: { liked: !!vs.liked, saved: !!vs.saved, following: !!vs.following, requested: !!vs.requested, favorited: !!vs.favorited },
});
// ---- accounts: session cookie `sid` -> users row. Reads work anonymously; every write needs a login. ----
const SID = 'sid';
// the session token comes from the cookie, or from the x-sid header (the app keeps a copy in localStorage so a blocked cookie, e.g. in an embedded preview or Safari, never logs the user out)
const sidOf = (req) => { const h = req.headers['x-sid']; return (typeof h === 'string' && /^[a-f0-9]{64}$/.test(h) ? h : null) || (/(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '') || [])[1] || null; };
const secure = (req) => req.secure || req.headers['x-forwarded-proto'] === 'https';
const setSid = (req, res, token) => { res.locals.sid = token; res.cookie(SID, token, { maxAge: 365 * 864e5, httpOnly: true, sameSite: secure(req) ? 'none' : 'lax', secure: secure(req), path: '/' }); };
const presentUser = async (u) => u && ({ id: u.id, handle: u.handle, name: u.display_name, email: u.email, bio: u.bio, city: u.city, link: u.link, avatar: u.avatar_key ? await mediaUrl(u.avatar_key) : null, shared_account: !!u.gdna_id, settings: { notifications: u.notifications, private_profile: u.private_profile, allow_messages: u.allow_messages, language: u.language, prefs: u.prefs || {} } });
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
// Signed in through x-sid only (the browser lost the cookie): give the cookie back, so a full page load such as C&M knows who this is.
app.use('/api', async (req, res, next) => {
  try {
    const token = req.headers['x-sid'];
    if (dbConfigured && token && !/(?:^|;\s*)sid=/.test(req.headers.cookie || '') && sidOf(req) === token && (await db.userBySession(token))) setSid(req, res, token);
  } catch { /* the request itself reports a database problem */ }
  next();
});
app.use('/api', wrapMw(async (req) => {
  req.user = dbConfigured ? await db.userBySession(sidOf(req)) : null;
  // a stale token kept by the browser must not hide a fresh cookie (automatic sign-in only sets the cookie)
  const jar = (/(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '') || [])[1];
  if (!req.user && jar && jar !== sidOf(req) && dbConfigured) req.user = await db.userBySession(jar);
  const gid = (/(?:^|;\s*)gid=([a-f0-9]{32})/.exec(req.headers.cookie || '') || [])[1];
  req.guest = !req.user && gid && dbConfigured ? await db.guestByToken(gid) : null;
  req.viewer = req.user || req.guest;
}));
function wrapMw(fn) { return (req, res, next) => fn(req).then(() => next(), (e) => { console.error(e); res.status(500).json({ error: e.message }); }); }
// Like, save, comment, share and messages work for guests: a guest row is created on the first write.
const needViewer = wrapMw2(async (req, res) => {
  if (req.viewer) return;
  if (!dbConfigured) throw Object.assign(new Error('Base de données non configurée'), { status: 503 });
  const g = await db.createGuest(); req.guest = req.viewer = g.user;
  res.cookie('gid', g.token, { maxAge: 365 * 864e5, httpOnly: true, sameSite: 'lax', secure: secure(req), path: '/' });
});
function wrapMw2(fn) { return (req, res, next) => fn(req, res).then(() => next(), (e) => res.status(e.status || 500).json({ error: e.message })); }
const needUser = (req, res, next) => req.user ? next() : res.status(401).json({ error: 'Connexion requise', code: 'auth' });
const presentAll = async (req, rows) => {
  const vs = await db.viewerState(req.viewer?.id, rows.map((r) => r.id));
  return Promise.all(rows.map((r) => present(r, vs[r.id])));
};
const needDb = (req, res, next) => dbConfigured ? next() : res.status(503).json({ error: 'Base de données non configurée (DATABASE_URL)' });

// In-memory throttle for sign-in routes. Many people share one IP (carrier networks, a stadium Wi-Fi), so only
// FAILED attempts count tightly, per IP + account; the per-IP ceiling on all requests is deliberately high.
const limiter = (windowMs, limit) => {
  const hits = new Map();
  return (k) => {
    const now = Date.now(), t = (hits.get(k) || []).filter((x) => now - x < windowMs);
    hits.set(k, t);
    if (t.length >= limit) return null;
    const mark = now + Math.random() / 1000; t.push(mark);
    // look the list up again: another request for this key may have replaced it since
    return () => { const l = hits.get(k) || [], i = l.indexOf(mark); if (i >= 0) l.splice(i, 1); };
  };
};
const tooMany = (res) => res.status(429).json({ error: 'Trop de tentatives, réessayez dans quelques minutes', code: 'TOO_MANY_ATTEMPTS' });
const perIp = limiter(5 * 60000, 600), failed = limiter(15 * 60000, 20);
const throttle = (req, res, next) => {
  if (!perIp(req.ip)) return tooMany(res);
  const b = req.body || {}, who = String(b.email ?? b.challengeId ?? b.resetToken ?? req.user?.id ?? '').trim().toLowerCase().slice(0, 120);
  const forget = failed(`${req.ip}|${who}`);
  if (!forget) return tooMany(res);
  res.on('finish', () => { if (res.statusCode < 400) forget(); });
  next();
};
const strictPerIp = limiter(10 * 60000, 20);
const strictThrottle = (req, res, next) => strictPerIp(req.ip) ? next() : tooMany(res);

const auth = express.Router();
auth.use(needDb);
const SOURCES = ['hassania-agadir'];
// gdna_device is what a sign-in made inside C&M, SRV or STR leaves: the same trusted device, so no new code
const gdevOf = (req) => (/(?:^|;\s*)gdev=([^;]+)/.exec(req.headers.cookie || '') || /(?:^|;\s*)gdna_device=([^;]+)/.exec(req.headers.cookie || '') || [])[1];
const keepDevice = (req, res, cookies) => { if (cookies.gdna_device) res.cookie(gdna.DEVICE, cookies.gdna_device, { maxAge: 400 * 864e5, httpOnly: true, sameSite: 'lax', secure: secure(req), path: '/' }); };
const asGdna = (req, extra = {}) => ({ gdna_device: gdevOf(req), ...extra });
const gdnaFail = (res, r) => res.status(r.status >= 400 ? r.status : 502).json({ error: r.data.code || 'SERVER_ERROR', code: r.data.code || 'SERVER_ERROR' });
const openSession = async (req, res, u) => {
  setSid(req, res, await db.createSession(u.id));
  res.clearCookie('sso_off', { path: '/' });
  res.json({ status: 'ok', user: await presentUser(u), token: res.locals.sid });
};
// A GDNA answer to a sign-in: a session (finish here) or a request to verify this device with a code.
const finishGdna = async (req, res, r, password) => {
  if (r.status >= 300) return gdnaFail(res, r);
  keepDevice(req, res, r.cookies);
  if (r.data.status === 'device_verification') return res.json(r.data);
  // GDNA's session stays with this browser, so the shared tabs are already signed in.
  const session = r.cookies['connect.sid'];
  const who = session && (await gdna.call('/api/sso/identity', undefined, { 'connect.sid': session })).data;
  if (!who?.id) return gdnaFail(res, { status: 502, data: {} });
  shell.keepGdnaSession(req, res, session);
  return openSession(req, res, await db.linkGdna(who, password));
};
const emailOk = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) && v.length <= 200;
auth.post('/signup', throttle, wrap(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase(), name = String(req.body?.name || '').trim().replace(/\s+/g, ' '), password = String(req.body?.password || '');
  if (name.length < 3 || name.length > 40) return res.status(400).json({ error: 'Nom complet : 3 à 40 caractères', code: 'NAME_INVALID' });
  if (!emailOk(email)) return res.status(400).json({ error: 'Adresse e-mail invalide', code: 'EMAIL_INVALID' });
  if (password.length < 8 || Buffer.byteLength(password) > 72) return res.status(400).json({ error: 'Mot de passe : 8 caractères minimum', code: 'PASSWORD_WEAK' });
  const source = SOURCES.includes(req.body?.source) ? req.body.source : undefined;
  if (gdna.GDNA) return finishGdna(req, res, await gdna.call('/api/auth/v2/register', { name, email, password, source }, asGdna(req)), password);
  const r = await db.signup({ email, username: `${db.norm(name).replace(/[^a-z0-9_.]/g, '').slice(0, 14) || 'membre'}_${crypto.randomBytes(3).toString('hex')}`, name, password });
  if (r.error) return res.status(409).json({ error: 'Cette adresse e-mail a déjà un compte', code: 'EMAIL_TAKEN' });
  return openSession(req, res, r.user);
}));
auth.post('/login', throttle, wrap(async (req, res) => {
  const email = String(req.body?.email || '').trim(), password = String(req.body?.password || '');
  const bad = () => res.status(401).json({ error: 'E-mail ou mot de passe incorrect', code: 'INVALID_CREDENTIALS' });
  if (!gdna.GDNA) { const u = await db.login(email, password); return u ? openSession(req, res, u) : bad(); }
  let r = await gdna.call('/api/auth/v2/login', { identifier: email, password, rememberMe: true }, asGdna(req));
  if (r.data.code === 'INVALID_CREDENTIALS') {
    // an account created on Arena-Clips before the two were joined: move it to GDNA with the same e-mail and password
    const old = await db.login(email, password);
    if (old && !old.gdna_id) r = await gdna.call('/api/auth/v2/register', { name: old.display_name.padEnd(3, '_'), email: old.email, password }, asGdna(req));
    if (r.data.code === 'EMAIL_TAKEN') return bad();
  }
  return finishGdna(req, res, r, password);
}));
// pass-throughs for the rest of the GDNA sign-in experience (device code, forgotten password)
const relay = (path, pick, after) => wrap(async (req, res) => {
  if (!gdna.GDNA) return res.status(503).json({ code: 'CHANNEL_UNAVAILABLE' });
  const r = await gdna.call(path, pick(req.body || {}), asGdna(req));
  return after ? after(req, res, r) : r.status < 300 ? res.json(r.data) : gdnaFail(res, r);
});
auth.post('/device/send', throttle, relay('/api/auth/v2/device/send', (b) => ({ challengeId: b.challengeId, channel: b.channel })));
auth.post('/device/verify', throttle, relay('/api/auth/v2/device/verify', (b) => ({ challengeId: b.challengeId, code: b.code, rememberMe: true }), (req, res, r) => finishGdna(req, res, r)));
auth.post('/forgot', throttle, relay('/api/auth/v2/forgot/email/send', (b) => ({ email: b.email, source: SOURCES.includes(b.source) ? b.source : undefined })));
auth.post('/reset', throttle, relay('/api/auth/v2/forgot/reset', (b) => ({ resetToken: b.resetToken, newPassword: b.newPassword })));
auth.post('/logout', wrap(async (req, res) => {
  const u = req.user;
  await db.endSession(sidOf(req)); res.clearCookie(SID, { path: '/' });
  const shared = cookie(req, 'connect.sid');
  if (shared && gdna.GDNA) { await gdna.call('/api/auth/logout', {}, { 'connect.sid': shared }); res.clearCookie('connect.sid', { path: '/' }); }
  res.cookie('sso_off', String(Date.now()), { maxAge: 365 * 864e5, httpOnly: true, sameSite: 'lax', secure: secure(req), path: '/' });
  // also end this browser's GDNA session: the app follows `next`
  const next = gdna.GDNA && u?.gdna_id && (await gdna.up()) ? `${gdna.GDNA}/api/sso/logout?code=${await db.issueCode(u.id, 'logout')}` : null;
  res.json({ ok: true, next });
}));
app.use('/api/auth', auth);

// ---- automatic sign-in between Arena-Clips and GDNA Arena (two domains), see gdna.js ----
const sso = express.Router();
const cookie = (req, name) => (new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(req.headers.cookie || '') || [])[1];
const safePath = (v) => (typeof v === 'string' && /^\/(?![/\\])[^\s\\]{0,500}$/.test(v) && !/^\/(api|sso)\//.test(v) ? v : '/');
const ssoCookie = (req, maxAge) => ({ maxAge, httpOnly: true, sameSite: 'lax', secure: secure(req), path: '/' });
const selfUrl = (req) => `${secure(req) ? 'https' : 'http'}://${req.get('host')}`;
sso.use((req, res, next) => { res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); return gdna.GDNA && dbConfigured ? next() : res.redirect(303, '/'); });
// GDNA asks: who is signed in on this browser?
sso.get('/authorize', wrap(async (req, res) => {
  const back = String(req.query.return || ''), state = String(req.query.state || '');
  const allowed = [gdna.GDNA, gdna.GDNA.replace('://', '://www.')];
  if (!allowed.includes(back) || !/^[\w-]{16,128}$/.test(state)) return res.status(400).send('Bad request');
  const since = Number(req.query.since) || 0;   // the asker signed out at this moment: only a later sign-in counts
  const u = !since || (await db.sessionStartedAt(sidOf(req))) > since ? await db.userBySession(sidOf(req)) : null;
  const q = u?.gdna_id ? `code=${await db.issueCode(u.id, 'login')}` : 'none=1';
  res.redirect(303, `${back}/api/sso/callback?${q}&state=${state}`);
}));
// Signed out here: ask GDNA.
sso.get('/pull', wrap(async (req, res) => {
  const dest = safePath(req.query.next);
  if ((await db.userBySession(sidOf(req))) || !(await gdna.up())) return res.redirect(303, dest);
  const state = crypto.randomBytes(24).toString('base64url');
  res.cookie('sso_state', `${state}.${Buffer.from(dest).toString('base64url')}`, ssoCookie(req, 300000));
  res.redirect(303, `${gdna.GDNA}/api/sso/authorize?state=${state}&return=${encodeURIComponent(selfUrl(req))}&since=${Number(cookie(req, 'sso_off')) || 0}`);
}));
sso.get('/callback', wrap(async (req, res) => {
  const [state, dest64] = String(cookie(req, 'sso_state') || '').split('.');
  const dest = safePath(Buffer.from(dest64 || '', 'base64url').toString());
  res.clearCookie('sso_state', { path: '/' });
  if (typeof req.query.code === 'string' && state && req.query.state === state) {
    const r = await gdna.call('/api/sso/redeem', { code: req.query.code });
    if (r.status === 200 && r.data.purpose === 'login') {
      setSid(req, res, await db.createSession((await db.linkGdna(r.data)).id));
      res.clearCookie('sso_off', { path: '/' });
    }
  }
  res.redirect(303, dest);
}));
sso.get('/public-key', wrap(async (req, res) => res.json({ key: await gdna.publicKey() })));
// GDNA redeems a code we issued (server to server). Single use.
sso.post('/redeem', wrap(async (req, res) => { const who = await db.redeemCode(req.body?.code); return who ? res.json(who) : res.status(400).json({ error: 'CODE_INVALID' }); }));
// The user logged out on GDNA: end this browser's session here too, then go back.
sso.get('/logout', wrap(async (req, res) => {
  // only a real navigation coming from GDNA may sign the visitor out
  const from = String(req.headers.referer || '');
  if ([gdna.GDNA, gdna.GDNA.replace('://', '://www.')].some((o) => from.startsWith(`${o}/`))) {
    await db.endSession(sidOf(req)); res.clearCookie(SID, { path: '/' });
    res.cookie('sso_off', String(Date.now()), ssoCookie(req, 365 * 864e5));
  }
  res.redirect(303, gdna.GDNA);
}));
app.use('/sso', sso);

// ---- Social: like / save / share / comments / follow / citizen card / messages / profile (all stored in Postgres) ----
const social = express.Router();
social.use(needDb);
const clipOr404 = async (req, res) => {
  if (!clipId(req.params.id)) { res.status(400).json({ error: 'requête invalide' }); return null; }
  const row = await clipById(req.params.id);
  if (!row) res.status(404).json({ error: 'clip introuvable' });
  return row;
};
const flag = (req) => (typeof req.body?.on === 'boolean' ? req.body.on : true);
social.put('/clips/:id/like', needViewer, wrap(async (req, res) => { const c = await clipOr404(req, res); if (!c) return; res.json(await db.setLike(req.viewer.id, c.id, flag(req))); }));
social.put('/clips/:id/save', needViewer, wrap(async (req, res) => { const c = await clipOr404(req, res); if (!c) return; res.json(await db.setSave(req.viewer.id, c.id, flag(req))); }));
social.post('/clips/:id/share', wrap(async (req, res) => {
  const c = await clipOr404(req, res); if (!c) return;
  const ch = ['link', 'native', 'file', 'message', 'gdna', 'whatsapp', 'facebook', 'messenger', 'telegram', 'x', 'threads', 'snapchat', 'linkedin', 'reddit', 'pinterest', 'viber', 'line', 'vk', 'weibo', 'email', 'sms', 'instagram', 'tiktok'].includes(req.body?.channel) ? req.body.channel : 'link';
  res.json(await db.addShare(req.viewer?.id, c.id, ch));
}));
social.get('/clips/:id/comments', wrap(async (req, res) => { const c = await clipOr404(req, res); if (!c) return; res.json({ comments: await db.listComments(c.id) }); }));
social.post('/clips/:id/comments', needViewer, wrap(async (req, res) => {
  const c = await clipOr404(req, res); if (!c) return;
  const body = String(req.body?.body || '').trim().slice(0, 500);
  if (!body) return res.status(400).json({ error: 'commentaire vide' });
  { const m = await firstRefusal([body], { allowTrivial: true }); if (m) return res.status(422).json({ error: m, code: 'moderation' }); }
  const own = await db.ownerPrefs(c.id), wc = own?.prefs?.who_comments || 'everyone';
  if (own && own.id !== req.viewer.id && (wc === 'nobody' || (wc === 'followers' && !(await db.isFollowerOf(req.viewer.id, own.id))))) return res.status(403).json({ error: wc === 'nobody' ? 'Les commentaires sont désactivés pour ce créateur' : 'Seuls les abonnés peuvent commenter' });
  res.json({ ...(await db.addComment(req.viewer.id, c.id, body)), name: req.viewer.display_name });
}));
const followHandle = async (req, res, handle) => {
  const u = await db.citizen(String(handle).slice(0, 80), null);
  if (!u) return res.status(404).json({ error: 'créateur introuvable' });
  const r = await db.setFollow(req.user.id, u.id, flag(req));
  if (r.error) return res.status(400).json({ error: 'vous ne pouvez pas vous suivre vous-même' });
  res.json(r);
};
social.put('/clips/:id/follow', needUser, wrap(async (req, res) => { const c = await clipOr404(req, res); if (!c) return; const r = await db.setFollow(req.user.id, c.author_id, flag(req)); if (r.error) return res.status(400).json({ error: 'vous ne pouvez pas vous suivre vous-même' }); res.json(r); }));
social.put('/users/:handle/follow', needUser, wrap(async (req, res) => followHandle(req, res, req.params.handle)));
const PRIVACY = ['public', 'private', 'followers'];
const profileOf = async (req, handle) => {
  const u = await db.citizen(String(handle).slice(0, 80), req.viewer?.id || req.user?.id);
  if (!u) return null;
  // a private profile shows only avatar + name (and the follow-request button) until the owner accepts the visitor
  const me = req.user?.id === u.id, hidden = u.private_profile && !me && u.follow_status !== 'accepted';
  const base = { handle: u.handle, name: u.display_name, me, private: hidden, privateProfile: u.private_profile, follow_status: u.follow_status || null, following_by_me: u.follow_status === 'accepted', requested: u.follow_status === 'pending', avatar: u.avatar_key ? await mediaUrl(u.avatar_key) : null, _id: u.id };
  if (hidden) return base;
  return { ...base, citizenId: `#${u.year}-${u.seq}`, verified: u.clips > 0, clips: u.clips, followers: u.followers, following: u.following, allowMessages: u.allow_messages, bio: u.bio, city: u.city, link: u.link, cover: u.cover_key && configured ? await mediaUrl(u.cover_key) : null };
};
social.get('/citizen/:handle', wrap(async (req, res) => { const p = await profileOf(req, req.params.handle); if (!p) return res.status(404).json({ error: 'créateur introuvable' }); delete p._id; res.json(p); }));
social.get('/users/:handle', wrap(async (req, res) => { const p = await profileOf(req, req.params.handle); if (!p) return res.status(404).json({ error: 'créateur introuvable' }); delete p._id; res.json(p); }));
social.get('/users/:handle/clips', wrap(async (req, res) => {
  const p = await profileOf(req, req.params.handle); if (!p) return res.status(404).json({ error: 'créateur introuvable' });
  if (p.private) return res.json({ clips: [], next: null, private: true });
  const { rows, next } = await dbFeed({ limit: 30, authorHandle: p.handle, viewerId: req.user?.id });
  res.json({ clips: await presentAll(req, rows), next });
}));
social.get('/users/:handle/followers', wrap(async (req, res) => {
  const p = await profileOf(req, req.params.handle); if (!p) return res.status(404).json({ error: 'créateur introuvable' });
  res.json({ followers: p.private ? [] : await db.followers(p._id), private: p.private });
}));
social.post('/messages', needViewer, wrap(async (req, res) => {
  const body = String(req.body?.body || '').trim().slice(0, 1000);
  if (!body) return res.status(400).json({ error: 'message vide' });
  { const m = await firstRefusal([body], { allowTrivial: true }); if (m) return res.status(422).json({ error: m, code: 'moderation' }); }
  const to = await db.citizen(String(req.body?.to || '').trim().toLowerCase(), null);
  if (!to) return res.status(404).json({ error: 'destinataire introuvable' });
  // writing to yourself ("Pour moi") keeps a link or note; signed-in accounts only
  const self = req.viewer.id === to.id;
  if (self && !req.user) return res.status(400).json({ error: 'destinataire invalide' });
  if (!self && !to.allow_messages) return res.status(403).json({ error: 'Ce créateur n’accepte pas les messages' });
  res.json(await db.sendMessage(req.viewer.id, to.id, clipId(req.body?.clip) ? req.body.clip : null, body));
}));
// Who to send to: members matching a name or @handle, who accept messages.
const withAvatars = (people) => Promise.all(people.map(async ({ avatar_key, ...m }) => ({ ...m, avatar: avatar_key ? await mediaUrl(avatar_key) : null })));
social.get('/members', needViewer, wrap(async (req, res) => res.json({ members: await withAvatars(await db.findMembers(req.viewer.id, String(req.query.q || '').slice(0, 80))) })));
social.get('/share-targets', needUser, wrap(async (req, res) => res.json({ people: await withAvatars(await db.shareTargets(req.user.id)) })));
social.get('/messages', needViewer, wrap(async (req, res) => {
  const w = String(req.query.with || '').slice(0, 80);
  if (!w) return res.json({ conversations: await db.conversations(req.viewer.id) });
  const t = await db.thread(req.viewer.id, w); if (!t) return res.status(404).json({ error: 'créateur introuvable' });
  res.json(t);
}));
const normPhone = (v) => { const t = String(v ?? '').trim(), d = t.replace(/\D/g, ''); return d.length < 6 || d.length > 15 ? '' : (t.startsWith('+') ? '+' : '') + d; };
social.post('/contacts/activate', needUser, wrap(async (req, res) => {
  const list = req.body?.contacts;
  if (!Array.isArray(list) || list.length > 500) return res.status(400).json({ error: 'contacts : 500 maximum' });
  const rows = new Map();
  for (const c of list) { const name = String(c?.name ?? '').trim().slice(0, 120); for (const t of (Array.isArray(c?.tel) ? c.tel : []).slice(0, 5)) { const p = normPhone(t); if (p) rows.set(p, name); } }
  res.json({ activated: true, saved: rows.size, total: await db.activateContacts(req.user.id, rows) });
}));
social.get('/contacts', needUser, wrap(async (req, res) => res.json(await db.linkedContacts(req.user.id))));
social.get('/me', wrap(async (req, res) => {
  // signed in (or photo changed) on the shared side of this domain: follow it here
  const who = cookie(req, 'sso_off') ? null : await shell.gdnaIdentity(req);
  if (who) {
    const u = await db.linkGdna(who);
    if (!req.user || req.user.gdna_id !== who.id) setSid(req, res, await db.createSession(u.id));
    req.user = u;
  }
  res.json({ user: await presentUser(req.user), unread: req.user ? await db.unreadCount(req.user.id) : 0 });
}));
social.get('/me/saved', needViewer, wrap(async (req, res) => res.json({ clips: await presentAll(req, await db.savedClips(req.viewer.id)) })));
const MEDIA_EXT = { photo: { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }, video: { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/mp4', '3gp': 'video/3gpp' }, pdf: { pdf: 'application/pdf' } };
const MEDIA_MAX = { photo: 25 * 1048576, video: 500 * 1048576 };
const profileKeyOk = (uid, k) => typeof k === 'string' && k.startsWith(`profile/${uid}/`) && /^profile\/[\w-]+\/[\w.-]+\.(jpg|jpeg|png|webp|gif|mp4|mov|webm|m4v|3gp|pdf)$/.test(k);
const needR2 = (req, res, next) => configured ? next() : res.status(503).json({ error: 'Stockage R2 non configuré' });
// Presigned PUT straight to R2 for profile photos, cover, avatar and gallery items.
social.post('/me/upload-url', needUser, needR2, wrap(async (req, res) => {
  const slot = String(req.body?.slot || ''), ext = String(req.body?.ext || '').toLowerCase().replace('jpeg', 'jpg'), size = Number(req.body?.size);
  const kind = slot === 'video' ? 'video' : slot === 'pdf' ? 'pdf' : ['avatar', 'cover', 'photo'].includes(slot) ? 'photo' : null;
  if (!kind) return res.status(400).json({ error: 'type invalide' });
  const ct = MEDIA_EXT[kind][ext] || MEDIA_EXT[kind][ext === 'jpg' ? 'jpeg' : ext];
  if (!ct) return res.status(400).json({ error: kind === 'pdf' ? 'Seuls les PDF sont acceptés ici.' : kind === 'photo' ? 'Ce format de photo de profil n’est pas lisible partout. Que faire : enregistrez-la en JPG ou PNG puis réessayez (هاد الصيغة ما كتخدمش، جرب JPG).' : 'Ce format de vidéo de profil n’est pas lisible partout. Que faire : exportez-la en MP4 puis réessayez, ou publiez-la comme clip normal (تقدر تنشرها كمقطع عادي بأي صيغة).' });
  if (!(size > 0) || size > R2_MAX) return res.status(400).json({ error: 'Taille invalide.' });
  const key = `profile/${req.user.id}/${slot}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, ContentType: ct, CacheControl: IMMUTABLE }), { expiresIn: 3600 });
  res.json({ key, url, contentType: ct, cacheControl: IMMUTABLE });
}));
// Registers an uploaded gallery item (after checking it exists in R2).
social.post('/me/media', needUser, needR2, wrap(async (req, res) => {
  const kind = ['video', 'photo', 'pdf'].includes(req.body?.kind) ? req.body.kind : null, key = req.body?.key;
  if (!kind || !profileKeyOk(req.user.id, key) || !key.includes(`/${kind}-`)) return res.status(400).json({ error: 'requête invalide' });
  try { await s3.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: key })); } catch { return res.status(404).json({ error: 'Fichier absent de R2 : envoi incomplet' }); }
  const privacy = PRIVACY.includes(req.body?.privacy) ? req.body.privacy : 'public';
  const m = await db.addMedia(req.user.id, kind, key, privacy);
  res.json({ media: m ? { id: m.id, kind, privacy, url: await mediaUrl(key), createdAt: m.created_at } : null });
}));
social.delete('/me/media/:id', needUser, wrap(async (req, res) => {
  const key = /^\d+$/.test(req.params.id) ? await db.deleteMedia(req.user.id, req.params.id) : null;
  if (!key) return res.status(404).json({ error: 'introuvable' });
  if (configured) s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key })).catch(() => {});
  res.json({ ok: true });
}));
social.get('/users/:handle/media', wrap(async (req, res) => {
  const p = await profileOf(req, req.params.handle); if (!p) return res.status(404).json({ error: 'créateur introuvable' });
  const kind = req.query.kind === 'video' ? 'video' : 'photo';
  if (p.private) return res.json({ items: [], private: true });
  const rows = configured ? await db.listMedia(p._id, kind, req.user?.id) : [];
  res.json({ items: await Promise.all(rows.map(async (r) => ({ id: r.id, kind: r.kind, privacy: r.privacy, url: await mediaUrl(r.key), createdAt: r.created_at }))) });
}));
social.patch('/me/media/:id', needUser, wrap(async (req, res) => {
  if (!/^\d+$/.test(req.params.id) || !PRIVACY.includes(req.body?.privacy)) return res.status(400).json({ error: 'requête invalide' });
  if (!(await db.setMediaPrivacy(req.user.id, req.params.id, req.body.privacy))) return res.status(404).json({ error: 'introuvable' });
  res.json({ ok: true, privacy: req.body.privacy });
}));
social.patch('/clips/:id/privacy', needUser, wrap(async (req, res) => {
  if (!clipId(req.params.id) || !PRIVACY.includes(req.body?.privacy)) return res.status(400).json({ error: 'requête invalide' });
  if (!(await db.setClipPrivacy(req.user.id, req.params.id, req.body.privacy))) return res.status(404).json({ error: 'clip introuvable' });
  res.json({ ok: true, privacy: req.body.privacy });
}));
social.patch('/clips/:id/download', needUser, wrap(async (req, res) => {
  if (!clipId(req.params.id) || typeof req.body?.allow !== 'boolean') return res.status(400).json({ error: 'requête invalide' });
  if (!(await db.setClipDownload(req.user.id, req.params.id, req.body.allow))) return res.status(404).json({ error: 'clip introuvable' });
  res.json({ ok: true, allow: req.body.allow });
}));
social.patch('/clips/:id/team', needUser, wrap(async (req, res) => {
  if (!clipId(req.params.id) || typeof req.body?.on !== 'boolean') return res.status(400).json({ error: 'requête invalide' });
  if (!(await db.setClipTeam(req.user.id, req.params.id, req.body.on))) return res.status(404).json({ error: 'clip introuvable' });
  res.json({ ok: true, team: req.body.on ? 'hassania' : null });
}));
social.patch('/clips/:id/edit', needUser, wrap(async (req, res) => {
  if (!clipId(req.params.id)) return res.status(400).json({ error: 'requête invalide' });
  const b = req.body || {}, f = {};
  { const m = (await refuseTitle(b.title)) || (await firstRefusal([b.description, b.overlayText], { allowTrivial: true })); if (m) return res.status(422).json({ error: m, code: 'moderation' }); }
  if ('title' in b) { if (typeof b.title !== 'string' || !b.title.trim() || b.title.length > 120) return res.status(400).json({ error: 'titre invalide' }); f.title = b.title.trim(); }
  if ('description' in b) { if (typeof b.description !== 'string' || b.description.length > 2000) return res.status(400).json({ error: 'description invalide' }); f.description = b.description.trim(); }
  for (const k of ['trimStart', 'trimEnd']) if (k in b) { if (b[k] !== null && !(Number.isFinite(b[k]) && b[k] >= 0)) return res.status(400).json({ error: 'coupe invalide' }); f[k] = b[k]; }
  if ('trimStart' in f && 'trimEnd' in f && f.trimStart !== null && f.trimEnd !== null && f.trimEnd <= f.trimStart) return res.status(400).json({ error: 'la fin doit suivre le début' });
  if ('accessories' in b) { if (!Array.isArray(b.accessories) || b.accessories.length > 6 || b.accessories.some((x) => typeof x !== 'string' || !x || x.length > 8 || /\s/.test(x))) return res.status(400).json({ error: 'accessoires invalides' }); f.accessories = b.accessories.join(' '); }
  if ('overlayText' in b) { if (typeof b.overlayText !== 'string' || b.overlayText.length > 80) return res.status(400).json({ error: 'texte invalide' }); f.overlayText = b.overlayText.trim(); }
  if ('filter' in b) { if (!['', 'bw', 'sepia', 'warm', 'cool', 'contrast', 'soft'].includes(b.filter)) return res.status(400).json({ error: 'filtre invalide' }); f.filter = b.filter; }
  if ('watermark' in b) { if (typeof b.watermark !== 'boolean') return res.status(400).json({ error: 'watermark invalide' }); f.watermark = b.watermark; }
  if (!(await db.editClip(req.user.id, req.params.id, f))) return res.status(404).json({ error: 'clip introuvable' });
  res.json({ ok: true });
}));
social.delete('/clips/:id', needUser, wrap(async (req, res) => {
  if (!clipId(req.params.id)) return res.status(400).json({ error: 'requête invalide' });
  const keys = await db.deleteClip(req.user.id, req.params.id);
  if (!keys) return res.status(403).json({ error: 'Seul le propriétaire peut supprimer ce clip' });
  if (configured) for (const Key of keys) s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key })).catch(() => {});
  res.json({ ok: true });
}));
social.post('/clips/:id/view', wrap(async (req, res) => {
  const c = await clipOr404(req, res); if (!c) return;
  res.json({ views: await db.addView(c.id, req.user?.id) });
}));
social.post('/clips/:id/report', needViewer, wrap(async (req, res) => {
  const c = await clipOr404(req, res); if (!c) return;
  const reason = String(req.body?.reason || '').trim().slice(0, 200);
  if (!reason) return res.status(400).json({ error: 'Choisissez un motif' });
  await db.addReport(c.id, req.viewer.id, reason);
  res.json({ ok: true });
}));
social.get('/me/follow-requests', needUser, wrap(async (req, res) => res.json({ requests: await db.pendingRequests(req.user.id) })));
social.post('/me/follow-requests/:handle', needUser, wrap(async (req, res) => {
  if (!(await db.answerRequest(req.user.id, String(req.params.handle).slice(0, 80), req.body?.accept === true))) return res.status(404).json({ error: 'demande introuvable' });
  res.json({ ok: true });
}));
social.put('/clips/:id/favorite', needUser, wrap(async (req, res) => { const c = await clipOr404(req, res); if (!c) return; res.json(await db.setFavorite(req.user.id, c.id, flag(req))); }));
social.patch('/me', needUser, wrap(async (req, res) => {
  const b = req.body || {}, s = {};
  { const m = (await refuseUsername(typeof b.username === 'string' ? b.username.replace(/^@/, '') : '')) || (await firstRefusal([b.display_name, b.bio, b.city], { allowTrivial: true })); if (m) return res.status(422).json({ error: m, code: 'moderation' }); }
  for (const k of ['notifications', 'private_profile', 'allow_messages']) if (typeof b[k] === 'boolean') s[k] = b[k];
  if (typeof b.display_name === 'string') { const n = b.display_name.trim().slice(0, 40); if (n.length < 2) return res.status(400).json({ error: 'Nom trop court', field: 'name' }); s.display_name = n; }
  if (typeof b.username === 'string') { const h = b.username.trim().replace(/^@/, '').toLowerCase(); if (!/^[a-z0-9_.]{3,24}$/.test(h)) return res.status(400).json({ error: 'Nom d’utilisateur : 3 à 24 caractères (lettres, chiffres, _ ou .)', field: 'username' }); if (h !== req.user.handle) s.handle = h; }
  if (typeof b.bio === 'string') s.bio = b.bio.trim().slice(0, 300);
  if (b.prefs && typeof b.prefs === 'object') {
    const p = {}, x = b.prefs;
    if (x.notif && typeof x.notif === 'object') p.notif = Object.fromEntries(['clip', 'like', 'comment', 'follow'].map((k) => [k, x.notif[k] !== false]));
    if (['everyone', 'followers', 'nobody'].includes(x.who_comments)) p.who_comments = x.who_comments;
    if (['everyone', 'nobody'].includes(x.who_download)) p.who_download = x.who_download;
    if (/^#[0-9a-f]{6}$/i.test(x.accent || '')) p.accent = x.accent.toLowerCase();
    if (typeof x.lang === 'string' && /^[a-z]{2,3}$/.test(x.lang)) p.lang = x.lang;
    if (x.notif_seen === true) p.notif_seen = new Date().toISOString();
    s.prefs = p;
  }
  if (typeof b.city === 'string') s.city = b.city.trim().slice(0, 60);
  if (typeof b.link === 'string') {
    let l = b.link.trim().slice(0, 200);
    if (l) { if (!/^https?:\/\//i.test(l)) l = 'https://' + l; try { const u = new URL(l); if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) throw 0; l = u.href; } catch { return res.status(400).json({ error: 'Lien invalide', field: 'link' }); } }
    s.link = l;
  }
  for (const [k, col] of [['avatar_key', 'avatar_key'], ['cover_key', 'cover_key']]) if (b[k] != null) {
    if (!profileKeyOk(req.user.id, b[k]) || !b[k].includes(`/${k.split('_')[0]}-`)) return res.status(400).json({ error: 'image invalide' });
    s[col] = b[k];
  }
  const r = await db.updateSettings(req.user.id, s);
  if (r.error) return res.status(409).json({ error: 'Ce nom d’utilisateur est déjà pris', field: 'username' });
  res.json({ user: await presentUser(r.user) });
}));
// A short GDNA session opened with the password the user just typed (null if GDNA refuses it).
async function gdnaSession(req, password) {
  const gdev = (/(?:^|;\s*)gdev=([^;]+)/.exec(req.headers.cookie || '') || [])[1];
  const r = await gdna.call('/api/auth/v2/login', { identifier: req.user.email, password }, { gdna_device: gdev });
  return r.cookies['connect.sid'] && r.data.status === 'ok' ? { 'connect.sid': r.cookies['connect.sid'], gdna_device: r.cookies.gdna_device || gdev } : null;
}
// Make the locally kept password copy match GDNA before an action that asks for it.
async function syncPassword(req, password) {
  if (!gdna.GDNA || !req.user.gdna_id || !req.user.email || !password) return;
  const g = await gdnaSession(req, password);
  if (g) { await db.setPassword(req.user.id, password); await gdna.call('/api/auth/logout', {}, g); }
}
social.post('/me/password', needUser, throttle, wrap(async (req, res) => {
  const cur = String(req.body?.current || ''), next = String(req.body?.next || '');
  if (next.length < 8 || next.length > 200) return res.status(400).json({ error: 'Nouveau mot de passe : 8 caractères minimum' });
  if (gdna.GDNA && req.user.gdna_id) {
    const g = await gdnaSession(req, cur);
    if (!g) return res.status(403).json({ error: 'Mot de passe actuel incorrect' });
    const r = await gdna.call('/api/auth/change-password', { currentPassword: cur, newPassword: next }, g);
    if (r.status >= 300) return res.status(r.status).json({ error: r.data.error || 'Changement impossible' });
    // the change bumps the account's credential epoch: read the new one so this device keeps its automatic sign-in
    const fresh = await gdna.call('/api/auth/v2/login', { identifier: req.user.email, password: next }, { gdna_device: g.gdna_device });
    const session = fresh.cookies['connect.sid'];
    const who = session ? (await gdna.call('/api/sso/identity', undefined, { 'connect.sid': session })).data : null;
    if (who?.id) shell.keepGdnaSession(req, res, session);
    if (who?.id) await db.linkGdna(who, next); else await db.setPassword(req.user.id, next);
    return res.json({ ok: true });
  }
  if (!(await db.changePassword(req.user.id, cur, next))) return res.status(403).json({ error: 'Mot de passe actuel incorrect' });
  res.json({ ok: true });
}));
social.get('/notifications', needUser, wrap(async (req, res) => {
  const pr = req.user.prefs || {}, n = pr.notif || {};
  const types = { clip: n.clip !== false, like: n.like !== false, comment: n.comment !== false, follow: n.follow !== false };
  if (!req.user.notifications) return res.json({ items: [], fresh: 0, off: true });
  res.json(await db.notificationFeed(req.user.id, types, pr.notif_seen));
}));
social.post('/support', strictThrottle, wrap(async (req, res) => {
  const kind = req.body?.kind === 'bug' ? 'bug' : 'contact', message = String(req.body?.message || '').trim().slice(0, 2000), contact = String(req.body?.contact || '').trim().slice(0, 200);
  if (message.length < 5) return res.status(400).json({ error: 'Décrivez votre message en quelques mots' });
  await db.addSupport(req.user?.id || null, kind, message, contact);
  console.log(`[support] ${kind} from ${req.user?.handle || 'anonymous'}`);
  res.json({ ok: true });
}));
social.post('/me/check-password', needUser, throttle, wrap(async (req, res) => { await syncPassword(req, req.body?.password); res.json({ ok: await db.passwordOk(req.user.id, req.body?.password) }); }));
social.delete('/me', needUser, wrap(async (req, res) => {
  await syncPassword(req, String(req.body?.password || ''));
  const keys = await db.deleteAccount(req.user.id, String(req.body?.password || ''));
  if (!keys) return res.status(403).json({ error: 'Mot de passe incorrect' });
  res.clearCookie(SID, { path: '/' });
  // or the shared sign-in would recreate this profile on the next page load
  const shared = cookie(req, 'connect.sid');
  if (shared && gdna.GDNA) { await gdna.call('/api/auth/logout', {}, { 'connect.sid': shared }); res.clearCookie('connect.sid', { path: '/' }); }
  res.cookie('sso_off', String(Date.now()), ssoCookie(req, 365 * 864e5));
  if (configured) for (const Key of keys) s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key })).catch(() => {});
  res.json({ ok: true });
}));
app.use('/api', social);

// One DB row per clip (id is the primary key, so a retry can never create a duplicate).
api.post('/publish', needDb, needUser, wrap(async (req, res) => {
  const { key, title = '', description = '', comment = '', musicId = null, enhancement = {}, poster = false, trim = null, filter = '', privacy = 'public', look = null, cuts = [], audio: audioReq = null } = req.body;
  if (!PRIVACY.includes(privacy)) return res.status(400).json({ error: 'visibilité invalide' });
  if (!keyOk(key)) return res.status(400).json({ error: 'bad request' });
  // IDOR guard: the key must come from this account's own upload, or be a clip this account already owns.
  if (!(await ownsKey(req.user.id, key))) return res.status(403).json({ error: 'Ce clip ne vous appartient pas', code: 'forbidden' });
  if (String(title).trim().length < 2 || /\b(?:VID|IMG|MOV|MVI|PXL|DSC|WA)[-_ ]*\d/i.test(title)) return res.status(400).json({ error: 'Titre refusé car il ressemble à un nom de fichier (IMG_1234). Que faire : écrivez un vrai titre qui dit ce que montre votre clip.\nالعنوان تمنع حيت كيشبه اسم ملف بحال IMG_1234. شنو تدير: كتب عنوان حقيقي كيشرح المحتوى.', field: 'title' });
  { const m = (await refuseTitle(title)) || (await firstRefusal([description, comment, req.body.overlayText], { allowTrivial: true })); if (m) return res.status(422).json({ error: m, code: 'moderation' }); }
  const music = musicId ? musicById(musicId) : null;
  if (musicId && !music) return res.status(400).json({ error: 'musique inconnue' });
  const fx = { eclairage: Number(enhancement.eclairage) || 0, couleur: Number(enhancement.couleur) || 0, cartoon: !!enhancement.cartoon };
  let pk = null;
  if (poster) { try { await s3.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: posterKey(key) })); pk = posterKey(key); } catch {} }
  const tr = trim && Number.isFinite(+trim.start) && Number.isFinite(+trim.end) && +trim.start >= 0 && +trim.end - +trim.start >= 1 ? { start: +trim.start, end: +trim.end } : null;
  if (filter && !FILTERS[filter]) return res.status(400).json({ error: 'filtre inconnu' });
  const lk = look && typeof look === 'object' ? Object.fromEntries(['brightness', 'contrast', 'saturation', 'temperature'].map((k) => [k, Math.max(-100, Math.min(100, Number(look[k]) || 0))])) : null;
  const cutList = (Array.isArray(cuts) ? cuts : []).slice(0, 20).map((c) => [Number(c?.[0]), Number(c?.[1])]).filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b > a);
  const au = aud.cleanAudio(audioReq);
  let tracks = [];
  if (au) { try { tracks = await Promise.all(au.tracks.map(async (t) => ({ ...t, file: await aud.resolveTrack(t.ref, req.user.id) }))); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); } }
  // Compression can take minutes on a big file: run it as a background job; the client polls /publish/:id (same job map as /extract).
  const id = crypto.randomBytes(8).toString('hex');
  const job = { id, userId: req.user.id, step: 'compress', pct: 0 };
  jobs.set(id, job); setTimeout(() => jobs.delete(id), 6 * 3600 * 1000).unref();
  // published from a club page: the clip joins that club's page
  const linked = dbConfigured && teamSlug(req.body.teamLink) && await db.getTeam(req.body.teamLink);
  (async () => {
    const rend = await transcode({ s3, bucket: R2_BUCKET, key, id: idOf(key), posterKey: pk, onNotice: (n) => { job.notice = n; }, trim: tr, filter, look: lk, cuts: cutList, audio: au && { ...au, tracks } });
    const row = await upsertClip({
      id: idOf(key), userId: req.user.id, key, posterKey: pk, v720Key: rend.v720, v360Key: rend.v360, title: String(title).trim().slice(0, 120),
      description: String(description).slice(0, 2200), comment: String(comment).slice(0, 2200),
      privacy, teamSlug: linked ? linked.slug : null, musicId, musicName: music?.name || null, musicArtist: music?.artist || null, enhancement: fx,
    });
    if (!row) { const err = new Error('Ce clip ne vous appartient pas'); err.forbidden = true; throw err; }
    Object.assign(job, { step: 'done', pct: 100, clip: (await presentAll(req, [row]))[0] });
  })().catch((e) => { console.error('[publish]', e.message); if (e.forbidden) return Object.assign(job, { step: 'error', error: e.message, code: 'forbidden' }); if (e.moderation) { for (const Key of [key, pk].filter(Boolean)) s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key })).catch(() => {}); return Object.assign(job, { step: 'error', error: e.message, code: 'moderation' }); } Object.assign(job, { step: 'error', error: /\.(jpe?g|png|heic|heif|webp|gif|avif|bmp)$/i.test(key) ? 'Cette image n’a pas pu être convertie. Réessayez avec une image JPG.\nهاد الصورة ما قدرناش نحولوها، عاود جرب بصيغة JPG.' : 'Ce fichier n’a pas pu être converti (fichier endommagé ou format que le serveur ne sait pas lire). Essayez de l’exporter en MP4 puis réessayez. Détail : ' + e.message.slice(0, 160) }); });
  res.json({ id });
}));

api.post('/upload/abort', wrap(async (req, res) => {
  const { key, uploadId } = req.body;
  if (!upKeyOk(key) || !uploadId) return res.status(400).json({ error: 'bad request' });
  if (!(await db.uploadOf(key, req.user.id, String(uploadId)))) return res.status(403).json({ error: 'Cet envoi ne vous appartient pas' });
  await s3.send(new AbortMultipartUploadCommand({ Bucket: R2_BUCKET, Key: key, UploadId: uploadId }));
  await db.setUploadStatus(key, 'aborted');
  res.json({ ok: true });
}));

const findKey = async (id) => { const row = dbConfigured ? await clipById(id) : null; if (row) return row.key; for (const e of Object.keys(TYPES)) { const k = `clips/${id}.${e}`; try { await s3.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: k })); return k; } catch {} } return null; };
const clipId = (id) => typeof id === 'string' && /^[\w.-]+$/.test(id) && id.length < 80;

// One clip by id (deep link /c/:id).
api.get('/clips/:id', needDb, wrap(async (req, res) => {
  if (!clipId(req.params.id)) return res.status(400).json({ error: 'bad request' });
  const row = await clipById(req.params.id);
  if (!row || !(await db.clipVisible(row.id, req.user?.id))) return res.status(404).json({ error: 'clip introuvable' });
  res.set('Cache-Control', 'no-store').json((await presentAll(req, [row]))[0]);
}));

// Download: redirect to a short-lived signed R2 URL (bytes never pass through this server).
api.get('/clips/:id/download', wrap(async (req, res) => {
  if (!clipId(req.params.id)) return res.status(400).json({ error: 'bad request' });
  const row = dbConfigured ? await clipById(req.params.id) : null;
  // Same visibility rule as the feed: private / followers-only / private-profile clips are 404 for everyone who may not see them.
  if (row && !(await db.clipVisible(row.id, req.user?.id))) return res.status(404).json({ error: 'clip introuvable' });
  const key = row ? row.key : (dbConfigured ? null : await findKey(req.params.id));
  if (!key) return res.status(404).json({ error: 'clip introuvable' });
  const op = row && row.author_id !== req.user?.id ? await db.ownerPrefs(req.params.id) : null;
  if (op?.prefs?.who_download === 'nobody') return res.status(403).json({ error: 'Le créateur a désactivé les téléchargements' });
  if (row && !row.allow_download && row.author_id !== req.user?.id) return res.status(403).json({ error: 'Le propriétaire a désactivé le téléchargement' });
  const url = await getSignedUrl(s3, new GetObjectCommand({
    Bucket: R2_BUCKET, Key: key,
    ResponseContentDisposition: `attachment; filename="${key.slice(6)}"`,
  }), { expiresIn: 300 });
  res.set('Cache-Control', 'no-store').redirect(302, url);
}));


// Teams and associations. Pages exist for Hassania; the API serves any team in clips.teams.
const teamSlug = (v) => (typeof v === 'string' && /^[a-z0-9-]{1,40}$/.test(v) ? v : null);
const teamOr404 = async (req, res) => {
  const team = teamSlug(req.params.slug) && await db.getTeam(req.params.slug);
  if (!team) res.status(404).json({ error: 'équipe introuvable' });
  return team;
};
api.get('/teams/:slug', needDb, wrap(async (req, res) => {
  const team = await teamOr404(req, res); if (!team) return;
  res.set('Cache-Control', 'no-store').json({ ...await db.teamStats(team.slug, req.user?.id), team });
}));
api.put('/teams/:slug/follow', needDb, needUser, wrap(async (req, res) => {
  const team = await teamOr404(req, res); if (!team) return;
  res.json(await db.followTeam(req.user.id, team.slug, !!req.body?.on));
}));

// Secret keys: compared as hashes in constant time; only wrong guesses count against the limit.
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest();
function checkKey(req, res, given, expectedHash, who) {
  const forget = failed(`${req.ip}|${who}`);
  if (!forget) { tooMany(res); return false; }
  if (!expectedHash || typeof given !== 'string' || !given || !crypto.timingSafeEqual(sha256(given), expectedHash)) {
    res.status(403).json({ error: 'مفتاح الإدارة غير صحيح' }); return false;
  }
  forget(); return true;
}
const teamKey = async (req, res, slug) => {
  const hex = await db.teamKeyHash(slug);
  return checkKey(req, res, req.body?.adminKey, hex && Buffer.from(hex, 'hex'), `team:${slug}`);
};
api.post('/teams/:slug/verify-admin', needDb, wrap(async (req, res) => {
  const team = await teamOr404(req, res); if (!team) return;
  if (await teamKey(req, res, team.slug)) res.json({ valid: true });
}));
// Official club logo, uploaded from the team page. Needs the team's admin key: ?demo=1 in the page address is no proof of anything.
const LOGO_TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const logoExt = (b) => !Buffer.isBuffer(b) || b.length < 12 ? null
  : b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'png'
  : b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? 'jpg'
  : b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' ? 'webp' : null;
const needTeamKey = wrap(async (req, res) => {
  const team = await teamOr404(req, res); if (!team) return;
  const hex = await db.teamKeyHash(team.slug);
  if (checkKey(req, res, req.get('x-admin-key'), hex && Buffer.from(hex, 'hex'), `team:${team.slug}`)) req.next();
});
api.put('/teams/:slug/logo', needDb, (req, res, next) => { req.next = next; needTeamKey(req, res); },
  express.raw({ type: Object.values(LOGO_TYPES), limit: '2mb' }), wrap(async (req, res) => {
    const ext = logoExt(req.body);
    if (!ext) return res.status(400).json({ error: 'صورة غير صالحة (PNG أو JPG أو WebP)' });
    const name = `${crypto.randomBytes(8).toString('hex')}.${ext}`, key = `team-logos/${req.params.slug}/${name}`;
    await s3.send(new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, Body: req.body, ContentType: LOGO_TYPES[ext], CacheControl: IMMUTABLE }));
    const url = CDN ? `${CDN}/${key}` : `/api/teams/${req.params.slug}/logo/${name}`;
    await db.setTeamLogo(req.params.slug, url);
    res.json({ logo_url: url });
  }));
// Only used without a public CDN (R2_PUBLIC_URL): a stable address that redirects to a signed one.
api.get('/teams/:slug/logo/:name', wrap(async (req, res) => {
  const { slug, name } = req.params;
  if (!teamSlug(slug) || !/^[a-f0-9]{16}\.(png|jpg|webp)$/.test(name)) return res.status(404).end();
  res.redirect(302, await mediaUrl(`team-logos/${slug}/${name}`));
}));
// TITAN quick publish: the video goes through the normal upload first, then its uploader marks it official.
api.post('/teams/:slug/publish-titan', needDb, needUser, wrap(async (req, res) => {
  const team = await teamOr404(req, res); if (!team || !(await teamKey(req, res, team.slug))) return;
  const { clipId: id, category } = req.body;
  if (!clipId(id) || !team.categories.includes(category)) return res.status(400).json({ error: 'clipId ou category invalide' });
  if (!(await db.setOfficial(req.user.id, id, team.slug, category))) return res.status(404).json({ error: 'clip public introuvable' });
  res.json({ success: true });
}));

// Platform admin. Closed unless MASTER_ADMIN_KEY is set (at least 16 characters).
const needMaster = (req, res, next) => {
  const master = process.env.MASTER_ADMIN_KEY || '';
  if (checkKey(req, res, req.get('x-master-key'), master.length >= 16 && sha256(master), 'master')) next();
};
api.get('/admin/teams', needDb, needMaster, wrap(async (req, res) => { res.json({ teams: await db.adminTeams() }); }));
api.post('/admin/teams', needDb, needMaster, wrap(async (req, res) => {
  const b = req.body || {}, color = (v, d) => (v === undefined ? d : /^#[0-9a-f]{6}$/i.test(v) ? v : null);
  const t = {
    slug: teamSlug(b.slug), name: String(b.name || '').trim().slice(0, 80), type: String(b.type || 'team').slice(0, 20),
    primary_color: color(b.primary_color, '#e11d48'), secondary_color: color(b.secondary_color, '#ffffff'),
    logo_url: String(b.logo_url || '').slice(0, 500), categories: b.categories === undefined ? ['عام'] : b.categories, is_active: b.is_active !== false,
  };
  const okCats = Array.isArray(t.categories) && t.categories.length <= 20 && t.categories.every((c) => typeof c === 'string' && c && c.length <= 40);
  const okKey = b.admin_key === undefined || (typeof b.admin_key === 'string' && b.admin_key.length >= 12);
  if (!t.slug || t.name.length < 2 || !t.primary_color || !t.secondary_color || (t.logo_url && !/^(https:\/\/|\/api\/teams\/)/.test(t.logo_url)) || !okCats || !okKey) return res.status(400).json({ error: 'requête invalide' });
  // a new team without a key gets a random one, shown once; an existing team keeps its key
  const keep = b.admin_key || (await db.adminTeams()).some((x) => x.slug === t.slug && x.has_key);
  const key = keep ? b.admin_key : crypto.randomBytes(18).toString('base64url');
  const team = await db.saveTeam(t, key ? sha256(key).toString('hex') : null);
  res.json({ team, ...(key && !b.admin_key ? { admin_key: key } : {}) });
}));

// The feed: straight from the database, newest first, keyset-paginated (?limit=&before=).
api.get('/clips', needDb, wrap(async (req, res) => {
  const { rows, next } = await dbFeed({ team: teamSlug(req.query.team), category: String(req.query.category || '').slice(0, 40).replace(/^all$/, '') || undefined, limit: Number(req.query.limit) || 10, before: /^[\w:.+-]+_[\w.-]+$/.test(req.query.before || '') ? req.query.before : undefined, q: String(req.query.q || '').trim().slice(0, 80) || undefined, viewerId: req.user?.id });
  res.set('Cache-Control', 'no-store').json({ clips: await presentAll(req, rows), next, build: BUILD_ID });
}));

// One-time import of clips that already live in R2 (old meta/*.json records) into the database.
async function backfill() {
  if (!configured || !dbConfigured) return;
  const known = await knownKeys(); let n = 0, token;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: R2_BUCKET, Prefix: 'clips/', ContinuationToken: token }));
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
    for (const o of (r.Contents || []).filter((o) => keyOk(o.Key) && !known.has(o.Key))) {
      let m = {};
      try { const g = await s3.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: metaKey(o.Key) })); m = JSON.parse(await g.Body.transformToString()); } catch {}
      await upsertClip({
        id: idOf(o.Key), userId: getDefaultUserId(), key: o.Key, title: m.title || '', description: m.description || '', comment: m.comment || '',
        musicId: m.music?.id || null, musicName: m.music?.name || null, musicArtist: m.music?.artist || null, enhancement: m.enhancement || {},
        createdAt: m.publishedAt || o.LastModified.toISOString(),
      }); n++;
    }
  } while (token);
  if (n) console.log(`[db] imported ${n} existing clip(s) from R2`);
}
// Clips published before compression existed get their 720p/360p renditions in the background, one at a time.
async function backfillRenditions() {
  if (!configured || !dbConfigured) return;
  const { rows } = await db.pool.query('SELECT id, key FROM clips.clips WHERE v720_key IS NULL ORDER BY created_at DESC');
  for (const r of rows) {
    try {
      const o = await transcode({ s3, bucket: R2_BUCKET, key: r.key, id: r.id, skipGuard: true });
      await db.pool.query('UPDATE clips.clips SET v720_key = $2, v360_key = $3 WHERE id = $1', [r.id, o.v720, o.v360]);
      console.log(`[transcode] backfilled ${r.id}`, o.sizes);
    } catch (e) { console.error(`[transcode] backfill ${r.id} failed:`, e.message); }
  }
}
migrate().then(() => { console.log(dbConfigured ? '[db] ready' : '[db] DATABASE_URL not set'); return backfill(); }).then(backfillRenditions)
  .catch((e) => console.error('[db] startup failed:', e.message));

app.get('/api/config', async (req, res) => {
  const h = await checkBucket(req.query.force === '1');
  res.json({ configured, db: dbConfigured, cdn: !!CDN, build: BUILD_ID, bucketOk: !!h.ok, error: h.ok ? undefined : h.error });
});
app.use('/api', api);
app.use('/api', (req, res) => shell.proxy(req, res).catch((e) => { console.error(e); res.sendStatus(502); }));   // the rest of /api is GDNA's (shared tabs)
app.use('/vendor/ffmpeg', express.static(nm('@ffmpeg/ffmpeg/dist/esm')));
app.use('/vendor/core', express.static(nm('@ffmpeg/core/dist/esm')));
const vars = { GDNA_URL: gdna.GDNA || '', BRAND_NAME, TAB_LABEL, CANONICAL_URL, BUILD_ID, SITE_URL: process.env.MAIN_SITE_URL || 'https://gdnaarena.app/' };
const template = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const attr = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const render = (extra = {}) => template.replace(/\{\{(\w+)\}\}/g, (_, k) => attr({ ...vars, OG_TITLE: BRAND_NAME, PAGE_URL: CANONICAL_URL, ...extra }[k] ?? ''));
const indexHtml = render();
const noStore = (res) => res.set('Cache-Control', 'no-store').set('X-Build-Id', BUILD_ID);
const sendIndex = (req, res) => noStore(res).type('html').send(indexHtml);
// Shared clip link: same app, with the clip's title in the link preview.
app.get('/c/:id', async (req, res) => {
  const id = req.params.id; let title = '';
  if (dbConfigured && clipId(id)) { const m = await clipById(id).catch(() => null); title = (m?.description || m?.title || '').split('\n')[0].slice(0, 90); }
  noStore(res).type('html').send(render({ OG_TITLE: title ? `${title} - ${BRAND_NAME}` : BRAND_NAME, PAGE_URL: `${CANONICAL_URL}/c/${id}` }));
});
// Hassania team page: its own title and picture in WhatsApp/Facebook previews, on the address that was shared.
app.get(['/hassania', '/clips/hassania', '/husa'], (req, res) => {
  const origin = `https://${req.get('host')}`, title = 'حسنية أكادير (HUSA) - Arena Clips', page = `${origin}/hassania`;
  const extra = `<meta property="og:image" content="${attr(origin)}/hassania-og.png">\n<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">\n<meta property="og:description" content="Les clips de Hassania Agadir sur Arena.Clips">\n<meta name="twitter:card" content="summary_large_image">\n`;
  noStore(res).type('html').send(render({ OG_TITLE: title, PAGE_URL: page }).replace('</head>', () => extra + '</head>'));
});
// The shared tabs by their short names, on this domain.
for (const [from, to] of [['/services', '/z/services'], ['/store', '/z/shop'], ['/shop', '/z/shop'], ['/market', '/z/market'], ['/calls', '/z/missed-calls'], ['/missed-calls', '/z/missed-calls']]) {
  app.get(from, (req, res) => res.redirect(302, to + req.originalUrl.slice(req.path.length)));
}
// Messages is the shared C&M. A signed-in member is sent there before any Clips page is painted: from /messages
// (/messages?anciens=1 keeps the old page), and with a link shared to the app (sw.js sends it to /?share_text=…).
app.get(['/', '/messages'], async (req, res, next) => {
  const text = typeof req.query.share_text === 'string' ? req.query.share_text : '';
  if ((req.path === '/' && !text) || 'anciens' in req.query || !gdna.GDNA || cookie(req, 'sso_off')) return next();
  const member = await (async () => (dbConfigured && (await db.userBySession(sidOf(req)))?.gdna_id) || (await shell.gdnaIdentity(req)))()
    .catch((e) => { console.error('[chat]', e.message); return null; });
  if (!member) return next();
  res.cookie('origin_site', 'zenith', { path: '/', sameSite: 'lax', secure: secure(req) });
  noStore(res).redirect(303, text ? `/z/messages?text=${encodeURIComponent(text.slice(0, 900))}&origin_site=zenith` : '/z/messages/?origin_site=zenith');
});
app.get(['/', '/index.html', '/hassania-agadir', '/hassania-agadir/*splat', '/arena-clips', '/arena-clips/*splat', '/arena-race', '/arena-race/*splat', '/arena-appel', '/arena-appel/*splat'], sendIndex);   // /arena-clips = direct link to the Clips feed
app.get('/admin/teams', (req, res) => res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }).sendFile(path.join(__dirname, 'public', 'admin-teams.html')));
app.use(express.static(path.join(__dirname, 'public'), { index: false, setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));
app.use(sendIndex);

const port = process.env.PORT || 8080;
app.listen(port, '0.0.0.0', () => console.log(`listening on ${port}, R2 ${configured ? 'configured' : 'NOT configured'}`))
  .on('upgrade', (req, socket, head) => shell.upgrade(req, socket, head).catch(() => socket.destroy()));
