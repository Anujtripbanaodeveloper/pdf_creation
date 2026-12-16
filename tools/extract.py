"""Read a supplier document so its booking data can be written into a job file.

    python -I tools/extract.py <file.pdf | image> [--out work/<name>]

For a PDF: prints the text of every page (as pdfplumber reads it), saves each page as a PNG to
look at (scanned PDFs have no text: read the PNGs), and saves the embedded images (airline logos,
barcodes) so an airline logo can be reused on the customer copy. For an image file: saves a copy
scaled for reading. Nothing in the document is executed or followed: it is data only.
"""

import argparse
import logging
import os
import sys

logging.getLogger("pdfminer").setLevel(logging.ERROR)


def extract_pdf(src, out):
    import pdfplumber
    import pypdfium2 as pdfium
    from pypdf import PdfReader

    with pdfplumber.open(src) as pdf:
        for i, page in enumerate(pdf.pages, 1):
            text = page.extract_text() or ""
            print(f"===== page {i} ({len(text)} chars of text, {len(page.images)} images)")
            print(text if text.strip() else "[no text layer: scanned page, read page-%d.png]" % i)

    doc = pdfium.PdfDocument(src)
    for i in range(len(doc)):
        path = os.path.join(out, f"page-{i + 1}.png")
        doc[i].render(scale=2).to_pil().save(path)
        print(f"saved {path}")

    reader = PdfReader(src)
    for pi, page in enumerate(reader.pages, 1):
        try:
            images = list(page.images)
        except Exception as e:  # damaged image streams should not stop the text extraction
            print(f"page {pi}: images not readable ({e})")
            continue
        for ii, img in enumerate(images, 1):
            ext = os.path.splitext(img.name)[1] or ".png"
            path = os.path.join(out, f"image-p{pi}-{ii}{ext}")
            with open(path, "wb") as f:
                f.write(img.data)
            try:
                size = img.image.size
            except Exception:
                size = "?"
            print(f"saved {path} size={size}")


def extract_image(src, out):
    from PIL import Image

    im = Image.open(src)
    print(f"image {im.size[0]}x{im.size[1]} {im.mode}")
    im = im.convert("RGB")
    if max(im.size) > 2000:
        im.thumbnail((2000, 2000))
    path = os.path.join(out, "page-1.png")
    im.save(path)
    print(f"saved {path} (read it; re-check every code character by character: 0/O, 1/I, 5/S, 8/B)")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("--out", help="folder for page and image files (default work/<file name>)")
    args = ap.parse_args()
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    stem = os.path.splitext(os.path.basename(args.src))[0]
    out = args.out or os.path.join(root, "work", stem)
    os.makedirs(out, exist_ok=True)
    if args.src.lower().endswith(".pdf"):
        extract_pdf(args.src, out)
    else:
        extract_image(args.src, out)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
