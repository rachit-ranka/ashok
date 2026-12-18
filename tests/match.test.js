// Run: node tests/match.test.js
// The debit note ↔ credit note matcher (rxtract/match-core.js) on made-up notes.
const assert = require('assert');
const M = require('../rxtract/match-core.js');

const item = o => Object.assign({ name: '', pack: '', batch: '', expiry: '', mrp: null, rate: null, qty: null, free: 0,
  scheme_pct: 0, scheme_value: null, gst_rate: 5, taxable_value: null, gst_amount: null, line_total: null, ref_invoice: '' }, o);

const DN = [{ note_type: 'debit_note', note_no: 'DN/26/0042', note_date: '2026-11-30', references: [], grand_total: null, items: [
  item({ name: 'AZEE 500 TAB', batch: 'B123', expiry: '04/2028', mrp: 119.5, rate: 86.7, qty: 20 }),                 // all match
  item({ name: 'PAN 40 TAB', batch: 'PN9981', mrp: 155, rate: 98.4, qty: 30 }),                                       // credited 25
  item({ name: 'DOLO 650 TABLETS', batch: 'DL7O21', rate: 25.1, qty: 50 }),                                            // rate lower on CN; batch O vs 0
  item({ name: 'FORACORT 200 ROTACAP', batch: 'FC9', rate: 210, qty: 10, scheme_pct: 10, gst_rate: 12 }),             // CN gives 5% scheme
  item({ name: 'MONTAIR LC TAB', batch: 'ML55', rate: 140, qty: 5, gst_rate: 12 }),                                    // CN charges 5% GST
  item({ name: 'AUGMENTIN 625 DUO TAB', batch: 'AG1', rate: 18.5, qty: 60 }),                                          // CN in boxes of 6 strips
  item({ name: 'CALPOL 500', batch: 'CP3', rate: 12, qty: 40 }),                                                        // CN splits into 2 rows
  item({ name: 'LIMCEE 500 CHEW TAB', batch: 'LM77', rate: 15, qty: 100 }),                                            // not credited
] }];

const CN = [{ note_type: 'credit_note', note_no: 'CN-778812', note_date: '2026-12-10', references: ['Against DN No. DN/26/0042'], grand_total: null, items: [
  item({ name: 'Azee 500mg Tablet', batch: 'b123', expiry: '04/2028', mrp: 119.5, rate: 86.7, qty: 20 }),
  item({ name: 'PAN-40 TAB', batch: 'PN9981', mrp: 155, rate: 98.4, qty: 25 }),
  item({ name: 'DOLO 650 TAB', batch: 'DL7021', rate: 24.6, qty: 50 }),
  item({ name: 'FORACORT 200 ROTACAPS', batch: 'FC9', rate: 210, qty: 10, scheme_pct: 5, gst_rate: 12 }),
  item({ name: 'MONTAIR-LC TABLETS', batch: 'ML55', rate: 140, qty: 5, gst_rate: 5 }),
  item({ name: 'AUGMENTIN 625 DUO', batch: 'AG1', rate: 111, qty: 10 }),
  item({ name: 'CALPOL 500 TAB', batch: 'CP3', rate: 12, qty: 25 }),
  item({ name: 'CALPOL 500 TAB', batch: 'CP3', rate: 12, qty: 15 }),
  item({ name: 'BECOSULES CAP', batch: 'BC1', rate: 30, qty: 10 }),                                                     // not in our DN
] }];

const r = M.compareNotes(DN, CN);
const byName = n => r.rows.find(x => (x.d || x.c).name === n);

assert.strictEqual(byName('AZEE 500 TAB').status, 'ok');
assert.deepStrictEqual(byName('PAN 40 TAB').diffs, ['qty', 'taxable', 'total']);
assert(Math.abs(byName('PAN 40 TAB').impact + 5 * 98.4 * 1.05) < 0.01, 'short credit is negative');
assert(Math.abs(byName('PAN 40 TAB').effects.qty + 5 * 98.4 * 1.05) < 0.01);
const dolo = byName('DOLO 650 TABLETS');
assert(dolo.c, 'DOLO paired despite O/0 in the batch and TABLETS/TAB');
assert(dolo.diffs.includes('rate'));
assert(byName('FORACORT 200 ROTACAP').diffs.includes('scheme'));
assert(byName('MONTAIR LC TAB').diffs.includes('gst'));
const aug = byName('AUGMENTIN 625 DUO TAB');
assert.strictEqual(aug.unit, 6, 'strips vs boxes recognised');
assert.deepStrictEqual(aug.diffs, [], 'no qty/rate diff once units are converted (60×18.5 = 10×111)');
const cal = byName('CALPOL 500');
assert.strictEqual(cal.status, 'ok', 'two CN rows for one batch are added up');
assert.strictEqual(cal.c.qty, 40);
assert.strictEqual(byName('LIMCEE 500 CHEW TAB').status, 'missing');
assert.strictEqual(byName('BECOSULES CAP').status, 'extra');
console.log('✓ pairs by batch and name; finds qty, rate, scheme, GST differences; units; split rows; missing / extra');

