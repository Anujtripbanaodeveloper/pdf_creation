"""Plain text of a PDF, so values read from it can be checked against it.

    python -I app/readers/pdftext.py <file.pdf>

Prints {"pages": n, "text": "..."}. A scan or photo has (almost) no text.
"""

import json
import logging
import sys

logging.getLogger("pdfminer").setLevel(logging.ERROR)


def main():
    import pdfplumber

    with pdfplumber.open(sys.argv[1]) as pdf:
        pages = [(p.extract_text() or "") for p in pdf.pages]
    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps({"pages": len(pages), "text": "\n".join(pages)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
