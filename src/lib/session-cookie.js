'use strict';

const { createHmac, timingSafeEqual } = require('crypto');

// Signed session cookies for the partner portal.
const COOKIE_NAME = 'ops_session';
const MAX_AGE_SECONDS = 8 * 60 * 60;

function sign(value, secret) {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

function issueSession(partner, now = Date.now(), secret = process.env.SESSION_SECRET) {
  if (!secret || secret.length === 0) throw new Error('SESSION_SECRET is required');
  const exp = Math.floor(now / 1000) + MAX_AGE_SECONDS;
  const payload = Buffer.from(JSON.stringify({ partner, exp })).toString('base64url');
  return `${payload}.${sign(payload, secret)}`;
}

function readSession(cookie, now = Date.now(), secret = process.env.SESSION_SECRET) {
  if (!secret || secret.length === 0) return null;
  const [payload, signature, extra] = String(cookie || '').split('.');
  if (!payload || !signature || extra !== undefined || !/^[A-Za-z0-9_-]+$/.test(signature)) return null;
  const expected = Buffer.from(sign(payload, secret));
  const supplied = Buffer.from(signature);
  if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return session.exp * 1000 > now ? session : null;
  } catch {
    return null;
  }
}

module.exports = { COOKIE_NAME, MAX_AGE_SECONDS, issueSession, readSession };
