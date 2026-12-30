"""Reads a supplier's PDF: the readers for the layouts this project knows, and the words of every file.

    python -I app/readers/builtin.py <ticket.pdf> [--logos assets/airlines | --inline-logos]

Prints {"text": "...", "job": {...} or null, "pages": [...], "barcodes": [...]}. The job comes from a
reader that knows the layout. "pages" holds every word with its place, for the general reader in the
page (app/ui/reader/), which reads all other files, and a known one together with another file.
"barcodes" are the airline's, as pictures. A scan has no text: its pages come as pictures, under
"images", for text recognition in the page.

Each reader knows one layout from real samples and refuses anything unexpected; the general reader
then reads the file. To add a layout: write a module with NAME, detect(text) and
read(path, logos_dir, inline_logos) -> job, and add it to READERS.
"""

import argparse
import base64
import hashlib
import io
import json
import logging
import math
import os
import sys

import pypdfium2
import pypdfium2.raw as raw
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # -I leaves the script's folder off sys.path

import aix  # noqa: E402
import cleartrip_hotel  # noqa: E402
import emirates  # noqa: E402
import flightticket  # noqa: E402
import mmt  # noqa: E402
import tripbanao_hotel  # noqa: E402
from mmt import Refuse  # noqa: E402

logging.getLogger("pdfminer").setLevel(logging.ERROR)

READERS = [mmt, flightticket, emirates, aix, cleartrip_hotel, tripbanao_hotel]


def pdf_text(path):
    """The PDF's plain text: it tells which reader knows the file, and typed codes are looked up in it.

    pypdfium2 gives it 5-10 times faster than pdfplumber, in the file's own order and not sorted by
    position. The readers lay the page out with pdfplumber only when one of them knows the file.
    """
    doc = pypdfium2.PdfDocument(path)
    try:
        pages = [doc[i].get_textpage().get_text_bounded() for i in range(len(doc))]
    finally:
        doc.close()
    # pdfium marks a hyphen at a line break with \x02 (and some files with U+FFFE).
    return "\n".join(pages).replace("\r\n", "\n").replace("\r", "\n").replace("\x02", "-").replace("\ufffe", "-").replace("\x00", "")


MAX_LAYOUT_PAGES = 20  # several vouchers can be in one file
MAX_SCAN_PAGES = 3

# Some vouchers draw a word as a picture: MakeMyTrip's and Goibibo's "CONFIRMED" stamp, and the hotel's
# stars. Known by size and by the sha1 of their own data, so no other picture is taken for one.
WORD_PICTURES = {
    (208, 152): {"a2c5a3d81e24": "CONFIRMED"},
    (24, 22): {"370a218ce3a4": "\u2605", "6f8b5c0eddcc": "\u2606"},  # a black star, an empty one
    (32, 32): {"48730b995b97": "\u2605"},
}


def picture_words(page, h):
    """The words drawn as pictures on the visible page (MakeMyTrip puts its whole long page on every sheet)."""
    words = []
    for obj in page.get_objects(filter=[raw.FPDF_PAGEOBJ_IMAGE], max_depth=6):
        try:
            known = WORD_PICTURES.get(tuple(obj.get_px_size()))
            word = known and known.get(hashlib.sha1(obj.get_data(decode_simple=True)).hexdigest()[:12])
        except pypdfium2.PdfiumError:
            continue
        left, bottom, right, top = obj.get_bounds()
        middle = h - (top + bottom) / 2
        if word and 0 <= middle <= h:
            half = min(4, (top - bottom) / 2)  # a stamp is as tall as five lines: its word is one of them
            words.append([left, middle - half, right, middle + half, word])
    return words


def pdf_layout(path, max_pages=MAX_LAYOUT_PAGES):
    """The PDF's words with their places, for the general reader in the page (app/ui/reader/).

    [{"w", "h", "boxes": [[x0, y0, x1, y1, word], ...]}, ...], y from the top of the page. The words come
    from pdfium's characters with their full (font) boxes, not the ink: some suppliers' files place every
    letter on its own, and only the full boxes tell a gap between letters from a space. Slanted text
    is a watermark across the page, and its letters would land in the lines it crosses: it is left out.
    """
    doc = pypdfium2.PdfDocument(path)
    pages = []
    try:
        for i in range(min(len(doc), max_pages)):
            page = doc[i]
            w, h = page.get_size()
            tp = page.get_textpage()
            words = []
            cur = None
            for k in range(tp.count_chars()):
                code = raw.FPDFText_GetUnicode(tp.raw, k)
                ch = "-" if code in (0x02, 0xFFFE) else chr(code) if code else ""
                if not ch.strip():
                    cur = None
                    continue
                if abs(math.sin(2 * raw.FPDFText_GetCharAngle(tp.raw, k))) > 0.2:
                    continue
                left, bottom, right, top = tp.get_charbox(k, loose=True)
                y0, y1 = h - top, h - bottom
                size = y1 - y0
                if size <= 0:
                    continue
                if cur and abs((y0 + y1) / 2 - (cur[1] + cur[3]) / 2) < 0.4 * size and -0.5 * size < left - cur[2] < 0.2 * size:
                    cur[2] = max(cur[2], right)
                    cur[1] = min(cur[1], y0)
                    cur[3] = max(cur[3], y1)
                    cur[4] += ch
                else:
                    cur = [left, y0, right, y1, ch]
                    words.append(cur)
            words += picture_words(page, h)
            pages.append({"w": round(w, 1), "h": round(h, 1), "boxes": [[*(round(v, 1) for v in b[:4]), b[4]] for b in words]})
    finally:
        doc.close()
    return pages


