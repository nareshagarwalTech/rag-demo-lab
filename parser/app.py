"""PDF -> Markdown. POST /parse (multipart file) with two choices, so the lab can show what
parsing does to answers:

- parser=docling (default): Docling finds the page layout, reading order, headings and table
  structure, then exports Markdown (headings become #, tables become Markdown tables).
- parser=plain: the PDF's text layer only, page by page (pypdfium2), the way a basic loader reads
  it: no headings, and tables come out as runs of numbers.
- ocr=true (Docling only): RapidOCR reads text from page images, for scanned PDFs with no text layer.

Each response also gives `page_starts`: the character offset where each page begins in the
Markdown, so chunks can cite pages. POST /scan renders text as an image-only PDF (a "scanned"
page with no text layer) for the OCR demo."""
import io
import os
import textwrap
import time
from io import BytesIO

import pypdfium2 as pdfium
from docling.datamodel.base_models import DocumentStream, InputFormat
from docling.datamodel.pipeline_options import PdfPipelineOptions, RapidOcrOptions
from docling.document_converter import DocumentConverter, PdfFormatOption
from fastapi import FastAPI, File, Form, HTTPException, Response, UploadFile
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ART = os.environ.get("DOCLING_ARTIFACTS", "/models")
_converters: dict[bool, DocumentConverter] = {}
app = FastAPI(title="Docling parser")


def converter(ocr: bool) -> DocumentConverter:
    if ocr not in _converters:
        opts = PdfPipelineOptions(artifacts_path=ART, do_ocr=ocr, do_table_structure=True)
        if ocr:
            opts.ocr_options = RapidOcrOptions(force_full_page_ocr=True)
        _converters[ocr] = DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=opts)})
    return _converters[ocr]


@app.get("/health")
def health():
    return {"ok": True}


def _join(pages: list[str]) -> tuple[str, list[int]]:
    out, starts, pos = [], [], 0
    for p in pages:
        starts.append(pos)
        out.append(p)
        pos += len(p) + 2
    return "\n\n".join(out), starts


@app.post("/parse")
async def parse(file: UploadFile = File(...), parser: str = Form("docling"), ocr: bool = Form(False)):
    data = await file.read()
    t = time.perf_counter()
    if parser == "plain":
        pdf = pdfium.PdfDocument(data)
        pages = [pdf[i].get_textpage().get_text_range().replace("\r\n", "\n").strip() for i in range(len(pdf))]
        md, starts = _join(pages)
        return {"markdown": md, "pages": len(pages), "tables": 0, "pictures": 0, "page_starts": starts,
                "parser": "plain", "ocr": False, "seconds": round(time.perf_counter() - t, 1)}
    if parser != "docling":
        raise HTTPException(422, f"unknown parser {parser!r}; choose docling or plain")
    try:
        res = converter(ocr).convert(DocumentStream(name=file.filename or "doc.pdf", stream=BytesIO(data)))
    except Exception as e:
        raise HTTPException(422, f"Docling could not parse the file: {e}")
    doc = res.document
    n = len(doc.pages)
    pages = [doc.export_to_markdown(page_no=i).strip() for i in sorted(doc.pages)] if n else []
    md, starts = _join(pages)
    return {"markdown": md, "pages": n, "tables": len(doc.tables), "pictures": len(doc.pictures),
            "page_starts": starts, "parser": "docling", "ocr": ocr, "seconds": round(time.perf_counter() - t, 1)}


@app.post("/scan")
async def scan(text: str = Form(...), title: str = Form("")):
    """Render text onto a slightly blurred, slightly rotated page image and save it as a PDF with
    no text layer, like a photocopied page run through a scanner."""
    W, H, M = 1700, 2200, 140
    img = Image.new("L", (W, H), 250)
    d = ImageDraw.Draw(img)
    big, body = ImageFont.load_default(size=46), ImageFont.load_default(size=30)
    y = M
    if title:
        d.text((M, y), title, fill=20, font=big)
        y += 90
    for para in text.split("\n"):
        for line in (textwrap.wrap(para, 88) or [""]):
            d.text((M, y), line, fill=35, font=body)
            y += 42
            if y > H - M:
                break
    img = img.rotate(0.6, fillcolor=250).filter(ImageFilter.GaussianBlur(0.7))
    buf = io.BytesIO()
    img.convert("RGB").save(buf, "PDF", resolution=200.0)
    return Response(buf.getvalue(), media_type="application/pdf")
