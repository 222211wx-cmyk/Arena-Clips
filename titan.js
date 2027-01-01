// Public videos go up through the TITAN engine. The browser gets a one-file permit, sends the pieces to TITAN,
// then this server copies the result into Arena's own storage, so publishing, transcoding and privacy are unchanged.
// Anything not public (followers, private, messages) never comes this way.
import crypto from 'node:crypto';
import { Transform } from 'node:stream';

export const TITAN_EXTS = ['mp4', 'm4v', 'mov', 'webm'];
export const TITAN_MAX = 1024 ** 3; // TITAN keeps the pieces on a small shared disk: larger files go straight to storage
const TTL_SECONDS = 60 * 60;

const api = () => (process.env.TITAN_URL || 'https://titan.gdnaarena.app').trim().replace(/\/+$/, '');
const cdn = () => (process.env.TITAN_PUBLIC_URL || '').trim().replace(/\/+$/, '');
export const titanReady = () => !!(process.env.TITAN_PERMIT_SECRET && cdn());

export function issuePermit(userId, size, ext) {
  const body = Buffer.from(JSON.stringify({ aud: 'titan', jti: crypto.randomUUID(), sub: String(userId), max: size, exp: Math.floor(Date.now() / 1000) + TTL_SECONDS })).toString('base64url');
  const sig = crypto.createHmac('sha256', process.env.TITAN_PERMIT_SECRET).update(`v1.${body}`).digest('base64url');
  const uploadId = `zc${crypto.randomBytes(12).toString('hex')}`;
  // the name carries the account: only that account may import the file afterwards
  return { url: api(), permit: `v1.${body}.${sig}`, uploadId, fileName: `zc-${userId}-${uploadId.slice(2)}.${ext}` };
}

/** The TITAN file this account uploaded through Arena, or null for any other link. */
export function titanSource(value, userId) {
  if (typeof value !== 'string' || value.length > 2048 || !cdn()) return null;
  const prefix = `${cdn()}/qaisypro/`;
  if (!value.startsWith(prefix)) return null;
  const m = /^(\d{10,16})-zc-([0-9a-f-]+)-([0-9a-f]{24})\.(mp4|m4v|mov|webm)$/.exec(value.slice(prefix.length));
  return m && m[2] === String(userId) ? { url: value, stamp: m[1], id: m[3], ext: m[4] } : null;
}

/** Counts the bytes going through and stops at the limit. */
export function meter(limit) {
  let size = 0;
  const stream = new Transform({
    transform(chunk, _e, done) { size += chunk.length; done(size > limit ? Object.assign(new Error('Fichier trop volumineux'), { status: 413 }) : null, chunk); },
  });
  return { stream, size: () => size };
}
