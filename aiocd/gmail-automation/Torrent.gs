/* ============================================================
   TORRENT — Torrent doesn't email invoices: it publishes an AIOCD CSV per invoice on its portal
   (tplapp.com → "All Invoice"). Those files are not import-ready:
     • a T row drops its second item-code column when it's empty, so name, pack, batch, rates,
       qty and GST all shift one column left (about a third of the rows);
     • expiries lose their leading zero ("1032029" for 01-03-2029);
     • the H row puts LOCAL/CENTRAL in the wrong column, or leaves it out;
     • numbers are space-padded.

   The portal refuses every request from outside India (HTTP 403), and Apps Script runs on Google's
   US servers, so it can't download the files itself. A PowerShell script on a Windows machine in
   India (windows/TorrentUpload.ps1, run hourly by Task Scheduler) downloads each new CSV and posts it
   to this project's web app (doPost below). Here it is read with both row layouts, rewritten with the
   same AIOCD writer as the PDFs (Aiocd.gs), checked against Torrent's own row values and totals,
   emailed (or saved to Drive, per SETTINGS.output) and logged.

   Setup: run makeTorrentUploadToken() once, deploy as a web app (MANUAL.md → "Torrent"), and put
   the web app URL and the token in the Windows script's torrent-config.json.
   Settings: TORRENT_PORTAL in Config.gs.
   ============================================================ */
const TORRENT_LABEL = 'Torrent portal';

/** TORRENT_PORTAL from Config.gs over these defaults, so a Config.gs without that block still works. */
function torrentCfg_() {
  const defaults = { company: '', supCode: '', party: '', place: '', rounding: 'whole' };
  return Object.assign(defaults, typeof TORRENT_PORTAL === 'undefined' ? {} : TORRENT_PORTAL);
}

function torrentKey_(invNo) { return 'TORRENT:' + invNo; }

/** Create (or replace) the secret the Windows script must send with every upload, and print it. */
function makeTorrentUploadToken() {
  const token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  PropertiesService.getScriptProperties().setProperty('TORRENT_UPLOAD_TOKEN', token);
  console.log('New upload token (copy it into torrent-config.json on the Windows machine as "uploadToken"):\n' + token);
}

