#!/usr/bin/env bash
# Start the local DLP guardrail and MITM a specific process through it.
# Per-process only — nothing system-wide, no sudo, no system trust changes.
# When the launched process exits, its routing is gone (env lived only in it).
#
#   ./guardrail-ctl.sh run claude      # start guard (if needed) + launch claude routed through it
#   ./guardrail-ctl.sh run codex        # …or any tool
#   ./guardrail-ctl.sh on               # just start the services
#   ./guardrail-ctl.sh status
#   ./guardrail-ctl.sh off              # stop the services
#   ./guardrail-ctl.sh clear            # wipe recorded incidents (in-memory)
#   eval "$(./guardrail-ctl.sh env-on)" # route the CURRENT shell (then run several commands)
#   eval "$(./guardrail-ctl.sh env-off)"# un-route the current shell
set -uo pipefail
cd "$(dirname "$0")"                               # repo root
CA="$HOME/.mitmproxy/mitmproxy-ca-cert.pem"
MODE="${GUARDRAIL_MODE:-monitor}"                  # monitor (observe) | block
PROXY_PORT="${GUARDRAIL_PROXY_PORT:-8080}"
RUN_DIR="${GUARDRAIL_RUN_DIR:-/tmp/guardrail-pii-leakage-detector}"
CLASSIFIER_PID_FILE="$RUN_DIR/classifier.pid"
GATEWAY_PID_FILE="$RUN_DIR/gateway.pid"
MITM_PID_FILE="$RUN_DIR/mitmproxy.pid"
up(){ lsof -ti tcp:"$1" >/dev/null 2>&1; }
show_port(){ lsof -nP -iTCP:"$1" -sTCP:LISTEN || true; }
proxy_port_is_mitmproxy(){ show_port "$PROXY_PORT" | awk 'NR > 1 {print $1}' | grep -Eiq 'mitm'; }
ensure_run_dir(){ mkdir -p "$RUN_DIR"; }

remember_pid() {
  pid_file="$1"
  pid="$2"
  ensure_run_dir
  echo "$pid" > "$pid_file"
}

current_pgid() {
  ps -o pgid= -p "$$" 2>/dev/null | tr -d ' '
}

pid_pgid() {
  ps -o pgid= -p "$1" 2>/dev/null | tr -d ' '
}

group_alive() {
  pgid="$1"
  [ -n "$(ps -o pid= -g "$pgid" 2>/dev/null | tr -d ' ')" ]
}

stop_process_group() {
  pgid="$1"
  label="$2"
  [ -z "$pgid" ] && return 1
  [ "$pgid" = "$(current_pgid)" ] && return 1

  echo "stopping $label process group $pgid"
  kill -TERM "-$pgid" 2>/dev/null || true

  for _ in $(seq 1 20); do
    group_alive "$pgid" || return 0
    sleep 0.2
  done

  echo "$label process group $pgid did not stop after SIGTERM; sending SIGKILL"
  kill -KILL "-$pgid" 2>/dev/null || true
}

stop_pid_file() {
  pid_file="$1"
  label="$2"
  [ -f "$pid_file" ] || return 0

  pid="$(cat "$pid_file" 2>/dev/null || true)"
  rm -f "$pid_file"
  case "$pid" in
    ''|*[!0-9]*) return 0 ;;
  esac

  kill -0 "$pid" 2>/dev/null || return 0
  pgid="$(pid_pgid "$pid")"
  stop_process_group "$pgid" "$label" && return 0

  echo "stopping $label pid $pid"
  kill "$pid" 2>/dev/null || true

  for _ in $(seq 1 20); do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.2
  done

  echo "$label pid $pid did not stop after SIGTERM; sending SIGKILL"
  kill -9 "$pid" 2>/dev/null || true
}

stop_matching_processes() {
  label="$1"
  pattern="$2"
  pids="$(pgrep -f "$pattern" 2>/dev/null || true)"
  [ -z "$pids" ] && return 0

  echo "stopping stale $label processes"
  kill $pids 2>/dev/null || true

  for _ in $(seq 1 20); do
    pids="$(pgrep -f "$pattern" 2>/dev/null || true)"
    [ -z "$pids" ] && return 0
    sleep 0.2
  done

  pids="$(pgrep -f "$pattern" 2>/dev/null || true)"
  [ -n "$pids" ] && kill -9 $pids 2>/dev/null || true
}

kill_port_listeners() {
  port="$1"
  pids="$(lsof -ti tcp:"$port" 2>/dev/null || true)"
  [ -z "$pids" ] && return 0

  echo "stopping listener on port $port:"
  show_port "$port"
  kill $pids 2>/dev/null || true

  for _ in $(seq 1 20); do
    up "$port" || return 0
    sleep 0.2
  done

  echo "port $port did not clear after SIGTERM; sending SIGKILL"
  pids="$(lsof -ti tcp:"$port" 2>/dev/null || true)"
  [ -n "$pids" ] && kill -9 $pids 2>/dev/null || true

  for _ in $(seq 1 10); do
    up "$port" || return 0
    sleep 0.1
  done
}

stop_port() {
  port="$1"
  kill_port_listeners "$port"
  if up "$port"; then
    echo "warning: port $port is still in use:" >&2
    show_port "$port" >&2
  fi
}

