# BookNtravel Customer Copy

Turns supplier e-tickets and hotel vouchers into branded A4 **customer copies** for BookNtravel
(and its MagicFares brand). Supplier names, booking IDs, agent codes and net fares are removed and
blocked from printing. The agency's branding, contact details and terms are printed in their place.

It handles air tickets (one way, return, multi-city), hotel vouchers and packages (air + hotel).

There are three ways to use it:

| | What it is | Start it with |
| --- | --- | --- |
| **Window** | A local app on the office PC: drop a PDF, check and edit the booking, make the copy | the desktop shortcut, or `npm start` |
| **Website** | The same page for staff: no sign-in to make a copy; each copy records who made it (not printed) in an online History that admins see (Vercel) | a push to `main` (Vercel deploys it), or `npx vercel deploy --prod` |
| **Command line** | One job file in, one PDF and a REPORT out | `node render.mjs <job.json>` |

## How a copy is made

1. **Read** the supplier file. Built-in readers read these PDFs for free:
   - MakeMyTrip e-tickets;
   - the agency portal's "Flight Ticket";
   - Emirates "Ticket & receipt";
   - Air India Express itineraries;
   - Cleartrip and TripBanao hotel vouchers.

   Any other PDF, Word file (.docx) or photo opens beside an empty booking form: choose flight,
   hotel or both, and type the booking in while the file shows on the right. If a Claude API key
   is connected in Settings, Claude reads those files instead. Old .doc files must be saved as
   .docx or PDF first.
2. **Check and edit.** Every code and name is compared with the file's own text. Edited fields are
   marked and can be undone. A switch shows the supplier file or the copy.
3. **Make.** `render.mjs` builds the copy and prints it with Edge or Chrome. It then checks the PDF:
   - no supplier term appears in it;
   - every code is printed word for word;
   - it uses the right fonts;
   - every page carries "Page X of Y".

Each copy comes with a REPORT listing:
- the document type;
- fields shown as "—";
- the supplier items removed;
- warnings: short connections, status not confirmed, date mismatches.

Price on the copy: **HIDE** (no fare box), **SOURCE** (the supplier's customer-facing total), or
**CUSTOM** (your selling price, with GST included or added on top).

## Requirements

- Node.js 22 or later (the project pins 24.x for Vercel).
- Microsoft Edge or Google Chrome. Set `PDF_BROWSER` to use another path.
- Python 3 with `pdfplumber`, `pypdfium2`, `pypdf` and `Pillow`.
- `npm install`, for the Claude reader (`@anthropic-ai/sdk`) and the website's packages.

## Setup on a PC

```
npm install
pip install pdfplumber pypdfium2 pypdf pillow
powershell -ExecutionPolicy Bypass -File app/install-shortcut.ps1   # desktop shortcut
```

Then fill in the company details: in the window under **Settings → Company details**, or in
`config/profiles.json`. Until they are filled in, copies are watermarked **SAMPLE** and must not
be given to customers.

## Commands

```
npm start                                              # the window (node app/server.mjs --open)
node render.mjs <job.json> [--sample] [--logo A_LOGO_2] [--out <dir>]
python -I tools/extract.py <file.pdf | image> --out work/<name>     # text, page images, embedded images
python -I app/readers/builtin.py <file.pdf>            # try the built-in readers on a PDF
```

`render.mjs` exit codes:
- **0**: done.
- **2**: stopped, and no PDF was written. The cause is one of: company details not filled in, price mode missing, unknown document type, or a supplier term that would have printed.
- **3**: the PDF failed its checks.
- **1**: crash.

Try it with the made-up bookings in `samples/`:

```
node render.mjs samples/demo_package.json --sample --out output/samples
node render.mjs samples/demo_hotel_onhold.json --sample --out output/samples
```

## The website

`web/build.mjs` builds the page from `app/ui`. The Vercel functions in `api/` handle:
- making copies without a sign-in, with the maker's name kept in the History (never printed);
- the admins' sign-in and accounts;
- reading PDFs (`api/pdf.py`, the same built-in readers);
- making copies (`api/render.mjs`, with `@sparticuz/chromium`).

Accounts, settings and the copies are kept in a private Vercel Blob store. Each copy's PDF is
deleted 5 hours after it was made. With `DATABASE_URL` set, each copy also gets a booking record
in Postgres (Supabase), and the History lists and searches those records: who made it, PNR,
names, route, hotel and travel date. Records stay after the PDF is gone.

The desktop window deletes the files in `inbox/` and `output/` 5 hours after they arrive.

The Vercel project is connected to this repository: every push to `main` deploys to production,
so push only finished, tested changes. Anything the website needs must be committed, because
a deploy from GitHub only sees committed files.

Environment variables on Vercel:

| Variable | Purpose |
| --- | --- |
| `SESSION_SECRET` | Signs admin sign-in cookies and copy tokens, and encrypts the saved Claude key. Changing it signs everyone out. |
| `BLOB_READ_WRITE_TOKEN` | The Blob store. |
| `ANTHROPIC_API_KEY` | Optional. A Claude key for the server; admins can also save one in Settings. |
| `DATABASE_URL` | Optional. The Supabase "Transaction pooler" connection string (port 6543), for the booking records. |

Accounts are managed in the website's Settings by an admin. To create the first admin, or to unlock
one, run:

```
node --env-file=<env file outside this folder> web/admin.mjs list | create <user> [--name "…"] [--staff] | reset <user> | delete <user>
```

`node --env-file=<env file> web/dev.mjs` runs the website on this PC at http://localhost:4400.

## Folders

| Path | What it holds |
| --- | --- |
| `render.mjs` | The renderer: job → HTML → PDF, then the checks |
| `app/` | The window: `server.mjs`, the page (`ui/`), `readers/` (built-in readers, Claude reader, checks) |
| `api/`, `web/` | The website: Vercel functions, server code, build, admin and dev tools |
| `config/` | Company profile (`profiles.json`), terms and conditions (`terms.json`), supplier blocklist (`firewall.json`) |
| `logos/`, `assets/` | Company logos, airline logos, the bundled fonts (Inter, Roboto Mono; OFL) |
| `tools/` | `extract.py` (read a source document) and `verify.py` (check a finished PDF) |
| `samples/` | Made-up example jobs |
| `MASTER_PROMPT.md` | The rules every copy follows |
| `CLAUDE.md` | Working notes for Claude Code: the job file format, decisions and open items |

## Customer data stays off GitHub

Supplier files, job files and finished copies hold passengers' personal data. They live in
`inbox/`, `jobs/`, `output/`, `work/` and `reference/`, which `.gitignore` and `.vercelignore`
keep out of this repository and off the website. Never commit a real ticket, voucher, job file or
copy. For examples and tests, use only made-up data like the files in `samples/`.
