// Run: node rxtract/gmail-automation/test/parity.test.js
// 1) The Apps Script AIOCD writer must produce byte-identical output to rxtract/convert.html.
// 2) convertInvoice_ / validate_ behave on mock Gemini output.
// 3) Every .gs file parses.
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const dir = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(dir, f), 'utf8');

// --- web app writer (extracted from convert.html between the two section markers) ---
const html = fs.readFileSync(path.join(dir, '..', 'convert.html'), 'utf8');
const start = html.indexOf('const MONTHS');
const end = html.indexOf('/* ============================================================\n   EDITABLE GRID');
assert(start > 0 && end > start, 'could not locate writer in convert.html');
const web = vm.createContext({});
vm.runInContext(html.slice(start, end) + '\nthis.buildAiocd = buildAiocd;', web);

// --- Apps Script files ---
const gas = vm.createContext({ console });
vm.runInContext(['Config.gs', 'Aiocd.gs', 'Convert.gs', 'Torrent.gs'].map(read).join('\n') +
  '\nthis.buildAiocd=buildAiocd; this.convertInvoice_=convertInvoice_; this.SETTINGS=SETTINGS;' +
  ' this.parseTorrentCsv_=parseTorrentCsv_;' +
  ' this.stripsPerBox_=stripsPerBox_; this.COMPANIES=COMPANIES;', gas);

for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.gs'))) new vm.Script(read(f), { filename: f });
console.log('✓ all .gs files parse');

// 1) parity
const H = { invNo: 'SI/24/0091', invDate: '2026-11-28', entryDate: '2026-12-01', gstType: 'LOCAL',
  company: 'CIPLA', supCode: 'CPL', place: 'INDORE', party: '695', rounding: 'whole' };
const items = [
  { name: 'AZEE 500 TAB', pack: '3S', hsn: '30042019', batch: 'B123', expiry: '04/2028', mrp: '119.5', ptr: '91.04', pts: '86.7', qty: '20', free: '2', disc: '0', gst: '5' },
  { name: 'FORACORT 200 ROTACAP', pack: '30S', hsn: '30049099', batch: 'FC9', expiry: 'Apr-27', mrp: '310', ptr: '236.19', pts: '3.7462', qty: '100', free: '', disc: '2.5', gst: '12' },
];
// The code itself must be a verbatim copy (catches drift that sample outputs might miss) …
const gasWriter = read('Aiocd.gs');
assert.strictEqual(gasWriter.slice(gasWriter.search(/^const MONTHS/m)), html.slice(start, end),
  'Aiocd.gs is out of date: copy the writer from convert.html again (from "const MONTHS" to the EDITABLE GRID section)');
// … and the outputs must match, for local (CGST+SGST) and inter-state (IGST) invoices.
for (const gstType of ['LOCAL', 'CENTRAL']) for (const rnd of ['whole', 'none']) {
  const h = Object.assign({}, H, { rounding: rnd, gstType: gstType });
  assert.strictEqual(gas.buildAiocd(items, h).text, web.buildAiocd(items, h).text);
}
console.log('✓ writer code and output identical to convert.html (LOCAL + CENTRAL)');

// The web converter runs the same conversion + checks: convert.html carries a verbatim copy of Convert.gs …
{
  const conv = read('Convert.gs');
  const cs = html.indexOf('const VALID_GST'), ce = html.indexOf('/* ==== END CONVERT ==== */');
  assert(cs > 0 && ce > cs, 'could not locate the CONVERT section in convert.html');
  assert.strictEqual(html.slice(cs, ce), conv.slice(conv.indexOf('const VALID_GST')),
    'convert.html is out of date: copy Convert.gs (from "const VALID_GST" to the end) into its CONVERT section');
  console.log('✓ convert.html convert + checks identical to Convert.gs');
}
// … and its server (api/_gemini.js) sends Gemini the same schema and, for PDFs, the same prompt as Gemini.gs.
{
  const g = vm.createContext({ console });
  vm.runInContext(read('Config.gs') + '\n' + read('Gemini.gs') +
    '\nthis.RESPONSE_SCHEMA=RESPONSE_SCHEMA; this.extractionPrompt_=extractionPrompt_;', g);
  const api = require(path.join(dir, '..', '..', 'api', '_gemini.js'));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(api.RESPONSE_SCHEMA)), JSON.parse(JSON.stringify(g.RESPONSE_SCHEMA)),
    'api/_gemini.js RESPONSE_SCHEMA differs from Gemini.gs');
  assert.strictEqual(api.extractionPrompt('23AAZFA9766E1ZW', 'pdf'), g.extractionPrompt_('23AAZFA9766E1ZW'),
    'api/_gemini.js PDF prompt differs from Gemini.gs');
  assert(api.extractionPrompt('23AAZFA9766E1ZW', 'text').includes('spreadsheet / CSV'));
  console.log('✓ api/_gemini.js schema + PDF prompt identical to Gemini.gs');
}