function torrentTokenOk_(token) {
  const want = PropertiesService.getScriptProperties().getProperty('TORRENT_UPLOAD_TOKEN');
  return !!want && String(token || '') === want;
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** Web app GET: lets the Windows script check the URL and token (TorrentUpload.ps1 -Test). Changes nothing. */
function doGet(e) {
  const token = e && e.parameter && e.parameter.token;
  return jsonOut_(torrentTokenOk_(token) ? { ok: true, message: 'AIOCD Torrent upload is ready' } : { ok: false, error: 'bad token' });
}

/**
 * Web app POST from TorrentUpload.ps1: {token, invNo, date: 'dd-mm-yyyy', fileName, csv}.
 * Answers {ok, status}: OK / REVIEW / NO ITEMS = converted now; ALREADY = converted earlier;
 * GAVE UP = failed maxAttempts times; ERROR = failed this time (the script retries next hour).
 */
function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return jsonOut_({ ok: false, error: 'body is not JSON' }); }
  if (!torrentTokenOk_(body.token)) return jsonOut_({ ok: false, error: 'bad token' });
  const invNo = String(body.invNo || '').trim();
  if (!invNo || !body.csv) return jsonOut_({ ok: false, error: 'invNo and csv are required' });
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return jsonOut_({ ok: false, status: 'BUSY', error: 'a conversion run is in progress; try again later' });
  try {
    const sheet = logSheet_();
    const s = loadSeen_(sheet).keys[torrentKey_(invNo)];
    if (s && s.done) return jsonOut_({ ok: true, status: 'ALREADY', invNo: invNo });
    if (s && s.errors >= SETTINGS.maxAttempts) return jsonOut_({ ok: true, status: 'GAVE UP', invNo: invNo });
    const status = handleTorrentInvoice_(sheet, {
      invNo: invNo, date: String(body.date || ''), fileName: String(body.fileName || invNo + '.csv'), csv: String(body.csv),
    });
    return jsonOut_({ ok: status !== 'ERROR', status: status, invNo: invNo });
  } catch (err) {
    return jsonOut_({ ok: false, status: 'ERROR', error: String(err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

/**
 * Torrent's CSV → the same invoice shape Gemini returns for PDFs, so convertInvoice_ can write and
 * check it exactly like every other supplier. Pure (no Google services).
 * @returns {inv, company, supCode, party, place, gstType, warnings[]}
 */
function parseTorrentCsv_(text) {
  const out = { inv: { items: [] }, company: '', supCode: '', party: '', place: '', gstType: '', warnings: [] };
  const num = v => { const x = parseFloat(v); return isNaN(x) ? 0 : x; };
  let tRows = 0;
  String(text).split(/\r?\n/).forEach(line => {
    if (!line.trim()) return;
    const f = line.split(',').map(s => s.trim());
    if (f[0] === 'H') {
      out.inv.invoice_no = f[2] || '';
      const d = (f[3] || '').padStart(8, '0');
      out.inv.invoice_date = /^\d{8}$/.test(d) ? d.slice(4) + '-' + d.slice(2, 4) + '-' + d.slice(0, 2) : f[3];
      // LOCAL/CENTRAL is in column 9 in newer files and missing in older ones.
      out.gstType = f.find(v => v === 'LOCAL' || v === 'CENTRAL') || '';
      // The last three fields are always place, party code, 0 (whichever layout).
      out.place = f[f.length - 3] || '';
      out.party = f[f.length - 2] || '';
    } else if (f[0] === 'T') {
      tRows++;
      const g = torrentRow_(f);
      if (!g) { out.warnings.push('Torrent row ' + tRows + ' has an unknown layout and was left out: ' + line.slice(0, 80)); return; }
      out.supCode = out.supCode || g[1];
      out.company = out.company || g[2];
      const igst = num(g[24]);
      if (igst > 0) out.inv.is_interstate = true;
      out.inv.items.push({
        name: g[5], pack: g[6], batch: g[8],
        expiry: /^\d{7}$/.test(g[9]) ? '0' + g[9] : g[9], // Torrent drops the leading zero of day 01
        ptr: num(g[10]), pts: num(g[11]), mrp: num(g[12]),
        qty: num(g[15]), free: num(g[16]),
        discount_pct: num(g[19]), discount_value: num(g[20]), taxable_value: num(g[21]),
        gst_rate: round2(num(g[22]) + igst + num(g[26])),
        hsn: g[30] || '',
      });
    } else if (f[0] === 'F') {
      out.inv.taxable_total = num(f[1]);
      // f[21] is the exact total and f[20] Torrent's round-off: together, the payable amount.
      out.inv.grand_total = round2(num(f[21]) + num(f[20]));
    }
  });
  if (out.gstType === 'CENTRAL') out.inv.is_interstate = true;
  out.inv.seller_name = out.company;
  out.inv.seller_city = out.place;
  return out;
}

/**
 * One Torrent T row → the standard 31-column AIOCD layout, or null if it fits neither layout.
 * The standard row has two item-code columns (3 and 4); Torrent leaves out the second when it's
 * empty. The expiry (7-8 digits) followed by PTR (a number) shows which layout a row uses, and
 * the second code is one long token (e.g. TORDILZECP009000), which tells it apart from a name that
 * contains a comma (that row fits neither layout and is reported instead of being mis-read).
 */
function torrentRow_(f) {
  const isExp = v => /^\d{7,8}$/.test(v || ''), isNum = v => /^-?\d+(\.\d+)?$/.test(v || '');
  if (isExp(f[9]) && isNum(f[10]) && isNum(f[21]) && /^[A-Z0-9]{10,}$/.test(f[4] || '')) return f;
  if (isExp(f[8]) && isNum(f[9]) && isNum(f[20])) return f.slice(0, 4).concat([''], f.slice(4));
  return null;
}

/** Convert, deliver and log one uploaded invoice ({invNo, date, fileName, csv}). Returns the log status. */
function handleTorrentInvoice_(sheet, up) {
  const m = up.date.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  const base = {
    'Label': TORRENT_LABEL, 'Email date': m ? new Date(m[3] + '-' + m[2] + '-' + m[1] + 'T00:00:00+05:30') : new Date(),
    'From': 'tplapp.com (Torrent portal)', 'Subject': 'Torrent invoice ' + up.invNo + ' dated ' + up.date,
    'Attachment': up.fileName, 'Key': torrentKey_(up.invNo), 'Model': 'portal CSV',
  };
  try {
    const p = parseTorrentCsv_(up.csv);
    if (!p.inv.items.length) {
      appendLog_(sheet, Object.assign({}, base, { 'Status': 'NO ITEMS', 'Checks': p.warnings.join('\n') || 'No T rows in the file' }));
      return 'NO ITEMS';
    }
    if (p.inv.invoice_no && p.inv.invoice_no !== up.invNo) p.warnings.push('File is for invoice ' + p.inv.invoice_no + ', portal listed ' + up.invNo);
    const cfg = torrentCfg_();
    const profile = {
      company: cfg.company || p.company, supCode: cfg.supCode || p.supCode, party: cfg.party || p.party,
      place: cfg.place || p.place, gstType: cfg.gstType || p.gstType || 'auto', rounding: cfg.rounding || 'none',
    };
    const today = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
    const r = convertInvoice_(p.inv, profile, TORRENT_LABEL, SETTINGS.buyerGstin, today);
    p.warnings.forEach(w => r.checks.push(w));
    const review = r.checks.length > 0;
    const name = csvFileName_(r.H, review);
    const d = {
      inv: p.inv, r: r, name: name, blob: Utilities.newBlob(r.text, 'text/csv', name),
      status: review ? 'REVIEW' : 'OK',
    };
    const original = Utilities.newBlob(up.csv, 'text/csv', up.invNo + '_torrent_original.csv');
    const out = outputMode_();
    let file = null;
    if (out.drive) {
      const folder = companyFolder_(profile.company);
      file = folder.createFile(name, r.text, MimeType.CSV);
      if (SETTINGS.savePdfCopy) folder.createFile(original);
    }
    const threadUrl = out.email ? sendTorrentResult_(up, d, original) : '';
    appendLog_(sheet, Object.assign({}, base, {
      'Status': d.status, 'Invoice no': r.H.invNo, 'Invoice date': r.H.invDate, 'Supplier (from PDF)': p.company,
      'Items': r.items.length, 'AIOCD net total': r.totals.total, 'Invoice total': p.inv.grand_total,
      'Checks': r.checks.join('\n'),
      'CSV': file ? link_(file) : linkUrl_(threadUrl, name + ' (emailed)'),
    }));
    return d.status;
  } catch (e) {
    console.error(base['Key'] + ': ' + e.stack);
    appendLog_(sheet, Object.assign({}, base, { 'Status': 'ERROR', 'Checks': String(e.message || e) }));
    return 'ERROR';
  }
}

/** Email the converted CSV (and Torrent's original, for reference) to SETTINGS.emailTo. Returns the thread link. */
function sendTorrentResult_(up, d, original) {
  const html = '<div style="font-family:Arial,sans-serif;font-size:14px">' +
    '<p>AIOCD conversion of Torrent invoice <b>' + esc_(up.invNo) + '</b> (' + esc_(up.date) + ') from the Torrent portal.</p>' +
    resultRowsHtml_([d]) +
    '<p style="color:#777;font-size:12px">Sent automatically by the AIOCD automation. Import <b>' + esc_(d.name) +
    '</b>. Torrent\'s own file is attached for reference only; it is not import-ready. OK = matches Torrent\'s ' +
    'row values and totals; REVIEW = check the points listed before importing.</p></div>';
  const subject = (d.status === 'OK' ? '' : '[REVIEW] ') + 'Torrent invoice ' + up.invNo + ' (' + up.date + '): AIOCD CSV';
  const draft = GmailApp.createDraft(emailTo_(), subject, 'AIOCD CSV attached: ' + d.name,
    { htmlBody: html, attachments: [d.blob, original] });
  return draft.send().getThread().getPermalink();
}
