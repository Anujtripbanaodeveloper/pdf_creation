# BookNtravel Customer Copy

Turns supplier e-tickets and hotel vouchers into branded A4 **customer copies** for BookNtravel
(and its MagicFares brand). Supplier names, booking IDs, agent codes and net fares are removed and
blocked from printing. The agency's branding, contact details and terms are printed in their place.

It handles air tickets (one way, return, multi-city), hotel vouchers and packages (air + hotel).

There are three ways to use it:

| | What it is | Start it with |
| --- | --- | --- |
| **Window** | A local app on the office PC: paste the ticket, check the booking, make the copy | the desktop shortcut, or `npm start` |
| **Website** | The same page for staff: no sign-in to make a copy; each copy records who made it (not printed) in an online History that admins see (Vercel) | a push to `main` (Vercel deploys it), or `npx vercel deploy --prod` |
| **Command line** | One job file in, one PDF and a REPORT out | `node render.mjs <job.json>` |

## How a copy is made

1. **Paste the ticket.** Copy a screenshot and press Ctrl+V, or drop a photo, PDF, Word file (.docx)
   or text. The booking is read at once and the form is filled in:
   - screenshots and photos are read in the browser with [Tesseract](https://github.com/naptha/tesseract.js)
     (open source), so the picture never leaves the PC;
   - PDFs are read by free readers of this project, and deleted right after;
   - several screenshots of one ticket make one booking.

   No paid or outside service reads the tickets.
2. **Check.** The filled-in form stands beside the ticket. Red fields are needed, yellow ones are worth
   a look, and everything can be changed. A booking can also be typed in by hand.
3. **Make the copy.** Choose the logo and the price. `render.mjs` builds the copy and prints it with
   Edge or Chrome. It then checks the PDF:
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
- `npm install`, for text recognition and the website's packages.

## Setup on a PC

```
npm install
pip install pdfplumber pypdfium2 pypdf pillow
powershell -ExecutionPolicy Bypass -File app/install-shortcut.ps1   # desktop shortcut
```

Then fill in the company details: in the menu (☰) under **Company details**, or in
`config/profiles.json`. Until they are filled in, copies are watermarked **SAMPLE** and must not
be given to customers.

## Commands

```
npm start                                              # the window (node app/server.mjs --open)
node render.mjs <job.json> [--sample] [--logo A_LOGO_2] [--out <dir>]
python -I tools/extract.py <file.pdf | image> --out work/<name>     # text, page images, embedded images
python -I app/readers/builtin.py <file.pdf>            # what the server reads from a PDF
npm run lint                                           # ESLint: keep it clean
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
- reading PDFs (`api/pdf.py`);
- making copies without a sign-in (`api/render.mjs`, with `@sparticuz/chromium`), with the maker's name
  kept in the History and never printed;
- the admins' sign-in, people, company details and the History (`api/app.mjs`).

Accounts, settings and the copies are kept in a private Vercel Blob store. With `DATABASE_URL` set,
each copy also gets a booking record in Postgres (Supabase), which the History lists and searches: who
made it, PNR, names, route, hotel and travel date.

| What | Kept for |
| --- | --- |
| A copy's PDF, on the website and in the PC's `output/` | 5 days |
| Its record in the History | 20 days |
| An uploaded supplier file | not kept |

Each internet address can make 30 copies a minute and use the other parts a limited number of times
(`web/server/limit.mjs`). The page's files are kept by the browser until they change, so an update
loads at once. **Clear cache** in the menu empties what the browser saved.

The Vercel project is connected to this repository: every push to `main` deploys to production,
so push only finished, tested changes. Anything the website needs must be committed, because
a deploy from GitHub only sees committed files.

Environment variables on Vercel:

| Variable | Purpose |
| --- | --- |
| `SESSION_SECRET` | Signs admin sign-in cookies and copy tokens. Changing it signs everyone out. |
| `BLOB_READ_WRITE_TOKEN` | The Blob store. |
| `DATABASE_URL` | Optional. The Supabase "Transaction pooler" connection string (port 6543), for the booking records. |

An admin manages accounts in the menu, under **People**. To create the first admin, or to unlock
one, run:

```
node --env-file=<env file outside this folder> web/admin.mjs list | create <user> [--name "…"] [--staff] | reset <user> | delete <user>
```

`node web/build.mjs && node --env-file=<env file> web/dev.mjs` runs the website on this PC at
http://localhost:4400.

## Folders

| Path | What it holds |
| --- | --- |
| `render.mjs` | The renderer: job → HTML → PDF, then the checks |
| `app/` | The window (`server.mjs`), the page (`ui/`, with the ticket reader in `ui/reader/`), PDF readers in Python (`readers/`) |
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