assert.strictEqual(r.totals.missing, 1);
assert.strictEqual(r.totals.extra, 1);
assert.strictEqual(r.totals.matched, 3);   // AZEE, AUGMENTIN, CALPOL
assert.strictEqual(r.totals.differing, 4);
assert(r.totals.short < -1500, String(r.totals.short));
assert(r.totals.excess > 0 && byName('BECOSULES CAP').impact > 0, 'extra credit is positive');
assert(byName('LIMCEE 500 CHEW TAB').impact < 0);
assert(Math.abs(r.totals.net - (r.totals.credit.total - r.totals.debit.total)) < 0.01, 'net = credited − debited');
const reasons = r.totals.byReason;
assert.strictEqual(reasons.missing.lines, 1); assert.strictEqual(reasons.qty.lines, 1); assert.strictEqual(reasons.gst.lines, 1);
const parts = Object.values(reasons).reduce((a, x) => a + x.amount, 0);
assert(Math.abs(parts - r.rows.filter(x => x.status !== 'ok').reduce((a, x) => a + x.impact, 0)) < 0.001, 'reasons add up to the total difference');
assert(byName('MONTAIR LC TAB').effects.gst < 0 && Math.abs(byName('MONTAIR LC TAB').effects.other) < 0.01, 'GST effect explains the whole line');
assert.deepStrictEqual(r.links, [{ cn: 'CN-778812', dn: 'DN/26/0042' }]);
console.log('✓ totals and the CN → DN reference');

// Different products with the same strength must not be paired by name alone
assert.strictEqual(M.pairLines(M.notesToLines([{ items: [item({ name: 'PAN 40 TAB', qty: 1 })] }]),
  M.notesToLines([{ items: [item({ name: 'PANTOCID 40 TAB', qty: 1 })] }])).pairs.length, 0);
// Same brand, different strength must not be paired
assert.strictEqual(M.pairLines(M.notesToLines([{ items: [item({ name: 'DOLO 650 TAB', qty: 1 })] }]),
  M.notesToLines([{ items: [item({ name: 'DOLO 500 TAB', qty: 1 })] }])).pairs.length, 0);
console.log('✓ no pairing of different products or strengths');

// Manual pairing and unpairing
const D = M.notesToLines(DN), C = M.notesToLines(CN);
const li = D.findIndex(l => l.name.startsWith('LIMCEE')), bi = C.findIndex(l => l.name.startsWith('BECOSULES'));
const forced = M.compareNotes(DN, CN, { forced: [[li, bi]] });
assert.strictEqual(forced.totals.missing, 0); assert.strictEqual(forced.totals.extra, 0);
assert(forced.rows.find(x => x.d && x.d.name.startsWith('LIMCEE')).manual);
const ai = D.findIndex(l => l.name.startsWith('AZEE')), ac = C.findIndex(l => l.name.startsWith('Azee'));
const broken = M.compareNotes(DN, CN, { broken: new Set([ai + '|' + ac]) });
assert.strictEqual(broken.totals.missing, 2); assert.strictEqual(broken.totals.extra, 2);
console.log('✓ manual pair / unpair');

// Marg "PURCHASE RETURN BRK/EXP" print saved as Excel (as the page turns it into text), printer codes included
const E = '\u001b';
const marg = ['### Sheet: MARG ERP AI+ Excel Report',
  E + 'T ' + E + 'p' + E + 'W\u0001 PURCHASE RETURN BRK/EXP ' + E + 'W',
  E + '8CHEMISTS & DRUGGIST ' + E + '9 P.R.No.:' + E + 'pCDNB00163 ' + E + 'qDATE : ' + E + 'p20-11-2026' + E + 'q',
  'MFG,HSN,ITEM DESCRIPTION,Batch,EXP,QTY,FREE,M.R.P.,RATE,GST AMOUNT',
  E + 'pTORRENT 23 PHARMA (UNOSPIRIT)' + E + 'q',
  'TORR,3004,PREGABA MNT TAB,24S2GTD129,10/26,1,,233.44,160.07,5.00   160.07',
  'TORR,3004,TORVATE 200 TAB 10\'S,2663K001,9/26,2,,28.33,19.43,5.00    38.86',
  ',,,,,,,,' + E + 'pContinue Page,No....  2' + E + 'q',
  'MFG,HSN,ITEM DESCRIPTION,Batch,EXP,QTY,FREE,M.R.P.,RATE,GST AMOUNT',
  'TORR,3304,AHAGLOW S SPRAY,AS2461,12/26,1,,614.00,374.64,18.00   374.64',
  'SUB,TOTAL,:   573.57 SGST =,37.73,CGST=,37.73,  TOTAL, VALUE,' + E + 'p,649.00' + E + 'q'].join('\n');
