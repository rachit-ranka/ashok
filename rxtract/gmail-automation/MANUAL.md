# AIOCD Gmail Automation: User Manual

This automation converts supplier invoice PDFs from Gmail into AIOCD-format CSV files, with no
manual steps. It runs inside your Google account (Google Apps Script), so there is no server or
computer to keep on.

```
Email with PDF lands in a company label (e.g. "Purchase Invoices/Cipla Invoice")
      │  every 5 minutes
      ▼
Gemini AI reads the PDF (any layout, including scanned)
      │
      ▼
AIOCD writer (the same code as the web converter) builds the H / T / F CSV
      │
      ├──► Email:  the supplier's email is forwarded (with its PDF) + <invoice no>_aiocd.csv,
      │            in the same Gmail conversation, with an OK / REVIEW summary on top
      │            (or Google Drive folders instead / as well: see the `output` setting)
      └──► Log sheet:     one row per invoice: OK / REVIEW / NOT INVOICE / NO ITEMS / ERROR
```

---

## 1. Features

### Conversion
- **Works on any invoice layout.** Gemini reads the page like a person does, so there are no
  per-supplier rules to maintain. Scanned PDFs work too.
- **Multi-page and multi-invoice PDFs.** Items that continue across pages are joined. A PDF that
  contains several invoices gives one CSV per invoice.
- **Fields extracted per item:** product name, pack, HSN, batch, expiry, MRP, PTR, PTS (rate),
  billed qty, free qty, discount % and ₹ value, GST % and the printed taxable value.
- **Fields extracted per invoice:** invoice number and date, seller name, GSTIN and city, buyer
  GSTIN, IGST or not, taxable total and grand total.
- **Same pipeline as the web converter.** The web converter (`rxtract/convert.html`) sends files to
  Gemini with the same schema and prompt (`api/_gemini.js`), then runs a byte-for-byte copy of
  `Convert.gs` and the same writer (`Aiocd.gs` is a copy of the writer in `rxtract/convert.html`).
  A test checks that all the copies stay identical.
- **LOCAL or CENTRAL is decided automatically:** CENTRAL if IGST is charged or if the seller's
  GSTIN state code differs from yours. You can force it per company.
  CENTRAL (inter-state) invoices put the whole GST in the IGST columns instead of splitting
  it into CGST + SGST, the same as the web converter. The IGST column positions aren't yet
  confirmed against Marg's AIOCD import, so test-import one inter-state invoice before relying
  on them.
- **Box → strip conversion (GSK).** For suppliers that bill per box while you enter per strip,
  the strips per box are read from the pack in the product name (`AUGMENTIN 625 DUO TAB 10X6` →
  10). Qty and free are multiplied by it, and MRP, PTR and PTS are divided by it (kept to 4
  decimals). The pack column becomes `10 strips/box`. This uses the same rule as the web
  converter's GSK import. It's switched on per company with `packToStrips: true`, currently for
  GSK only.
- **Scheme → free goods (GSK).** A scheme discount is entered as free strips instead of a
  discount %, the same way as the web converter's GSK import: free = round(strips × scheme %),
  billed = strips − free, discount 0. For example, 50 strips with a 10% scheme becomes 45
  billed + 5 free. If the invoice prints only the scheme amount in ₹, the % is calculated from
  it. Separate zero-price free rows are added to the matching paid row (same batch) as free
  quantity. Switched on with `schemeAsFree: true`, currently for GSK only.
- **Only real invoices are converted.** Credit notes, statements, price lists and orders are
  detected and skipped (logged as NOT INVOICE), never written as purchases.

### Torrent (from Torrent's portal, not email)
Torrent doesn't email invoices. It publishes an AIOCD CSV for each invoice on its portal
(tplapp.com → *All Invoice*), and those files don't import cleanly:
- When an item has no second item code, Torrent leaves that column out, so the name, pack, batch,
  rates, quantity and GST of that row all move one column left (about a third of the rows).
- Expiries for the 1st of a month lose their leading zero (`1032029` instead of `01032029`).
- The header row puts LOCAL/CENTRAL in the wrong column, or leaves it out.

