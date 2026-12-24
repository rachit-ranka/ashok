/* ============================================================
   GEMINI EXTRACTION — PDF in, structured invoice JSON out.
   Works on any supplier layout (and scanned PDFs) because Gemini reads
   the page itself; no per-supplier adapters needed.
   ============================================================ */
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/';

const ITEM_SCHEMA = {
  type: 'OBJECT',
  properties: {
    name:          { type: 'STRING', description: 'Product name exactly as printed, incl. strength/form' },
    pack:          { type: 'STRING', description: 'Pack size as printed, e.g. 10S, 1X15, 100ML. Empty if absent' },
    hsn:           { type: 'STRING', description: 'HSN code as printed. Empty if absent' },
    batch:         { type: 'STRING', description: 'Batch number exactly as printed. Empty if absent' },
    expiry:        { type: 'STRING', description: 'Expiry as MM/YYYY. Empty if absent' },
    mrp:           { type: 'NUMBER', nullable: true, description: 'MRP per unit' },
    ptr:           { type: 'NUMBER', nullable: true, description: 'Price to retailer per unit' },
    pts:           { type: 'NUMBER', nullable: true, description: 'Rate per unit charged to the buyer, before discount and GST' },
    qty:           { type: 'NUMBER', nullable: true, description: 'Billed (charged) quantity, excluding free' },
    free:          { type: 'NUMBER', nullable: true, description: 'Free / scheme / bonus quantity' },
    discount_pct:  { type: 'NUMBER', nullable: true, description: 'Line trade/cash discount % before GST' },
    discount_value:{ type: 'NUMBER', nullable: true, description: 'Line discount / scheme amount in rupees, if printed' },
    gst_rate:      { type: 'NUMBER', nullable: true, description: 'Total GST % (CGST+SGST, or IGST)' },
    taxable_value: { type: 'NUMBER', nullable: true, description: 'Line taxable amount as printed (after discount, before GST)' },
  },
  required: ['name', 'pack', 'hsn', 'batch', 'expiry', 'mrp', 'ptr', 'pts', 'qty', 'free',
             'discount_pct', 'discount_value', 'gst_rate', 'taxable_value'],
};

const INVOICE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    invoice_no:    { type: 'STRING' },
    invoice_date:  { type: 'STRING', description: 'YYYY-MM-DD' },
    seller_name:   { type: 'STRING' },
    seller_gstin:  { type: 'STRING' },
    seller_city:   { type: 'STRING' },
    buyer_name:    { type: 'STRING', description: 'Name of the party the invoice is billed to' },
    buyer_gstin:   { type: 'STRING' },
    is_interstate: { type: 'BOOLEAN', description: 'true if IGST is charged' },
    taxable_total: { type: 'NUMBER', nullable: true, description: 'Total taxable value printed on the invoice' },
    grand_total:   { type: 'NUMBER', nullable: true, description: 'Final invoice amount payable printed on the invoice' },
    items:         { type: 'ARRAY', items: ITEM_SCHEMA },
  },
  required: ['invoice_no', 'invoice_date', 'seller_name', 'seller_gstin', 'seller_city', 'buyer_name', 'buyer_gstin',
             'is_interstate', 'taxable_total', 'grand_total', 'items'],
};

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    document_type: { type: 'STRING', enum: ['invoice', 'credit_note', 'other'] },
    invoices:      { type: 'ARRAY', items: INVOICE_SCHEMA },
  },
  required: ['document_type', 'invoices'],
};