const mn = M.parseSheetNote(marg);
assert.strictEqual(mn.note_no, 'CDNB00163');
assert.strictEqual(mn.note_date, '2026-11-20');
assert.strictEqual(mn.grand_total, 649);
assert.strictEqual(mn.taxable_total, 573.57);
assert.strictEqual(mn.items.length, 3, 'group headers, page breaks and the SUB TOTAL row are not items');
assert.deepStrictEqual([mn.items[1].name, mn.items[1].batch, mn.items[1].expiry, mn.items[1].qty, mn.items[1].rate, mn.items[1].gst_rate, mn.items[1].taxable_value],
  ["TORVATE 200 TAB 10'S", '2663K001', '09/2026', 2, 19.43, 5, 38.86]);
assert.strictEqual(mn.items[2].gst_rate, 18);
assert.strictEqual(M.parseSheetNote('### Sheet: x\nhello,world\n1,2'), null);
console.log('✓ Marg purchase-return sheet read without Gemini');

// Torrent credit note style: price to stockist + a lower "rate per unit" actually credited
const tcn = [{ note_no: '9203002691', references: ['CDNB00163'], items: [
  item({ name: 'TORPANEL 4 TAB', batch: 'ABWF0001', rate: 127.10, net_rate: 105.92, qty: 58, scheme_pct: null, taxable_value: 6143.36 }),
  item({ name: 'TORVATE 200 TAB', batch: '2663K001', rate: 17.34, net_rate: 19.43, qty: 2, scheme_pct: null, taxable_value: 38.86, gst_rate: 12 }),
  item({ name: 'TORVATE 200 TAB', batch: '2DC1K001', rate: 19.43, net_rate: 0, qty: 2, scheme_pct: null, taxable_value: 0, gst_rate: 12 }),
  item({ name: 'NEW REDULID HB TAB', batch: 'NDT25003', rate: 197.07, qty: 10, taxable_value: 1970.70 }),
  item({ name: 'NEW REDULID HB TAB', batch: 'NDT25003', rate: 197.07, qty: 1, taxable_value: 197.07, gst_rate: 18 })] }];
const tdn = [{ note_no: 'CDNB00163', items: [
  item({ name: 'TORPANEL 4MG TAB', batch: 'ABWF0001', rate: 127.10, qty: 58, taxable_value: 7371.80 }),
  item({ name: "TORVATE 200 TAB 10'S", batch: '2663K001', rate: 19.43, qty: 2, taxable_value: 38.86 }),
  item({ name: "TORVATE 200 TAB 10'S", batch: '2DC1K001', rate: 19.43, qty: 2, taxable_value: 38.86 }),
  item({ name: 'REDULID HB CAP 10S', batch: 'NDT25003', rate: 197.07, qty: 11, taxable_value: 2167.77 })] }];
const t = M.compareNotes(tdn, tcn), tr = b => t.rows.find(x => x.d && x.d.batch === b);
assert.deepStrictEqual(tr('ABWF0001').diffs, ['scheme', 'taxable', 'total'], 'deduction shows as scheme, not rate');
assert(Math.abs(tr('ABWF0001').c.schemePct - 16.66) < 0.01);
assert(/105\.92 per unit/.test(tr('ABWF0001').notes.join(' ')));
assert.deepStrictEqual(tr('2663K001').diffs, ['gst', 'total'], 'list rate differs but credited at our rate: not a rate difference');
assert(tr('2DC1K001').notes.includes('Credited at ₹0.'));
assert.strictEqual(tr('NDT25003').c.qty, 11);
assert(tr('NDT25003').diffs.includes('gst'), 'one batch split over two GST rates');
assert.deepStrictEqual(t.links, [{ cn: '9203002691', dn: 'CDNB00163' }]);
console.log('✓ Torrent-style credit note: deductions, ₹0 credit, list vs credited rate, split GST');

console.log('\nAll matcher tests passed.');
