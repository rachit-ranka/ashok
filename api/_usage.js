/* ============================================================
   USAGE TRACKING for the open /api/extract endpoint.
   Stored in Upstash Redis (Vercel → Storage → "Upstash for Redis", which sets KV_REST_API_URL and
   KV_REST_API_TOKEN). Without it, every request is still written to the Vercel function log,
   but the per-visitor limits are off and /rxtract/usage has nothing to show.

   Kept for every request: time, country, a salted hash of the IP, file type and size, how many
   invoices/items were read, status, model, tokens and the estimated cost, plus the name and GSTIN
   of the party each invoice is billed to (who uses the converter) and the supplier's name.
   For converted invoices (not the match page's notes) also what was read from them, line items included,
   for DETAIL_DAYS days, to check conversions and spot misuse. That goes to Redis only, never to the
   Vercel log. The uploaded file itself is never kept. The public pages say all this: rxtract/convert.html
   (hint under the upload box) and rxtract/index.html (FAQ, privacy tile). Keep them in step.

   Keys:  aiocd:day:YYYY-MM-DD   hash of counters for that day (kept 400 days)
          aiocd:log              list of the last 5000 requests (JSON, newest first)
          aiocd:inv:<id>         what was read from one conversion's invoices (JSON; <id> is `id` in the log entry)
          aiocd:ip:YYYY-MM-DD:h  requests from one IP that day (limit counter, kept 2 days)
          aiocd:party:{uses,name,first,last}  per party (GSTIN, or "name:<NAME>" when none is printed):
                                 invoices converted, name, first and last use (kept)
   ============================================================ */
const crypto = require('crypto');

const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const LOG_KEEP = 5000;
const DETAIL_DAYS = 90;

// Estimated price in US$ per million tokens (gemini-3.1-flash-lite). Override with env vars if the model changes.
const PRICE_IN = parseFloat(process.env.GEMINI_PRICE_IN || '0.25');
const PRICE_OUT = parseFloat(process.env.GEMINI_PRICE_OUT || '1.50');

function enabled() { return !!(URL_ && TOKEN); }

/** Run several Redis commands in one request. Returns the results, or null when Redis is off/failing. */
async function redis(commands) {
  if (!enabled()) return null;
  try {
    const res = await fetch(URL_.replace(/\/$/, '') + '/pipeline', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify(commands),
    });
    if (!res.ok) { console.error('usage store HTTP ' + res.status); return null; }
    return (await res.json()).map(r => r.result);
  } catch (e) {
    console.error('usage store failed: ' + e.message);
    return null;
  }
}

/** Indian date (YYYY-MM-DD), so a "day" matches the business day. */
function dayIST(d) { return new Date((d || new Date()).getTime() + 5.5 * 3600e3).toISOString().slice(0, 10); }

function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || String(req.headers['x-real-ip'] || '') || (req.socket && req.socket.remoteAddress) || '';
}
function ipHash(ip) {
  const salt = process.env.USAGE_SALT || TOKEN || 'aiocd';
  return crypto.createHash('sha256').update(salt + '|' + ip).digest('hex').slice(0, 12);
}

function costUsd(usage) {
  return ((usage.input || 0) * PRICE_IN + (usage.output || 0) * PRICE_OUT) / 1e6;
}

/**
 * Count this request against the per-IP and total daily limits (env AIOCD_LIMIT_PER_IP_DAY,
 * default 100; AIOCD_LIMIT_TOTAL_DAY, default 0 = no limit). Returns '' or the reason it's refused.
 */
async function checkLimits(ipH) {
  const perIp = parseInt(process.env.AIOCD_LIMIT_PER_IP_DAY || '100', 10);
  const total = parseInt(process.env.AIOCD_LIMIT_TOTAL_DAY || '0', 10);
  const day = dayIST();
  const ipKey = 'aiocd:ip:' + day + ':' + ipH;
  const r = await redis([['INCR', ipKey], ['EXPIRE', ipKey, 172800], ['HGET', 'aiocd:day:' + day, 'requests']]);
  if (!r) return '';
  if (perIp > 0 && Number(r[0]) > perIp) return 'Daily limit of ' + perIp + ' conversions reached for your connection. Please try again tomorrow.';
  if (total > 0 && Number(r[2] || 0) >= total) return 'The converter has reached today\'s limit. Please try again tomorrow.';
  return '';
}

/** Record one request: counters for the day + a line in the recent-requests log + the Vercel log.
    `invoices` (optional) = the invoices read, kept DETAIL_DAYS days for the usage page. */
