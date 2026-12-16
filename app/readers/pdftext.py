"""Plain text of a PDF, so values read from it can be checked against it.

    python -I app/readers/pdftext.py <file.pdf>

Prints {"text": "..."}. A scan or photo has (almost) no text.
"""

import json
import logging
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # -I leaves the script's folder off sys.path
logging.getLogger("pdfminer").setLevel(logging.ERROR)

from builtin import pdf_text  # noqa: E402  (the same text as the readers and the website use)


def main():
    text = pdf_text(sys.argv[1])
    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps({"text": text}, ensure_ascii=False))


if __name__ == "__main__":
    main()
