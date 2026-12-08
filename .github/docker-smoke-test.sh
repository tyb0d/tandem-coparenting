#!/bin/sh
# Checks the Docker image the way a self-hoster would use it:
#  1. compose.yaml starts it, a parent signs up, the app isn't root, data survives a restart
#  2. with BACKUP_URL, Litestream backs up the database and restores it onto an empty disk
# Run from the repository root after building the image (see .github/workflows/docker.yml).
set -eu
IMAGE="${IMAGE:-ghcr.io/tyb0d/tandem-coparenting:latest}"
PASSWORD='correct horse battery'

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    docker compose logs --no-color || true
    docker logs tandem-backup-1 || true
    docker logs tandem-backup-2 || true
  fi
  docker compose down -v || true
  docker rm -f tandem-backup-1 tandem-backup-2 >/dev/null 2>&1 || true
  docker volume rm tandem-disk-1 tandem-disk-2 >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

wait_up() { # base URL
  i=0
  until curl -fsS "$1/healthz" >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -lt 60 ] || { echo "FAIL: Tandem didn't start at $1"; exit 1; }
    sleep 1
  done
}
post() { # base URL, path, form fields...
  base="$1"; path="$2"; shift 2
  curl -s -o /dev/null -w '%{http_code}' -H "Origin: $base" -X POST "$@" "$base$path"
}
expect_303() { # what, status
  [ "$2" = 303 ] || { echo "FAIL: $1 returned $2"; exit 1; }
}

echo "== compose.yaml"
docker compose up -d
B=http://localhost:8080
wait_up "$B"
expect_303 "sign-up" "$(post "$B" /signup --data-urlencode name=Test --data-urlencode email=test@example.com --data-urlencode "password=$PASSWORD")"
uid=$(docker compose exec -T tandem awk '/^Uid:/ { print $2 }' /proc/1/status)
[ "$uid" != 0 ] || { echo "FAIL: the app runs as root"; exit 1; }
test -f data/tandem.db || { echo "FAIL: no database in ./data"; exit 1; }
docker compose restart
wait_up "$B"
expect_303 "log-in after restart" "$(post "$B" /login --data-urlencode email=test@example.com --data-urlencode "password=$PASSWORD")"
docker compose exec -T -u node tandem node scripts/reset-password.js test@example.com | grep -q 'Temporary password' \
  || { echo "FAIL: password reset script"; exit 1; }
docker compose down

echo "== backups and restore"
mkdir -p backup && chmod 777 backup
docker run -d --name tandem-backup-1 -p 8081:8080 -e BACKUP_URL=file:///backup/tandem \
  -v tandem-disk-1:/data -v "$PWD/backup:/backup" "$IMAGE" >/dev/null
wait_up http://localhost:8081
expect_303 "sign-up (backup)" "$(post http://localhost:8081 /signup --data-urlencode name=Backup --data-urlencode email=backup@example.com --data-urlencode "password=$PASSWORD")"
sleep 5
docker stop -t 15 tandem-backup-1 >/dev/null
# A brand-new, empty disk: the account can only come from the backup.
docker run -d --name tandem-backup-2 -p 8082:8080 -e BACKUP_URL=file:///backup/tandem \
  -v tandem-disk-2:/data -v "$PWD/backup:/backup" "$IMAGE" >/dev/null
wait_up http://localhost:8082
expect_303 "log-in on the restored server" "$(post http://localhost:8082 /login --data-urlencode email=backup@example.com --data-urlencode "password=$PASSWORD")"

echo "Docker smoke test passed"
