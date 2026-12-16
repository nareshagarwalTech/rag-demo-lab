#!/usr/bin/env bash
# Build every index, SPLADE vector set, summary and map the concept cards use, so each card runs in
# seconds during a demo. Safe to re-run: what is already built is skipped.
#   scripts/warm.sh
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose exec -T api python -m app.warm 2>&1 | grep -vE '^\|  |OpenTelemetry|^$|add_span_processor|set_global_tracer|has set this TracerProvider'
