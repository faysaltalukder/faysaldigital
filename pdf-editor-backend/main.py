from __future__ import annotations

import json
import os
import re
from collections import defaultdict
from io import BytesIO
from typing import Any

import pymupdf
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from starlette.formparsers import MultiPartParser

APP_VERSION = "2.0.0"
MAX_FILE_BYTES = 20 * 1024 * 1024
MAX_PAGES = 60
MAX_EDITS = 100

# Keep accepted upload files in memory; the endpoint rejects files above this cap.
MultiPartParser.spool_max_size = MAX_FILE_BYTES + 1
ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.getenv(
        "FRONTEND_ORIGINS",
        "https://faysaltalukder.github.io,http://localhost:5500,http://127.0.0.1:5500",
    ).split(",")
    if origin.strip()
]

app = FastAPI(
    title="Faysal Digital PDF Editor API",
    version=APP_VERSION,
    docs_url=None,
    redoc_url=None,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type"],
    expose_headers=["Content-Disposition", "X-PDF-Editor-Warnings"],
    max_age=600,
)


def _normalise_font_name(value: str | None) -> str:
    value = value or ""
    value = re.sub(r"^[A-Z]{6}\+", "", value)
    return re.sub(r"[^a-z0-9]", "", value.lower())


def _colour_from_int(value: int) -> list[float]:
    return [((value >> shift) & 255) / 255.0 for shift in (16, 8, 0)]


def _is_horizontal(direction: Any) -> bool:
    try:
        dx, dy = float(direction[0]), float(direction[1])
        return abs(dx - 1.0) < 0.002 and abs(dy) < 0.002
    except (TypeError, ValueError, IndexError):
        return True


def _open_pdf(data: bytes) -> pymupdf.Document:
    if not data.startswith(b"%PDF-"):
        raise HTTPException(status_code=400, detail="This file does not appear to be a valid PDF.")
    try:
        doc = pymupdf.open(stream=data, filetype="pdf")
    except Exception as exc:
        raise HTTPException(status_code=400, detail="The PDF is damaged or cannot be opened.") from exc
    if doc.needs_pass:
        doc.close()
        raise HTTPException(status_code=400, detail="Password-protected PDFs are not supported yet.")
    if doc.page_count < 1 or doc.page_count > MAX_PAGES:
        doc.close()
        raise HTTPException(status_code=400, detail=f"Please use a PDF with 1–{MAX_PAGES} pages.")
    return doc


async def _read_upload(file: UploadFile) -> bytes:
    filename = (file.filename or "document.pdf").lower()
    if not filename.endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Please upload a .pdf file.")
    data = await file.read(MAX_FILE_BYTES + 1)
    if len(data) > MAX_FILE_BYTES:
        raise HTTPException(status_code=413, detail="The current limit is 20 MB per PDF.")
    if not data:
        raise HTTPException(status_code=400, detail="The selected PDF is empty.")
    return data


def _extract_page_spans(page: pymupdf.Page) -> list[dict[str, Any]]:
    extracted = page.get_text("dict", sort=False)
    spans: list[dict[str, Any]] = []
    for block_index, block in enumerate(extracted.get("blocks", [])):
        if block.get("type", 0) != 0:
            continue
        for line_index, line in enumerate(block.get("lines", [])):
            direction = line.get("dir", (1.0, 0.0))
            for span_index, span in enumerate(line.get("spans", [])):
                text = span.get("text", "")
                bbox = span.get("bbox")
                origin = span.get("origin")
                if not text or not text.strip() or not bbox or not origin:
                    continue
                if len(bbox) != 4 or len(origin) != 2:
                    continue
                x0, y0, x1, y1 = [float(v) for v in bbox]
                if x1 <= x0 or y1 <= y0:
                    continue
                spans.append(
                    {
                        "id": f"{block_index}:{line_index}:{span_index}",
                        "text": text,
                        "bbox": [x0, y0, x1, y1],
                        "origin": [float(origin[0]), float(origin[1])],
                        "font": str(span.get("font", "")),
                        "size": float(span.get("size", 10.0)),
                        "flags": int(span.get("flags", 0)),
                        "color": int(span.get("color", 0)),
                        "alpha": int(span.get("alpha", 255)),
                        "direction": [float(direction[0]), float(direction[1])],
                        "editable": _is_horizontal(direction),
                    }
                )
    return spans


