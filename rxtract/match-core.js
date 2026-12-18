/* ============================================================
   DEBIT NOTE ↔ CREDIT NOTE MATCHER (rxtract/match.html)
   Pure functions, no DOM: the page loads this file and tests/match.test.js runs it in Node.

   Input: notes as /api/extract?doc=note returns them (see NOTE_SCHEMA in api/_gemini.js),
          one array for our debit notes and one for the supplier's credit notes.
   1. Every product line is normalised and its missing amounts are worked out
      (scheme ₹ from %, taxable from qty × rate − scheme, GST ₹, line total).
   2. Lines for the same product + batch on one side are added together (a note may split them).
   3. Debit and credit lines are paired: same batch first, then by product name, best score first.
   4. Each pair is compared on qty, free, rate, scheme, GST % and amount.
   ============================================================ */
(function (root) {
  'use strict';

  const TOL = { qty: 0.001, rate: 0.02, schemePct: 0.05, schemeVal: 1, gst: 0.01, amount: 1 };

  function num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(String(v).replace(/,/g, ''));
    return isFinite(n) ? n : null;
  }
  function r2(x) { return x == null ? null : Math.round(x * 100) / 100; }

  /* ---------- names and batches ---------- */
  const FORMS = [
    [/\bTABLETS?\b|\bTABS\b/g, 'TAB'], [/\bCAPSULES?\b|\bCAPS\b/g, 'CAP'], [/\bINJECTIONS?\b|\bINJ\b/g, 'INJ'],
    [/\bSYRUP\b|\bSYP\b/g, 'SYP'], [/\bSUSPENSION\b|\bSUSP\b/g, 'SUSP'], [/\bOINTMENT\b|\bOINT\b/g, 'OINT'],
    [/\bDROPS\b|\bDRP\b/g, 'DROP'], [/\bCREAM\b|\bCRM\b/g, 'CREAM'],
  ];
  function nameTokens(name) {
    let s = String(name || '').toUpperCase().replace(/([A-Z])(\d)/g, '$1 $2').replace(/(\d)([A-Z])/g, '$1 $2');
    s = s.replace(/[^A-Z0-9.]+/g, ' ');
    FORMS.forEach(([re, to]) => { s = s.replace(re, to); });
    return s.split(' ').map(t => t.replace(/^\.+|\.+$/g, '')).filter(Boolean);
  }
  function bigrams(s) {
    const out = new Map();
    for (let i = 0; i < s.length - 1; i++) { const b = s.slice(i, i + 2); out.set(b, (out.get(b) || 0) + 1); }
    return out;
  }
  function dice(a, b) {
    if (!a.length || !b.length) return 0;
    const A = bigrams(a), B = bigrams(b);
    let common = 0, na = 0, nb = 0;
    A.forEach(v => { na += v; }); B.forEach(v => { nb += v; });
    A.forEach((v, k) => { common += Math.min(v, B.get(k) || 0); });
    return na + nb ? (2 * common) / (na + nb) : 0;
  }
  /** 0..1: how alike two product names are. Numbers (strengths) must agree; the brand word counts most. */
  function nameScore(ta, tb) {
    if (!ta.length || !tb.length) return 0;
    const na = ta.filter(t => /^\d/.test(t)), nb = tb.filter(t => /^\d/.test(t));
    if (na.length && nb.length && !na.some(x => nb.includes(x))) return 0.2 * dice(ta.join(''), tb.join(''));
    const sa = new Set(ta), sb = new Set(tb);
    let common = 0; sa.forEach(t => { if (sb.has(t)) common++; });
    const tokenDice = (2 * common) / (sa.size + sb.size);
    const charDice = dice(ta.join(''), tb.join(''));
    const brand = ta[0] === tb[0] ? 1 : dice(ta[0], tb[0]);
    return Math.min(1, 0.4 * Math.max(tokenDice, charDice) + 0.35 * charDice + 0.25 * brand);
  }
  /** Batch for comparing: upper case, no spaces/punctuation; O→0 and I→1 so misread scans still match. */
  function batchKey(b) {
    return String(b || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/O/g, '0').replace(/I/g, '1');
  }

  /* ---------- lines ---------- */
  /** One extracted item → a line with every amount filled in where it can be worked out. */
  function normLine(it, noteIdx, lineIdx, note) {
    const qty = num(it.qty), free = num(it.free) || 0, rate = num(it.rate), gst = num(it.gst_rate);
    const gross = qty != null && rate != null ? qty * rate : null;
    let schemeVal = num(it.scheme_value), schemePct = num(it.scheme_pct);
    if (schemeVal == null && schemePct != null && gross != null) schemeVal = gross * schemePct / 100;
    if (schemePct == null && schemeVal != null && gross) schemePct = (schemeVal / gross) * 100;
    let taxable = num(it.taxable_value);
    const netRate = num(it.net_rate);
    if (taxable == null && qty != null && netRate != null) taxable = qty * netRate;
    if (taxable == null && gross != null) taxable = gross - (schemeVal || 0);
    // Anything taken off between qty × rate and the value actually printed is a deduction: count it as scheme
    // (e.g. Torrent credits at a "Rate per Unit" below the price to stockist, or at 0 for a rejected batch).
    let schemeDerived = false;
    if (gross != null && taxable != null && gross - taxable - (schemeVal || 0) > Math.max(0.5, 0.002 * gross)) {
      schemeVal = gross - taxable; schemePct = gross ? (schemeVal / gross) * 100 : null; schemeDerived = true;
    }
    let gstAmt = num(it.gst_amount);
    if (gstAmt == null && taxable != null && gst != null) gstAmt = taxable * gst / 100;
    let total = num(it.line_total);
    if (total == null && taxable != null) total = taxable + (gstAmt || 0);
    return {
      name: String(it.name || '').trim(), pack: String(it.pack || '').trim(), batch: String(it.batch || '').trim(),
      expiry: String(it.expiry || '').trim(), mrp: num(it.mrp), rate, qty, free, schemePct, schemeVal: schemeVal || 0,
      gst, taxable, gstAmt, total, gross, schemeDerived,
      tokens: nameTokens(it.name), bkey: batchKey(it.batch),
      noteNo: note ? String(note.note_no || '') : '', src: [{ note: noteIdx, line: lineIdx }],
    };
  }

  /** Add up lines with the same product + batch (a note can list one batch on several rows). */
  function groupLines(lines) {
    const map = new Map(), out = [];
    lines.forEach(l => {
      const key = (l.bkey || '#' + out.length) + '|' + l.tokens.join(' ');
      const g = map.get(key);
      if (!g) { const c = Object.assign({}, l, { src: l.src.slice(), rates: [l.rate], gsts: [l.gst] }); map.set(key, c); out.push(c); return; }
      const add = (a, b) => (a == null && b == null ? null : (a || 0) + (b || 0));
      g.qty = add(g.qty, l.qty); g.free = add(g.free, l.free); g.schemeVal = add(g.schemeVal, l.schemeVal);
      g.taxable = add(g.taxable, l.taxable); g.gstAmt = add(g.gstAmt, l.gstAmt); g.total = add(g.total, l.total);
      g.gross = add(g.gross, l.gross); g.src = g.src.concat(l.src); g.rates.push(l.rate); g.gsts.push(l.gst);
      g.schemeDerived = g.schemeDerived || l.schemeDerived;
      if (g.gross != null && g.qty) g.rate = g.gross / g.qty;
      if (g.gross) g.schemePct = (g.schemeVal / g.gross) * 100;
    });
    out.forEach((g, i) => {
      g.id = i; g.lines = g.src.length;
      g.mixedRate = new Set(g.rates.map(r => r2(r))).size > 1;
      g.mixedGst = new Set(g.gsts.map(r => r2(r))).size > 1;
    });
    return out;
  }

  function notesToLines(notes) {
    const lines = [];
    (notes || []).forEach((n, ni) => (n.items || []).forEach((it, li) => {
      if (String(it.name || '').trim() || num(it.qty) != null) lines.push(normLine(it, ni, li, n));
    }));
    return groupLines(lines);
  }

  /* ---------- pairing ---------- */
  /** Score for pairing debit line d with credit line c, or 0 if they should not be paired. */
  function pairScore(d, c) {
    const ns = nameScore(d.tokens, c.tokens);
    const sameBatch = d.bkey && c.bkey && d.bkey === c.bkey;
    let s = 0;
    if (sameBatch) s = ns >= 0.35 ? 2 + ns : 1.2 + ns;
    else if (ns >= 0.72) s = ns;
    else return 0;
    if (d.expiry && c.expiry && d.expiry === c.expiry) s += 0.05;
    if (d.mrp != null && c.mrp != null && Math.abs(d.mrp - c.mrp) < 0.01) s += 0.05;
    if (d.qty != null && c.qty != null && d.qty === c.qty) s += 0.03;
    return s;
  }

  /**
   * Pair debit and credit lines one-to-one. opts.forced = [[dId, cId]] pairs the user made;
   * opts.broken = Set of 'dId|cId' pairs the user undid.
   */
  function pairLines(D, C, opts) {
    opts = opts || {};
    const forced = opts.forced || [], broken = opts.broken || new Set();
    const usedD = new Set(), usedC = new Set(), pairs = [];
    forced.forEach(([di, ci]) => {
      if (D[di] && C[ci] && !usedD.has(di) && !usedC.has(ci)) { usedD.add(di); usedC.add(ci); pairs.push({ d: di, c: ci, manual: true }); }
    });
    const cands = [];
    D.forEach((d, di) => C.forEach((c, ci) => {
      if (usedD.has(di) || usedC.has(ci) || broken.has(di + '|' + ci)) return;
      const s = pairScore(d, c);
      if (s > 0) cands.push({ d: di, c: ci, s });
    }));
    cands.sort((a, b) => b.s - a.s);
    cands.forEach(p => {
      if (usedD.has(p.d) || usedC.has(p.c)) return;
      usedD.add(p.d); usedC.add(p.c); pairs.push({ d: p.d, c: p.c, score: p.s });
    });
    return { pairs, onlyD: D.map((_, i) => i).filter(i => !usedD.has(i)), onlyC: C.map((_, i) => i).filter(i => !usedC.has(i)) };
  }

  /* ---------- comparing ---------- */
  const differs = (a, b, tol) => a != null && b != null && Math.abs(a - b) > tol;

  /** Field-by-field differences between a paired debit line d and credit line c. */
  function compareLines(d, c) {
    const diffs = [], notes = [];
    // Billed in different units (strips vs boxes): qty × k, rate ÷ k, same amount.
    let unit = null;
    if (d.qty && c.qty && d.rate && c.rate && d.qty !== c.qty) {
      const k = d.qty / c.qty, kr = c.rate / d.rate;
      const kk = k >= 1 ? k : 1 / k, kkr = kr >= 1 ? kr : 1 / kr;
      if (Math.abs(kk - Math.round(kk)) < 0.01 && Math.round(kk) > 1 && Math.abs(kk - kkr) / kk < 0.01 && (k >= 1) === (kr >= 1)) {
        unit = Math.round(kk);
        notes.push('Billed in different units (×' + unit + ', e.g. strips vs boxes): qty and rate compared after converting.');
      }
    }
    if (!unit && differs(d.qty, c.qty, TOL.qty)) diffs.push('qty');
    if (differs(d.free, c.free, TOL.qty)) diffs.push('free');
    // A different list rate only matters if the rate actually used for the value differs too.
    const net = l => (l.taxable != null && l.qty ? l.taxable / l.qty : null);
    const rateTol = Math.max(TOL.rate, 0.001 * (d.rate || 0));
    if (!unit && differs(d.rate, c.rate, rateTol) && !(net(d) != null && net(c) != null && !differs(net(d), net(c), rateTol))) diffs.push('rate');
    const bothPct = d.schemePct != null && c.schemePct != null;
    if (bothPct ? differs(d.schemePct, c.schemePct, TOL.schemePct) : differs(d.schemeVal, c.schemeVal, TOL.schemeVal)) diffs.push('scheme');
    if (differs(d.gst, c.gst, TOL.gst)) diffs.push('gst');
    if (differs(d.taxable, c.taxable, TOL.amount)) diffs.push('taxable');
    if (differs(d.total, c.total, TOL.amount)) diffs.push('total');
    if (d.bkey && c.bkey && d.bkey !== c.bkey) notes.push('Batch differs: ' + d.batch + ' vs ' + c.batch + '.');
    if (nameScore(d.tokens, c.tokens) < 0.5) notes.push('Product names differ; check this is the same item.');
    if (d.mixedRate) notes.push('Our debit note lists this batch at more than one rate; compared at the average.');
    if (c.mixedRate) notes.push('The credit note lists this batch at more than one rate; compared at the average.');
    if (d.mixedGst) notes.push('Our debit note lists this batch at more than one GST rate (' + d.gsts.join('%, ') + '%).');
    if (c.mixedGst) { notes.push('The credit note splits this batch over different GST rates (' + c.gsts.join('%, ') + '%).'); if (!diffs.includes('gst')) diffs.push('gst'); }
    if (c.schemeDerived && diffs.includes('scheme')) {
      notes.push(c.taxable === 0 ? 'Credited at ₹0.' : 'Credited at ' + r2(c.taxable / c.qty) + ' per unit instead of ' + r2(c.rate) + ' (' + r2(c.schemePct) + '% less).');
    }
    return { diffs, notes, unit };
  }

  /**
   * A paired line's difference split by reason, in ₹ incl. our GST %: qty (missing units at our net rate),
   * rate (list rate change), scheme (extra deduction), gst (different GST % on the credited value), other (rest).
   */
  function effectsOf(row) {
    const d = row.d, c = row.c, e = {};
    if (row.impact == null) return e;
    const g = 1 + (d.gst || 0) / 100;
    const perUnit = (v, l) => (v != null && l.qty ? v / l.qty : 0);
    const has = k => row.diffs.includes(k);
    if (has('qty') && d.taxable != null) e.qty = (c.qty - d.qty) * perUnit(d.taxable, d) * g;
    if (has('rate')) e.rate = (c.rate - d.rate) * (c.qty || 0) * g;
    if (has('scheme')) e.scheme = -(perUnit(c.schemeVal, c) - perUnit(d.schemeVal, d)) * (c.qty || 0) * g;
    if (has('gst') && c.taxable != null) e.gst = (c.gstAmt != null ? c.gstAmt : 0) - c.taxable * (d.gst || 0) / 100;
    let used = 0; ['qty', 'rate', 'scheme', 'gst'].forEach(k => { if (e[k] != null) used += e[k]; });
    e.other = row.impact - used;
    return e;
  }

  const normRef = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+/, '');

  /** Does a credit note mention one of our debit note numbers? → [{cn, dn}] */
  function referenceLinks(debitNotes, creditNotes) {
    const links = [];
    (creditNotes || []).forEach(cn => {
      const refs = (cn.references || []).map(normRef).filter(Boolean);
      (debitNotes || []).forEach(dn => {
        const k = normRef(dn.note_no);
        if (k && refs.some(r => r === k || (k.length >= 3 && r.endsWith(k)))) links.push({ cn: cn.note_no, dn: dn.note_no });
      });
    });
    return links;
  }

  function sum(arr, f) { let s = 0, any = false; arr.forEach(x => { const v = f(x); if (v != null) { s += v; any = true; } }); return any ? s : null; }

  /**
   * The whole comparison.
   * @returns {rows, totals, links, D, C}
   *   rows: {status:'ok'|'diff'|'missing'|'extra', d, c, dId, cId, diffs[], notes[], unit, impact, effects}
   *   impact = credited amount − our debit amount, incl. GST (negative = credited short, positive = extra).
   *   effects = impact split by reason: {missing, extra, qty, rate, scheme, gst, other} (₹, same sign).
   */
  function compareNotes(debitNotes, creditNotes, opts) {
    const D = notesToLines(debitNotes), C = notesToLines(creditNotes);
    const { pairs, onlyD, onlyC } = pairLines(D, C, opts);
    const rows = [];
    pairs.forEach(p => {
      const d = D[p.d], c = C[p.c], cmp = compareLines(d, c);
      const impact = d.total != null && c.total != null ? c.total - d.total : null;
      const row = { status: cmp.diffs.length ? 'diff' : 'ok', d, c, dId: p.d, cId: p.c, manual: !!p.manual,
        diffs: cmp.diffs, notes: cmp.notes, unit: cmp.unit, impact: impact != null && Math.abs(impact) < 0.005 ? 0 : impact };
      row.effects = effectsOf(row);
      rows.push(row);
    });
    onlyD.forEach(i => rows.push({ status: 'missing', d: D[i], c: null, dId: i, cId: null, diffs: [], notes: [],
      impact: D[i].total == null ? null : -D[i].total, effects: { missing: D[i].total == null ? null : -D[i].total } }));
    onlyC.forEach(i => rows.push({ status: 'extra', d: null, c: C[i], dId: null, cId: i, diffs: [], notes: [],
      impact: C[i].total, effects: { extra: C[i].total } }));
    // Debit-note order first; credit-only lines at the end.
    rows.sort((a, b) => (a.d ? a.d.id : 1e6 + a.c.id) - (b.d ? b.d.id : 1e6 + b.c.id));

    const printed = notes => {
      const v = (notes || []).map(n => num(n.grand_total));
      return v.length && v.every(x => x != null) ? v.reduce((a, b) => a + b, 0) : null;
    };
    const totals = {
      debit: { lines: D.length, taxable: sum(D, l => l.taxable), gst: sum(D, l => l.gstAmt), total: sum(D, l => l.total), printed: printed(debitNotes) },
      credit: { lines: C.length, taxable: sum(C, l => l.taxable), gst: sum(C, l => l.gstAmt), total: sum(C, l => l.total), printed: printed(creditNotes) },
      matched: rows.filter(r => r.status === 'ok').length,
      differing: rows.filter(r => r.status === 'diff').length,
      missing: rows.filter(r => r.status === 'missing').length,
      extra: rows.filter(r => r.status === 'extra').length,
      short: sum(rows.filter(r => r.impact < 0), r => r.impact) || 0,     // negative
      excess: sum(rows.filter(r => r.impact > 0), r => r.impact) || 0,     // positive
    };
    const dT = totals.debit.printed != null ? totals.debit.printed : totals.debit.total;
    const cT = totals.credit.printed != null ? totals.credit.printed : totals.credit.total;
    totals.net = dT != null && cT != null ? cT - dT : null;             // credited − debited
    totals.byReason = {};
    ['missing', 'qty', 'rate', 'scheme', 'gst', 'extra', 'other'].forEach(k => {
      const rs = rows.filter(r => r.status !== 'ok' && r.effects && r.effects[k] != null && (k === 'missing' || k === 'extra' || k === 'other' || r.diffs.includes(k)));
      // "other" (rounding) keeps every paisa so the reasons add up exactly, but only counts lines off by 50 paise or more
      totals.byReason[k] = { lines: k === 'other' ? rs.filter(r => Math.abs(r.effects.other) >= 0.5).length : rs.length,
        amount: sum(rs, r => r.effects[k]) || 0 };
    });
    return { rows, totals, links: referenceLinks(debitNotes, creditNotes), D, C };
  }

  /* ---------- reading a debit note exported as a spreadsheet (e.g. Marg's purchase-return print) ---------- */
  function csvSplit(line) {
    const out = []; let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
      else if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
    }
    out.push(cur); return out;
  }
  const COLS = [
    ['gstamt', /^GST\s*AMOUNT$|^GST\s*%?\s*AMOUNT$/],          // Marg: "5.00   160.07" = GST % and line amount
    ['name', /^(ITEM\s*DESCRIPTION|ITEM\s*NAME|PRODUCT(\s*NAME)?|DESCRIPTION|PARTICULARS|ITEM)$/],
    ['batch', /^BATCH(\s*NO\.?)?$/], ['expiry', /^EXP(\.|IRY)?(\s*DATE)?$/], ['qty', /^(QTY|QUANTITY)\.?$/],
    ['free', /^(FREE|SCH\.?\s*QTY|BONUS)$/], ['mrp', /^M\.?\s*R\.?\s*P\.?$/], ['rate', /^(RATE|PTS|PUR\.?\s*RATE|NET\s*RATE)$/],
    ['disc', /^(DISC|DISC\s*%|SCHEME\s*%|SCH\s*%)$/], ['gst', /^(GST|GST\s*%|TAX\s*%)$/],
    ['amount', /^(AMOUNT|VALUE|TAXABLE(\s*VALUE)?|NET\s*AMOUNT|TOTAL)$/],
  ];
  /** Strip printer control codes (ESC + letter) that Marg leaves in its Excel prints. */
  function cleanSheetText(t) { return String(t || '').replace(/\u001b[\s\S]/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ''); }

  /**
   * Spreadsheet text ("### Sheet:" blocks of CSV, as the page makes it) → one debit note in the shape
   * /api/extract?doc=note returns, or null if no item table with Item / Batch / Qty / Rate columns is found.
   */
  function parseSheetNote(text) {
    const lines = cleanSheetText(text).split(/\r?\n/);
    let cols = null; const items = [];
    for (const line of lines) {
      const cells = csvSplit(line).map(c => c.trim());
      const up = cells.map(c => c.toUpperCase().replace(/\s+/g, ' '));
      const map = {};
      up.forEach((c, i) => { const hit = COLS.find(([, re]) => re.test(c)); if (hit && map[hit[0]] == null) map[hit[0]] = i; });
      if (map.name != null && map.qty != null && (map.rate != null || map.amount != null || map.gstamt != null)) { cols = map; continue; }
      if (!cols) continue;
      const get = k => (cols[k] == null ? '' : cells[cols[k]] || '');
      const name = get('name'), qty = num(get('qty'));
      if (!name || qty == null || !/[A-Za-z]/.test(name)) continue;
      if (/\b(SUB\s*TOTAL|TOTAL|GRAND|CARRY|BROUGHT|C\/F|B\/F)\b/i.test(cells.join(' '))) continue;
      let gst = num(get('gst')), amount = num(get('amount'));
      const ga = get('gstamt').match(/^(\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)$/);
      if (ga) { gst = Number(ga[1]); amount = Number(ga[2]); } else if (get('gstamt') && gst == null) gst = num(get('gstamt'));
      const exp = get('expiry').match(/^(\d{1,2})[\/-](\d{2,4})$/);
      items.push({ name, pack: '', batch: get('batch'), expiry: exp ? exp[1].padStart(2, '0') + '/' + (exp[2].length === 2 ? '20' + exp[2] : exp[2]) : get('expiry'),
        mrp: num(get('mrp')), rate: num(get('rate')), net_rate: null, qty, free: num(get('free')) || 0,
        scheme_pct: num(get('disc')), scheme_value: null, gst_rate: gst, taxable_value: amount, gst_amount: null, line_total: null, ref_invoice: '' });
    }
    if (!items.length) return null;
    const flat = cleanSheetText(text).replace(/[",]/g, ' ');
    const no = flat.match(/(?:P\s*\.?\s*R|D\s*\.?\s*N|DEBIT\s*NOTE|RETURN|CREDIT\s*NOTE|C\s*\.?\s*N)\s*\.?\s*NO\s*\.?\s*:?\s*([A-Z0-9][A-Z0-9\/-]{2,})/i);
    const dt = flat.match(/DATE\s*:?\s*(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/i);
    const tv = flat.match(/(?:TOTAL\s+VALUE|GRAND\s+TOTAL|NET\s+AMOUNT|NET\s+PAYABLE)\s*:?\s*(?:RS\.?)?\s*(\d+(?:\.\d+)?)/i);
    const st = flat.match(/SUB\s*TOTAL\s*:?\s*(\d+(?:\.\d+)?)/i);
    return {
      note_type: 'debit_note', note_no: no ? no[1] : '',
      note_date: dt ? (dt[3].length === 2 ? '20' + dt[3] : dt[3]) + '-' + dt[2].padStart(2, '0') + '-' + dt[1].padStart(2, '0') : '',
      issuer_name: '', issuer_gstin: '', party_name: '', party_gstin: '', references: [], reason: '',
      taxable_total: st ? Number(st[1]) : null, gst_total: null, grand_total: tv ? Number(tv[1]) : null, items,
    };
  }

  const api = { parseSheetNote, cleanSheetText, compareNotes, notesToLines, pairLines, compareLines, nameScore, nameTokens, batchKey, referenceLinks, TOL };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MatchCore = api;
})(typeof window !== 'undefined' ? window : this);
