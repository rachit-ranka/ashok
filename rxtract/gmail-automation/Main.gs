/* ============================================================
   MAIN — watch Gmail labels, convert new PDFs, save to Drive, log to a Sheet.

   Run once by hand:  setup()          (asks for permissions, installs the 5-minute trigger)
   Helpers:           listMyLabels()   runNow()   rescanAll()   stopAutomation()   listGeminiModels()
                      makeTorrentUploadToken()  (Torrent.gs: invoices uploaded from the Windows script)
                      diagnoseGemini()  (which models your key can actually use, and why not)
   ============================================================ */
const LOG_HEADERS = ['Processed at', 'Status', 'Label', 'Email date', 'From', 'Subject', 'Attachment',
  'Invoice no', 'Invoice date', 'Supplier (from PDF)', 'Items', 'AIOCD net total', 'Invoice total',
  'Checks', 'CSV', 'PDF copy', 'Model', 'Key'];
const COL = {}; LOG_HEADERS.forEach((h, i) => COL[h] = i);
const DONE_STATUSES = ['OK', 'REVIEW', 'NOT INVOICE', 'NO ITEMS'];
const RUN_BUDGET_MS = 4.5 * 60 * 1000; // Apps Script hard limit is 6 min

/** One-time setup: checks config, creates Drive folder + log sheet, installs the trigger. */
function setup() {
  if (!PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY')) {
    throw new Error('Add GEMINI_API_KEY under Project Settings → Script properties first.');
  }
  const labels = Object.keys(COMPANIES);
  if (!labels.length) throw new Error('COMPANIES in Config.gs is empty. Run listMyLabels() and add your labels.');
  const missing = labels.filter(l => !GmailApp.getUserLabelByName(l));
  if (missing.length) throw new Error('These labels were not found in Gmail: ' + missing.join(', ') + ' (names must match exactly; run listMyLabels()).');
  console.log('Gemini model: ' + resolveModel_());
  console.log('Drive folder: ' + rootFolder_().getUrl());
  console.log('Log sheet:    ' + logSheet_().getParent().getUrl());
  const out = outputMode_();
  console.log('Output:       ' + [out.email ? 'email to ' + emailTo_() : '', out.drive ? 'Drive folders' : ''].filter(Boolean).join(' + '));
  console.log('Torrent:      ' + (PropertiesService.getScriptProperties().getProperty('TORRENT_UPLOAD_TOKEN')
    ? 'upload token set; CSVs arrive from the Windows script' : 'no upload token yet (run makeTorrentUploadToken)'));
  stopAutomation();
  ScriptApp.newTrigger('processNewInvoices').timeBased().everyMinutes(5).create();
  console.log('✓ Watching ' + labels.length + ' label(s) every 5 minutes: ' + labels.join(', '));
}

function stopAutomation() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'processNewInvoices')
    .forEach(t => ScriptApp.deleteTrigger(t));
}

function runNow() { processNewInvoices(); }

function listMyLabels() { console.log(GmailApp.getUserLabels().map(l => l.getName()).sort().join('\n')); }