The portal refuses every request from outside India (HTTP 403), and Apps Script runs on Google's
servers abroad, so the downloading is done by a small PowerShell script on a Windows machine in
India that is always on (`windows/TorrentUpload.ps1`, run hourly by Task Scheduler). It lists the
portal, downloads each invoice dated on or after its `since` date that it hasn't handed over yet,
and uploads it to this Apps Script project's web app. There it is read with both row layouts and
rewritten with the same AIOCD writer as the PDFs. Every row's qty × rate and the invoice's taxable
and payable totals are checked against Torrent's own figures (the same OK / REVIEW rules as below).
The result is emailed to `emailTo` as a new message, *Torrent invoice MP… (date): AIOCD CSV*, with the
converted `<invoice no>_aiocd.csv` and Torrent's original file (for reference only, not for import),
and logged with label *Torrent portal*. No Gemini is used, so Torrent costs nothing.
Setup: section 6 → *Set up Torrent*.

### Accuracy checks
Every invoice is checked against its own printed numbers. If any check fails, the CSV is still
written, but its name starts with `CHECK_` and the log row says **REVIEW**. The checks are:
- Each row's **qty × rate − discount** matches the printed taxable value (within ₹1 or 1%).
- The **taxable total** and the **net total** match the invoice's printed totals (within ₹2).
- Every row has a **quantity, rate, batch, expiry and GST %**.
- The GST % is a normal rate (0, 0.25, 3, 5, 12, 18, 28 or 40).
- The **invoice number and date** were read.
- The **buyer GSTIN** on the invoice matches yours. This catches invoices meant for someone else.

### Automation and safety
- **Runs every 5 minutes** on Google's servers, even when your computer is off.
- **Each PDF is converted exactly once.** The log sheet records what's done, so there are no
  duplicates when the script re-runs.
- **Only new emails are scanned each run.** The script remembers where it stopped for each label,
  so runs stay fast. Emails you label by hand within the last 24 hours are still picked up.
- **Automatic retries.** A PDF that fails is retried on the next runs, up to 3 times.
- **Quota errors lose nothing.** If Gemini's limit is hit (HTTP 429), the run pauses and the next
  run continues where it stopped. These pauses don't count as failed attempts.
