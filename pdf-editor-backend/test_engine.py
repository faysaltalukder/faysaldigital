"""Smoke test for transparent PDF text replacement.

Run with: python test_engine.py
"""
import json
import pymupdf
from fastapi.testclient import TestClient
from main import app

doc = pymupdf.open()
page = doc.new_page(width=420, height=240)
page.draw_rect((45, 42, 375, 125), color=None, fill=(0.88, 0.93, 0.99))
page.insert_text((65, 92), "ORIGINAL TEXT", fontname="helv", fontsize=20, color=(0.08, 0.12, 0.22))
source = doc.tobytes()
doc.close()

client = TestClient(app)
analysis = client.post("/analyze", files={"file": ("sample.pdf", source, "application/pdf")})
assert analysis.status_code == 200, analysis.text
span = next(item for item in analysis.json()["pages"][0]["spans"] if "ORIGINAL" in item["text"])
response = client.post(
    "/edit",
    files={"file": ("sample.pdf", source, "application/pdf")},
    data={"edits_json": json.dumps([{"page": 0, "span_id": span["id"], "text": "REVISED TEXT"}])},
)
assert response.status_code == 200, response.text
result = pymupdf.open(stream=response.content, filetype="pdf")
page = result[0]
assert "REVISED TEXT" in page.get_text()
assert "ORIGINAL TEXT" not in page.get_text()
assert page.get_drawings(), "The coloured vector background should remain."
pix = page.get_pixmap(matrix=pymupdf.Matrix(1, 1), alpha=False)
offset = (55 * pix.width + 55) * pix.n
rgb = tuple(pix.samples[offset:offset + 3])
assert rgb[0] < 250 and rgb[2] > rgb[0], rgb
result.close()
print("PASS: replacement is selectable and the vector background is preserved.")
