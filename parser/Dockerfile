# Docling PDF parser: layout analysis, reading order and table structure, CPU only.
# Its own container keeps PyTorch and the layout models out of the API image.
FROM python:3.12-slim
ENV PIP_NO_CACHE_DIR=1 PYTHONUNBUFFERED=1 HF_HUB_DISABLE_TELEMETRY=1 DOCLING_ARTIFACTS=/models
RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 && rm -rf /var/lib/apt/lists/*
WORKDIR /srv
COPY requirements.txt .
RUN pip install --extra-index-url https://download.pytorch.org/whl/cpu -r requirements.txt
# Prefetch only what the pipeline uses: layout and table structure (OCR is off).
RUN docling-tools models download layout tableformer -o /models
COPY app.py .
EXPOSE 8001
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8001"]
