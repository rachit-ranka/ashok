# AIOCD web converter

`/aiocd/app` turns a supplier invoice (PDF, including scanned PDFs, or a CSV / Excel export) into an
AIOCD CSV for Marg. It uses the same pipeline as the Gmail automation (`gmail-automation/`):

```
browser: PDF as is, CSV/Excel → CSV text (SheetJS)
   └─► POST /api/extract  (Vercel function, api/extract.js)
          └─► Gemini: same response schema + prompt as Gemini.gs (api/_gemini.js)
   ◄── invoice JSON (one or more invoices)
browser: convertInvoice_ + validate_ (verbatim copy of Convert.gs) → OK / REVIEW checks
       → editable grid → AIOCD writer (Aiocd.gs is a copy of it) → <invoice>_aiocd.csv
```

The endpoint is open to anyone on the site. Every request is counted (see Usage).

## Vercel setup (once)

In the Vercel project → **Settings → Environment Variables** (Production, and Preview if you test there):

| Variable | Required | Value |
|---|---|---|
| `GEMINI_API_KEY` | yes | A key from <https://aistudio.google.com/apikey>, on a **billing-enabled** project (on the free tier Google may use the invoices to improve its products). |
| `USAGE_TOKEN` | for the usage page | Any long random string, e.g. the output of `openssl rand -hex 24`. You type it on `/aiocd/usage`. |
| `GEMINI_MODEL` | no | Default `gemini-3.1-flash-lite`, as in the automation. If it is retired, the newest Flash-Lite is used. |
| `AIOCD_LIMIT_PER_IP_DAY` | no | Conversions per visitor (IP) per day. Default `100`; `0` = no limit. |
| `AIOCD_LIMIT_TOTAL_DAY` | no | Conversions per day for the whole site. Default `0` = no limit. A cap on your Gemini bill. |
| `GEMINI_PRICE_IN` / `GEMINI_PRICE_OUT` | no | US$ per million tokens, for the cost estimate. Defaults `0.25` / `1.50` (Flash-Lite). |
| `GEMINI_SERVICE_TIER` | no | `priority` only if the standard quota is stuck at 0 (see the automation README). |

**Usage storage:** Vercel project → **Storage → Create / Connect → Upstash for Redis** (free plan is
plenty) and connect it to this project. That adds `KV_REST_API_URL` and `KV_REST_API_TOKEN`.
Without it, conversions still work and each request is written to the function log, but there are
no per-visitor limits and the usage page stays empty.

Redeploy after changing variables.

## Usage

Open **/aiocd/usage** and enter the `USAGE_TOKEN`. It shows, per day (India time): requests, OK /
failed / limited, distinct visitors, invoices and line items read, Gemini tokens and the estimated
cost; and the last 200 requests with time, country, file type and size, model, tokens, cost and any
error.

Only metadata is kept: never the file or anything read from it. Visitors are identified by a salted
hash of their IP address. The last 5000 requests and 400 days of daily counters are kept.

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

Serves the site and the `/api` functions at <http://localhost:8124/aiocd/app>. Put the variables
above in `.env.local` (git-ignored) as `KEY=value` lines; at least `GEMINI_API_KEY`.

Tests (no keys needed):

```bash
node aiocd/gmail-automation/test/parity.test.js
```

```bash
node tests/api.test.js
```

The first checks the web converter runs the same code as the automation; the second runs the API
against a fake Gemini and a fake Redis.
