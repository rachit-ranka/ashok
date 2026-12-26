/* ============================================================
   POST /api/extract — the web converter's Gemini step (rxtract/convert.html).
   Body: the file as application/octet-stream (≤ 4 MB, Vercel's request limit is 4.5 MB).
   Query: kind = pdf | text | image   (text = a CSV / Excel file the browser already turned into text, UTF-8;
                                       image = photos / screenshots of the invoice: JPEG, PNG, WEBP or HEIC.
                                       Web only: the Gmail automation reads PDFs and spreadsheets.)
          sizes = for kind=image, the byte length of each page image, comma-separated, in page order: the body is
                  those images one after another (a multi-page invoice photographed page by page, ≤ 10 pages).
                  Without sizes the body is one image.
          buyer = buyer GSTIN (optional; invoices without it are read for any buyer)   ext = original extension, for the usage stats only
          doc = note, side = debit | credit   → read debit / credit notes instead (rxtract/match.html)
   Answers {document_type, invoices[], model} — the same JSON the Gmail automation gets — and the
   browser turns it into AIOCD rows with the automation's convertInvoice_ (copied into convert.html).
   With doc=note it answers {notes[], model}; the match page compares our debit note with the
   supplier's credit note.
   Needs GEMINI_API_KEY in the Vercel project's environment variables. Usage: see _usage.js.
   ============================================================ */
const { extractInvoices, extractNotes } = require('./_gemini');
const usage = require('./_usage');

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PAGES = 10;
const DEFAULT_BUYER = '23AAZFA9766E1ZW';   // notes only: the match page compares against our own debit notes

/** Who the invoices are billed to: [{gstin, name, invoices}], one per party, for the usage list of parties. */
function partiesOf(invoices) {
  const by = new Map();
  invoices.forEach(inv => {
    if (!inv) return;
    const g = String(inv.buyer_gstin || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
    const gstin = /^[0-9]{2}[0-9A-Z]{13}$/.test(g) ? g : '';
    const name = String(inv.buyer_name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!gstin && !name) return;
    const key = gstin || 'name:' + name.toUpperCase();
    const p = by.get(key) || { key, gstin, name, invoices: 0 };
    if (!p.name && name) p.name = name;
    p.invoices++;
    by.set(key, p);
  });
  return [...by.values()];
}

/** The supplier names on the invoices, each once, for the usage list. */
function sellersOf(invoices) {
  return [...new Set(invoices.map(inv => String((inv && inv.seller_name) || '').replace(/\s+/g, ' ').trim().slice(0, 80)).filter(Boolean))];
}

/** Split a kind=image body into its page images (see `sizes` above). → [{bytes, mime}] or an error message. */
function splitPages(body, sizesParam) {
  const sizes = sizesParam == null || sizesParam === '' ? [body.length] : String(sizesParam).split(',').map(Number);
  if (sizes.length > MAX_PAGES) return 'At most ' + MAX_PAGES + ' pages per invoice.';
  if (!sizes.every(n => Number.isInteger(n) && n > 0) || sizes.reduce((a, n) => a + n, 0) !== body.length) {
    return 'The page images did not arrive complete. Please try again.';
  }
  const pages = []; let at = 0;
  for (let i = 0; i < sizes.length; i++) {
    const bytes = body.slice(at, at += sizes[i]), mime = imageMime(bytes);
    if (!mime) return (sizes.length > 1 ? 'Page ' + (i + 1) + ' is' : 'This file is') + ' not a JPEG, PNG, WEBP or HEIC image.';
    pages.push({ bytes, mime });
  }
  return pages;
}

/** The image type from the file's first bytes (not from what the browser claims), or ''. Gemini reads all of these. */
function imageMime(b) {
  if (b.length < 12) return '';
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
  if (b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'image/png';
  if (b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (b.slice(4, 8).toString('latin1') === 'ftyp') {   // iPhone photos
    const brand = b.slice(8, 12).toString('latin1');
    if (/^(heic|heix|hevc|hevx|heim|heis)$/.test(brand)) return 'image/heic';
    if (/^(mif1|msf1|heif)$/.test(brand)) return 'image/heif';
  }
  return '';
}

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(obj));
}

/** The raw body as a Buffer, whether or not the platform already read it. */
async function readBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  if (req.body && typeof req.body === 'object' && !req.readable) return Buffer.from(JSON.stringify(req.body));
  const chunks = []; let size = 0;
  for await (const c of req) {          // keep reading past the limit (without storing) so the reply isn't cut off
    size += c.length;
    if (size <= MAX_BYTES) chunks.push(c);
  }
  if (size > MAX_BYTES) throw Object.assign(new Error('too large'), { tooLarge: true });
  return Buffer.concat(chunks);
}

