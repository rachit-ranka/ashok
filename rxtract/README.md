# AIOCD web converter

`/rxtract/convert` turns a supplier invoice (PDF, including scanned PDFs, or a CSV / Excel export) into an
AIOCD CSV for Marg. It uses the same pipeline as the Gmail automation (`gmail-automation/`):

```
browser: PDF as is, CSV/Excel → CSV text (SheetJS)
   └─► POST /api/extract  (Vercel function, api/extract.js)
          └─► Gemini: same response schema + prompt as Gemini.gs (api/_gemini.js)
   ◄── invoice JSON (one or more invoices)
browser: convertInvoice_ + validate_ (verbatim copy of Convert.gs) → OK / REVIEW checks
       → editable grid → AIOCD writer (Aiocd.gs is a copy of it) → <invoice>_aiocd.csv
```

The endpoint is open to anyone on the site. Spending is capped by the limits set on the Gemini API
key itself (Google AI Studio / Cloud console).

## Debit note ↔ credit note match (`/rxtract/match`)

Compares the debit note we raise (usually an Excel export, or a PDF) with the credit note the
company sends back (PDF), and lists every difference in qty, free qty, rate, scheme, GST % and
amount, with its rupee effect, plus lines not credited and credited lines not in our note.

```
browser: each file as for the converter (PDF as is, Excel/CSV → text)
   └─► POST /api/extract?doc=note&side=debit|credit   (NOTE_SCHEMA + notePrompt in api/_gemini.js)
   ◄── {notes[]}
browser: MatchCore.compareNotes (rxtract/match-core.js): same batch + product → summed per side →
       paired (batch first, then name) → compared → table + CSV
```

Amounts are signed credited − debited: **negative = credited short, positive = credited extra**. Each line's
difference is split by reason (not credited, qty, rate, scheme/deduction, GST, other). Step 4 has one table per
reason with a Copy button (pastes as a table into Gmail/Outlook, as rows into Excel); step 5 prints an A4 or A5
checked slip with the summary by reason, the differing lines, a remarks box and Reviewer 1 / Reviewer 2 signatures.

Several files per side are fine (e.g. one credit note against two debit notes). Wrong pairings can
be undone and re-paired on the page. Strips vs boxes (qty × k, rate ÷ k, same amount) is recognised
and not reported as a difference. Tolerances are in `TOL` in match-core.js.

## Vercel setup (once)

In the Vercel project → **Settings → Environment Variables** (Production, and Preview if you test there):

| Variable | Required | Value |
|---|---|---|
| `GEMINI_API_KEY` | yes | A key from <https://aistudio.google.com/apikey>, on a **billing-enabled** project (on the free tier Google may use the invoices to improve its products). |
| `GEMINI_MODEL` | no | Default `gemini-3.1-flash-lite`, as in the automation. If it is retired, the newest Flash-Lite is used. |
| `GEMINI_PRICE_IN` / `GEMINI_PRICE_OUT` | no | US$ per million tokens, for the cost estimate in the log. Defaults `0.25` / `1.50` (Flash-Lite). |
| `GEMINI_SERVICE_TIER` | no | `priority` only if the standard quota is stuck at 0 (see the automation README). |

Redeploy after changing variables.

## Usage

`/rxtract/usage` (enter the `USAGE_TOKEN`) lists every conversion: the firm billed, the supplier, a salted
hash of the IP, file type, status and cost. **View** on a row shows the products read from the invoice and
whether the lines add up to the printed taxable total. These details are deleted after 90 days
(`DETAIL_DAYS` in `api/_usage.js`); the list keeps the latest 5000 requests. The uploaded file is never kept,
and the match page's notes are only counted. If what is kept changes, update the privacy wording in
`convert.html` and `index.html` too.

Each conversion also writes one `aiocd-usage {...}` line to the Vercel function log (project → **Logs**):
time, country, a salted hash of the IP, file type and size, invoices and items read, the party billed, status,
model, tokens and estimated cost. Never the file, the supplier or the line items. Vercel keeps these logs only
briefly, so for spend over time use the Gemini key's usage page in Google AI Studio.

(This needs **Upstash for Redis**, connected under Vercel → Storage, which adds
`KV_REST_API_URL` / `KV_REST_API_TOKEN`. With it the code also keeps daily counters, enforces
`AIOCD_LIMIT_PER_IP_DAY` / `AIOCD_LIMIT_TOTAL_DAY`, and fills the `/rxtract/usage` page, which needs
a `USAGE_TOKEN` variable.)

## Limits

- 4 MB per file (Vercel's request limit is 4.5 MB). Large scans: split the PDF or rescan at a lower
  resolution.
- 60 s per request (`vercel.json`). Multi-page invoices usually take 5–30 s.
- Supplier profiles (short code, party code, place, rounding, box→strip, scheme→free) are saved
  in the browser per seller GSTIN. GSK (`23AAACG4414B1ZG`) defaults to box→strip and scheme→free,
  as in the automation's `Config.gs`.

## Local testing

```bash
node scripts/dev-server.js
```

Serves the site and the `/api` functions at <http://localhost:8124/rxtract/convert>. Put the variables
above in `.env.local` (git-ignored) as `KEY=value` lines; at least `GEMINI_API_KEY`.

Tests (no keys needed):

```bash
node rxtract/gmail-automation/test/parity.test.js
```

```bash
node tests/api.test.js
```

```bash
node tests/match.test.js
```

The first checks the web converter runs the same code as the automation; the second runs the API
against a fake Gemini and a fake Redis.
