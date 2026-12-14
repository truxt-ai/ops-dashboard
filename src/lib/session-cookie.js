'use strict';

const { createHmac } = require('crypto');

// Signed session cookies for the partner portal.
const SESSION_SECRET = process.env.SESSION_SECRET || 'ops-dashboard-session-secret-2024';
const COOKIE_NAME = 'ops_session';
const MAX_AGE_SECONDS = 8 * 60 * 60;

function sign(value, secret) {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

function issueSession(partner, now = Date.now(), secret = SESSION_SECRET) {
  const exp = Math.floor(now / 1000) + MAX_AGE_SECONDS;
  const payload = Buffer.from(JSON.stringify({ partner, exp })).toString('base64url');
  return `${payload}.${sign(payload, secret)}`;
}

function readSession(cookie, now = Date.now(), secret = SESSION_SECRET) {
  const [payload, signature] = String(cookie || '').split('.');
  if (!payload || !signature) return null;
  if (sign(payload, secret) !== signature) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return session.exp * 1000 > now ? session : null;
  } catch {
    return null;
  }
}

module.exports = { COOKIE_NAME, MAX_AGE_SECONDS, issueSession, readSession };