// 2) conversion + validation
const inv = {
  invoice_no: 'SI/24/0091', invoice_date: '28/11/2026', seller_name: 'CIPLA LTD', seller_gstin: '23ABCDE1234F1Z5',
  seller_city: 'Indore', buyer_gstin: '23AAZFA9766E1ZW', is_interstate: false, taxable_total: 1734.0, grand_total: 1820.7,
  items: [
    { name: 'AZEE 500 TAB', pack: '3S', hsn: '30042019', batch: 'B123', expiry: '04/2028', mrp: 119.5, ptr: 91.04, pts: 86.7,
      qty: 20, free: 2, discount_pct: 0, gst_rate: 5, taxable_value: 1734.0 },
  ],
};
let r = gas.convertInvoice_(inv, { company: 'CIPLA', supCode: 'CPL', party: '695' }, 'Cipla', '23AAZFA9766E1ZW', '2026-12-01');
assert.strictEqual(r.checks.length, 0, 'clean invoice should pass: ' + r.checks.join('; '));
const lines = r.text.trim().split('\r\n');
assert.strictEqual(lines.length, 3);
assert(lines[0].startsWith('H,1,SI/24/0091,28112026,,28112026,,0,,01122026,LOCAL,,,INDORE,695,0'), lines[0]);
assert(lines[1].startsWith('T,CPL,CIPLA,,,AZEE 500 TAB,3S,,B123,01042028,91.04,86.70,119.50,0,,20,2,'), lines[1]);
assert.strictEqual(r.totals.total, 1820.7);
console.log('✓ clean invoice → OK, no checks');

// bad row maths + wrong total + missing batch + IGST seller in another state → flagged, CENTRAL
const bad = JSON.parse(JSON.stringify(inv));
bad.seller_gstin = '27ABCDE1234F1Z5';
bad.items[0].qty = 2; bad.items[0].batch = ''; bad.grand_total = 1820.7;
r = gas.convertInvoice_(bad, {}, 'Cipla', '23AAZFA9766E1ZW', '2026-12-01');
assert.strictEqual(r.H.gstType, 'CENTRAL');
assert.strictEqual(r.H.company, 'Cipla');
const joined = r.checks.join(' | ');
['no batch', 'qty×rate', 'Taxable total', 'Net total'].forEach(s => assert(joined.includes(s), 'missing check "' + s + '" in: ' + joined));
console.log('✓ broken invoice → flagged: ' + r.checks.length + ' checks');

// Inter-state invoice → IGST only (no CGST/SGST), totals still reconcile
{
  const igst = JSON.parse(JSON.stringify(inv));
  igst.seller_gstin = '27ABCDE1234F1Z5'; igst.is_interstate = true;
  const g = gas.convertInvoice_(igst, {}, 'Cipla', '23AAZFA9766E1ZW', '2026-12-01');
  const t = g.text.split('\r\n')[1].split(',');
  assert.strictEqual(g.H.gstType, 'CENTRAL');
  assert.deepStrictEqual([t[22], t[23], t[24], t[25], t[26], t[27]], ['0.00', '0.00', '5.00', '86.70', '0.00', '0.00']);
  assert.strictEqual(g.totals.ig, 86.7); assert.strictEqual(g.totals.cg, 0);
  assert.strictEqual(g.totals.total, 1820.7);
  assert.strictEqual(g.checks.length, 0, g.checks.join('; '));
  console.log('✓ inter-state invoice → IGST 5% (86.70), no CGST/SGST, total 1820.70');
}