@app.get("/health")
def health() -> dict[str, Any]:
    return {"status": "ok", "version": APP_VERSION, "engine": "PyMuPDF", "engine_version": pymupdf.VersionBind}


@app.post("/analyze")
async def analyze_pdf(file: UploadFile = File(...)) -> dict[str, Any]:
    data = await _read_upload(file)
    doc = _open_pdf(data)
    try:
        pages = []
        for page_number, page in enumerate(doc):
            pages.append(
                {
                    "page": page_number,
                    "width": float(page.rect.width),
                    "height": float(page.rect.height),
                    "rotation": int(page.rotation),
                    "spans": _extract_page_spans(page),
                }
            )
        return {
            "version": APP_VERSION,
            "page_count": doc.page_count,
            "file_size": len(data),
            "pages": pages,
            "warnings": [
                "Only selectable text can be edited. Text embedded in scanned images is not detected.",
                "Rotated or vertical text is shown but cannot currently be selected for editing.",
            ],
        }
    finally:
        doc.close()


def _page_font_resources(page: pymupdf.Page) -> list[dict[str, Any]]:
    resources = []
    for entry in page.get_fonts(full=True):
        if len(entry) < 7:
            continue
        xref, ext, font_type, basefont, resource_name, encoding, referencer = entry[:7]
        resources.append(
            {
                "xref": int(xref),
                "ext": str(ext),
                "type": str(font_type),
                "basefont": str(basefont),
                "resource": str(resource_name),
                "encoding": str(encoding),
                "referencer": int(referencer),
            }
        )
    return resources


def _find_font_resource(page: pymupdf.Page, span_font: str) -> dict[str, Any] | None:
    target = _normalise_font_name(span_font)
    candidates = _page_font_resources(page)
    exact = [item for item in candidates if _normalise_font_name(item["basefont"]) == target]
    if exact:
        return exact[0]
    # Some PDFs expose a subset prefix or a PostScript suffix differently in extraction.
    partial = [
        item for item in candidates
        if target and (
            target in _normalise_font_name(item["basefont"])
            or _normalise_font_name(item["basefont"]) in target
        )
    ]
    return partial[0] if len(partial) == 1 else None


def _font_fallback_name(flags: int, font_name: str) -> str:
    lower = font_name.lower()
    bold = bool(flags & (1 << 4))
    italic = bool(flags & (1 << 1))
    mono = bool(flags & (1 << 3)) or "courier" in lower or "mono" in lower
    serif = bool(flags & (1 << 2)) or any(token in lower for token in ("times", "serif", "garamond", "georgia", "palatino"))
    if mono:
        return "cobi" if bold and italic else "cobo" if bold else "coit" if italic else "cour"
    if serif:
        return "tibi" if bold and italic else "tibo" if bold else "tiit" if italic else "tiro"
    return "hebi" if bold and italic else "hebo" if bold else "heit" if italic else "helv"


def _font_probe(doc: pymupdf.Document, resource: dict[str, Any] | None, span_font: str, flags: int) -> tuple[str, pymupdf.Font | None, bool, str | None]:
    if resource:
        xref = resource["xref"]
        if xref > 0:
            try:
                _name, _ext, _kind, buffer = doc.extract_font(xref)
                if buffer:
                    probe = pymupdf.Font(fontbuffer=buffer)
                    return f"/{resource['resource']}", probe, True, None
            except Exception:
                pass
        # Unembedded standard fonts can still be referenced by their page resource name.
        try:
            probe = pymupdf.Font(fontname=_font_fallback_name(flags, span_font))
            return f"/{resource['resource']}", probe, True, None
        except Exception:
            pass

    fallback = _font_fallback_name(flags, span_font)
    try:
        return fallback, pymupdf.Font(fontname=fallback), False, (
            f"The original font '{span_font or 'unknown'}' was not reusable; a similar built-in font was used."
        )
    except Exception:
        return "helv", pymupdf.Font("helv"), False, "The original font was unavailable; Helvetica was used instead."


def _span_index(page: pymupdf.Page) -> dict[str, dict[str, Any]]:
    items: dict[str, dict[str, Any]] = {}
    extracted = page.get_text("dict", sort=False)
    for block_index, block in enumerate(extracted.get("blocks", [])):
        if block.get("type", 0) != 0:
            continue
        for line_index, line in enumerate(block.get("lines", [])):
            direction = line.get("dir", (1.0, 0.0))
            for span_index, span in enumerate(line.get("spans", [])):
                if not span.get("text", "").strip() or not span.get("bbox") or not span.get("origin"):
                    continue
                enriched = dict(span)
                enriched["_direction"] = direction
                key = f"{block_index}:{line_index}:{span_index}"
                items[key] = enriched
    return items