function extractionPrompt_(buyerGstin) {
  return [
    'You are reading an Indian pharmaceutical GST purchase invoice (PDF) that a supplier sent to the buyer whose GSTIN is ' + buyerGstin + '.',
    'Extract every invoice in the file and every product line item. Rules:',
    '- Read every page. Items can continue across pages. Skip repeated column headers, subtotal, total, "carried forward", tax-summary and HSN-summary rows.',
    '- qty = billed/charged quantity only. free = free/scheme/bonus quantity (0 if none). "10+2" means qty 10, free 2.',
    '- pts = rate per unit actually charged to the buyer before discount and GST (column may be called Rate, PTS, Net Rate, Pur. Rate). ptr = price to retailer. mrp = maximum retail price. All per unit, in the same unit as qty.',
    '- discount_pct = line trade/cash/scheme discount % applied before GST (0 if none). discount_value = that discount in rupees if printed (null if not). If only the rupee amount is printed, give discount_value and set discount_pct null.',
    '- gst_rate = total GST % for the line (CGST% + SGST%, or IGST%).',
    '- taxable_value = the taxable amount printed for that line.',
    '- Copy product names, batch numbers and HSN codes exactly as printed. Do not correct spelling.',
    '- Keep any pack size that is printed inside the product name (e.g. "AUGMENTIN 625 DUO TAB 10X6") in name. Report qty and rates exactly in the unit billed (boxes stay boxes); never convert units yourself.',
    '- expiry as MM/YYYY. invoice_date as YYYY-MM-DD (Indian invoices print dates as DD/MM/YYYY).',
    '- Numbers only, no currency symbols or thousand separators.',
    '- Never guess. If a value is not printed, use null for numbers and "" for text.',
    '- The seller is the party issuing the invoice, never the buyer ' + buyerGstin + '.',
    '- If the file is a credit note, set document_type "credit_note"; if it is not an invoice at all (statement, price list, order), set "other" and return an empty invoices array.',
  ].join('\n');
}

/** Adds SETTINGS.geminiServiceTier (e.g. 'priority') to a generateContent body, at the root. */
function withServiceTier_(body) {
  const tier = typeof SETTINGS !== 'undefined' && SETTINGS.geminiServiceTier;
  if (tier) body.service_tier = tier;
  return body;
}

/** Send one PDF to Gemini; returns {document_type, invoices:[...]} */
function extractInvoicesFromPdf_(pdfBlob, buyerGstin) {
  const bytes = pdfBlob.getBytes();
  if (bytes.length > 18 * 1024 * 1024) throw new Error('PDF larger than 18 MB; too big to send inline.');
  let model = resolveModel_();
  const body = {
    contents: [{
      role: 'user',
      parts: [
        { inlineData: { mimeType: 'application/pdf', data: Utilities.base64Encode(bytes) } },
        { text: extractionPrompt_(buyerGstin) },
      ],
    }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
    },
  };
  let json;
  try {
    json = geminiFetch_('models/' + model + ':generateContent', 'post', withServiceTier_(body));
  } catch (e) {
    // The chosen model was retired (HTTP 404): fall back to the newest Flash-Lite so conversions keep going.
    if (!/^Gemini HTTP 404/.test(e.message)) throw e;
    const fallback = newestModel_(/^gemini-\d+(\.\d+)?-flash-lite$/, model);
    if (!fallback) throw e;
    console.warn('Model ' + model + ' is no longer available; using ' + fallback + '. Update geminiModel in Config.gs.');
    model = fallback;
    json = geminiFetch_('models/' + model + ':generateContent', 'post', withServiceTier_(body));
  }
  const cand = (json.candidates || [])[0];
  if (!cand) {
    const why = json.promptFeedback && json.promptFeedback.blockReason;
    throw new Error('Gemini returned no answer' + (why ? ' (blocked: ' + why + ')' : ''));
  }
  const text = ((cand.content && cand.content.parts) || []).map(p => p.text || '').join('');
  if (cand.finishReason && cand.finishReason !== 'STOP') {
    throw new Error('Gemini stopped early: ' + cand.finishReason + ' (try a larger model via GEMINI_MODEL)');
  }
  let out;
  try { out = JSON.parse(text); } catch (e) { throw new Error('Gemini returned invalid JSON: ' + text.slice(0, 200)); }
  out.model = model;
  return out;
}

