#!/usr/bin/env bash
# Deploy the lab to one EC2 machine (Ubuntu 24.04) and serve it at https://<ip>.sslip.io behind a
# username and password.
#
#   scripts/deploy_aws.sh <public-ip> <ssh-key-file>
#
# Copies the code, .env (never printed) and the current local database to the machine, installs
# Docker there, renders the Caddy config, starts everything with deploy/aws/docker-compose.aws.yml
# and pulls the Ollama models. Safe to run again: it updates code, config and data in place.
# The lab's password is kept in deploy/aws/.secrets on this Mac (not in git).
set -euo pipefail
IP=${1:?public IP}; KEY=${2:?ssh key file}
cd "$(dirname "$0")/.."
HOST="${IP//./-}.sslip.io"          # sslip.io resolves this name to $IP: a free name for HTTPS
KH=deploy/aws/known_hosts   # this server's host key, kept with the deploy files (not in ~/.ssh)
OPTS=(-i "$KEY" -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$KH" -o ConnectTimeout=10)
SSH=(ssh "${OPTS[@]}" "ubuntu@$IP")
SECRETS=deploy/aws/.secrets
COMPOSE="docker compose -f docker-compose.yml -f deploy/aws/docker-compose.aws.yml"

# 1. The lab's username and password (made once, kept on this Mac only).
if [ ! -f "$SECRETS" ]; then
  umask 077; printf 'LAB_USER=lab\nLAB_PASSWORD=%s\n' "$(openssl rand -base64 18 | tr -d '/+=')" > "$SECRETS"
fi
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
"${SSH[@]}" "chmod 600 rag-demo-lab/.env && grep -q '^LAB_HOST=' rag-demo-lab/.env || echo 'LAB_HOST=$HOST' >> rag-demo-lab/.env"

echo "== Caddy config for https://$HOST"
HASH=$("${SSH[@]}" "sudo docker run --rm caddy:2 caddy hash-password --plaintext '$LAB_PASSWORD'")
"${SSH[@]}" "cd rag-demo-lab && HOST='$HOST' LUSER='$LAB_USER' HASH='$HASH' python3 -c \"
import os; t = open('deploy/aws/Caddyfile').read()
t = t.replace('__HOST__', os.environ['HOST']).replace('__USER__', os.environ['LUSER']).replace('__HASH__', os.environ['HASH'])
open('deploy/aws/Caddyfile.live', 'w').write(t)\""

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

echo "== Ollama models"
"${SSH[@]}" "cd rag-demo-lab && for m in qwen3-embedding:0.6b nomic-embed-text qwen3:4b; do sudo $COMPOSE exec -T ollama ollama pull \$m >/dev/null && echo \"   \$m\"; done"

echo "== Check"
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' -u "$LAB_USER:$LAB_PASSWORD" "https://$HOST/api/health" || true)
  [ "$code" = 200 ] && break; sleep 5
done
echo "   https://$HOST/api/health -> $code"
echo "Open https://$HOST  (user $LAB_USER; password in $SECRETS)"
