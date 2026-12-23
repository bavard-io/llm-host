#!/usr/bin/env bash
# build-native.sh — build the native llama engine for llm-host (spec 004 T005).
#   scripts/build-native.sh            libs + shim + probe (+ the N-API addon once engine/native/llama/addon is set up)
#   CAUSERIE_GPU=off scripts/build-native.sh   CPU-only (machines without the Vulkan SDK)
# Fetches llama.cpp at the commit pinned in versions.json (build-time network only), builds under engine/native/build/<plat>,
# stages runtime files to engine/native/out/<plat>/ (GPU backend under gpu/, so a CPU-only backend scan never touches it).
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
src=$root/engine/native/llama
vendor=$src/vendor/llama.cpp

missing=()
command -v cmake >/dev/null || missing+=("cmake")
command -v git >/dev/null || missing+=("git")
command -v c++ >/dev/null || command -v g++ >/dev/null || command -v clang++ >/dev/null || missing+=("c++ toolchain")
if [ "${CAUSERIE_GPU:-on}" != "off" ] && [ "$(uname -s)" != "Darwin" ]; then
  command -v glslc >/dev/null || missing+=("Vulkan SDK (glslc + vulkan headers/loader) — or set CAUSERIE_GPU=off")
fi
if ((${#missing[@]})); then echo "build-native: missing prerequisite: ${missing[*]}" >&2; exit 1; fi

case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; MINGW*|MSYS*|CYGWIN*) os=win32 ;; *) echo "unsupported OS" >&2; exit 1 ;; esac
case "$(uname -m)" in x86_64|amd64) arch=x64 ;; arm64|aarch64) arch=arm64 ;; *) echo "unsupported arch" >&2; exit 1 ;; esac
plat=$os-$arch
build=$root/engine/native/build/$plat
out=$root/engine/native/out/$plat

commit=$(python3 -c "import json;print(json.load(open('$root/versions.json'))['llamaCpp']['commit'])")
if [ ! -d "$vendor/.git" ] || [ "$(git -C "$vendor" rev-parse HEAD 2>/dev/null)" != "$commit" ]; then
  echo "build-native: fetching llama.cpp $commit"
  mkdir -p "$vendor"
  git -C "$vendor" init -q
  git -C "$vendor" remote get-url origin >/dev/null 2>&1 || git -C "$vendor" remote add origin https://github.com/ggml-org/llama.cpp
  git -C "$vendor" fetch -q --depth 1 origin "$commit"
  git -C "$vendor" checkout -q --detach FETCH_HEAD
fi

jobs=$(nproc 2>/dev/null || sysctl -n hw.ncpu)
addon=$src/addon
if [ -f "$addon/CMakeLists.txt" ] && [ -x "$addon/node_modules/.bin/cmake-js" ]; then
  # one tree with Electron headers so the addon and the libs it links come from the same configure
  ev=$(python3 -c "import json;print(json.load(open('$root/versions.json'))['electron']['version'])")
  # a tree configured without cmake-js (or for another Electron) has no addon target: start it over
  if [ -f "$build/CMakeCache.txt" ] && ! grep -q "^CMAKE_JS_VERSION" "$build/CMakeCache.txt"; then rm -rf "$build"; fi
  cjs=(--directory "$src" --out "$build" --runtime electron --runtime-version "$ev" --config Release)
  (cd "$addon" && ./node_modules/.bin/cmake-js configure "${cjs[@]}" && ./node_modules/.bin/cmake-js build "${cjs[@]}" --parallel "$jobs")
else
  cmake -S "$src" -B "$build" -DCMAKE_BUILD_TYPE=Release
  cmake --build "$build" --config Release -j "$jobs"
fi

# stage: shared libs + probe (+ addon) flat; the GPU backend under gpu/
rm -rf "$out"; mkdir -p "$out/gpu"
find "$build" \( -name '*.so' -o -name '*.so.*' -o -name '*.dylib' -o -name '*.dll' \) -not -path '*/CMakeFiles/*' -print0 |
  while IFS= read -r -d '' f; do
    case "$(basename "$f")" in
      *ggml-vulkan*|*ggml-metal*) cp -P "$f" "$out/gpu/" ;;
      *) cp -P "$f" "$out/" ;;
    esac
  done
for f in lls_probe lls_probe.exe; do p=$(find "$build" -name "$f" -type f | head -1); [ -n "$p" ] && cp "$p" "$out/"; done
node_file=$(find "$build" -name '*.node' -type f | head -1 || true)
[ -n "$node_file" ] && cp "$node_file" "$out/"
python3 "$root/packaging/rpm/fix-elf-rpath.py" "$out" >/dev/null
printf '{"platform":"%s","llamaCpp":"%s","gpu":"%s","builtAt":"%s"}\n' "$plat" "$commit" "${CAUSERIE_GPU:-on}" \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$out/BUILD.json"
echo "build-native: staged $(ls "$out" | wc -l) files -> ${out#$root/}"
