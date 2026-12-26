// Run: node tests/api.test.js
// End-to-end test of /api/extract and /api/usage against a fake Gemini and a fake Upstash Redis.
const http = require('http'), assert = require('assert');

const calls = { gemini: [] };
let geminiMode = 'ok';
const INVOICE = {
  document_type: 'invoice',
  invoices: [{ invoice_no: 'SI/24/0091', invoice_date: '2026-11-28', seller_name: 'CIPLA LTD', seller_gstin: '23ABCDE1234F1Z5',
    seller_city: 'Indore', buyer_name: 'ASHOK TRADERS', buyer_gstin: '23AAZFA9766E1ZW', is_interstate: false, taxable_total: 1734, grand_total: 1820.7,
    items: [{ name: 'AZEE 500 TAB', pack: '3S', hsn: '30042019', batch: 'B123', expiry: '04/2028', mrp: 119.5, ptr: 91.04,
      pts: 86.7, qty: 20, free: 2, discount_pct: 0, discount_value: null, gst_rate: 5, taxable_value: 1734 }] }],
};

const NOTES = { notes: [{ note_type: 'credit_note', note_no: 'CN-1', note_date: '2026-12-10', issuer_name: 'CIPLA LTD',
  issuer_gstin: '23ABCDE1234F1Z5', party_name: 'ASHOK TRADERS', party_gstin: '23AAZFA9766E1ZW', references: ['DN/26/0042'],
  reason: 'Expiry', taxable_total: 1734, gst_total: 86.7, grand_total: 1820.7,
  items: [{ name: 'AZEE 500 TAB', pack: '3S', batch: 'B123', expiry: '04/2028', mrp: 119.5, rate: 86.7, qty: 20, free: 0,
    scheme_pct: 0, scheme_value: null, gst_rate: 5, taxable_value: 1734, gst_amount: 86.7, line_total: 1820.7, ref_invoice: '' }] }] };

// --- fake Gemini ---
const gemini = http.createServer((req, res) => {
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url.startsWith('/models?')) return send(200, { models: [
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] });
    const model = req.url.match(/models\/([^:]+):generateContent/)[1];
    calls.gemini.push({ model, key: req.headers['x-goog-api-key'], body: JSON.parse(b) });
    if (geminiMode === '429') return send(429, { error: { message: 'quota' } });
    if (geminiMode === 'retired' && model === 'gemini-3.1-flash-lite') return send(404, { error: { message: 'not found' } });
    const answer = JSON.parse(b).generationConfig.responseSchema.properties.notes ? NOTES : INVOICE;
    send(200, { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(answer) }] } }],
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 300, thoughtsTokenCount: 100 } });
  });
});

// --- fake Upstash REST (/pipeline) ---
const db = new Map();
const upstash = http.createServer((req, res) => {
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    assert.strictEqual(req.headers.authorization, 'Bearer kvtoken');
    const out = JSON.parse(b).map(([cmd, key, ...a]) => {
      const v = db.get(key);
      switch (cmd) {
        case 'INCR': db.set(key, (v || 0) + 1); return { result: db.get(key) };
        case 'SET': assert.deepStrictEqual(a.slice(1), ['EX', 90 * 86400]); db.set(key, a[0]); return { result: 'OK' };
        case 'GET': return { result: v == null ? null : v };
        case 'EXPIRE': return { result: 1 };
        case 'HINCRBY': { const h = v || {}; h[a[0]] = (h[a[0]] || 0) + Number(a[1]); db.set(key, h); return { result: h[a[0]] }; }
        case 'HSET': { const h = v || {}; h[a[0]] = String(a[1]); db.set(key, h); return { result: 1 }; }
        case 'HSETNX': { const h = v || {}; if (h[a[0]] != null) return { result: 0 }; h[a[0]] = String(a[1]); db.set(key, h); return { result: 1 }; }
        case 'HGET': return { result: v && v[a[0]] != null ? String(v[a[0]]) : null };
        case 'HGETALL': return { result: v ? Object.entries(v).flat().map(String) : [] };
        case 'PFADD': { const s = v || new Set(); a.forEach(x => s.add(x)); db.set(key, s); return { result: 1 }; }
        case 'PFCOUNT': return { result: v ? v.size : 0 };
        case 'LPUSH': { const l = v || []; l.unshift(...a); db.set(key, l); return { result: l.length }; }
        case 'LTRIM': { db.set(key, (v || []).slice(Number(a[0]), Number(a[1]) + 1)); return { result: 'OK' }; }
        case 'LRANGE': return { result: (v || []).slice(Number(a[0]), Number(a[1]) + 1) };
        default: throw new Error('fake redis: ' + cmd);
      }
    });
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out));
  });
});

