"""Local retrieval models for the lab, on CPU through ONNX (fastembed): a cross-encoder reranker,
SPLADE learned sparse vectors and ColBERT late interaction. Each model downloads from Hugging Face
the first time it is used and stays cached in the `models` volume. Reached by the API only."""
import gc
import threading

import numpy as np
from fastapi import FastAPI
from pydantic import BaseModel

RERANKER = "BAAI/bge-reranker-v2-m3-int8"
SPLADE = "prithivida/Splade_PP_en_v1"
COLBERT = "colbert-ir/colbertv2.0"

app = FastAPI(title="RAG lab models")
_models, _lock = {}, threading.Lock()


def model(name: str):
    """One model in memory at a time: the lab VM is small, and the three together (plus the parser's
    layout models) ran it out of memory. Switching model costs a second or two to reload from disk."""
    with _lock:
        if name not in _models:
            from fastembed import LateInteractionTextEmbedding, SparseTextEmbedding
            from fastembed.rerank.cross_encoder import TextCrossEncoder
            _models.clear()
            gc.collect()
            cls = {RERANKER: TextCrossEncoder, SPLADE: SparseTextEmbedding, COLBERT: LateInteractionTextEmbedding}[name]
            _models[name] = cls(model_name=name)
        return _models[name]


class Rerank(BaseModel):
    query: str
    documents: list[str]


class Texts(BaseModel):
    texts: list[str]
    query: bool = False


class ColbertScore(BaseModel):
    query: str
    documents: list[str]


@app.get("/health")
def health():
    return {"ok": True, "loaded": sorted(_models), "models": {"reranker": RERANKER, "splade": SPLADE, "colbert": COLBERT}}


@app.post("/rerank")
def rerank(r: Rerank):
    """Cross-encoder: reads the question and each passage together, returns one relevance score each."""
    return {"model": RERANKER, "scores": [float(s) for s in model(RERANKER).rerank(r.query, r.documents, batch_size=8)]}


@app.post("/splade")
def splade(t: Texts):
    """SPLADE: a sparse vector over the vocabulary (term id -> weight), with expansion terms."""
    m = model(SPLADE)
    embs = list(m.query_embed(t.texts) if t.query else m.embed(t.texts, batch_size=16))
    tok = m.model.tokenizer if hasattr(m, "model") and hasattr(m.model, "tokenizer") else None
    out = []
    for e in embs:
        idx, val = [int(i) for i in e.indices], [float(v) for v in e.values]
        top = sorted(zip(idx, val), key=lambda x: -x[1])[:12]
        terms = []
        if tok is not None:
            try:
                terms = [[tok.id_to_token(i), round(v, 3)] for i, v in top]
            except Exception:
                terms = []
        out.append({"indices": idx, "values": val, "top_terms": terms})
    return {"model": SPLADE, "dim": 30522, "vectors": out}


@app.post("/colbert")
def colbert(c: ColbertScore):
    """ColBERT late interaction: one vector per token; score = sum over query tokens of the best
    match among the passage's tokens (MaxSim)."""
    m = model(COLBERT)
    q = next(iter(m.query_embed([c.query])))
    docs = list(m.embed(c.documents, batch_size=8))
    scores = [float(np.max(q @ d.T, axis=1).sum()) for d in docs]
    return {"model": COLBERT, "scores": scores, "query_tokens": int(q.shape[0])}
