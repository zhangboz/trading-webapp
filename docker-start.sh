#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

fail() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

command -v docker >/dev/null 2>&1 \
  || fail 'Docker was not found. Install Docker Desktop or Docker Engine with Docker Compose v2, then run this launcher again.'

docker info >/dev/null 2>&1 \
  || fail 'Docker is not running. Start Docker Desktop or the Docker daemon, then run this launcher again.'

docker compose version >/dev/null 2>&1 \
  || fail 'Docker Compose v2 was not found. Install or enable the Docker Compose CLI plugin, then run this launcher again.'

if [[ ! -f .env ]]; then
  printf 'Optional Tiingo configuration\n'
  printf 'Press Enter to use offline deterministic demo data.\n'
  read -r -s -p 'Tiingo API key (optional; input hidden): ' tiingo_key
  printf '\n'
  {
    printf '# Optional Docker launch configuration. This file is ignored by Git.\n'
    printf 'TIINGO_API_KEY=%s\n' "$tiingo_key"
    printf 'TIINGO_SCHEDULER_ENABLED=false\n'
  } > .env
  chmod 600 .env 2>/dev/null || true
  printf 'Saved local Docker configuration in .env.\n'
fi

docker compose up --build --detach

for _ in $(seq 1 45); do
  if docker compose exec --no-tty api node -e "fetch('http://127.0.0.1:3002/api/health').then(response => { if (!response.ok) process.exit(1); }).catch(() => process.exit(1))" >/dev/null 2>&1; then
    printf '\nTrading Lab is running at http://localhost:3000\n'
    printf 'Stop it with: docker compose down\n'
    exit 0
  fi
  sleep 2
done

docker compose ps
fail 'The containers started but the app did not become ready within 90 seconds. Review: docker compose logs'