- **Runs never overlap.** If a run is still going, the next one skips itself.
- **Long backlogs are spread out.** Each run stops after 4.5 minutes (Google's limit is 6) and the
  next run continues.
- **The API key is never in the code.** It is stored in Script properties.

### Output
- **By email (default):** the supplier's email is forwarded to you (or to `emailTo`) in the same
  Gmail conversation. Gmail includes the original PDF; the AIOCD CSV(s) are attached, and a short
  summary at the top shows OK / REVIEW, the invoice number, the totals and anything to check.
  It is never sent back to the supplier, and the script never converts its own forwarded email.
- **Or in Google Drive** (`output: 'drive'`, or `'both'`): one folder per company inside `AIOCD`,
  holding the CSV and a copy of the source PDF.
- The **AIOCD Conversion Log** Google Sheet (always in Drive), with one row per invoice. Its
  **CSV** column links to the email conversation (or to the Drive file).

---

## 2. Where everything lives

| What | Where |
|---|---|
| The code | script.google.com → your project (files `Config`, `Aiocd`, `Convert`, `Gemini`, `Main`) |
| Settings | `Config.gs` (the only file you normally edit) |
| API key | Apps Script → ⚙️ Project Settings → Script properties → `GEMINI_API_KEY` |
| CSV files | Email (default): in the invoice's own Gmail conversation, forwarded to `emailTo`. Drive mode: Google Drive → `AIOCD` → `<Company>` |
| PDF copies | Email: attached to the forwarded email. Drive mode: the same company folder |
| Log | Google Drive → `AIOCD` → **AIOCD Conversion Log** |
| Schedule | Apps Script → ⏰ Triggers (left sidebar) |
| Run history | Apps Script → ☰ Executions (left sidebar) |
| Billing and usage | aistudio.google.com → Billing / Usage |

---

## 3. Functions you can run

To run a function in the Apps Script editor, pick it in the function dropdown at the top and
click **▶ Run**. Its output appears in the **Execution log** below the editor.

### Everyday controls

| Function | What it does | When to use it |
|---|---|---|
| **setup** | Checks that the API key is set and every label in `COMPANIES` exists in Gmail. Creates the `AIOCD` folder and the log sheet if they're missing. Removes any old timer and installs a fresh one that runs every 5 minutes. Prints the model, folder link, sheet link and the list of watched labels. | First-time setup, and to **turn the automation back on** after `stopAutomation`. Safe to run any number of times; it never creates a second timer. |
| **stopAutomation** | Deletes the 5-minute timer. Nothing runs automatically after this. It prints nothing; check the ⏰ Triggers page to confirm it's empty. | To **pause** the automation, e.g. while testing. Your log, files and settings are untouched. |
| **runNow** | Runs one conversion pass immediately, exactly what the timer does. Ends with `Processed N attachment(s).` | To test, or to convert something right away. Works even when the automation is stopped. |
| **rescanAll** | Makes the next run look through **all** labelled emails since `processEmailsSince` again, not only new ones. PDFs already in the log are still skipped. | After labelling **old** emails by hand, after moving `processEmailsSince` earlier, or to re-convert a PDF (see section 6). |

### Setup and diagnosis

| Function | What it does | When to use it |
|---|---|---|
| **listMyLabels** | Prints every Gmail label name, sorted. | To copy exact label names into `COMPANIES`. |
| **diagnoseGemini** | Sends a tiny test request ("Reply with the word OK") to up to 8 current Flash models with your key. Prints `✓ works` or `✗` with the exact reason (quota, billing, retired model). Also shows the last 4 characters of the key in use. | When conversions fail with Gemini errors, or after changing the key. Costs almost nothing. |
| **listGeminiModels** | Lists every Gemini model your key can use and the one in use. | To choose a value for `geminiModel`. |
| **makeTorrentUploadToken** | Creates the secret the Windows script must send with each Torrent upload, saves it in Script properties and prints it. Running it again replaces the old one (update the Windows config too). | Once, when setting up Torrent (section 6), or if the token may have leaked. |

### Internal functions (don't run these directly)
`processNewInvoices` is what the timer calls (`runNow` calls it too). Functions ending in `_`
are internal helpers and don't appear in the dropdown.

---

## 4. Settings (`Config.gs`)

After editing, click **💾 Save**. The next run uses the new values; there's no need to re-run
`setup`, unless you **added a new label**, because `setup` checks that labels exist.

### COMPANIES: which labels to watch
```js
'Purchase Invoices/Cipla Invoice': { company: 'CIPLA LTD', supCode: '', party: '' },
```
- The **key** (left side) must match the Gmail label name **exactly**. Use `listMyLabels`.
- **To stop watching a label**, put `//` at the start of its line. Remove the `//` to turn it back on.
- **To add a company**, add a line, save, and run `setup` once.

Every field on the right is optional:

| Field | Fills AIOCD field | Default |
|---|---|---|
| `company` | Company name (T field 2) and the Drive folder name | the label name |
| `supCode` | Supplier short code (T field 1) | blank |
| `party` | Party code in your software (H field 14) | blank |
| `place` | Place / city (H field 13) | the seller's city read from the PDF |
| `gstType` | `'LOCAL'`, `'CENTRAL'` or `'auto'` | `'auto'` (IGST or GSTIN state code) |
| `rounding` | `'none'` keeps paise, `'whole'` rounds to rupees | `'none'` |
| `packToStrips` | `true` converts box quantities and rates to strips, using the `NxM` pack in the product name | off (on for GSK) |
| `schemeAsFree` | `true` enters a scheme discount as free goods: free += round(qty × disc %), billed qty −= that, discount 0. Applied after `packToStrips`. | off (on for GSK) |

### SETTINGS

| Setting | Current | What it controls |
|---|---|---|
| `buyerGstin` | `23AAZFA9766E1ZW` | Your firm's GSTIN. Tells buyer and seller apart, decides LOCAL/CENTRAL, and flags invoices addressed to someone else. |
| `processEmailsSince` | `2026-12-01` | Emails received before this date are ignored. Move it earlier and run `rescanAll` to convert older invoices. |
| `output` | `'email'` | `'email'` forwards the supplier's email + CSV(s) in the same conversation; `'drive'` saves CSV and PDF copy in Drive folders; `'both'` does both. |
| `emailTo` | `''` | Who receives the forwarded email. `''` = your own Gmail address. You can put another address, e.g. whoever does the purchase entry. Never the supplier. |
| `driveFolderId` | `''` | `''` uses (or creates) the `AIOCD` folder in My Drive. To use another folder, paste its ID (the part after `/folders/` in its URL). |
| `savePdfCopy` | `true` | (Drive mode) Saves the source PDF next to each CSV. Set it to `false` to save only CSVs. |
| `rescanHours` | `24` | How far back each run re-checks, so emails labelled late are still caught. |
| `maxAttempts` | `3` | Failures allowed per PDF before it's left as ERROR. Quota errors don't count. |
| `geminiCallGapSeconds` | `20` | Minimum wait between Gemini requests. On a paid tier, 5 is fine and gets through backlogs faster. |
| `geminiModel` | `gemini-3.1-flash-lite` | The Gemini model used for every PDF. The default is the cheapest one that works on your key. If it's retired, the script switches to the newest Flash-Lite by itself and logs a warning. `''` uses the newest Flash: more accurate on difficult layouts, but about 2–3× the price. |
| `geminiServiceTier` | `''` | `''` uses the standard tier (cheapest). `'priority'` uses a separate, more expensive quota. Only use it if the standard quota is stuck at 0. |
| `rowTolerance` | `1.0` | ₹ allowed between qty × rate − discount and the printed line value (or 1%, whichever is larger). |
| `totalTolerance` | `2.0` | ₹ allowed between the computed totals and the invoice's printed totals. |

### TORRENT_PORTAL

| Setting | Current | What it controls |
|---|---|---|
| `company`, `supCode`, `party`, `place` | `''` | AIOCD header values. `''` keeps Torrent's own: `TORRENT PHARMACEUTICALS LTD.`, `TOR`, `000`, `INDORE`. Set them if your ERP expects other values. |
| `rounding` | `'whole'` | Payable rounded to the rupee, as on Torrent's bill. `'none'` keeps the paise. |

The portal link, how far back to look (`since`) and how many portal pages to read (`maxPages`)
are set on the Windows machine, in `torrent-config.json`.

### Script properties (⚙️ Project Settings → Script properties)

| Property | Required | Meaning |
|---|---|---|
| `GEMINI_API_KEY` | yes | Your key from aistudio.google.com/apikey. Its project must have billing linked. |
| `TORRENT_UPLOAD_TOKEN` | for Torrent | Created by `makeTorrentUploadToken`. The Windows script must send the same value, so nobody else can upload invoices to your web app. |
| `GEMINI_MODEL` | no | Old way of choosing the model. It's only used when `geminiModel` in Config.gs is `''`. Use `geminiModel` instead. |
| `ROOT_FOLDER_ID`, `LOG_SHEET_ID`, `WM_…` | — | Created by the script itself. `WM_…` records where each label's scan stopped. Don't edit these; `rescanAll` clears the `WM_…` ones. |

---

## 5. Reading the log sheet

Each converted invoice gets one row. The columns are:
- **Processed at**: when the row was written.
- **Status**: see the table below.
- **Label, Email date, From, Subject, Attachment**: where the PDF came from.
- **Invoice no, Invoice date, Supplier (from PDF)**: what Gemini read from the PDF.
- **Items**: the number of line items.
- **AIOCD net total**: computed from the items.
- **Invoice total**: printed on the PDF. These two should match.
- **Checks**: what to look at (for REVIEW) or the error message (for ERROR).
- **CSV**: opens the email conversation where the CSV was sent (`… (emailed)`), or the Drive file.
- **PDF copy**: the Drive copy of the PDF (Drive mode only).
- **Model**: the Gemini model used.
- **Key**: internal ID (message ID # attachment number). Don't edit it.

| Status | Meaning | What to do |
|---|---|---|
| **OK** | Every check passed. | Import the CSV. |
| **REVIEW** | The CSV was written as `CHECK_<invoice>_aiocd.csv`, but something didn't add up. | Read **Checks**, compare with the PDF, then fix the CSV or redo the invoice in the web converter. |
| **NOT INVOICE** | The PDF is a credit note, statement, order or similar. **Checks** shows the type. | Nothing, unless it really was an invoice. |
| **NO ITEMS** | It's an invoice, but no line items could be read. | Use the web converter for this one. |
| **ERROR** | Gemini, Gmail or Drive failed. It's retried automatically, up to 3 attempts. | If it still fails after 3 tries, read **Checks**. |

Gemini quota errors (HTTP 429) do **not** create log rows. The run pauses, and the Executions
page shows `Paused: …`.

---

## 6. How-to

**Set up Torrent** (once):
1. In Apps Script, run `makeTorrentUploadToken` and copy the token it prints.
2. **Deploy → New deployment** → type **Web app**. *Execute as*: **Me**; *Who has access*:
   **Anyone**. Click **Deploy**, allow access if asked, and copy the **Web app URL** (ends in `/exec`).
   *Anyone* is needed because the Windows script can't sign in to Google; uploads without the token
   are refused.
3. On the Windows machine (it must be in India and always on), make a folder `C:\AIOCD` and copy
   `windows\TorrentUpload.ps1` and `windows\torrent-config.example.json` into it. Rename the
   example to `torrent-config.json` and fill in:
   `portalUrl` (the link of your Torrent *All Invoice* page), `webAppUrl` and `uploadToken` (steps 1-2),
   `since` (only invoices dated on/after this are sent) and `maxPages` (10 invoices per page).
   Anyone with the portal link can see your Torrent invoices: keep this file on that machine only.
4. Test it in PowerShell; it checks the web app and lists the portal, and uploads nothing
   (the portal list takes 1-2 minutes):
   `powershell -NoProfile -ExecutionPolicy Bypass -File C:\AIOCD\TorrentUpload.ps1 -Test`
5. Run it once without `-Test` to send the invoices listed as *new*, and check your email.
6. Schedule it hourly in an **administrator** Command Prompt:
   `schtasks /Create /TN "AIOCD Torrent upload" /SC HOURLY /RU SYSTEM /TR "powershell -NoProfile -ExecutionPolicy Bypass -File C:\AIOCD\TorrentUpload.ps1"`

`C:\AIOCD\torrent-upload.log` shows what each run did; `torrent-sent.txt` lists the invoices
already handed over (delete a line to send that invoice again; Apps Script still skips it if the
log sheet has it, so delete its log row too).

**After changing the Apps Script code** (any file), the web app keeps running the old version
until you update it: **Deploy → Manage deployments → ✏️ → Version: New version → Deploy**. The URL
stays the same.

**Pause the automation:** run `stopAutomation`, then check that ⏰ Triggers is empty. To stop a
run that's in progress, go to ☰ Executions → the running row → ⋮ → Terminate.

**Resume it:** run `setup`.

**Test without the timer:** stop the automation, then use `runNow` as often as you like.

**Re-convert an invoice** (e.g. after changing a setting):
1. Delete its row in the log sheet.
2. (Drive mode only) Delete its old CSV and PDF copy from the Drive company folder, or you get
   duplicates. In email mode you simply receive a new forward.
3. Run `rescanAll`, then `runNow`.

**Convert older invoices (backfill):** set `processEmailsSince` to an earlier date, save, run
`rescanAll`, then `runNow`. Large backlogs continue automatically over the next runs (each run
stops after 4.5 minutes).

**Test with a fresh email:** forward an invoice email to yourself and apply the company label.
A forwarded email counts as new.

**Turn box → strip conversion on for another supplier:** add `packToStrips: true` to its line in
`COMPANIES`, e.g. `{ company: 'GSK', supCode: '', party: '', packToStrips: true }`. Its product
names (or pack column) must show the pack as `10X6`, with strips per box before the X. A row
with no such pack is left per box, and the invoice is flagged REVIEW with
`no box size like 10X6 in the name`.

**Turn scheme → free goods on for another supplier:** add `schemeAsFree: true` to its line in
`COMPANIES`. The accuracy checks still compare against the invoice as billed. Rounding the free
quantity to whole strips can move the CSV total by a few rupees; this is expected and isn't
flagged.

**Only convert some companies for now:** comment out (`//`) the other lines in `COMPANIES`.

**Change the API key:** replace `GEMINI_API_KEY` in Script properties, then run
`diagnoseGemini` and check that the key's last 4 characters match the new key.

**Change the model:** set `geminiModel` in Config.gs and save. The default,
`gemini-3.1-flash-lite`, is the cheapest. If many invoices come out REVIEW because of misread
numbers, try a stronger model such as `gemini-3.5-flash-lite`, or `''` for the newest Flash.

---

## 6b. Sync with GitHub (clasp)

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

---

## 7. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Processed 0 attachment(s).` | No new PDFs. Check that the email has the exact label and a PDF attachment, and was received after `processEmailsSince`. For older emails, run `rescanAll`. |
| `Previous run still going; skipping.` | The timer and a manual run overlapped. Wait a minute and try again. |
| `Paused: Gemini quota …` | Gemini's rate limit was hit. Nothing is lost, and the next run continues. If every run says this, run `diagnoseGemini`. |
| `quota_limit_value: "0"` in a 429 error | That project's quota is stuck at 0. Create a new project in AI Studio, link it to your billing account, and use a key from it. |
| `HTTP 404 … no longer available` | That model has been retired. The script falls back to the newest Flash-Lite by itself; update `geminiModel` in Config.gs to silence the warning. |
| ERROR rows mentioning `Timeout` | The model is too slow for a large PDF. Set `geminiModel` to a Flash-Lite model, which is much faster. |
| `These labels were not found in Gmail` (from `setup`) | A key in `COMPANIES` doesn't match a label exactly. Copy it again from `listMyLabels`. |
| `Time budget reached; continuing next run.` | Normal during a backlog. |
| `Paused: Gmail sending limit reached` | Free Gmail accounts can send about 100 emails a day from scripts. Nothing is lost: the rest are sent on the next day's runs. |
| Timer runs fail with "Authorization is required" after an update | The new code needs a permission you haven't approved yet. Run `setup` once by hand and approve every item on Google's permission screen. |
| The log sheet was deleted | The next run creates a new one. Without the old rows, though, it may convert past PDFs again. Recover the old sheet from Drive Trash if you can. |

---

## 8. Costs and limits

- **Gemini:** billed to your AI Studio prepay balance. Each invoice is one request, roughly ₹1
  or less with Flash models. Check AI Studio → Billing / Usage. Your billing
  account also has a $250 tier spending cap (shown on the Billing page).
- **Google Apps Script (free):** up to 90 minutes a day of timer run time. Each idle run takes a
  few seconds, and a conversion takes about 30–60 seconds per PDF.
- **PDF size:** up to 18 MB per attachment.

---

## 9. Files in this folder

| File | Contains |
|---|---|
| `Config.gs` | Your settings: labels, GSTIN and options. |
| `Main.gs` | Gmail scanning, the timer, the email forward, Drive files, the log sheet, and all the functions in section 3. |
| `Gemini.gs` | The request to Gemini, the instructions it's given, and the expected answer format. Also model selection and error handling. |
| `Torrent.gs` | Torrent: the web app the Windows script uploads to; fixes the CSV layout, emails and logs the result. |
| `windows/TorrentUpload.ps1` | Runs on the Windows machine in India: downloads new Torrent CSVs from the portal and uploads them. Settings in `torrent-config.json` (template: `torrent-config.example.json`). |
| `Convert.gs` | Turns Gemini's answer into AIOCD rows and runs all the accuracy checks. The web converter uses a copy (in `rxtract/convert.html`): after editing, copy it there too. |
| `Aiocd.gs` | The AIOCD CSV writer, copied exactly from `rxtract/convert.html`. Don't edit it here alone. |
| `appsscript.json` | Project settings (India time zone). |
| `test/parity.test.js` | Offline tests: `node rxtract/gmail-automation/test/parity.test.js`. |
| `README.md` | Short setup guide. |
| `.clasp.json`, `.claspignore` | Settings for syncing this folder to Apps Script with `clasp` (section 6b). |
