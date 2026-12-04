#!/usr/bin/env bash
#
# compose-ops.sh — generic, project-agnostic docker compose wrapper.
#
# Works in ANY repo that has a compose file. Auto-detects:
#   - the compose file(s) and repo root (searches CWD upward),
#   - the service list and the "app" service for run/test/shell,
#   - the published host ports (for the port-conflict doctor).
#
# Two execution modes, by design:
#   DEV STACK   — long-running, binds host ports. Only ONE per machine per
#                 port set. Commands: up/down/start/stop/restart/logs/shell.
#   ISOLATED    — ephemeral `run --rm` for tests & one-offs. Runs under a
#                 separate project name with an auto-generated `ports: !reset
#                 []` override so it NEVER fights a running stack for ports.
#                 Commands: test / run / iso-down.
#
# Env overrides:
#   DC_DIR            force the repo dir (else auto-detected from CWD up)
#   APP_SVC           force the app/web service name (else auto-detected)
#   COMPOSE_ISO_PROJECT  isolated project name (default: <dir>-iso)
#
set -uo pipefail

# ---------------------------------------------------------------------------
# locate the compose project
# ---------------------------------------------------------------------------
find_dc_dir() {
  [ -n "${DC_DIR:-}" ] && { echo "$DC_DIR"; return; }
  local d="$PWD"
  while [ "$d" != "/" ]; do
    for f in docker-compose.yml docker-compose.yaml compose.yml compose.yaml; do
      [ -f "$d/$f" ] && { echo "$d"; return; }
    done
    d="$(dirname "$d")"
  done
  return 1
}

DCDIR="$(find_dc_dir)" || { echo "✗ No docker-compose.* / compose.* found from $PWD upward." >&2; echo "  Set DC_DIR=/path/to/repo to point me at one." >&2; exit 1; }
cd "$DCDIR" || exit 1

# base compose file (first match wins)
BASE=""
for f in docker-compose.yml docker-compose.yaml compose.yml compose.yaml; do
  [ -f "$f" ] && { BASE="$f"; break; }
done

PROJECT_DEFAULT="$(printf '%s' "$(basename "$DCDIR")" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9_-' '-')"
PROJECT_DEFAULT="${PROJECT_DEFAULT#-}"; PROJECT_DEFAULT="${PROJECT_DEFAULT%-}"
ISO_PROJECT="${COMPOSE_ISO_PROJECT:-${PROJECT_DEFAULT}-iso}"

# ---------------------------------------------------------------------------
# service detection
# ---------------------------------------------------------------------------
services() { docker compose config --services 2>/dev/null; }

detect_app_svc() {
  [ -n "${APP_SVC:-}" ] && { echo "$APP_SVC"; return; }
  local svcs; svcs="$(services)"
  for want in app web api backend django server; do
    grep -qx "$want" <<<"$svcs" && { echo "$want"; return; }
  done
  # else: first service that is not an obvious infra dependency
  while IFS= read -r s; do
    case "$s" in
      db|database|postgres|postgresql|mysql|mariadb|redis|rabbitmq|mq|broker|memcached|elasticsearch|kafka|zookeeper|minio|migrate|worker|celery*|beat*|vite|nginx) ;;
      *) echo "$s"; return ;;
    esac
  done <<<"$svcs"
  # last resort
  head -1 <<<"$svcs"
}

# Generate a temp override that strips all host port bindings, so an isolated
# stack can run alongside a live one without "port is already allocated".
gen_noports_override() {
  local f; f="$(mktemp -t compose-noports.XXXXXX)"; mv "$f" "$f.yml"; f="$f.yml"
  {
    echo "services:"
    services | while IFS= read -r s; do
      [ -n "$s" ] && printf '  %s:\n    ports: !reset []\n' "$s"
    done
  } > "$f"
  echo "$f"
}

iso_compose() {  # echoes the -p/-f flags for an isolated invocation
  local ov; ov="$(gen_noports_override)"
  echo "-p $ISO_PROJECT -f $BASE -f $ov"
}

banner() { echo "▶ [$PROJECT_DEFAULT @ $DCDIR] $*"; }

CMD="${1:-help}"; shift 2>/dev/null || true

