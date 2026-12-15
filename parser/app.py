"""PDF -> Markdown with Docling. One endpoint: POST /parse (multipart file).

Docling finds the page layout, reading order, headings and table structure, then
exports Markdown: headings become #, tables become Markdown tables, pictures become
placeholders. OCR is off, so a scanned PDF with no text layer comes back empty."""
import os
import time
from io import BytesIO

from docling.datamodel.base_models import DocumentStream, InputFormat
from docling.datamodel.pipeline_options import PdfPipelineOptions
from docling.document_converter import DocumentConverter, PdfFormatOption
from fastapi import FastAPI, File, HTTPException, UploadFile

opts = PdfPipelineOptions(artifacts_path=os.environ.get("DOCLING_ARTIFACTS", "/models"),
                          do_ocr=False, do_table_structure=True)
converter = DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=opts)})
app = FastAPI(title="Docling parser")


@app.get("/health")
def health():
    return {"ok": True}


@app.post("/parse")
async def parse(file: UploadFile = File(...)):
    data = await file.read()
    t = time.perf_counter()
    try:
        res = converter.convert(DocumentStream(name=file.filename or "doc.pdf", stream=BytesIO(data)))
    except Exception as e:
        raise HTTPException(422, f"Docling could not parse the file: {e}")
    doc = res.document
    return {"markdown": doc.export_to_markdown(),
            "pages": len(doc.pages), "tables": len(doc.tables), "pictures": len(doc.pictures),
            "seconds": round(time.perf_counter() - t, 1)}
