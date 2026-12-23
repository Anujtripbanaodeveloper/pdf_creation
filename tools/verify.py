"""Check a finished customer copy by reading the PDF back.

    python -I tools/verify.py <copy.pdf> --spec <spec.json> [--previews work/previews] [--json]

spec.json: {"codes": [{"label": "...", "value": "..."}], "blocked": ["term", ...]}

Checks that every code (PNR, ticket and confirmation numbers, flight numbers) is in the PDF text
exactly as written, that no blocked supplier term is, that every page of a longer copy says "Page X of Y", and
that the text has no private-use characters (which would break copy and paste). Lists the fonts
the text uses (render.mjs reports any that are not bundled in assets/fonts). Saves one
PNG preview per page. render.mjs runs this after every print.
"""

import argparse
import json
import logging
import os
import re
import sys

logging.getLogger("pdfminer").setLevel(logging.ERROR)


def page_texts(pdf_path):
    """The text of each page, and the names of the fonts the text is drawn in."""
    import pdfplumber

    texts, fonts = [], set()
    with pdfplumber.open(pdf_path) as pdf:
        for page in pdf.pages:
            # The watermark is drawn rotated: leave its letters out so they cannot split a code.
            # A rotation has b != 0 in the text matrix (pdfminer's "upright" is true for it too);
            # italic drawn from an upright font is only slanted (c != 0) and stays.
            upright = page.filter(lambda o: o.get("object_type") != "char" or abs(o["matrix"][1]) < 1e-6)
            texts.append(upright.extract_text() or "")
            # "ABCDEF+Arimo-Regular" -> "Arimo-Regular"
            fonts.update(ch["fontname"].split("+")[-1] for ch in page.chars if ch["text"].strip())
    return texts, sorted(fonts)


def previews(pdf_path, folder, scale=1.6):
    import pypdfium2 as pdfium

    import glob

    os.makedirs(folder, exist_ok=True)
    stem = os.path.splitext(os.path.basename(pdf_path))[0]
    # Previews of an earlier, longer render of the same copy would otherwise linger.
    for old in glob.glob(os.path.join(glob.escape(folder), f"{glob.escape(stem)}-p*.png")):
        if re.fullmatch(rf"{re.escape(stem)}-p\d+\.png", os.path.basename(old)):
            os.remove(old)
    doc = pdfium.PdfDocument(pdf_path)
    paths = []
    for i in range(len(doc)):
        path = os.path.join(folder, f"{stem}-p{i + 1}.png")
        doc[i].render(scale=scale).to_pil().save(path)
        paths.append(os.path.abspath(path))
    return paths


def blocked_hit(term, text):
    t = r"\s+".join(re.escape(w) for w in term.split())
    return re.search(r"(?<![A-Za-z0-9])" + t + r"(?![A-Za-z0-9])", text, re.I) is not None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pdf")
    ap.add_argument("--spec")
    ap.add_argument("--previews")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    spec = {"codes": [], "blocked": []}
    if args.spec:
        with open(args.spec, encoding="utf-8") as f:
            spec = json.load(f)

    texts, fonts = page_texts(args.pdf)
    full = "\n".join(texts)
    flat = re.sub(r"\s+", " ", full)
    result = {"pages": len(texts), "codes": [], "blocked_hits": [], "page_numbers_ok": True, "pua_chars": [], "fonts": fonts, "previews": []}

    for c in spec.get("codes", []):
        value = str(c["value"])
        result["codes"].append({"label": c["label"], "value": value, "found": value in full or value in flat})
    result["blocked_hits"] = [t for t in spec.get("blocked", []) if t.strip() and blocked_hit(t, flat)]
    n = len(texts)
    for i, t in enumerate(texts, 1):
        if n > 1 and f"Page {i} of {n}" not in re.sub(r"\s+", " ", t):
            result["page_numbers_ok"] = False
    result["pua_chars"] = sorted({"U+%04X" % ord(ch) for ch in full if 0xE000 <= ord(ch) <= 0xF8FF})
    if args.previews:
        result["previews"] = previews(args.pdf, args.previews)
    result["ok"] = (
        all(c["found"] for c in result["codes"])
        and not result["blocked_hits"]
        and result["page_numbers_ok"]
        and not result["pua_chars"]
    )

    if args.json:
        print(json.dumps(result, ensure_ascii=False))
    else:
        print(f"pages: {result['pages']}")
        for c in result["codes"]:
            print(f"  {'ok ' if c['found'] else 'MISSING'} {c['label']}: {c['value']}")
        print(f"blocked terms found: {result['blocked_hits'] or 'none'}")
        print(f"page numbers on every page: {result['page_numbers_ok']}")
        print(f"private-use characters: {result['pua_chars'] or 'none'}")
        print(f"fonts: {', '.join(result['fonts']) or 'none'}")
        for p in result["previews"]:
            print(f"preview: {p}")
        print("OK" if result["ok"] else "FAILED")
    sys.exit(0 if result["ok"] else 1)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