/** Send a tiny test request to each Flash model and report which ones work with this key. */
function diagnoseGemini() {
  const props = PropertiesService.getScriptProperties();
  const key = props.getProperty('GEMINI_API_KEY');
  if (!key) { console.log('✗ GEMINI_API_KEY is not set (Project Settings → Script properties).'); return; }
  console.log('Key: ...' + key.slice(-4) + '   GEMINI_MODEL property: ' + (props.getProperty('GEMINI_MODEL') || '(not set, auto)') + '   tier: ' + (SETTINGS.geminiServiceTier || 'standard'));
  const ids = listGeminiModels_()
    .filter(m => (m.supportedGenerationMethods || []).indexOf('generateContent') >= 0)
    .map(m => m.name.replace(/^models\//, ''))
    .filter(id => /^gemini-[\d.]+-flash(-lite)?$/.test(id))
    .sort((a, b) => versionOf_(b) - versionOf_(a) || a.length - b.length)
    .slice(0, 8);
  const ok = [];
  ids.forEach(id => {
    const res = UrlFetchApp.fetch(GEMINI_BASE + 'models/' + id + ':generateContent', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'x-goog-api-key': key },
      payload: JSON.stringify(withServiceTier_({ contents: [{ role: 'user', parts: [{ text: 'Reply with the word OK.' }] }] })),
    });
    const code = res.getResponseCode();
    if (code === 200) { ok.push(id); console.log('✓ ' + id + ' works'); }
    else if (code === 429) console.log('✗ ' + id + ' quota: ' + describe429_(res.getContentText()));
    else console.log('✗ ' + id + ' HTTP ' + code + ': ' + res.getContentText().slice(0, 200));
    Utilities.sleep(3000);
  });
  CacheService.getScriptCache().remove('auto_gemini_model');
  const inUse = resolveModel_();
  if (ok.length) console.log('\n→ Model in use: ' + inUse + (ok.indexOf(inUse) >= 0 ? '  ✓ works' :
    '  ✗ not working with this key. Set geminiModel in Config.gs to one of the ✓ models above.'));
  else console.log('\n→ No Flash model has quota on this key. Enable billing on its Google Cloud project, or wait for the daily reset if the limits above say PerDay.');
}