stop_services() {
  stop_pid_file "$MITM_PID_FILE" "mitmproxy"
  stop_pid_file "$GATEWAY_PID_FILE" "gateway"
  stop_pid_file "$CLASSIFIER_PID_FILE" "classifier"
  stop_matching_processes "gateway" "$PWD/gateway/node_modules/.bin/tsx src/gateway.ts"
  stop_matching_processes "gateway" "tsx/dist/loader.mjs src/gateway.ts"
  stop_matching_processes "classifier" "llama-server .*--alias pii-classifier"
  stop_matching_processes "mitmproxy" "mitmdump -s mitmproxy/dlp_addon.py --listen-port $PROXY_PORT"

  if proxy_port_is_mitmproxy; then
    stop_port "$PROXY_PORT"
  elif up "$PROXY_PORT"; then
    echo "left port $PROXY_PORT alone; it is not mitmproxy"
  fi

  stop_port 8081
  stop_port 1234
}

restart_services() {
  stop_services
  start_services
}

start_services() {
  if ! command -v mitmdump >/dev/null 2>&1; then
    echo "mitmdump was not found." >&2
    echo "Install mitmproxy first, for example:" >&2
    echo "  brew install mitmproxy" >&2
    echo "If you use pip, install mitmproxy in a separate virtualenv." >&2
    exit 1
  fi

  up 1234 || { echo "→ classifier (Gemma/llama.cpp) :1234"; nohup ./llm/llm.sh start >/tmp/guardrail-classifier.log 2>&1 & remember_pid "$CLASSIFIER_PID_FILE" "$!"; }
  up 8081 || { echo "→ gateway ($MODE) :8081";    GUARDRAIL_MODE="$MODE" nohup npm --prefix gateway start >/tmp/guardrail-gateway.log 2>&1 & remember_pid "$GATEWAY_PID_FILE" "$!"; }
  if up "$PROXY_PORT"; then
    if ! proxy_port_is_mitmproxy; then
      kill_port_listeners "$PROXY_PORT"
    fi
  fi

  if ! up "$PROXY_PORT"; then
    echo "→ mitmproxy :$PROXY_PORT"
    DLP_MODE="$MODE" GUARDRAIL_INSPECT_URL=http://localhost:8081/inspect \
      nohup mitmdump -s mitmproxy/dlp_addon.py --listen-port "$PROXY_PORT" >/tmp/guardrail-mitm.log 2>&1 &
    remember_pid "$MITM_PID_FILE" "$!"
  fi
}

# Wait until the gateway answers and mitmproxy has generated its CA + is listening.
wait_proxy() {
  for _ in $(seq 1 40); do
    if up "$PROXY_PORT" && [ -f "$CA" ] && curl -sf -m1 http://localhost:8081/health >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "warning: proxy not fully ready — see /tmp/guardrail-*.log" >&2
}

case "${1:-status}" in
	run)
    shift
    [ $# -eq 0 ] && { echo "usage: $0 run <command> [args…]"; exit 1; }
    restart_services
    wait_proxy
    [ -f "$CA" ] || { echo "mitmproxy CA missing at $CA — see /tmp/guardrail-mitm.log"; exit 1; }
    export HTTPS_PROXY=http://localhost:$PROXY_PORT HTTP_PROXY=http://localhost:$PROXY_PORT
    export NODE_EXTRA_CA_CERTS="$CA"          # Node tools (e.g. Claude Code)
    export SSL_CERT_FILE="$CA" CURL_CA_BUNDLE="$CA" REQUESTS_CA_BUNDLE="$CA"  # curl/python/openssl tools
    echo "▶ launching '$*' through the guard — watch http://localhost:8081/"
    exec "$@"
    ;;
	  on)
    restart_services
    wait_proxy
    echo "dashboard → http://localhost:8081/"
    echo "launch a routed tool:  $0 run claude"
    ;;
	  off)
    stop_services
    echo "stopped guardrail services."
    ;;
	  env-on)
    echo "export HTTPS_PROXY=http://localhost:$PROXY_PORT HTTP_PROXY=http://localhost:$PROXY_PORT"
    echo "export NODE_EXTRA_CA_CERTS=$CA SSL_CERT_FILE=$CA CURL_CA_BUNDLE=$CA REQUESTS_CA_BUNDLE=$CA"
    ;;
  env-off)
    echo "unset HTTPS_PROXY HTTP_PROXY NODE_EXTRA_CA_CERTS SSL_CERT_FILE CURL_CA_BUNDLE REQUESTS_CA_BUNDLE"
    ;;
	  status)
    for p in 1234 8081 "$PROXY_PORT"; do up "$p" && echo "port $p: UP" || echo "port $p: down"; done
    [ -n "${HTTPS_PROXY:-}" ] && echo "this shell: routed via $HTTPS_PROXY" || echo "this shell: not routed"
    ;;
  clear)
    # Incidents live in the gateway's memory — ask it to drop them all.
    curl -fsS -X POST http://localhost:8081/clear >/dev/null 2>&1 \
      && echo "cleared all incidents — refresh http://localhost:8081/" \
      || echo "couldn't reach the gateway on :8081 (is it running?)"
    ;;
  *) echo "usage: $0 {run <cmd>|on|off|status|clear|env-on|env-off}"; exit 1 ;;
esac
