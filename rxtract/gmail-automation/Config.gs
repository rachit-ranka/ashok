/* ============================================================
   CONFIG — the only file you normally need to edit.
   ============================================================

   COMPANIES: one entry per Gmail label to watch.
   The key must match the Gmail label name EXACTLY (run listMyLabels() to see them;
   nested labels look like "Suppliers/Cipla").

   Every field is optional. These fill the same AIOCD header fields you see on the
   converter web page:
     company   AIOCD company name (T field 2)         default: the label name
     supCode   Supplier short code (T field 1)        e.g. 'SNF'
     party     Party code in your ERP (H field 14)    e.g. '695'
     place     Place / city (H field 13)              default: seller city read from the PDF
     gstType   'LOCAL' | 'CENTRAL' | 'auto'           default 'auto' (compares GSTIN state codes)
     rounding  'none' | 'whole'                       default 'none' (keep paise)
     packToStrips  true for suppliers that bill per BOX while you enter per STRIP (e.g. GSK).
               Strips per box come from the pack in the product name ("... TAB 10X6" → 10):
               qty and free are multiplied by it; MRP, PTR and PTS are divided by it.
               Rows with no such pack in the name are left per box and flagged REVIEW.
     schemeAsFree  true to enter a scheme/discount as FREE goods, like the web converter's GSK import:
               free += round(qty × disc%), billed qty −= that, discount 0. (Applied after packToStrips.)
               Zero-price free rows are merged into the paid row with the same batch.
*/
const COMPANIES = {
  //'Purchase Invoices/A. Menarini Invoice':          { company: 'A.MENARINI',               supCode: '', party: '' },
  //'Purchase Invoices/Alembic Invoice':              { company: 'ALEMBIC',                  supCode: '', party: '' },
  //'Purchase Invoices/Alkem Invoice':                { company: 'ALKEM',                    supCode: '', party: '' },
  //'Purchase Invoices/Arrient Invoice':              { company: 'ARRIENT HEALTHCARE',       supCode: '', party: '' },
  //'Purchase Invoices/Blue Cross Invoice':           { company: 'BLUE CROSS',               supCode: '', party: '' },
  'Purchase Invoices/Boehringer Invoice':           { company: 'BOEHRINGER INGELHEIM',     supCode: '', party: '' },
  //'Purchase Invoices/British Bio. Invoice':         { company: 'BRITISH BIOLOGICALS',      supCode: '', party: '' },
  //'Purchase Invoices/Cavin Invoice':                { company: 'CAVIN PHARMACEUTICALS',    supCode: '', party: '' },
  'Purchase Invoices/Cipla Invoice':                { company: 'CIPLA LTD',                supCode: '', party: '' },
  'Purchase Invoices/Depson Invoice':               { company: 'DEPSONS PHARMA',           supCode: '', party: '' },
  //'Purchase Invoices/Finecure Invoice':             { company: 'FINECURE PHARMACEUTICALS', supCode: '', party: '' },
  'Purchase Invoices/GSK Invoice':                  { company: 'GSK',                      supCode: '', party: '', packToStrips: true, schemeAsFree: true },
  //'Purchase Invoices/Himalaya Invoice':             { company: 'HIMALAYA WELLNESS',        supCode: '', party: '' },
  //'Purchase Invoices/Indoco Invoice':               { company: 'INDOCO REMEDIES',          supCode: '', party: '' },
  'Purchase Invoices/Jagsonpal Invoice':            { company: 'JAGSONPAL',                supCode: '', party: '' },
  'Purchase Invoices/Lupin Invoices':               { company: 'LUPIN LIMITED',            supCode: '', party: '' },
  'Purchase Invoices/Medisage Invoice':             { company: 'MEDISAGE',                 supCode: '', party: '' },
  //'Purchase Invoices/Neo Life Invoice':             { company: 'NEO LIFE SCIENCES',        supCode: '', party: '' },
  'Purchase Invoices/RPG Invoices':                 { company: 'RPG LIFE SCIENCE',         supCode: '', party: '' },
  'Purchase Invoices/Shivom - Rosswelt Invoices':   { company: 'ROSSWELT BIOSCIENCES',     supCode: '', party: '' },
  //'Purchase Invoices/Synchem Invoice':              { company: 'SYNCHEM PHARMACEUTICALS',  supCode: '', party: '' },
  //'Purchase Invoices/Torrent Invoice':              { company: 'TORRENT',                  supCode: '', party: '' },
  //'Purchase Invoices/Wallace Invoice':              { company: 'WALLACE',                  supCode: '', party: '' },
};

