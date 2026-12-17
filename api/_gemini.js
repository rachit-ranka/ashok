/* ============================================================
   GEMINI EXTRACTION for the web converter: the same request the Gmail automation sends
   (aiocd/gmail-automation/Gemini.gs). The response schema and the PDF prompt must stay identical
   to Gemini.gs; aiocd/gmail-automation/test/parity.test.js checks that.
   CSV / Excel files arrive here already turned into text by the browser and are sent as text.
   (Files starting with "_" in api/ are helpers, not endpoints.)
   ============================================================ */
const GEMINI_BASE = process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/';
const DEFAULT_MODEL = 'gemini-3.1-flash-lite';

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
    buyer_gstin:   { type: 'STRING' },
    is_interstate: { type: 'BOOLEAN', description: 'true if IGST is charged' },
    taxable_total: { type: 'NUMBER', nullable: true, description: 'Total taxable value printed on the invoice' },
    grand_total:   { type: 'NUMBER', nullable: true, description: 'Final invoice amount payable printed on the invoice' },
    items:         { type: 'ARRAY', items: ITEM_SCHEMA },
  },
  required: ['invoice_no', 'invoice_date', 'seller_name', 'seller_gstin', 'seller_city', 'buyer_gstin',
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

/** Same rules as extractionPrompt_ in Gemini.gs. kind 'text' = a CSV/Excel export, given as text. */
function extractionPrompt(buyerGstin, kind) {
  const lines = [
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
  ];
  if (kind === 'text') {
    lines.splice(1, 0,
      'The invoice was exported as a spreadsheet / CSV and is given below as text, not as a PDF. Each sheet starts with a "### Sheet:" line. ' +
      'One row is usually one line item; free/scheme stock may be a separate row with rate 0. ' +
      'Dates may be Excel serial numbers (days since 1899-12-30) or DD.MM.YYYY.');
  }
  return lines.join('\n');
}

class GeminiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function geminiFetch(path, method, body, key) {
  const opts = { method: method.toUpperCase(), headers: { 'x-goog-api-key': key } };
  if (body) { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const waits = [2000, 5000]; // retry server overload (5xx) twice
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(GEMINI_BASE + path, opts);
    const text = await res.text();
    if (res.status === 200) return JSON.parse(text);
    if (res.status >= 500 && attempt < waits.length) { await new Promise(r => setTimeout(r, waits[attempt])); continue; }
    throw new GeminiError('Gemini HTTP ' + res.status + ': ' + text.slice(0, 300), res.status);
  }
}

function versionOf(id) { const m = id.match(/^gemini-(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : 0; }

/** Newest generateContent model whose id matches re (and isn't `except`), or ''. */
async function newestModel(re, except, key) {
  const r = await geminiFetch('models?pageSize=1000', 'get', null, key);
  return (r.models || [])
    .filter(m => (m.supportedGenerationMethods || []).indexOf('generateContent') >= 0)
    .map(m => m.name.replace(/^models\//, ''))
    .filter(id => re.test(id) && id !== except)
    .sort((a, b) => versionOf(b) - versionOf(a))[0] || '';
}

/**
 * Send one file to Gemini.
 * @param input  {kind:'pdf', bytes:Buffer} or {kind:'text', text:string}
 * @returns {out:{document_type, invoices}, model, usage:{input, output}}
 */
async function extractInvoices(input, buyerGstin) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new GeminiError('GEMINI_API_KEY is not set on the server.', 500);
  let model = String(process.env.GEMINI_MODEL || DEFAULT_MODEL).trim().replace(/^models\//, '');
  const filePart = input.kind === 'pdf'
    ? { inlineData: { mimeType: 'application/pdf', data: input.bytes.toString('base64') } }
    : { text: input.text };
  const body = {
    contents: [{ role: 'user', parts: [filePart, { text: extractionPrompt(buyerGstin, input.kind) }] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: RESPONSE_SCHEMA },
  };
  if (process.env.GEMINI_SERVICE_TIER) body.service_tier = process.env.GEMINI_SERVICE_TIER;
  let json;
  try {
    json = await geminiFetch('models/' + model + ':generateContent', 'post', body, key);
  } catch (e) {
    // The chosen model was retired (HTTP 404): fall back to the newest Flash-Lite, like Gemini.gs.
    if (e.status !== 404) throw e;
    const fallback = await newestModel(/^gemini-\d+(\.\d+)?-flash-lite$/, model, key);
    if (!fallback) throw e;
    console.warn('Model ' + model + ' is no longer available; using ' + fallback + '. Set GEMINI_MODEL.');
    model = fallback;
    json = await geminiFetch('models/' + model + ':generateContent', 'post', body, key);
  }
  const um = json.usageMetadata || {};
  const usage = { input: um.promptTokenCount || 0, output: (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0) };
  const cand = (json.candidates || [])[0];
  if (!cand) {
    const why = json.promptFeedback && json.promptFeedback.blockReason;
    throw Object.assign(new GeminiError('Gemini returned no answer' + (why ? ' (blocked: ' + why + ')' : ''), 502), { usage, model });
  }
  const text = ((cand.content && cand.content.parts) || []).map(p => p.text || '').join('');
  if (cand.finishReason && cand.finishReason !== 'STOP') {
    throw Object.assign(new GeminiError('Gemini stopped early: ' + cand.finishReason, 502), { usage, model });
  }
  let out;
  try { out = JSON.parse(text); } catch (e) {
    throw Object.assign(new GeminiError('Gemini returned invalid JSON: ' + text.slice(0, 200), 502), { usage, model });
  }
  return { out, model, usage };
}

module.exports = { RESPONSE_SCHEMA, extractionPrompt, extractInvoices, GeminiError, DEFAULT_MODEL };
