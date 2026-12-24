/* ============================================================
   CONVERT + VALIDATE — Gemini invoice JSON  →  AIOCD CSV text + review flags.
   Pure functions (no Google services) so they can be tested locally.
   ============================================================ */
const VALID_GST = [0, 0.25, 3, 5, 12, 18, 28, 40];

function numOrBlank_(v) { return (v === null || v === undefined || v === '' || isNaN(Number(v))) ? '' : String(Number(v)); }
function isNum_(v) { return v !== null && v !== undefined && v !== '' && !isNaN(Number(v)); }

/** Normalise a date string to YYYY-MM-DD (the H-row builder expects ISO). */
function isoDate_(s) {
  s = String(s || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  let m = s.match(/^(\d{1,2})[-.\/](\d{1,2})[-.\/](\d{2,4})$/);
  if (m) { let y = m[3]; if (y.length === 2) y = '20' + y; return y + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0'); }
  m = s.match(/^(\d{1,2})[-.\/ ]([A-Za-z]{3})[A-Za-z]*[-.\/ ](\d{2,4})$/);
  if (m) { const mm = MONTHS[m[2].toLowerCase()]; let y = m[3]; if (y.length === 2) y = '20' + y; if (mm) return y + '-' + mm + '-' + m[1].padStart(2, '0'); }
  return '';
}

function gstTypeFor_(inv, profile, buyerGstin) {
  const forced = String(profile.gstType || 'auto').toUpperCase();
  if (forced === 'LOCAL' || forced === 'CENTRAL') return forced;
  if (inv.is_interstate === true) return 'CENTRAL';
  const seller = String(inv.seller_gstin || '').toUpperCase();
  if (seller.length >= 2 && buyerGstin && seller.slice(0, 2) !== buyerGstin.slice(0, 2)) return 'CENTRAL';
  return 'LOCAL';
}

/** Gemini item → the grid-row shape buildT() expects. */
function toGridItem_(it) {
  return {
    name: String(it.name || '').replace(/\s+/g, ' ').trim(),
    pack: String(it.pack || '').trim(),
    hsn: String(it.hsn || '').replace(/\s+/g, ''),
    batch: String(it.batch || '').trim(),
    expiry: String(it.expiry || '').trim(),
    mrp: numOrBlank_(it.mrp),
    ptr: numOrBlank_(it.ptr),
    pts: numOrBlank_(it.pts),
    qty: numOrBlank_(it.qty),
    free: numOrBlank_(it.free),
    disc: numOrBlank_(it.discount_pct),
    gst: numOrBlank_(it.gst_rate),
  };
}

/**
 * Strips per box from the pack written in a product name, e.g. "AUGMENTIN 625 DUO TAB 10X6" → 10.
 * The number before the LAST "X" ("20X7" → 20, "1X10G" → 1), as the old web GSK importer did.
 * Some suppliers (e.g. Modi Mundipharma) write the pack with a star instead: "10*10", "10 * 10", "2*6" → 10, 10, 2.
 * A star (or ×) counts only between two numbers, so a footnote star like "DOLO 650*" is not a pack.
 * Returns {factor, found}; found=false when the text has no pack like "10X6", "10*10" or "X20G" at all.
 */
function stripsPerBox_(s) {
  s = String(s || '');
  const ms = [...s.matchAll(/(\d+)\s*(?:[Xx]|[*×](?=\s*\d))/g)];
  if (ms.length) { const f = parseInt(ms[ms.length - 1][1], 10); return { factor: f > 0 ? f : 1, found: true }; }
  return { factor: 1, found: /[Xx]\s*\d/.test(s) }; // "X20G" / "X1": a single unit, nothing to convert
}

/** Box-priced row → strip-priced row: qty and free × factor, MRP/PTR/PTS ÷ factor (4-decimal precision, like the web converter). */
function toStrips_(g, factor) {
  if (!(factor > 1)) return g;
  const mul = v => v === '' ? '' : String(round2(Number(v) * factor));
  const div = v => v === '' ? '' : rateFmt(Number(v) / factor);
  return Object.assign({}, g, {
    pack: factor + ' strips/box',
    qty: mul(g.qty), free: mul(g.free),
    mrp: div(g.mrp), ptr: div(g.ptr), pts: div(g.pts),
  });
}

/**
 * Scheme discount → free goods, exactly like the web converter's GSK import:
 * free += round(qty × disc% / 100), billed qty −= that, discount becomes 0.
 */
function schemeToFree_(g) {
  const d = round2(Number(g.disc) || 0);
  if (!(d > 0)) return g;
  const qty = Number(g.qty) || 0;
  const f = Math.round(qty * d / 100);
  return Object.assign({}, g, { qty: String(qty - f), free: String((Number(g.free) || 0) + f), disc: '0' });
}

/** Zero-price free rows (rate 0, value 0) join the paid row with the same batch + HSN as free qty, like the web converter. */
function mergeFreeRows_(rows) {
  const out = [];
  rows.forEach(it => {
    const isFree = (Number(it.qty) || 0) > 0 && !(Number(it.pts) > 0) && !(Number(it.taxable_value) > 0);
    const prev = isFree && [...out].reverse().find(p => p.batch === it.batch && String(p.hsn || '') === String(it.hsn || ''));
    if (prev) prev.free = (Number(prev.free) || 0) + (Number(it.qty) || 0) + (Number(it.free) || 0);
    else out.push(Object.assign({}, it));
  });
  return out;
}

/** If only a discount VALUE (₹) is printed, derive the % from it (value ÷ (qty × rate)), as the web converter does. */
function withDiscountPct_(it) {
  if (isNum_(it.discount_pct) && Number(it.discount_pct) !== 0) return it;
  const v = Math.abs(Number(it.discount_value) || 0), base = (Number(it.qty) || 0) * (Number(it.pts) || 0);
  if (!(v > 0 && base > 0)) return it;
  return Object.assign({}, it, { discount_pct: round2(v / base * 100) });
}

/**
 * Build the AIOCD file for one extracted invoice.
 * @param inv        one element of Gemini's invoices[]
 * @param profile    COMPANIES[label] (may be {})
 * @param labelName  Gmail label the email came from
 * @param buyerGstin SETTINGS.buyerGstin
 * @param entryIso   today's date, YYYY-MM-DD
 * @returns {text, totals, H, items, checks[]}
 */
function convertInvoice_(inv, profile, labelName, buyerGstin, entryIso) {
  profile = profile || {};
  let raw = (inv.items || []).filter(it => it && (it.name || it.batch || isNum_(it.qty))).map(withDiscountPct_);
  if (profile.schemeAsFree) raw = mergeFreeRows_(raw);
  // packToStrips (e.g. GSK): the invoice is per box, the purchase entry is per strip.
  const packs = profile.packToStrips ? raw.map(it => {
    const fromName = stripsPerBox_(it.name);
    return fromName.found ? fromName : stripsPerBox_(it.pack);
  }) : null;
  const asBilled = raw.map((it, i) => packs ? toStrips_(toGridItem_(it), packs[i].factor) : toGridItem_(it));
  // schemeAsFree (e.g. GSK): a scheme discount is entered as free strips instead of a discount %.
  const items = profile.schemeAsFree ? asBilled.map(schemeToFree_) : asBilled;
  const H = {
    invNo: String(inv.invoice_no || '').trim(),
    invDate: isoDate_(inv.invoice_date),
    entryDate: entryIso,
    gstType: gstTypeFor_(inv, profile, buyerGstin),
    company: profile.company || labelName,
    supCode: profile.supCode || '',
    place: (profile.place || inv.seller_city || '').toUpperCase(),
    party: profile.party || '',
    rounding: profile.rounding === 'whole' ? 'whole' : 'none',
  };
  const out = buildAiocd(items, H);
  // Check the extraction against the invoice's printed totals using the as-billed rows: turning a
  // scheme into whole free strips can shift the total slightly, by design, and that is not an error.
  const billedTotals = items === asBilled ? out.totals : buildAiocd(asBilled, H).totals;
  const checks = validate_(inv, raw, asBilled, H, billedTotals, buyerGstin);
  if (packs) packs.forEach((p, i) => {
    if (!p.found) checks.push('Row ' + (i + 1) + ' (' + (items[i].name || '?').slice(0, 30) + '): no box size like 10X6 or 10*10 in the name, left per box');
  });
  return { text: out.text, totals: out.totals, H: H, items: items, checks: checks };
}

/** Cross-check Gemini's numbers against each other and the printed totals. Any message = needs a human look. */
function validate_(inv, raw, items, H, totals, buyerGstin) {
  const c = [];
  const rowTol = (typeof SETTINGS !== 'undefined' && SETTINGS.rowTolerance) || 1;
  const totTol = (typeof SETTINGS !== 'undefined' && SETTINGS.totalTolerance) || 2;
  if (!items.length) c.push('No line items found');
  if (!H.invNo) c.push('Invoice number missing');
  if (!H.invDate) c.push('Invoice date missing/unreadable ("' + (inv.invoice_date || '') + '")');
  if (buyerGstin && inv.buyer_gstin && String(inv.buyer_gstin).toUpperCase() !== buyerGstin.toUpperCase()) {
    c.push('Buyer GSTIN on invoice is ' + inv.buyer_gstin + ', not ' + buyerGstin);
  }
  raw.forEach((it, i) => {
    const tag = 'Row ' + (i + 1) + ' (' + (items[i].name || '?').slice(0, 30) + ')';
    if (!isNum_(it.qty) && !isNum_(it.free)) c.push(tag + ': no quantity');
    if (isNum_(it.qty) && Number(it.qty) > 0 && !(Number(it.pts) > 0)) c.push(tag + ': no rate (PTS)');
    if (!items[i].batch) c.push(tag + ': no batch');
    if (!items[i].expiry) c.push(tag + ': no expiry');
    if (!isNum_(it.gst_rate)) c.push(tag + ': GST % missing (written as 0)');
    else if (VALID_GST.indexOf(Number(it.gst_rate)) < 0) c.push(tag + ': unusual GST ' + it.gst_rate + '%');
    if (isNum_(it.taxable_value) && isNum_(it.qty) && isNum_(it.pts)) {
      const calc = round2(Number(it.qty) * Number(it.pts) * (1 - (Number(it.discount_pct) || 0) / 100));
      const diff = Math.abs(calc - Number(it.taxable_value));
      if (diff > Math.max(rowTol, Number(it.taxable_value) * 0.01)) {
        c.push(tag + ': qty×rate−disc = ' + calc.toFixed(2) + ' but invoice shows ' + Number(it.taxable_value).toFixed(2));
      }
    }
  });
  if (isNum_(inv.taxable_total) && Math.abs(totals.tax - Number(inv.taxable_total)) > totTol) {
    c.push('Taxable total ' + totals.tax.toFixed(2) + ' ≠ invoice ' + Number(inv.taxable_total).toFixed(2));
  }
  if (isNum_(inv.grand_total) && Math.abs(totals.total - Number(inv.grand_total)) > totTol) {
    c.push('Net total ' + totals.total.toFixed(2) + ' ≠ invoice ' + Number(inv.grand_total).toFixed(2));
  }
  return c;
}

/** File name, same convention as the web app: <invNo>_aiocd.csv */
function csvFileName_(H, needsReview) {
  const base = (H.invNo ? H.invNo.replace(/[\/\\:*?"<>|]/g, '_') : 'purchase') + '_aiocd.csv';
  return (needsReview ? 'CHECK_' : '') + base;
}
