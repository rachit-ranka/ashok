/* ============================================================
   GET /api/usage — usage of the web converter, for rxtract/usage.html.
   Needs the USAGE_TOKEN environment variable; send it as "Authorization: Bearer <token>".
   Query: days (default 30, max 400), recent (default 200, max 5000);
          or id = a request's `id` → what was read from its invoices (kept 90 days).
   ============================================================ */
const crypto = require('crypto');
const usage = require('./_usage');

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(obj));
}

function tokenOk(given) {
  const want = process.env.USAGE_TOKEN || '';
  if (!want || !given) return false;
  const a = Buffer.from(String(given)), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') { res.setHeader('allow', 'GET'); return send(res, 405, { error: 'Use GET.' }); }
  if (!process.env.USAGE_TOKEN) return send(res, 503, { error: 'USAGE_TOKEN is not set on the server.' });
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!tokenOk(auth)) return send(res, 401, { error: 'Wrong usage token.' });
  const q = new URL(req.url, 'http://x').searchParams;
  if (q.has('id')) {
    const id = q.get('id');
    if (!/^[0-9a-f-]{36}$/.test(id)) return send(res, 400, { error: 'Bad id.' });
    const d = await usage.detail(id);
    return send(res, d.error ? 502 : 200, d);
  }
  const clamp = (v, d, max) => Math.max(1, Math.min(max, parseInt(v, 10) || d));
  return send(res, 200, await usage.summary(clamp(q.get('days'), 30, 400), clamp(q.get('recent'), 200, 5000)));
};
