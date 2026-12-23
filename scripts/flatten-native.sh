#!/usr/bin/env bash
# flatten-native.sh — store each library once, under the name the loader asks for (its SONAME), without symlinks.
#   scripts/flatten-native.sh native/linux-x64      run it after replacing the committed libraries
# npm leaves symlinks out of packages, so a package made from linked libraries cannot load the addon.
set -euo pipefail
dir=${1:?usage: flatten-native.sh <native dir>}
for f in "$dir"/*.so.*; do
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  so=$(readelf -d "$f" | sed -n 's/.*(SONAME).*\[\(.*\)\]/\1/p')
  if [ -z "$so" ] || [ "$so" = "$(basename "$f")" ]; then continue; fi
  rm -f "$dir/$so"
  mv "$f" "$dir/$so"
done
find "$dir" -type l -delete
