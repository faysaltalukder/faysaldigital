# PDF Text Editor API

FastAPI + PyMuPDF processing service for the Faysal Digital browser editor.

## Local run

```bash
python -m venv .venv
source .venv/bin/activate  # Windows: .venv\\Scripts\\activate
pip install -r requirements.txt
uvicorn main:app --reload
```

Health check: `http://127.0.0.1:8000/health`

## Deploy on Render

The repository root contains `render.yaml`. In Render, choose **New → Blueprint**, connect `faysaltalukder/faysaldigital`, and deploy the `faysaldigital-pdf-editor-api` service. Render will read the Blueprint and build this folder as a Python service. The expected public API base URL is:

`https://faysaldigital-pdf-editor-api.onrender.com`

The frontend's `pdf-editor/config.js` points to that address. If Render assigns a different address, update that one file in GitHub to match the deployed service URL.

Render's free web services may sleep after periods without traffic, so the first request after inactivity can take time to wake.

## Processing design

- `/analyze` extracts selectable text spans and their page coordinates, original font name, size, color, baseline, and direction.
- `/edit` receives the original PDF and a set of selected span IDs. It reopens the original document, adds transparent redaction annotations (`fill=False`), removes text only (`images=0`, `graphics=0`, `text=0`), and inserts replacement text as PDF vector text.
- The processor reuses the page's original font resource where available and where it supports every replacement character. If not, it uses a style-matched Base-14 fallback and reports a warning.
- It never rasterizes the page. Output text remains selectable and the original PDF page graphics and images are preserved wherever they do not overlap redacted text.
- Accepted uploads (up to 20 MB) are kept in memory during processing; the API does not persist source or output PDFs to a database or permanent disk.

## Current limitations

- Selectable, horizontal text in ordinary PDFs is supported. Scanned text inside an image, vertical/rotated text, Type 3 font edge cases, and complex writing systems are not supported in this version.
- Replacements are fitted horizontally to the original span width while keeping the original font size. Large length differences can still look unnatural; the API returns a warning.
- Some subset or restricted fonts do not contain all replacement glyphs. Such cases use a similar built-in font and are reported to the user.
- Text redaction can remove overlapping glyphs and may remove a link that overlaps the edited text area. The user should review the exported PDF.
- Limits: 20 MB, 60 pages, 100 edits per export, and 1,500 characters per replacement span.

Run the local smoke test with `python test_engine.py`.