/** Only this site's own pages (and local testing) may call the endpoint from a browser. */
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = new URL(origin).host;
    return host === req.headers.host || /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ||
      /(^|\.)astrhealthcare\.in$/.test(host) || /\.vercel\.app$/.test(host);
  } catch (e) { return false; }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('allow', 'POST'); return send(res, 405, { error: 'Use POST.' }); }
  if (!originAllowed(req)) return send(res, 403, { error: 'Not allowed from this site.' });

  const q = new URL(req.url, 'http://x').searchParams;
  const kind = ['text', 'image'].includes(q.get('kind')) ? q.get('kind') : 'pdf';
  const buyerIn = String(q.get('buyer') || '').trim().toUpperCase();
  const isNote = q.get('doc') === 'note';
  const buyer = /^[0-9A-Z]{15}$/.test(buyerIn) ? buyerIn : isNote ? DEFAULT_BUYER : '';
  const side = q.get('side') === 'debit' ? 'debit' : 'credit';
  const ext = String(q.get('ext') || kind).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
  const ip = usage.ipHash(usage.clientIp(req));
  const started = Date.now();
  const entry = {
    at: new Date().toISOString(), ip, country: String(req.headers['x-vercel-ip-country'] || ''),
    doc: isNote ? side + '_note' : 'invoice', kind: ext, bytes: 0, status: 'error', invoices: 0, items: 0, model: '', tokens: { input: 0, output: 0 }, ms: 0, error: '',
  };
  let read = null;   // the invoices read, for the usage page
  const finish = async (status, obj) => {
    entry.ms = Date.now() - started;
    await usage.record(entry, read);
    return send(res, status, obj);
  };

  let body;
  try { body = await readBody(req); } catch (e) {
    entry.error = e.tooLarge ? 'too large' : 'read failed';
    return finish(e.tooLarge ? 413 : 400, { error: e.tooLarge ? 'File is larger than 4 MB.' : 'Could not read the upload.' });
  }
  entry.bytes = body.length;
  if (!body.length) { entry.error = 'empty'; return finish(400, { error: 'The file is empty.' }); }
  if (body.length > MAX_BYTES) { entry.error = 'too large'; return finish(413, { error: 'File is larger than 4 MB.' }); }
  if (kind === 'pdf' && body.slice(0, 5).toString('latin1') !== '%PDF-') {
    entry.error = 'not a pdf'; return finish(400, { error: 'This file is not a PDF.' });
  }
  const pages = kind === 'image' ? splitPages(body, q.get('sizes')) : null;
  if (typeof pages === 'string') { entry.error = 'bad image upload'; return finish(400, { error: pages }); }

  const limited = await usage.checkLimits(ip);
  if (limited) { entry.status = 'limited'; entry.error = limited; return finish(429, { error: limited }); }

  try {
    const input = kind === 'text' ? { kind, text: body.toString('utf8') } : kind === 'image' ? { kind, pages } : { kind, bytes: body };
    if (isNote) {
      const r = await extractNotes(input, buyer, side);
      const notes = Array.isArray(r.out.notes) ? r.out.notes : [];
      Object.assign(entry, {
        status: 'ok', model: r.model, tokens: r.usage, invoices: notes.length,
        items: notes.reduce((n, nt) => n + ((nt && nt.items) || []).length, 0),
      });
      return finish(200, { notes, model: r.model });
    }
    const r = await extractInvoices(input, buyer);
    const invoices = Array.isArray(r.out.invoices) ? r.out.invoices : [];
    Object.assign(entry, {
      status: 'ok', model: r.model, tokens: r.usage, invoices: invoices.length,
      items: invoices.reduce((n, inv) => n + ((inv && inv.items) || []).length, 0),
      parties: partiesOf(invoices), sellers: sellersOf(invoices), doc_type: String(r.out.document_type || ''),
    });
    read = invoices;
    return finish(200, { document_type: r.out.document_type || 'invoice', invoices, model: r.model });
  } catch (e) {
    entry.error = String(e.message || e).slice(0, 300);
    if (e.usage) entry.tokens = e.usage;
    if (e.model) entry.model = e.model;
    console.error('extract failed: ' + entry.error);
    if (e.status === 429) return finish(503, { error: 'The reader is busy right now (Gemini quota). Please try again in a minute.' });
    if (/GEMINI_API_KEY/.test(entry.error)) return finish(500, { error: 'The converter is not configured yet (no Gemini API key on the server).' });
    return finish(502, { error: 'Could not read this file: ' + entry.error.replace(/^Gemini HTTP \d+: /, '').slice(0, 160) });
  }
};
