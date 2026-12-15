#!/usr/bin/env bash
# Fetch the Policy desk corpus: 26 public GitLab Handbook pages (CC BY-SA 4.0),
# pinned to one commit so the golden set stays valid.
set -euo pipefail

COMMIT="${HANDBOOK_COMMIT:-d1645059e695675e4b2fbad4371f6cba4fbf6b8f}"
RAW="https://gitlab.com/gitlab-com/content-sites/handbook/-/raw/${COMMIT}"
OUT="$(cd "$(dirname "$0")/.." && pwd)/data/handbook"
mkdir -p "$OUT"

PAGES=(
  people-group/time-off-and-absence/_index.md
  people-group/time-off-and-absence/leave-types.md
  people-group/time-off-and-absence/time-off-types.md
  people-group/time-off-and-absence/time-away-philosophy.md
  people-group/anti-harassment.md
  people-group/acceptable-use-policy.md
  people-group/relocation.md
  people-group/promotions-transfers.md
  people-group/contracts-probation-periods.md
  people-group/visas.md
  people-group/360-feedback.md
  total-rewards/benefits/_index.md
  total-rewards/benefits/parental-leave-toolkit.md
  total-rewards/benefits/modern-health.md
  total-rewards/benefits/general-and-entity-benefits/_index.md
  total-rewards/benefits/general-and-entity-benefits/ltd-benefits-uk.md
  total-rewards/benefits/general-and-entity-benefits/canada-corp-benefits.md
  total-rewards/incentives.md
  total-rewards/stock-options.md
  total-rewards/compensation/_index.md
  people-policies/leave-of-absence/_index.md
  people-policies/leave-of-absence/us.md
  people-policies/inc-usa.md
  finance/expenses.md
  finance/travel/_index.md
  finance/spending-company-money.md
)

for p in "${PAGES[@]}"; do
  # people-group/time-off-and-absence/_index.md -> people-group__time-off-and-absence.md
  name="${p%.md}"; name="${name%/_index}"; name="${name//\//__}.md"
  curl -fsS "${RAW}/content/handbook/${p}" -o "${OUT}/${name}"
  echo "fetched ${name}"
done
curl -fsS "${RAW}/LICENSE" -o "${OUT}/LICENSE"
echo "${COMMIT}" > "${OUT}/COMMIT"
echo "done: $(ls "${OUT}"/*.md | wc -l | tr -d ' ') pages in ${OUT}"