def _overlaps(a: list[float], b: list[float]) -> bool:
    return min(a[2], b[2]) > max(a[0], b[0]) and min(a[3], b[3]) > max(a[1], b[1])


def _clean_text(value: Any) -> str:
    if not isinstance(value, str):
        raise HTTPException(status_code=400, detail="Replacement text must be a string.")
    if len(value) > 1500:
        raise HTTPException(status_code=400, detail="Replacement text must be 1,500 characters or fewer.")
    if any(ord(ch) < 32 and ch not in "\n\t" for ch in value):
        raise HTTPException(status_code=400, detail="Replacement text contains unsupported control characters.")
    if "\n" in value or "\r" in value:
        raise HTTPException(status_code=400, detail="Please replace one text line at a time.")
    return value


@app.post("/edit")
async def edit_pdf(
    file: UploadFile = File(...),
    edits_json: str = Form(...),
) -> Response:
    data = await _read_upload(file)
    try:
        requested_edits = json.loads(edits_json)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=400, detail="The edit instructions are not valid JSON.") from exc
    if not isinstance(requested_edits, list) or not requested_edits:
        raise HTTPException(status_code=400, detail="Add at least one text edit before exporting.")
    if len(requested_edits) > MAX_EDITS:
        raise HTTPException(status_code=400, detail=f"A maximum of {MAX_EDITS} text edits is allowed per export.")

    doc = _open_pdf(data)
    warnings: list[str] = []
    try:
        normalised: dict[int, list[dict[str, Any]]] = defaultdict(list)
        for edit in requested_edits:
            if not isinstance(edit, dict):
                raise HTTPException(status_code=400, detail="An edit instruction is malformed.")
            try:
                page_number = int(edit.get("page"))
            except (TypeError, ValueError) as exc:
                raise HTTPException(status_code=400, detail="An edit has an invalid page number.") from exc
            if page_number < 0 or page_number >= doc.page_count:
                raise HTTPException(status_code=400, detail="An edit refers to a page outside this PDF.")
            span_id = edit.get("span_id")
            if not isinstance(span_id, str) or not re.fullmatch(r"\d+:\d+:\d+", span_id):
                raise HTTPException(status_code=400, detail="An edit refers to an invalid text selection.")
            replacement = _clean_text(edit.get("text", ""))
            normalised[page_number].append({"span_id": span_id, "text": replacement})

        # Validate all target spans before changing any page.
        prepared: dict[int, list[dict[str, Any]]] = {}
        for page_number, page_edits in normalised.items():
            page = doc[page_number]
            if page.rotation != 0:
                raise HTTPException(status_code=400, detail=f"Page {page_number + 1} is rotated. Rotated pages are not supported yet.")
            spans = _span_index(page)
            prepared[page_number] = []
            seen_ids: set[str] = set()
            for edit in page_edits:
                span_id = edit["span_id"]
                if span_id in seen_ids:
                    raise HTTPException(status_code=400, detail="The same text selection was submitted more than once.")
                seen_ids.add(span_id)
                span = spans.get(span_id)
                if span is None:
                    raise HTTPException(status_code=400, detail="A selected text segment could not be found in the original PDF. Please reopen the PDF and try again.")
                rect = [float(x) for x in span["bbox"]]
                if not _is_horizontal(span.get("_direction", (1, 0))):
                    raise HTTPException(status_code=400, detail="Rotated or vertical text is not supported yet.")
                for other_id, other in spans.items():
                    if other_id == span_id:
                        continue
                    other_rect = [float(x) for x in other["bbox"]]
                    if _overlaps(rect, other_rect):
                        intersection = max(0.0, min(rect[2], other_rect[2]) - max(rect[0], other_rect[0])) * max(0.0, min(rect[3], other_rect[3]) - max(rect[1], other_rect[1]))
                        area = max(0.001, (rect[2] - rect[0]) * (rect[3] - rect[1]))
                        if intersection / area > 0.08:
                            raise HTTPException(status_code=400, detail="The selected text overlaps another text segment. Select a more precise text line to avoid removing neighboring text.")
                resource = _find_font_resource(page, str(span.get("font", "")))
                font_ref, font_probe, reused, font_warning = _font_probe(
                    doc, resource, str(span.get("font", "")), int(span.get("flags", 0))
                )
                replacement = edit["text"]
                if replacement and font_probe:
                    missing = [ch for ch in replacement if ch not in " \t" and not font_probe.has_glyph(ord(ch))]
                    if missing:
                        fallback = _font_fallback_name(int(span.get("flags", 0)), str(span.get("font", "")))
                        font_ref = fallback
                        font_probe = pymupdf.Font(fontname=fallback)
                        reused = False
                        font_warning = "The original embedded font does not contain every new character; a similar standard font was used for the replacement."
                if font_warning:
                    warnings.append(font_warning)

                bbox = [float(x) for x in span["bbox"]]
                original_text = str(span.get("text", ""))
                origin = [float(x) for x in span.get("origin", (bbox[0], bbox[3]))]
                size = float(span.get("size", 10.0))
                original_width = max(0.1, bbox[2] - bbox[0])
                try:
                    if font_probe and original_text:
                        original_width = max(0.1, font_probe.text_length(original_text, fontsize=size))
                except Exception:
                    pass
                scale_x = 1.0
                if replacement and font_probe:
                    try:
                        new_width = max(0.1, font_probe.text_length(replacement, fontsize=size))
                        scale_x = original_width / new_width
                    except Exception:
                        scale_x = 1.0
                if replacement and not 0.55 <= scale_x <= 1.8:
                    warnings.append(
                        f"Page {page_number + 1}: replacement length differs substantially from the original; the text may not fit naturally."
                    )
                scale_x = min(1.8, max(0.55, scale_x))

                colour_int = int(span.get("color", 0))
                colour = _colour_from_int(colour_int)
                alpha = max(0, min(255, int(span.get("alpha", 255)))) / 255.0
                prepared[page_number].append(
                    {
                        "span_id": span_id,
                        "rect": bbox,
                        "origin": origin,
                        "size": size,
                        "font_ref": font_ref,
                        "font_reused": reused,
                        "scale_x": scale_x,
                        "colour": colour,
                        "alpha": alpha,
                        "text": replacement,
                    }
                )

        # Redact only text. fill=False keeps the annotation transparent; images=0 and
        # graphics=0 preserve backgrounds, photographs, and vector line art.
        for page_number, page_edits in prepared.items():
            page = doc[page_number]
            for edit in page_edits:
                page.add_redact_annot(
                    pymupdf.Rect(edit["rect"]),
                    fill=False,
                    cross_out=False,
                )
            page.apply_redactions(images=0, graphics=0, text=0)

        # Reinsert text using the original page font resource where the glyphs exist.
        for page_number, page_edits in prepared.items():
            page = doc[page_number]
            for edit in page_edits:
                text = edit["text"]
                if not text:
                    continue
                morph = None
                if abs(edit["scale_x"] - 1.0) > 0.002:
                    pivot = pymupdf.Point(edit["origin"])
                    matrix = pymupdf.Matrix(edit["scale_x"], 0, 0, 1, 0, 0)
                    morph = (pivot, matrix)
                try:
                    page.insert_text(
                        pymupdf.Point(edit["origin"]),
                        text,
                        fontname=edit["font_ref"],
                        fontsize=edit["size"],
                        color=edit["colour"],
                        fill_opacity=edit["alpha"],
                        morph=morph,
                        overlay=True,
                    )
                except Exception as exc:
                    raise HTTPException(
                        status_code=422,
                        detail=(
                            "The original font could not render this replacement. "
                            "Try a shorter English replacement or a PDF with an embeddable font."
                        ),
                    ) from exc

        output = doc.tobytes(garbage=4, deflate=True, clean=True)
        if not output.startswith(b"%PDF-"):
            raise HTTPException(status_code=500, detail="The PDF processor could not generate a valid output file.")
        # Do not return edit text or source filename in headers; source data lives only in memory.
        warning_header = " | ".join(dict.fromkeys(warnings))[:1500]
        headers = {
            "Content-Disposition": 'attachment; filename="edited-document.pdf"',
            "Cache-Control": "no-store, private",
            "Pragma": "no-cache",
        }
        if warning_header:
            headers["X-PDF-Editor-Warnings"] = warning_header
        return Response(content=output, media_type="application/pdf", headers=headers)
    finally:
        doc.close()