def page_images(path, max_pages=MAX_SCAN_PAGES, width=1600):
    """A scanned PDF's pages as JPEG data URLs, for text recognition in the page (it has no text to read)."""
    doc = pypdfium2.PdfDocument(path)
    out = []
    try:
        for i in range(min(len(doc), max_pages)):
            page = doc[i]
            scale = max(1.0, min(4.0, width / max(page.get_width(), 1)))
            img = page.render(scale=scale, grayscale=True).to_pil()
            buf = io.BytesIO()
            img.save(buf, "JPEG", quality=85)  # as PNG, three noisy pages pass Vercel's 4.5 MB answer limit
            out.append("data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii"))
    finally:
        doc.close()
    return out


MAX_BARCODES = 9


def is_barcode(img):
    """True for a boarding-pass barcode (PDF417) in a grey picture: black and white, wide, solid bars down the left edge."""
    w, h = img.size
    if w < 80 or h < 15 or not 1.6 <= w / h <= 7:
        return False
    px = img.tobytes()
    dark = sum(v < 80 for v in px)
    if dark + sum(v > 175 for v in px) < 0.7 * len(px) or not 0.35 < dark / len(px) < 0.6:
        return False
    bar = max(sum(px[y * w + x] < 110 for y in range(h)) for x in range(max(2, w // 12)))
    row = px[h // 2 * w : h // 2 * w + w]
    changes = sum((a < 128) != (b < 128) for a, b in zip(row, row[1:]))
    return bar > 0.8 * h and changes >= 32


def barcodes(path, max_pages=MAX_SCAN_PAGES):
    """The airline's barcodes in the file as PNG data URLs, top to bottom. The page puts them beside the
    passengers when there is exactly one for each."""
    doc = pypdfium2.PdfDocument(path)
    found = []
    try:
        for i in range(min(len(doc), max_pages)):
            for obj in doc[i].get_objects(filter=[raw.FPDF_PAGEOBJ_IMAGE], max_depth=6):
                left, _, _, top = obj.get_bounds()
                try:
                    # Rendered, because some files keep the bars in the picture's transparency.
                    img = obj.get_bitmap(render=True).to_pil().convert("RGBA")
                    img = Image.alpha_composite(Image.new("RGBA", img.size, "white"), img).convert("L")
                    if is_barcode(img):
                        found.append((i, -round(top), left, img))
                except (pypdfium2.PdfiumError, ValueError):
                    continue
    finally:
        doc.close()
    if len(found) > MAX_BARCODES:
        return []
    out = []
    for *_, img in sorted(found, key=lambda f: f[:3]):
        buf = io.BytesIO()
        img.save(buf, "PNG", optimize=True)
        out.append("data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii"))
    return out


def known_job(path, text, logos_dir=None, inline_logos=False):
    """The booking from the first reader that knows the file, else None."""
    for reader in READERS:
        try:
            if reader.detect(text):
                job = reader.read(path, logos_dir, inline_logos)
                for p in (job.get("air") or {}).get("passengers") or []:
                    for k in [k for k in p if k.startswith("_")]:
                        p.pop(k)
                return job
        except Refuse:
            return None
        except Exception as e:  # an unexpected variant of the layout: the general reader takes it
            print(f"[builtin] {reader.NAME} reader failed: {type(e).__name__}", file=sys.stderr)
            return None
    return None


def read_pdf(path, logos_dir=None, inline_logos=False):
    text = pdf_text(path)
    if len(text.strip()) < 20:
        return {"text": "", "job": None, "images": page_images(path)}
    return {"text": text, "job": known_job(path, text, logos_dir, inline_logos), "barcodes": barcodes(path), "pages": pdf_layout(path)}


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("pdf")
    ap.add_argument("--logos", help="folder for airline logos found on the ticket (assets/airlines)")
    ap.add_argument("--inline-logos", action="store_true", help="put airline logos into the job as data: URIs instead")
    args = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(read_pdf(args.pdf, args.logos, args.inline_logos), ensure_ascii=False))


if __name__ == "__main__":
    main()
