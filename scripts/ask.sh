#!/usr/bin/env bash
# Ask the lab one question and print the answer, citations and trace pointer.
#   scripts/ask.sh "How many weeks of paid parental leave does GitLab provide?"
set -euo pipefail
Q="${1:-How many weeks of paid parental leave does GitLab provide?}"
curl -sS -X POST localhost:8000/ask -H 'content-type: application/json' \
  --data "$(python3 -c 'import json,sys; print(json.dumps({"question": sys.argv[1]}))' "$Q")" \
| python3 "$(dirname "$0")/show_answer.py"
