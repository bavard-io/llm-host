#!/usr/bin/env bash
# run-g1.sh — gate G1 runner (spec 004 T009/T010, research R1). N load attempts per process type, one fresh process each.
#   engine/llm-host/harness/run-g1.sh --model <gguf> [--runs 10] [--gpu-layers 0|-1] [--ctx 4096] [--types "node-mode utility node"]
# Output: JSON lines on stdout (one per attempt) with the exit status; core dumps are left to systemd-coredump (coredumpctl).
set -uo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
host=$root/engine/llm-host
native=$root/engine/native/out/linux-x64
shell_bin=${CZ_APP:-$root/shell/build/causerie-linux-x64}/causerie
model=""; runs=10; gpu=0; ctx=4096; repack=0; types="node-mode utility node"
while [ $# -gt 0 ]; do
  case "$1" in
    --model) model=$2; shift 2 ;; --runs) runs=$2; shift 2 ;; --gpu-layers) gpu=$2; shift 2 ;;
    --ctx) ctx=$2; shift 2 ;; --types) types=$2; shift 2 ;; --repack) repack=$2; shift 2 ;; *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
done
[ -f "$model" ] || { echo "run-g1: --model <gguf> required" >&2; exit 2; }
[ -f "$host/dist/harness.js" ] || (cd "$host" && npm run -s build) || exit 2
common=(--native-dir "$native" --model "$model" --ctx "$ctx" --gpu-layers "$gpu" --repack "$repack")

attempt() { # type i -> runs one attempt, prints the harness line + an exit line
  local type=$1 i=$2 rc out
  case "$type" in
    node-mode) out=$(ELECTRON_RUN_AS_NODE=1 "$shell_bin" "$host/dist/harness.js" "${common[@]}" --process-type electron-node-mode 2>/dev/null); rc=$? ;;
    node)      out=$(node "$host/dist/harness.js" "${common[@]}" --process-type node 2>/dev/null); rc=$? ;;
    utility)
      local electron=$host/harness/node_modules/.bin/electron
      [ -x "$electron" ] || (cd "$host/harness" && npm ci --no-audit --no-fund >/dev/null) || { echo '{"processType":"electron-utility","error":"electron not installed"}'; return; }
      out=$(env -u ELECTRON_RUN_AS_NODE "$electron" --ozone-platform=headless "$host/harness/utility-main.cjs" "$host/dist/harness.js" "${common[@]}" 2>/dev/null); rc=$? ;;
  esac
  printf '%s\n' "$out" | grep '^{' | sed "s/^{/{\"attempt\":$i,\"runnerExit\":$rc,/"
  # a crashed harness prints nothing: always record the process exit (133 = SIGTRAP, 137 = SIGKILL, 139 = SIGSEGV)
  if [ "$type" != utility ]; then
    printf '{"attempt":%s,"processType":"%s","repack":%s,"exit":%s,"reported":%s}\n' "$i" \
      "$([ "$type" = node ] && echo node || echo electron-node-mode)" "$([ "$repack" = 1 ] && echo true || echo false)" \
      "$rc" "$(printf '%s' "$out" | grep -q '^{' && echo true || echo false)"
  fi
}

for type in $types; do
  for i in $(seq 1 "$runs"); do attempt "$type" "$i"; done
done