case "$CMD" in
  # ---------------- DEV STACK (host ports) -------------------------------
  up)
      banner "up $*"
      docker compose up "$@" ;;            # add -d yourself for background
  upd|up-d)
      banner "up -d $*"
      docker compose up -d "$@" ;;
  down)
      banner "down $*"                       # pass -v to also drop volumes
      docker compose down "$@" ;;
  start)   banner "start $*"; docker compose start "$@" ;;
  stop)    banner "stop $*";  docker compose stop "$@" ;;
  restart) banner "restart $*"; docker compose restart "$@" ;;
  status|ps) docker compose ps "$@" ;;
  logs)
      # `logs <svc>` tails; default follows everything
      if [ $# -eq 0 ]; then docker compose logs -f --tail=120
      else docker compose logs -f --tail=120 "$@"; fi ;;
  build)   banner "build $*"; docker compose build "$@" ;;
  rebuild)
      banner "rebuild (no-cache) $*"
      docker compose build --no-cache "$@" && docker compose up -d "$@" ;;
  shell)
      svc="${1:-$(detect_app_svc)}"
      banner "shell -> $svc"
      docker compose exec "$svc" bash 2>/dev/null || docker compose exec "$svc" sh ;;
  exec)
      svc="$1"; shift
      docker compose exec "$svc" "$@" ;;
  restart-worker)
      # worker caches old code; plain restart can leave duplicates — recreate it
      svc="${1:-worker}"
      banner "recreate $svc"
      docker compose rm -sf "$svc" && docker compose up -d "$svc" ;;

  # ---------------- ISOLATED (no host ports, ephemeral) ------------------
  test)
      svc="$(detect_app_svc)"
      banner "isolated test -> $ISO_PROJECT ($svc pytest $*)"
      # shellcheck disable=SC2046
      docker compose $(iso_compose) run --rm "$svc" pytest "$@" ;;
  run)
      svc="$(detect_app_svc)"
      banner "isolated run -> $ISO_PROJECT ($svc $*)"
      # shellcheck disable=SC2046
      docker compose $(iso_compose) run --rm "$svc" "$@" ;;
  iso-down)
      banner "tear down isolated project $ISO_PROJECT"
      docker compose -p "$ISO_PROJECT" down -v "$@" ;;

  # ---------------- maintenance -----------------------------------------
  nuke)
      banner "down -v dev + isolated"
      docker compose down -v
      docker compose -p "$ISO_PROJECT" down -v 2>/dev/null || true ;;
  doctor)
      echo "== compose project =="
      echo "dir:        $DCDIR"
      echo "base file:  $BASE"
      echo "project:    $PROJECT_DEFAULT   (isolated: $ISO_PROJECT)"
      echo "app svc:    $(detect_app_svc)"
      echo "services:   $(services | paste -sd' ' -)"
      echo
      echo "== docker daemon =="
      if docker info >/dev/null 2>&1; then echo "✓ reachable"; else echo "✗ docker not reachable — start Docker Desktop"; fi
      echo
      if [ "$(uname)" = "Darwin" ]; then
        echo "== macOS memory pressure =="
        sysctl vm.swapusage 2>/dev/null | sed 's/^/  /'
        echo "  (Docker hangs under swap pressure — restart Docker Desktop / stop heavy stacks if 'used' is high)"
        echo
        echo "== published host ports & who holds them =="
        docker compose config 2>/dev/null \
          | grep -oE 'published: "?[0-9]+' | grep -oE '[0-9]+' | sort -un \
          | while read -r p; do
              holder="$(lsof -nP -iTCP:"$p" -sTCP:LISTEN 2>/dev/null | awk 'NR==2{print $1" (pid "$2")"}')"
              if [ -n "$holder" ]; then echo "  :$p  HELD by $holder"; else echo "  :$p  free"; fi
            done
      fi
      echo
      echo "== compose config validity =="
      # In a variable, not a file: nothing is ever written into the repo.
      if err="$(docker compose config -q 2>&1)"; then echo "✓ valid"; else echo "✗ invalid:"; sed 's/^/  /' <<<"$err"; fi ;;

  config) docker compose config "$@" ;;

  help|*)
      cat <<EOF
compose-ops — docker compose wrapper for: $PROJECT_DEFAULT ($DCDIR)

DEV STACK (binds host ports; one per machine):
  up [-d]              start stack (foreground; -d for background)
  upd                  start stack in background
  down [-v]            stop & remove (-v also drops volumes)
  start|stop|restart   lifecycle on existing containers
  status | ps          container status
  logs [svc]           follow logs (all, or one service)
  build [svc]          build images
  rebuild [svc]        build --no-cache, then up -d
  shell [svc]          exec bash in app (or named) service
  exec <svc> <cmd...>  exec arbitrary command
  restart-worker [svc] recreate worker (clears cached code; avoids dupes)

ISOLATED (no host ports, ephemeral — safe alongside a running stack):
  test [pytest args]   run the test suite in a throwaway stack
  run <cmd...>         one-off command (e.g. run python manage.py migrate)
  iso-down             tear down the isolated project & its volumes

MAINTENANCE:
  doctor               daemon + memory + port-holder + config diagnostics
  config               render the merged compose config
  nuke                 down -v the dev AND isolated projects

Env: DC_DIR, APP_SVC, COMPOSE_ISO_PROJECT
EOF
      ;;
esac