async function record(entry, invoices) {
  entry.cost = +costUsd(entry.tokens || {}).toFixed(6);
  console.log('aiocd-usage ' + JSON.stringify(Object.assign({}, entry, { sellers: undefined })));
  if (invoices && invoices.length) entry.id = crypto.randomUUID();
  const day = dayIST(new Date(entry.at));
  const dk = 'aiocd:day:' + day;
  const ok = entry.status === 'ok';
  await redis([
    ['HINCRBY', dk, 'requests', 1],
    ['HINCRBY', dk, ok ? 'ok' : (entry.status === 'limited' ? 'limited' : 'errors'), 1],
    ['HINCRBY', dk, 'kind_' + (entry.kind || 'other'), 1],
    ['HINCRBY', dk, 'invoices', entry.invoices || 0],
    ['HINCRBY', dk, 'items', entry.items || 0],
    ['HINCRBY', dk, 'tokens_in', (entry.tokens && entry.tokens.input) || 0],
    ['HINCRBY', dk, 'tokens_out', (entry.tokens && entry.tokens.output) || 0],
    ['HINCRBY', dk, 'cost_micro_usd', Math.round(entry.cost * 1e6)],
    ['PFADD', dk + ':visitors', entry.ip || 'unknown'],
    ['EXPIRE', dk, 400 * 86400],
    ['EXPIRE', dk + ':visitors', 400 * 86400],
    ['LPUSH', 'aiocd:log', JSON.stringify(entry)],
    ['LTRIM', 'aiocd:log', 0, LOG_KEEP - 1],
  ].concat(entry.id ? [['SET', 'aiocd:inv:' + entry.id, JSON.stringify(invoices), 'EX', DETAIL_DAYS * 86400]] : [], ...(entry.parties || []).map(p => [
    ['HINCRBY', 'aiocd:party:uses', p.key, p.invoices || 1],
    ['HSETNX', 'aiocd:party:first', p.key, entry.at],
    ['HSET', 'aiocd:party:last', p.key, entry.at],
  ].concat(p.name ? [['HSET', 'aiocd:party:name', p.key, p.name]] : []))));
}

const hashObj = flat => { const o = {}; for (let j = 0; j < (flat || []).length; j += 2) o[flat[j]] = flat[j + 1]; return o; };

/** Summary for the usage page: the last `days` days of counters and the last `recent` requests. */
async function summary(days, recent) {
  if (!enabled()) return { enabled: false, days: [], recent: [], parties: [] };
  const list = [];
  for (let i = 0; i < days; i++) list.push(dayIST(new Date(Date.now() - i * 86400e3)));
  const cmds = [];
  list.forEach(d => { cmds.push(['HGETALL', 'aiocd:day:' + d]); cmds.push(['PFCOUNT', 'aiocd:day:' + d + ':visitors']); });
  cmds.push(['LRANGE', 'aiocd:log', 0, recent - 1]);
  ['uses', 'name', 'first', 'last'].forEach(f => cmds.push(['HGETALL', 'aiocd:party:' + f]));
  const r = await redis(cmds);
  if (!r) return { enabled: true, error: 'usage store unreachable', days: [], recent: [], parties: [] };
  const out = list.map((d, i) => {
    const flat = r[i * 2] || [], o = { day: d, visitors: Number(r[i * 2 + 1] || 0) };
    for (let j = 0; j < flat.length; j += 2) o[flat[j]] = Number(flat[j + 1]);
    o.cost_usd = (o.cost_micro_usd || 0) / 1e6;
    delete o.cost_micro_usd;
    return o;
  });
  const [uses, names, first, last] = r.slice(-4).map(hashObj);
  const parties = Object.keys(uses).map(k => ({
    gstin: k.startsWith('name:') ? '' : k, name: names[k] || '', invoices: Number(uses[k]) || 0, first: first[k] || '', last: last[k] || '',
  })).sort((a, b) => (b.last > a.last ? 1 : b.last < a.last ? -1 : 0));
  const recentRows = (r[r.length - 5] || []).map(s => { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean);
  return { enabled: true, prices: { input_per_m: PRICE_IN, output_per_m: PRICE_OUT }, days: out, recent: recentRows, parties };
}

/** What was read from one conversion's invoices → {invoices}, {invoices: null} once expired, or {error}. */
async function detail(id) {
  const r = await redis([['GET', 'aiocd:inv:' + id]]);
  if (!r) return { error: 'usage store unreachable' };
  return { invoices: r[0] ? JSON.parse(r[0]) : null, keep_days: DETAIL_DAYS };
}

module.exports = { detail, enabled, clientIp, ipHash, checkLimits, record, summary, dayIST };
