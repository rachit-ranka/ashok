# AIOCD Gmail automation

> Full feature list, every function and setting explained: see [MANUAL.md](MANUAL.md).

Watches your per-company Gmail labels. When a supplier invoice PDF arrives, it is read by
Gemini, converted to the AIOCD H/T/F CSV (using the **same writer as the web converter**),
and **forwarded to you in the same Gmail conversation** with the CSV attached (or saved to Google
Drive: `output` setting). Runs every 5 minutes inside your Google account. No server needed.

```
Gmail label "Cipla" ──► Gemini reads PDF ──► AIOCD writer ──► Fwd in same thread: PDF + SI-0091_aiocd.csv
                                    │                                  (summary: OK / REVIEW + checks)
                                    └──► cross-checks ──► Log sheet: OK / REVIEW / ERROR
```

## Setup (about 10 minutes, once)

1. **Gemini API key**: create one at <https://aistudio.google.com/apikey>.
   Use a key on a *paid* (billing-enabled) project. On Google's free tier, prompts and files
   may be used to improve Google's products, and these are your purchase invoices.
2. **Create the script**: go to <https://script.google.com> → *New project*, name it "AIOCD automation".
3. **Add the files**: create one script file per `.gs` file here (`Config`, `Aiocd`, `Convert`,
   `Gemini`, `Main`, `Torrent`) and paste each one in. Replace the default `Code.gs`.
   Optional: *Project Settings → Show "appsscript.json"* and paste `appsscript.json` (sets India time zone).
4. **Store the key**: *Project Settings → Script properties → Add*: `GEMINI_API_KEY` = your key.
   Torrent's invoices come from its portal, which only answers requests from India, so they're
   downloaded by `windows/TorrentUpload.ps1` on a Windows machine in India. See MANUAL.md → "Set up Torrent".
5. **Map your labels**: select `listMyLabels` in the function dropdown, click *Run*, and copy your
   company label names from the log. Add them to `COMPANIES` in `Config.gs`:
   ```js
   const COMPANIES = {
     'Cipla': { company: 'CIPLA', supCode: 'CPL', party: '695', place: 'INDORE' },
     'Lupin': { company: 'LUPIN', rounding: 'whole' },
   };
   ```
   Use the same values you'd type into the web converter's header fields. Check
   `buyerGstin` and `processEmailsSince` in `SETTINGS`.
6. **Start it**: run `setup`. Google will ask you to approve access to Gmail, Drive, Sheets and
   external requests. `setup` checks every label exists, creates the `AIOCD` Drive folder and the
   **AIOCD Conversion Log** sheet, and installs the 5-minute trigger.

To test immediately instead of waiting 5 minutes, run `runNow`.

## Daily use

Open the **AIOCD Conversion Log** sheet (in the `AIOCD` Drive folder). One row per invoice:

| Status | Meaning |
|---|---|
| **OK** | All cross-checks passed. The CSV is ready to import. |
| **REVIEW** | The CSV was written as `CHECK_<invoice>_aiocd.csv`. The *Checks* column says what to look at (e.g. qty×rate doesn't match the printed taxable value, totals differ, missing batch/expiry). Fix it in the web converter, or edit the CSV. |
| **NOT INVOICE** | The PDF was a statement, order or credit note, so it was skipped. |
| **NO ITEMS** | It is an invoice, but no line items could be read. Use the web converter for it. |
| **ERROR** | Gemini, Gmail or Drive failed. It's retried on the next runs, up to `maxAttempts` (3). |

Every CSV is cross-checked against the invoice itself: each row's qty × rate − discount is
compared with the printed taxable value, and the totals with the printed taxable/net totals.
An OK means Gemini's numbers agree with the invoice's own arithmetic.

## Helpers

| Function | Use |
|---|---|
| `listMyLabels` | Print all Gmail label names. |
| `runNow` | Process new mail immediately. |
| `rescanAll` | After labelling *old* emails by hand. The next run re-checks everything since `processEmailsSince`. Already-converted PDFs are still skipped. |
| `listGeminiModels` | Show available models and the one in use. Choose the model with `geminiModel` in `Config.gs` (default: the cheapest, `gemini-3.1-flash-lite`). |
| `stopAutomation` | Remove the 5-minute trigger. |

## Sync with GitHub (clasp)

The code in this folder (in git/GitHub) is the master copy. Google's `clasp` tool copies it to
Apps Script, so you never paste files by hand. Only the `.gs` files and `appsscript.json` are
uploaded (see `.claspignore`); tests and docs stay in git.

**One-time setup** (sign in as the Google account that **owns the script**):
1. Open <https://script.google.com/home/usersettings> and switch **Google Apps Script API** on.
2. In the Apps Script editor, go to ⚙️ **Project Settings → IDs → Script ID**, copy it, and put
   it in `.clasp.json` in place of `PASTE_SCRIPT_ID_HERE`.
3. In Terminal, from this folder (`rxtract/gmail-automation`), run
   `npx @google/clasp@3 login`. A browser window opens. Choose the script's account and allow
   access. The login is saved on your computer (`~/.clasprc.json`), not in the repo.

**Everyday commands** (run from `rxtract/gmail-automation`):

| Command | Direction | What it does |
|---|---|---|
| `npx @google/clasp@3 push` | git → Apps Script | Replaces the Apps Script code with this folder's `.gs` files. If it asks about overwriting the manifest, answer **y**. |
| `npx @google/clasp@3 pull` | Apps Script → git | Overwrites this folder's `.gs` files with what's in Apps Script. Use it after editing in the browser, then check `git diff` and commit. |
| `npx @google/clasp@3 show-file-status` | — | Lists which files `push` would upload. |

Rules of thumb:
- Make changes in git, then `push`. If you edited something in the browser (e.g. Config.gs),
  `pull` **before** your next `push`, or the browser edit is overwritten.
- `push` deletes Apps Script files that aren't in this folder (e.g. a leftover `Code.gs`).
- After a push, the timer automatically uses the new code from its next run. No need to re-run
  `setup`, unless you added a new label.

## Notes

- Adding a new company = add one line to `COMPANIES`. No parser code is needed.
- Suppliers that bill per box while you enter per strip (GSK): add `packToStrips: true` to the
  company's line. Strips per box come from the `10X6` pack in the product name. Qty and free are
  multiplied by it, and MRP, PTR and PTS are divided by it.
  `schemeAsFree: true` (also on for GSK) enters the scheme discount as free strips, as the web
  converter does: free = round(strips × scheme %), billed = strips − free, discount 0.
- To re-convert a PDF, delete its rows from the log sheet, then run `rescanAll` and `runNow`.
- Free Gmail accounts get 90 min/day of trigger run time. Idle runs take a few seconds, so this is
  far below that limit.
- Tests (no Google account needed): `node rxtract/gmail-automation/test/parity.test.js`.
  This also checks that the web converter still runs the same code: `Aiocd.gs` = the writer in
  `rxtract/convert.html`, `Convert.gs` = the copy in `rxtract/convert.html`, and `Gemini.gs`'s schema and PDF
  prompt = `api/_gemini.js`. After editing `Convert.gs`, copy it into `convert.html` as well.
- If every request fails with HTTP 429 and `quota_limit_value: "0"` even though AI Studio shows a
  paid tier, that project's standard per-minute quota is stuck at 0. Create a new project in
  AI Studio, link it to the same billing account, and use a key from it. Setting
  `SETTINGS.geminiServiceTier` to `'priority'` also works around it, but costs more per request.