function listGeminiModels() {
  console.log(listGeminiModels_()
    .filter(m => (m.supportedGenerationMethods || []).indexOf('generateContent') >= 0)
    .map(m => m.name.replace(/^models\//, '')).join('\n'));
  console.log('Auto-selected: ' + resolveModel_());
}

/** Trigger entry point. */
function processNewInvoices() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) { console.log('Previous run still going; skipping.'); return; }
  const deadline = Date.now() + RUN_BUDGET_MS;
  const stats = { n: 0 };
  try {
    const sheet = logSheet_();
    const seen = loadSeen_(sheet);
    const props = PropertiesService.getScriptProperties();
    const since = new Date(SETTINGS.processEmailsSince + 'T00:00:00+05:30').getTime();

    // 1) Retry attachments that failed on an earlier run (fetched directly, no label scan needed).
    for (const msgId of Object.keys(seen.retry)) {
      const labelName = seen.retry[msgId];
      if (!COMPANIES.hasOwnProperty(labelName)) continue;
      let msg; try { msg = GmailApp.getMessageById(msgId); } catch (e) { continue; }
      if (!msg || !processMessage_(sheet, seen, labelName, msg, deadline, stats)) return;
    }

    // 2) Scan each label only back to its watermark (last completed scan − rescanHours).
    for (const labelName of Object.keys(COMPANIES)) {
      const label = GmailApp.getUserLabelByName(labelName);
      if (!label) { console.warn('Label not found: ' + labelName); continue; }
      const wmKey = 'WM_' + labelName;
      const wm = Number(props.getProperty(wmKey) || 0);
      const from = Math.max(since, wm - SETTINGS.rescanHours * 3600 * 1000);
      const scanStart = Date.now();
      for (let off = 0, more = true; more; off += 50) {
        const threads = label.getThreads(off, 50);
        more = threads.length === 50;
        for (const thread of threads) {
          if (thread.getLastMessageDate().getTime() < from) { more = false; break; }
          for (const msg of thread.getMessages()) {
            if (msg.getDate().getTime() < from || seen.settledMsgs[msg.getId()]) continue;
            if (!processMessage_(sheet, seen, labelName, msg, deadline, stats)) return;
          }
        }
      }
      props.setProperty(wmKey, String(scanStart));
    }

  } catch (e) {
    if (!(e instanceof GeminiRateLimit_)) throw e;
    console.warn('Paused: ' + e.message + '\nWill continue on the next run.');
  } finally {
    lock.releaseLock();
    console.log('Processed ' + stats.n + ' attachment(s).');
  }
}

/** Convert every not-yet-done PDF on one message. Returns false if the run's time budget ran out. */
function processMessage_(sheet, seen, labelName, msg, deadline, stats) {
  const atts = msg.getAttachments({ includeInlineImages: false });
  // Our own forwarded result (it carries the PDF again, plus *_aiocd.csv): never convert it, or we'd loop.
  if (atts.some(a => /_aiocd\.csv$/i.test(a.getName()))) { seen.settledMsgs[msg.getId()] = true; return true; }
  const pdfs = atts.filter(isPdf_);
  for (let i = 0; i < pdfs.length; i++) {
    const key = msg.getId() + '#' + i + '/' + pdfs.length;
    const s = seen.keys[key];
    if (s && (s.done || s.errors >= SETTINGS.maxAttempts)) continue;
    if (Date.now() > deadline) { console.log('Time budget reached; continuing next run.'); return false; }
    handleAttachment_(sheet, labelName, msg, pdfs[i], key);
    stats.n++;
  }
  seen.settledMsgs[msg.getId()] = true; // don't touch it again this run (retry pass / second label)
  return true;
}

/** Forget scan positions so the next run re-checks every labelled email since processEmailsSince
 *  (use after labelling old emails by hand). Already-converted PDFs are still skipped. */
function rescanAll() {
  const props = PropertiesService.getScriptProperties();
  Object.keys(props.getProperties()).filter(k => k.indexOf('WM_') === 0).forEach(k => props.deleteProperty(k));
  console.log('Watermarks cleared; next run rescans from ' + SETTINGS.processEmailsSince);
}

function isPdf_(att) {
  return att.getContentType() === 'application/pdf' || /\.pdf$/i.test(att.getName());
}

function handleAttachment_(sheet, labelName, msg, att, key) {
  const profile = COMPANIES[labelName] || {};
  const base = {
    'Label': labelName, 'Email date': msg.getDate(), 'From': msg.getFrom(),
    'Subject': msg.getSubject(), 'Attachment': att.getName(), 'Key': key,
  };
  let result;
  try {
    const pdf = att.copyBlob().setContentType('application/pdf');
    result = extractInvoicesFromPdf_(pdf, SETTINGS.buyerGstin);
    base['Model'] = result.model;
    // Credit notes/statements are never written as purchase CSVs, even if Gemini returned line items.
    const invoices = result.document_type === 'invoice' ? (result.invoices || []) : [];
    if (!invoices.length) {
      const st = result.document_type === 'invoice' ? 'NO ITEMS' : 'NOT INVOICE';
      appendLog_(sheet, Object.assign({}, base, { 'Status': st, 'Checks': 'Document type: ' + result.document_type }));
      return;
    }
    const out = outputMode_();
    const folder = out.drive ? companyFolder_(profile.company || labelName) : null;
    const pdfFile = out.drive && SETTINGS.savePdfCopy ? folder.createFile(pdf.setName(att.getName())) : null;
    const today = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
    const done = invoices.map(inv => {
      const r = convertInvoice_(inv, profile, labelName, SETTINGS.buyerGstin, today);
      const review = r.checks.length > 0;
      const name = csvFileName_(r.H, review);
      return {
        inv: inv, r: r, name: name, blob: Utilities.newBlob(r.text, 'text/csv', name),
        status: r.items.length ? (review ? 'REVIEW' : 'OK') : 'NO ITEMS',
        file: out.drive ? folder.createFile(name, r.text, MimeType.CSV) : null,
      };
    });
    let threadUrl = '';
    if (out.email) {
      forwardResult_(msg, att.getName(), labelName, done);
      threadUrl = msg.getThread().getPermalink();
    }
    done.forEach(d => {
      appendLog_(sheet, Object.assign({}, base, {
        'Status': d.status,
        'Invoice no': d.r.H.invNo, 'Invoice date': d.r.H.invDate, 'Supplier (from PDF)': d.inv.seller_name || '',
        'Items': d.r.items.length, 'AIOCD net total': d.r.totals.total, 'Invoice total': d.inv.grand_total,
        'Checks': d.r.checks.join('\n'),
        'CSV': d.file ? link_(d.file) : linkUrl_(threadUrl, d.name + ' (emailed)'),
        'PDF copy': pdfFile ? link_(pdfFile) : '',
      }));
    });
  } catch (e) {
    if (e instanceof GeminiRateLimit_) throw e; // not the PDF's fault: stop the run, retry next time
    console.error(key + ': ' + e.stack);
    appendLog_(sheet, Object.assign({}, base, { 'Status': 'ERROR', 'Checks': String(e.message || e) }));
  }
}

/* ---------------- Email output ---------------- */

/** SETTINGS.output → which outputs are on. Default 'email'. */
function outputMode_() {
  const o = String((typeof SETTINGS !== 'undefined' && SETTINGS.output) || 'email').toLowerCase();
  return { email: o === 'email' || o === 'both', drive: o === 'drive' || o === 'both' };
}

/** SETTINGS.emailTo, else your own address. Read via Drive (already authorised) so no extra
 *  "see your email address" permission is needed. */
function emailTo_() {
  const set = String(SETTINGS.emailTo || '').trim();
  if (set) return set;
  const owner = DriveApp.getRootFolder().getOwner();
  const me = owner && owner.getEmail();
  if (!me) throw new Error('Could not read your email address. Set emailTo in Config.gs.');
  return me;
}

/**
 * Forward the supplier's email (Gmail includes its original PDF) to SETTINGS.emailTo with the AIOCD
 * CSV(s) attached and a short summary on top. Never goes back to the supplier.
 */
function forwardResult_(msg, attName, labelName, done) {
  const html = '<div style="font-family:Arial,sans-serif;font-size:14px">' +
    '<p>AIOCD conversion of <b>' + esc_(attName) + '</b> (' + esc_(labelName) + ')</p>' + resultRowsHtml_(done) +
    '<p style="color:#777;font-size:12px">Sent automatically by the AIOCD automation. OK = matches the printed totals; ' +
    'REVIEW = check the points listed before importing.</p></div>';
  try {
    msg.forward(emailTo_(), { htmlBody: html, attachments: done.map(d => d.blob) });
  } catch (e) {
    // Gmail's daily sending limit isn't the PDF's fault: pause and continue on a later run.
    if (/too many times|limit exceeded/i.test(e.message)) throw new GeminiRateLimit_('Gmail sending limit reached: ' + e.message);
    throw e;
  }
}

function esc_(v) {
  return String(v == null ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/** One summary paragraph per converted invoice: status, file name, totals and the checks to look at. */
function resultRowsHtml_(done) {
  const esc = esc_;
  const money = v => (v === '' || v == null || isNaN(Number(v))) ? '–' : '₹' + Number(v).toFixed(2);
  const color = { OK: '#137333', REVIEW: '#b06000', 'NO ITEMS': '#a50e0e' };
  return done.map(d => {
    const checks = d.r.checks.length
      ? '<ul style="margin:4px 0 0 18px;padding:0">' + d.r.checks.map(c => '<li>' + esc(c) + '</li>').join('') + '</ul>' : '';
    return '<p style="margin:10px 0"><b style="color:' + (color[d.status] || '#000') + '">' + esc(d.status) + '</b> &nbsp;' +
      '<b>' + esc(d.name) + '</b><br>Invoice ' + esc(d.r.H.invNo || '?') + ' dated ' + esc(d.r.H.invDate || '?') +
      ' · ' + esc(d.inv.seller_name || '') + ' · ' + d.r.items.length + ' item(s)<br>' +
      'AIOCD net total ' + money(d.r.totals.total) + ' · invoice total ' + money(d.inv.grand_total) + checks + '</p>';
  }).join('');
}

/* ---------------- Drive + log sheet ---------------- */

function rootFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = SETTINGS.driveFolderId || props.getProperty('ROOT_FOLDER_ID');
  if (id) return DriveApp.getFolderById(id);
  const it = DriveApp.getRootFolder().getFoldersByName('AIOCD');
  const f = it.hasNext() ? it.next() : DriveApp.getRootFolder().createFolder('AIOCD');
  props.setProperty('ROOT_FOLDER_ID', f.getId());
  return f;
}

function companyFolder_(name) {
  const root = rootFolder_();
  const clean = String(name).replace(/[\/\\]/g, '-').trim() || 'Unknown';
  const it = root.getFoldersByName(clean);
  return it.hasNext() ? it.next() : root.createFolder(clean);
}

function logSheet_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('LOG_SHEET_ID');
  if (id) { try { return SpreadsheetApp.openById(id).getSheets()[0]; } catch (e) { /* deleted: recreate */ } }
  const ss = SpreadsheetApp.create('AIOCD Conversion Log');
  DriveApp.getFileById(ss.getId()).moveTo(rootFolder_());
  const sh = ss.getSheets()[0];
  sh.setName('Log');
  sh.getRange(1, 1, 1, LOG_HEADERS.length).setValues([LOG_HEADERS]).setFontWeight('bold');
  sh.setFrozenRows(1);
  sh.setColumnWidth(COL['Checks'] + 1, 380);
  props.setProperty('LOG_SHEET_ID', ss.getId());
  return sh;
}

/**
 * Read the log so each attachment is converted once.
 *   keys[msgId#i/n]  → {done, errors}
 *   settledMsgs[id]  → every PDF on the message is done or gave up (skip without downloading)
 *   retry[id]        → label, for messages with a failed PDF that still has attempts left
 */
function loadSeen_(sheet) {
  const seen = { keys: {}, settledMsgs: {}, retry: {} };
  const n = sheet.getLastRow() - 1;
  if (n <= 0) return seen;
  const rows = sheet.getRange(2, 1, n, LOG_HEADERS.length).getValues();
  const labelOf = {};
  rows.forEach(r => {
    const k = String(r[COL['Key']] || ''); if (!k) return;
    const s = seen.keys[k] || (seen.keys[k] = { done: false, errors: 0 });
    if (DONE_STATUSES.indexOf(r[COL['Status']]) >= 0) s.done = true;
    // Quota (429) errors logged by older versions aren't the PDF's fault: don't count them.
    if (r[COL['Status']] === 'ERROR' && !/HTTP 429/.test(r[COL['Checks']])) s.errors++;
    labelOf[k.split('#')[0]] = r[COL['Label']];
  });
  const perMsg = {};
  Object.keys(seen.keys).forEach(k => {
    const m = k.match(/^(.+)#(\d+)\/(\d+)$/); if (!m) return;
    const id = m[1], total = Number(m[3]), s = seen.keys[k];
    const p = perMsg[id] || (perMsg[id] = { total: total, settled: 0 });
    if (s.done || s.errors >= SETTINGS.maxAttempts) p.settled++;
    else seen.retry[id] = labelOf[id];
  });
  Object.keys(perMsg).forEach(id => { if (perMsg[id].settled >= perMsg[id].total) seen.settledMsgs[id] = true; });
  return seen;
}

function appendLog_(sheet, obj) {
  obj['Processed at'] = new Date();
  sheet.appendRow(LOG_HEADERS.map(h => {
    const v = obj[h];
    if (v === undefined || v === null) return '';
    // Email subjects/names starting with = + - @ would otherwise be run as sheet formulas.
    if (typeof v === 'string' && h !== 'CSV' && h !== 'PDF copy' && /^[=+\-@]/.test(v)) return "'" + v;
    return v;
  }));
}

function linkUrl_(url, text) {
  if (!url) return text;
  return '=HYPERLINK("' + url + '","' + String(text).replace(/"/g, '') + '")';
}

function link_(file) {
  return '=HYPERLINK("' + file.getUrl() + '","' + file.getName().replace(/"/g, '') + '")';
}