const empty = gas.convertInvoice_(Object.assign({}, inv, { items: [], invoice_no: '' }), {}, 'X', '23AAZFA9766E1ZW', '2026-12-01');
assert(empty.checks.includes('No line items found') && empty.checks.includes('Invoice number missing'));
console.log('✓ empty invoice → flagged');
// 3) GSK-style box → strip conversion (packToStrips)
{
  const gsk = {
    invoice_no: 'GSK/9001', invoice_date: '2026-12-10', seller_name: 'GlaxoSmithKline Pharmaceuticals Ltd',
    seller_gstin: '23AAACG4414B1ZG', seller_city: 'Indore', buyer_gstin: '23AAZFA9766E1ZW', is_interstate: false,
    taxable_total: 9747.72, grand_total: 10917.45,
    items: [
      // 5 boxes of 10 strips, + 1 free box; box rates
      { name: 'AUGMENTIN 625 DUO TAB 10X6', pack: '', hsn: '30041030', batch: 'AG1', expiry: '06/2028', mrp: 2100, ptr: 1600,
        pts: 1500, qty: 5, free: 1, discount_pct: 0, gst_rate: 12, taxable_value: 7500 },
      // 6 boxes of 3 strips; 374.62/3 keeps 4 decimals (124.8733)
      { name: 'CCM TAB 3X15', pack: '', hsn: '30045090', batch: 'CC2', expiry: '01/2028', mrp: 480, ptr: 400,
        pts: 374.62, qty: 6, free: 0, discount_pct: 0, gst_rate: 12, taxable_value: 2247.72 },
    ],
  };
  const prof = { company: 'GSK', packToStrips: true };
  let g = gas.convertInvoice_(gsk, prof, 'GSK', '23AAZFA9766E1ZW', '2026-12-14');
  assert.strictEqual(g.checks.length, 0, 'GSK invoice should pass: ' + g.checks.join('; '));
  assert.strictEqual(g.totals.tax, 9747.72);
  assert.strictEqual(g.totals.total, 10917.44); // CGST+SGST rounded separately; within tolerance of the printed 10917.45
  const a = g.items[0], c = g.items[1];
  assert.deepStrictEqual([a.pack, a.qty, a.free, a.mrp, a.ptr, a.pts], ['10 strips/box', '50', '10', '210.00', '160.00', '150.00']);
  assert.deepStrictEqual([c.pack, c.qty, c.pts], ['3 strips/box', '18', '124.8733']);
  const t = g.text.split('\r\n')[1];
  assert(t.startsWith('T,,GSK,,,AUGMENTIN 625 DUO TAB 10X6,10 strips/box,,AG1,01062028,160.00,150.00,210.00,0,,50,10,'), t);
  console.log('✓ GSK box → strip: qty×10, rates÷10, totals still match the invoice');

  // Without packToStrips nothing changes (other companies unaffected)
  g = gas.convertInvoice_(gsk, { company: 'GSK' }, 'GSK', '23AAZFA9766E1ZW', '2026-12-14');
  assert.deepStrictEqual([g.items[0].qty, g.items[0].pts], ['5', '1500']);

  // Pack only in the pack column → used as a fallback; no pack anywhere → flagged, left per box
  const odd = JSON.parse(JSON.stringify(gsk));
  odd.items[0].name = 'AUGMENTIN 625 DUO TAB'; odd.items[0].pack = '10X6';
  odd.items[1].name = 'CCM TAB'; odd.items[1].pack = '';
  g = gas.convertInvoice_(odd, prof, 'GSK', '23AAZFA9766E1ZW', '2026-12-14');
  assert.strictEqual(g.items[0].qty, '50');
  assert.strictEqual(g.items[1].qty, '6');
  assert(g.checks.some(x => /Row 2 .*no box size/.test(x)), g.checks.join('; '));
  console.log('✓ pack-column fallback; missing pack → REVIEW');

  // Same strips-per-box rule as the old web converter's stripsPerBox()
  const webSb = desc => { const ms = [...String(desc || '').matchAll(/(\d+)\s*[Xx]/g)]; if (!ms.length) return 1; const f = parseInt(ms[ms.length - 1][1], 10); return f > 0 ? f : 1; };
  ['AUGMENTIN 625 DUO TAB 10X6', 'SEPTRAN 20X7', 'T-BACT 1X10G', 'CALPOL 500 15 X 10', 'ZENTEL X1', 'BETNOVATE-N X20G']
    .forEach(n => assert.strictEqual(gas.stripsPerBox_(n).factor, webSb(n), n));
  assert.strictEqual(gas.stripsPerBox_('BETNOVATE-N X20G').found, true);
  assert.strictEqual(gas.stripsPerBox_('CCM TAB').found, false);
  // Star packs (Modi Mundipharma): "10*10" / "10 * 10" / "2*6"; a footnote star is not a pack
  [['DILCONTIN XL 90 TAB 10*10 S', 10], ['PYRICONTIN TABLETS 10 * 10', 10], ['FLUIMUCIL TABLETS (Effervescent) 2*6 `s', 2],
   ['TAMCONTIN 0.4 TABLETS 10*10 S', 10], ['ABC TAB 15×10', 15]]
    .forEach(([n, f]) => { assert.strictEqual(gas.stripsPerBox_(n).factor, f, n); assert.strictEqual(gas.stripsPerBox_(n).found, true, n); });
  assert.strictEqual(gas.stripsPerBox_('DOLO 650*').found, false);
  assert.strictEqual(gas.stripsPerBox_('CEBOCONTIN - 200 TAB').found, false);
  console.log('✓ star packs like 10*10 convert too; a footnote star does not');
  assert.strictEqual(gas.COMPANIES['Purchase Invoices/GSK Invoice'].packToStrips, true);
  console.log('✓ strips-per-box rule same as the old web GSK importer; enabled for GSK only');
}
// 4) GSK scheme → free strips (schemeAsFree), same arithmetic as the web converter's GSK import
{
  const gskProf = gas.COMPANIES['Purchase Invoices/GSK Invoice'];
  assert.strictEqual(gskProf.schemeAsFree, true);
  const inv = {
    invoice_no: 'GSK/9002', invoice_date: '2026-12-11', seller_name: 'GSK', seller_gstin: '23AAACG4414B1ZG',
    seller_city: 'Indore', buyer_gstin: '23AAZFA9766E1ZW', is_interstate: false,
    taxable_total: 8840.38, grand_total: 9901.22,
    items: [
      // 5 boxes ×10 strips, 10% scheme, + 1 free box → 45 billed, 5+10 free, disc 0
      { name: 'AUGMENTIN 625 DUO TAB 10X6', pack: '', hsn: '30041030', batch: 'AG1', expiry: '06/2028', mrp: 2100, ptr: 1600,
        pts: 1500, qty: 5, free: 1, discount_pct: 10, discount_value: 750, gst_rate: 12, taxable_value: 6750 },
      // only the scheme VALUE printed: 7% of 18 strips = 1.26 → 1 free, 17 billed
      { name: 'CCM TAB 3X15', pack: '', hsn: '30045090', batch: 'CC2', expiry: '01/2028', mrp: 480, ptr: 400,
        pts: 374.62, qty: 6, free: 0, discount_pct: null, discount_value: 157.34, gst_rate: 12, taxable_value: 2090.38 },
    ],
  };
  const g = gas.convertInvoice_(inv, gskProf, 'Purchase Invoices/GSK Invoice', '23AAZFA9766E1ZW', '2026-12-14');
  assert.strictEqual(g.checks.length, 0, 'scheme invoice should pass: ' + g.checks.join('; '));
  assert.deepStrictEqual([g.items[0].qty, g.items[0].free, g.items[0].disc, g.items[0].pts], ['45', '15', '0', '150.00']);
  assert.deepStrictEqual([g.items[1].qty, g.items[1].free, g.items[1].disc], ['17', '1', '0']);

  // Web converter's own formula on the same strip numbers
  const web = (qtyStrips, discPct) => { const f = Math.round(qtyStrips * discPct / 100); return [String(qtyStrips - f), f]; };
  assert.deepStrictEqual(web(50, 10), ['45', 5]);
  assert.deepStrictEqual(web(18, 7), ['17', 1]);
  console.log('✓ GSK scheme → free strips (10% of 50 → 5 free; ₹ value only → % derived)');

  // A separate zero-price free row (1 box, same batch) is merged into the paid row as free strips
  const split = JSON.parse(JSON.stringify(inv));
  split.items[0].free = 0;
  split.items.splice(1, 0, Object.assign({}, split.items[0], { qty: 1, pts: 0, discount_pct: 0, discount_value: 0, taxable_value: 0 }));
  const m = gas.convertInvoice_(split, gskProf, 'Purchase Invoices/GSK Invoice', '23AAZFA9766E1ZW', '2026-12-14');
  assert.strictEqual(m.items.length, 2);
  assert.strictEqual(m.checks.length, 0, m.checks.join('; '));
  assert.deepStrictEqual([m.items[0].qty, m.items[0].free], ['45', '15']);
  console.log('✓ zero-price free row merged into its paid row');

  // Other companies keep the discount as a %
  const other = gas.convertInvoice_(inv, { company: 'X', packToStrips: true }, 'X', '23AAZFA9766E1ZW', '2026-12-14');
  assert.deepStrictEqual([other.items[0].qty, other.items[0].disc], ['50', '10']);
  console.log('✓ without schemeAsFree the discount % is kept');
}
// 4) Torrent portal CSV: both row layouts, 7-digit expiry, free rows, missing HSN, old H row
{
  const csv = [
    // older H row: no LOCAL/CENTRAL column
    'H,1.0,MP0200000001,27112026,ISA - SM - CP - 1, 25112026,Direct,1, , , , ,INDORE,000,0',
    // full layout (second item code present) + HSN
    'T,TOR,TORRENT PHARMACEUTICALS LTD.,5001104,TORDILZECP009000,DILZEM CD 90 CAP,10 STR,TPL,B1,31082028,  124.21,  111.79,  163.03,0,    0.00,10,0,0.00,    0.00,0.00,    0.00, 1117.90, 2.5,   27.95,0,    0.00, 2.5,   27.95,0,    0.00,30049079',
    // short layout (second item code dropped) + 7-digit expiry (01-03-2029) + no HSN
    'T,TOR,TORRENT PHARMACEUTICALS LTD.,5006136,KABVIE 20 TAB,10 STR,TPL,B2,1032029,  141.64,  127.47,  185.90,0,    0.00,10,0,0.00,    0.00,0.00,    0.00, 1274.70, 2.5,   31.87,0,    0.00, 2.5,   31.87,0,    0.00',
    // free-goods row: rate 0, qty 0, free 5
    'T,TOR,TORRENT PHARMACEUTICALS LTD.,5006136,KABVIE 20 TAB,10 STR,TPL,B2,1032029,  141.64,    0.00,  185.90,0,    0.00,0,5,0.00,    0.00,0.00,    0.00,    0.00, 2.5,    0.00,0,    0.00, 2.5,    0.00,0,    0.00',
    'F,    2392.60,     0.00,     0.00,    59.82,     0.00,    59.82,     0.00,     0.00, ,     0.00, ,     0.00, ,     0.00, ,     0.00,     0.00,     0.00,     0.00,-0.24,2512.24',
  ].join('\r\n');
  const p = gas.parseTorrentCsv_(csv);
  assert.strictEqual(p.warnings.length, 0, p.warnings.join("; "));
  assert.strictEqual(p.inv.items.length, 3);
  assert.deepStrictEqual([p.place, p.party, p.supCode, p.gstType, p.inv.invoice_date, p.inv.grand_total],
    ['INDORE', '000', 'TOR', '', '2026-11-27', 2512]);
  const k = p.inv.items[1];
  assert.deepStrictEqual([k.name, k.pack, k.batch, k.expiry, k.pts, k.qty, k.gst_rate, k.hsn],
    ['KABVIE 20 TAB', '10 STR', 'B2', '01032029', 127.47, 10, 5, '']);
  assert.deepStrictEqual([p.inv.items[2].qty, p.inv.items[2].free], [0, 5]);
  const prof = { company: p.company, supCode: p.supCode, party: p.party, place: p.place, rounding: 'whole' };
  const t = gas.convertInvoice_(p.inv, prof, 'Torrent portal', '23AAZFA9766E1ZW', '2026-12-16');
  assert.strictEqual(t.checks.length, 0, t.checks.join('; '));
  assert.deepStrictEqual([t.totals.tax, t.totals.total], [2392.6, 2512]);
  const L = t.text.trim().split('\r\n');
  assert(L[0].startsWith('H,1,MP0200000001,27112026,,27112026,,0,,16122026,LOCAL,,,INDORE,000,0'), L[0]);
  assert.strictEqual(L[2].split(',').length, 31);
  assert(L[2].startsWith('T,TOR,TORRENT PHARMACEUTICALS LTD.,,,KABVIE 20 TAB,10 STR,,B2,01032029,141.64,127.47,185.90,0,,10,0,'), L[2]);

  // A row that fits neither layout (e.g. a comma inside the name) is reported, not silently mis-read
  const bad = gas.parseTorrentCsv_(csv.replace('KABVIE 20 TAB,10 STR,TPL,B2,1032029,  141.64,  127.47', 'KABVIE, 20 TAB,10 STR,TPL,B2,1032029,  141.64,  127.47'));
  assert.strictEqual(bad.warnings.length, 1);
  console.log('✓ Torrent CSV: shifted rows realigned, expiry padded, free row kept, totals match');

}
console.log('\nAll tests passed.');