const listen = s => new Promise(r => s.listen(0, () => r(s.address().port)));

(async () => {
  const gp = await listen(gemini), up = await listen(upstash);
  Object.assign(process.env, {
    GEMINI_BASE_URL: 'http://localhost:' + gp + '/', GEMINI_API_KEY: 'testkey',
    KV_REST_API_URL: 'http://localhost:' + up, KV_REST_API_TOKEN: 'kvtoken', USAGE_TOKEN: 'seecret',
    AIOCD_LIMIT_PER_IP_DAY: '100',
  });
  const extract = require('../api/extract.js'), usageApi = require('../api/usage.js');
  const app = http.createServer((req, res) => (req.url.startsWith('/api/usage') ? usageApi : extract)(req, res));
  const port = await listen(app);
  const base = 'http://localhost:' + port;
  const post = (qs, body, headers) => fetch(base + '/api/extract?' + qs, { method: 'POST', body,
    headers: Object.assign({ 'content-type': 'application/octet-stream' }, headers || {}) })
    .then(async r => ({ status: r.status, json: await r.json() }));
  const pdf = Buffer.from('%PDF-1.4 fake pdf bytes');
  const logged = [], log = console.log;
  console.log = (...a) => { logged.push(a.join(' ')); log(...a); };

  // 1) PDF → Gemini gets the PDF inline + the automation's prompt; the answer comes back as-is
  let r = await post('kind=pdf&ext=pdf&buyer=23AAZFA9766E1ZW', pdf);
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(r.json.invoices, INVOICE.invoices);
  assert.strictEqual(r.json.model, 'gemini-3.1-flash-lite');
  let g = calls.gemini.pop();
  assert.strictEqual(g.key, 'testkey');
  assert.strictEqual(g.body.contents[0].parts[0].inlineData.mimeType, 'application/pdf');
  assert.strictEqual(Buffer.from(g.body.contents[0].parts[0].inlineData.data, 'base64').toString(), pdf.toString());
  assert(g.body.contents[0].parts[1].text.includes('buyer whose GSTIN is 23AAZFA9766E1ZW'));
  assert.strictEqual(g.body.generationConfig.responseMimeType, 'application/json');
  console.log('✓ PDF → Gemini (inline PDF, same prompt) → invoices');

  // 2) CSV/Excel arrive as text and are sent as a text part, with the spreadsheet hint
  r = await post('kind=text&ext=xlsx&buyer=bad', Buffer.from('### Sheet: Sheet1\nName,Qty\nAZEE,20\n'));
  assert.strictEqual(r.status, 200);
  g = calls.gemini.pop();
  assert(g.body.contents[0].parts[0].text.startsWith('### Sheet: Sheet1'));
  assert(g.body.contents[0].parts[1].text.includes('spreadsheet / CSV'));
  assert(!g.body.contents[0].parts[1].text.includes('23AAZFA9766E1ZW'), 'no valid buyer GSTIN: read for any buyer, not Ashok');
  assert(g.body.contents[0].parts[1].text.includes('its buyer (the party it is billed to)'));
  console.log('✓ CSV/Excel text → Gemini text part');

  // 2a) Photos (web only): the type comes from the bytes, sent inline with the photo hint; the PDF prompt is unchanged
  const jpg = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.from('fake jpeg bytes')]);
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.from('fake heic bytes')]);
  for (const [bytes, mime] of [[jpg, 'image/jpeg'], [heic, 'image/heic']]) {
    r = await post('kind=image&ext=jpg', bytes);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual(r.json.invoices, INVOICE.invoices);
    g = calls.gemini.pop();
    assert.strictEqual(g.body.contents[0].parts[0].inlineData.mimeType, mime);
    assert(Buffer.from(g.body.contents[0].parts[0].inlineData.data, 'base64').equals(bytes));
    assert(g.body.contents[0].parts[1].text.includes('photo or screenshot'));
  }
  assert.strictEqual((await post('kind=image&ext=jpg', pdf)).status, 400, 'a PDF sent as an image is refused');
  assert.strictEqual(calls.gemini.length, 0);
  console.log('✓ image (JPEG / HEIC) → Gemini inline image + photo hint; non-images refused');

  // 2a') A multi-page invoice photographed page by page: sizes splits the body; one image part per page, in order
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.from('fake png')]);
  r = await post('kind=image&ext=jpg&sizes=' + [jpg.length, png.length, heic.length].join(','), Buffer.concat([jpg, png, heic]));
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  g = calls.gemini.pop();
  const parts = g.body.contents[0].parts;
  assert.deepStrictEqual(parts.slice(0, 3).map(p => p.inlineData.mimeType), ['image/jpeg', 'image/png', 'image/heic']);
  assert(Buffer.from(parts[1].inlineData.data, 'base64').equals(png));
  assert(parts[3].text.includes('3 photos or screenshots, one per page, in page order'));
  r = await post('kind=image&sizes=' + jpg.length + ',5', Buffer.concat([jpg, png]));          // sizes don't add up
  assert.strictEqual(r.status, 400); assert(/complete/.test(r.json.error));
  r = await post('kind=image&sizes=' + jpg.length + ',' + pdf.length, Buffer.concat([jpg, pdf])); // page 2 not an image
  assert.strictEqual(r.status, 400); assert(/Page 2/.test(r.json.error));
  r = await post('kind=image&sizes=' + Array(11).fill(jpg.length).join(','), Buffer.concat(Array(11).fill(jpg)));
  assert.strictEqual(r.status, 400); assert(/10 pages/.test(r.json.error));
  assert.strictEqual(calls.gemini.length, 0);
  console.log('✓ multi-page photos → one image part per page + page-order hint; bad sizes, non-image page, >10 pages refused');

  // 2b) Debit / credit notes: notes schema + the side's prompt; answers {notes}
  r = await post('doc=note&side=credit&kind=pdf&ext=pdf', pdf);
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(r.json.notes, NOTES.notes);
  assert(!('invoices' in r.json));
  g = calls.gemini.pop();
  assert(g.body.generationConfig.responseSchema.properties.notes);
  assert(g.body.contents[0].parts[1].text.includes('CREDIT NOTE that a pharmaceutical supplier'));
  r = await post('doc=note&side=debit&kind=text&ext=xlsx', Buffer.from('### Sheet: DN\nItem,Batch,Qty\nAZEE,B123,20\n'));
  assert.strictEqual(r.status, 200);
  g = calls.gemini.pop();
  assert(g.body.contents[0].parts[1].text.includes('DEBIT NOTE that a pharmaceutical distributor (GSTIN 23AAZFA9766E1ZW)'));
  assert(g.body.contents[0].parts[1].text.includes('spreadsheet / CSV'));
  console.log('✓ doc=note: credit (PDF) and debit (Excel text) notes → {notes}');

  // 3) Rejected uploads
  assert.strictEqual((await post('kind=pdf', Buffer.from('hello'))).status, 400);
  assert.strictEqual((await post('kind=pdf', Buffer.alloc(0))).status, 400);
  assert.strictEqual((await post('kind=pdf', Buffer.concat([pdf, Buffer.alloc(4.2 * 1024 * 1024)]))).status, 413);
  assert.strictEqual((await post('kind=pdf', pdf, { origin: 'https://evil.example' })).status, 403);
  assert.strictEqual((await post('kind=pdf', pdf, { origin: base })).status, 200);
  calls.gemini.length = 0;
  console.log('✓ not-a-PDF, empty, >4 MB and other-site requests refused');

  // 4) Retired model → newest Flash-Lite; quota → 503 with a friendly message
  geminiMode = 'retired';
  r = await post('kind=pdf&ext=pdf', pdf);
  assert.strictEqual(r.status, 200); assert.strictEqual(r.json.model, 'gemini-3.5-flash-lite');
  geminiMode = '429';
  r = await post('kind=pdf&ext=pdf', pdf);
  assert.strictEqual(r.status, 503); assert(/busy/.test(r.json.error));
  geminiMode = 'ok';
  console.log('✓ retired model falls back; quota → 503');

  // 5) Usage: counters + recent log, token-protected
  assert.strictEqual((await fetch(base + '/api/usage')).status, 401);
  assert.strictEqual((await fetch(base + '/api/usage', { headers: { authorization: 'Bearer nope' } })).status, 401);
  const u = await (await fetch(base + '/api/usage?days=2&recent=50', { headers: { authorization: 'Bearer seecret' } })).json();
  const today = u.days[0];
  assert.strictEqual(today.requests, 17);
  assert.strictEqual(today.ok, 9);
  assert.strictEqual(today.errors, 8);
  assert.strictEqual(today.invoices, 9);
  assert.strictEqual(today.items, 9);
  assert.strictEqual(today.tokens_in, 9000); // 9 OK × 1000; the 429 and the retired-model 404 used none
  assert.strictEqual(today.visitors, 1);
  assert(Math.abs(today.cost_usd - 9 * (1000 * 0.25 + 400 * 1.5) / 1e6) < 1e-9, String(today.cost_usd));
  assert.strictEqual(u.recent.length, 17);
  assert(!JSON.stringify(u.recent).includes('AZEE'), 'no file contents in the log');
  assert(u.recent.every(e => /^[0-9a-f]{12}$/.test(e.ip)), 'IPs are hashed');
  // Who uses it: the party each invoice is billed to (name + GSTIN), counted per invoice
  assert.strictEqual(u.parties.length, 1, JSON.stringify(u.parties));
  assert.strictEqual(u.parties[0].gstin, '23AAZFA9766E1ZW');
  assert.strictEqual(u.parties[0].name, 'ASHOK TRADERS');
  assert.strictEqual(u.parties[0].invoices, 7);   // the 2 note reads (match page) record no party
  assert(u.parties[0].first && u.parties[0].first <= u.parties[0].last);
  assert(u.recent.some(e => (e.parties || []).some(p => p.name === 'ASHOK TRADERS')), 'recent requests show who it was billed to');
  console.log('✓ parties: name + GSTIN of who invoices are billed to, 7 invoices (notes not counted)');
  console.log('✓ usage counted: 17 requests (other-site 403 not counted), 9 OK, tokens, cost, 1 visitor; no contents, IPs hashed');

  // 5b) What was read from each invoice: supplier in the list, line items by id, token-protected, not in the Vercel log
  const auth = { headers: { authorization: 'Bearer seecret' } };
  const withId = u.recent.filter(e => e.id);
  assert.strictEqual(withId.length, 7, 'the 7 converted invoices; not the notes or the failures');
  assert(withId.every(e => e.sellers[0] === 'CIPLA LTD' && e.doc_type === 'invoice'));
  const d = await (await fetch(base + '/api/usage?id=' + withId[0].id, auth)).json();
  assert.deepStrictEqual(d.invoices, INVOICE.invoices);
  assert.strictEqual((await fetch(base + '/api/usage?id=' + withId[0].id)).status, 401);
  assert.strictEqual((await fetch(base + '/api/usage?id=x', auth)).status, 400);
  db.delete('aiocd:inv:' + withId[0].id);   // expired
  assert.strictEqual((await (await fetch(base + '/api/usage?id=' + withId[0].id, auth)).json()).invoices, null);
  const vercelLog = logged.filter(l => l.startsWith('aiocd-usage '));
  assert.strictEqual(vercelLog.length, 17);
  assert(!vercelLog.some(l => /AZEE|CIPLA/.test(l)), 'no supplier or line items in the Vercel log');
  console.log('✓ invoice details: supplier listed, products by id, 401 without the token, kept 90 days, not in the Vercel log');

  // 6) Per-IP daily limit
  process.env.AIOCD_LIMIT_PER_IP_DAY = '10';   // 10 requests so far passed the upload checks
  r = await post('kind=pdf&ext=pdf', pdf);
  assert.strictEqual(r.status, 429); assert(/Daily limit/.test(r.json.error));
  console.log('✓ per-IP daily limit → 429');

  [gemini, upstash, app].forEach(s => s.close());
  console.log('\nAll API tests passed.');
})().catch(e => { console.error(e); process.exit(1); });
