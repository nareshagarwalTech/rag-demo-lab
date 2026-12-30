#!/usr/bin/env bash
# Deploy the lab to one EC2 machine (Ubuntu 24.04) and serve it over HTTPS behind the lab's own
# sign-in page (AUTH_MODE=on; see api/app/auth.py).
#
#   scripts/deploy_aws.sh <public-ip> <ssh-key-file> [host-name]
#
# host-name defaults to rag.ai-lab.globalsmartit.com, whose DNS A record must point at <public-ip>;
# pass <ip-with-dashes>.sslip.io to use a free name that needs no DNS.
#
# Copies the code, .env (never printed) and the current local database to the machine, installs
# Docker there, renders the Caddy config, starts everything with deploy/aws/docker-compose.aws.yml
# and pulls the Ollama models. Safe to run again: it updates code, config and data in place.
# Passwords and the session-signing secret are kept in deploy/aws/.secrets on this Mac (not in git).
set -euo pipefail
IP=${1:?public IP}; KEY=${2:?ssh key file}
cd "$(dirname "$0")/.."
HOST=${3:-rag.ai-lab.globalsmartit.com}
KH=deploy/aws/known_hosts   # this server's host key, kept with the deploy files (not in ~/.ssh)
OPTS=(-i "$KEY" -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$KH" -o ConnectTimeout=10)
SSH=(ssh "${OPTS[@]}" "ubuntu@$IP")
SECRETS=deploy/aws/.secrets
COMPOSE="docker compose -f docker-compose.yml -f deploy/aws/docker-compose.aws.yml"

# 1. Secrets, made once and kept on this Mac only: the admin password, the shared password of
#    the persona demo accounts, and the key that signs session cookies.
umask 077; touch "$SECRETS"
add_secret() { grep -q "^$1=" "$SECRETS" || printf '%s=%s\n' "$1" "$2" >> "$SECRETS"; }
add_secret LAB_USER admin
add_secret LAB_PASSWORD "$(openssl rand -base64 18 | tr -d '/+=')"
add_secret DEMO_PASSWORD "$(openssl rand -base64 12 | tr -d '/+=')"
add_secret SESSION_SECRET "$(openssl rand -hex 32)"
umask 022
# shellcheck disable=SC1090
source "$SECRETS"

echo "== Docker on the server"
"${SSH[@]}" 'command -v docker >/dev/null || { sudo apt-get update -qq && sudo apt-get install -y -qq docker.io docker-compose-v2 rsync >/dev/null && sudo usermod -aG docker ubuntu; }; docker --version'

echo "== Code and data"
rsync -az --delete -e "ssh ${OPTS[*]}" \
  --exclude .git --exclude node_modules --exclude .next --exclude __pycache__ --exclude .venv \
  --exclude .env --exclude deploy/aws/.secrets --exclude deploy/aws/Caddyfile.live --exclude "deploy/aws/rag-lab-key*" --exclude deploy/aws/known_hosts \
  ./ "ubuntu@$IP:rag-demo-lab/"
scp -q "${OPTS[@]}" .env "ubuntu@$IP:rag-demo-lab/.env"          # the API key goes over SSH, never printed
printf 'LAB_HOST=%s\nSESSION_SECRET=%s\n' "$HOST" "$SESSION_SECRET" | "${SSH[@]}" "chmod 600 rag-demo-lab/.env && cat >> rag-demo-lab/.env"

echo "== Caddy config for https://$HOST"
"${SSH[@]}" "cd rag-demo-lab && sed 's/__HOST__/$HOST/' deploy/aws/Caddyfile > deploy/aws/Caddyfile.live"

echo "== Database (copied from this Mac)"
if ! "${SSH[@]}" "cd rag-demo-lab && sudo $COMPOSE exec -T db psql -U rag -d rag -tAc 'select 1 from documents limit 1'" >/dev/null 2>&1; then
  docker compose exec -T db pg_dump -U rag -Fc rag > /tmp/rag-lab.dump
  scp -q "${OPTS[@]}" /tmp/rag-lab.dump "ubuntu@$IP:rag-lab.dump"; rm -f /tmp/rag-lab.dump
  "${SSH[@]}" "cd rag-demo-lab && sudo $COMPOSE up -d db && until sudo $COMPOSE exec -T db pg_isready -U rag -d rag >/dev/null 2>&1; do sleep 2; done
    sudo $COMPOSE exec -T db pg_restore -U rag -d rag --no-owner --no-acl < ~/rag-lab.dump || true; rm -f ~/rag-lab.dump"
else
  echo "   already restored; leaving the server's database as it is"
fi

echo "== Build and start (the first build takes 10-20 minutes)"
"${SSH[@]}" "cd rag-demo-lab && sudo $COMPOSE up -d --build 2>&1 | tail -3"
"${SSH[@]}" "cd rag-demo-lab && sudo $COMPOSE restart caddy >/dev/null"   # reload Caddyfile.live (new host name)

echo "== Sign-in accounts (created once; passwords changed in the app are kept)"
add_account() {  # name persona [--admin] ; the password goes over stdin, never on a command line
  printf '%s\n' "$1" | "${SSH[@]}" "cd rag-demo-lab && sudo $COMPOSE exec -T api python -m app.auth add $2 --persona $3 ${4:-} --if-missing"
}
until "${SSH[@]}" "cd rag-demo-lab && sudo $COMPOSE exec -T api python -c 'import app.auth'" >/dev/null 2>&1; do sleep 3; done
add_account "$LAB_PASSWORD" "$LAB_USER" employee --admin
for p in employee manager hr sre finance contractor globex; do add_account "$DEMO_PASSWORD" "$p" "$p"; done

echo "== Ollama models"
"${SSH[@]}" "cd rag-demo-lab && for m in qwen3-embedding:0.6b nomic-embed-text qwen3:4b; do sudo $COMPOSE exec -T ollama ollama pull \$m >/dev/null && echo \"   \$m\"; done"

echo "== Check"
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "https://$HOST/api/health" || true)
  [ "$code" = 200 ] && break; sleep 5
done
echo "   https://$HOST/api/health -> $code"
echo "Open https://$HOST  (admin: $LAB_USER, LAB_PASSWORD in $SECRETS; persona accounts employee, manager, hr,"
echo "  sre, finance, contractor and globex share DEMO_PASSWORD in $SECRETS)"