/* TORRENT_PORTAL: Torrent publishes its invoices as CSVs on its portal (tplapp.com, "All Invoice")
   instead of emailing them. A script on a Windows machine in India downloads them and uploads them
   here; they are fixed, rewritten in AIOCD format and emailed like the PDFs (see Torrent.gs).
     company / supCode / party / place   '' = keep the values in Torrent's file
                                         ('TORRENT PHARMACEUTICALS LTD.' / 'TOR' / '000' / 'INDORE')
     rounding   'whole' = payable rounded to the rupee, as on Torrent's bill (their round-off column)
*/
const TORRENT_PORTAL = {
  company: '', supCode: '', party: '', place: '',
  rounding: 'whole',
};

const SETTINGS = {
  // Your firm's GSTIN (the buyer). Used to tell seller and buyer apart and to decide LOCAL vs CENTRAL.
  buyerGstin: '23AAZFA9766E1ZW',

  // Only emails received on/after this date are converted. Move it back to backfill older invoices.
  processEmailsSince: '2026-12-13',

  // Where the converted CSVs go:
  //   'email' = forward the supplier's email (with its PDF) plus the CSV(s) to emailTo, in the same
  //             Gmail conversation, with an OK / REVIEW summary on top. Nothing is saved in Drive.
  //   'drive' = save CSV (and PDF copy) in Google Drive folders, AIOCD/<Company>/.
  //   'both'  = do both.
  // The log sheet is always kept in Drive (it is how the script remembers what it has done).
  output: 'email',

  // Who receives the forwarded email. '' = your own Gmail address (the account running the script).
  // Never the supplier.
  emailTo: '',

  // Google Drive folder that receives AIOCD/<Company>/... files.
  // Leave '' to auto-create a folder named "AIOCD" in My Drive.
  driveFolderId: '',

  // (drive/both only) Keep a copy of the source PDF next to each CSV.
  savePdfCopy: true,

  // Each run only looks at emails newer than the previous scan, minus this many hours,
  // so a label you add to an email by hand within this window is still picked up.
  // For older emails, label them and run rescanAll() once.
  rescanHours: 24,

  // Give up on an attachment after this many failed attempts (it stays in the log as ERROR).
  // Gemini quota errors (HTTP 429) don't count: the run just pauses until the next one.
  maxAttempts: 3,

  // Minimum seconds between Gemini requests, to stay under your per-minute quota.
  // 20 = at most 3 PDFs a minute. Raise it if you still see 429s; lower it on a paid tier.
  geminiCallGapSeconds: 20,

  // Gemini model used for every PDF. 'gemini-3.1-flash-lite' is the cheapest one that works on this
  // key (about $0.25 / $1.50 per million input/output tokens vs $0.75 / $3.75 for gemini-3.8-flash).
  // If it is retired, the script falls back to the newest Flash-Lite automatically.
  // '' = use the newest Flash model (more accurate on difficult layouts, but costs more).
  geminiModel: 'gemini-3.1-flash-lite',

  // Optional Gemini service tier sent with every request: '' = standard (cheapest).
  // 'priority' costs more but uses a separate quota; it can help if the standard per-minute
  // quota of a project is stuck at 0 (HTTP 429 with quota_limit_value "0").
  geminiServiceTier: '',

  // Tolerances used when cross-checking Gemini's numbers against the invoice's printed totals (₹).
  rowTolerance: 1.0,
  totalTolerance: 2.0,
};

/* Secrets live in Project Settings → Script properties, never in code:
     GEMINI_API_KEY  (required)  your key from https://aistudio.google.com/apikey
     GEMINI_MODEL    (optional)  only used when SETTINGS.geminiModel is ''. Prefer geminiModel above.
*/