/** SETTINGS.geminiModel if set, else the GEMINI_MODEL property, else the newest "gemini-X.Y-flash" (cached 6h). */
function resolveModel_() {
  const fixed = (typeof SETTINGS !== 'undefined' && SETTINGS.geminiModel) ||
                PropertiesService.getScriptProperties().getProperty('GEMINI_MODEL');
  if (fixed) return String(fixed).trim().replace(/^models\//, '');
  const cache = CacheService.getScriptCache();
  const hit = cache.get('auto_gemini_model');
  if (hit) return hit;
  const models = listGeminiModels_();
  const flash = models
    .map(m => ({ id: m.name.replace(/^models\//, ''), m }))
    .filter(x => /^gemini-\d+(\.\d+)?-flash$/.test(x.id) &&
                 (x.m.supportedGenerationMethods || []).indexOf('generateContent') >= 0)
    .sort((a, b) => versionOf_(b.id) - versionOf_(a.id));
  if (!flash.length) throw new Error('No gemini-X.Y-flash model available for this key. Set GEMINI_MODEL in Script properties (run listGeminiModels to see options).');
  cache.put('auto_gemini_model', flash[0].id, 6 * 3600);
  return flash[0].id;
}
/** Newest model whose id matches re (and isn't `except`) that supports generateContent, or ''. */
function newestModel_(re, except) {
  const ids = listGeminiModels_()
    .filter(m => (m.supportedGenerationMethods || []).indexOf('generateContent') >= 0)
    .map(m => m.name.replace(/^models\//, ''))
    .filter(id => re.test(id) && id !== except)
    .sort((a, b) => versionOf_(b) - versionOf_(a));
  return ids[0] || '';
}
function versionOf_(id) { const m = id.match(/^gemini-(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : 0; }

function listGeminiModels_() {
  let all = [], token = '';
  do {
    const r = geminiFetch_('models?pageSize=1000' + (token ? '&pageToken=' + encodeURIComponent(token) : ''), 'get');
    all = all.concat(r.models || []);
    token = r.nextPageToken || '';
  } while (token);
  return all;
}

/** Thrown when Gemini's per-minute/day quota is hit: the run stops and the PDF is retried
 *  next run without counting as a failed attempt. */
function GeminiRateLimit_(msg) { this.name = 'GeminiRateLimit'; this.message = msg; this.stack = msg; }
GeminiRateLimit_.prototype = Object.create(Error.prototype);

let lastGenerateAt_ = 0; // spacing between generateContent calls within one run

function geminiFetch_(path, method, body) {
  const key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('GEMINI_API_KEY is not set (Project Settings → Script properties).');
  const opts = { method: method, headers: { 'x-goog-api-key': key }, muteHttpExceptions: true };
  if (body) { opts.contentType = 'application/json'; opts.payload = JSON.stringify(body); }
  const isGenerate = path.indexOf(':generateContent') >= 0;
  const gapMs = ((typeof SETTINGS !== 'undefined' && SETTINGS.geminiCallGapSeconds) || 0) * 1000;
  const waits = [5000, 20000]; // retry server overload (5xx) twice
  for (let attempt = 0; ; attempt++) {
    if (isGenerate && lastGenerateAt_) {
      const wait = lastGenerateAt_ + gapMs - Date.now();
      if (wait > 0) Utilities.sleep(wait);
    }
    const res = UrlFetchApp.fetch(GEMINI_BASE + path, opts);
    if (isGenerate) lastGenerateAt_ = Date.now();
    const code = res.getResponseCode();
    if (code === 200) return JSON.parse(res.getContentText());
    if (code === 429) throw new GeminiRateLimit_('Gemini quota hit (HTTP 429) on ' + path.split(':')[0] + ': ' + describe429_(res.getContentText()));
    if (code >= 500 && attempt < waits.length) { Utilities.sleep(waits[attempt]); continue; }
    throw new Error('Gemini HTTP ' + code + ': ' + res.getContentText().slice(0, 300));
  }
}

/** Turn Gemini's 429 body into one readable line: which quota, its limit, and the retry delay. */
function describe429_(text) {
  let j; try { j = JSON.parse(text); } catch (e) { return text.slice(0, 500); }
  const err = j.error || {};
  const parts = [];
  (err.details || []).forEach(d => {
    (d.violations || []).forEach(v => {
      const dims = v.quotaDimensions ? Object.keys(v.quotaDimensions).map(k => k + '=' + v.quotaDimensions[k]).join(', ') : '';
      parts.push((v.quotaId || v.quotaMetric || 'quota') + (v.quotaValue !== undefined ? ' limit=' + v.quotaValue : '') + (dims ? ' [' + dims + ']' : ''));
    });
    if (d.retryDelay) parts.push('retry after ' + d.retryDelay);
  });
  let out = parts.length ? parts.join('; ') : String(err.message || text).slice(0, 500);
  if (/limit=0\b/.test(out)) out += ' → this model has NO quota on your key (not a speed problem). Run diagnoseGemini() and set GEMINI_MODEL to a model that works, or enable billing.';
  else if (/PerDay/i.test(out)) out += ' → daily allowance used up; it resumes automatically after the daily reset.';
  return out;
}
