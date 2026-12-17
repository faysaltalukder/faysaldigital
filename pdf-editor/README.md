# PDF Text Editor

A lightweight, browser-based PDF text replacement tool hosted in the `pdf-editor/` folder of the Faysal Digital GitHub Pages site.

## Use

1. Open the live PDF Editor page.
2. Choose a PDF from your computer or drag it into the upload area.
3. Click a text line in the page preview.
4. Type replacement text and choose **Replace selected text**, or choose **Remove selected text**.
5. Select **Download edited PDF** to export the result.

## Privacy

PDF files are read and processed in the browser. The application does not upload document contents to a backend or store them on a server. PDF.js and jsPDF are loaded from the Cloudflare CDN.

## Current limitations

- Best suited to text-based PDFs where the text can be selected in a regular PDF reader.
- Scanned/image-only PDFs are not supported because OCR is not included.
- Selection follows text chunks reported by PDF.js; a click may select a whole word, phrase, or line rather than an individual character.
- The exported pages are flattened into images so the old text is not left underneath the white replacement area. As a result, text in the exported PDF is not searchable or selectable.
- The editor uses the font-family hints exposed by PDF.js and preserves the detected text height and baseline where possible. Font substitution can still occur because browser fonts are not necessarily the same as fonts embedded in the source PDF.
- Replacement text is kept at the detected font height; longer replacement strings may be horizontally fitted into the selected text width. White redaction blocks work best on plain white backgrounds. Complex layouts, colored backgrounds, text over images, and very long replacements may need manual review.
- Password-protected and damaged PDFs may fail to open.
- Maximum file size: 50 MB. Maximum length: 80 pages.

## Libraries

- PDF.js 3.11.174 — PDF rendering and text-position extraction.
- jsPDF 2.5.1 — creating the edited PDF download.

This is an early browser-only version. Review the exported file carefully before using it as an official or legal document.