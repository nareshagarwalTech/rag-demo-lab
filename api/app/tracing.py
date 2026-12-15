"""Every stage emits a span to Arize Phoenix (OpenTelemetry + OpenInference conventions)."""
import json
from contextlib import contextmanager

from opentelemetry import trace
from opentelemetry.trace import Status, StatusCode
from phoenix.otel import register

from .config import SETTINGS

_provider = register(
    project_name=SETTINGS.phoenix_project,
    endpoint=f"{SETTINGS.phoenix_endpoint}/v1/traces",
    batch=True,
    set_global_tracer_provider=True,
)
tracer = _provider.get_tracer("rag-demo-lab")


def _val(v):
    return v if isinstance(v, str) else json.dumps(v, default=str)


@contextmanager
def stage_span(name: str, kind: str, input_value=None, **attrs):
    """One span per pipeline stage. kind is an OpenInference span kind:
    CHAIN, EMBEDDING, RETRIEVER, LLM, TOOL..."""
    with tracer.start_as_current_span(name) as span:
        span.set_attribute("openinference.span.kind", kind)
        span.set_attribute("lab.stage", name)
        if input_value is not None:
            span.set_attribute("input.value", _val(input_value))
            span.set_attribute("input.mime_type", "text/plain" if isinstance(input_value, str) else "application/json")
        for k, v in attrs.items():
            if v is not None:
                span.set_attribute(k, v if isinstance(v, (str, int, float, bool)) else _val(v))
        try:
            yield span
            span.set_status(Status(StatusCode.OK))
        except Exception as e:
            span.record_exception(e)
            span.set_status(Status(StatusCode.ERROR, str(e)))
            raise


def set_output(span, value):
    span.set_attribute("output.value", _val(value))
    span.set_attribute("output.mime_type", "text/plain" if isinstance(value, str) else "application/json")


def current_trace_id() -> str:
    return format(trace.get_current_span().get_span_context().trace_id, "032x")


def flush():
    _provider.force_flush()
