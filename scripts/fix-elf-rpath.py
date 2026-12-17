#!/usr/bin/env python3
"""Normalize bundled ELF RUNPATHs to $ORIGIN without changing file layout.

This is a byte-length-preserving dynamic-string rewrite for environments where
patchelf/chrpath are unavailable. It only rewrites the exact RUNPATH string
reported by readelf; the replacement keeps the first NUL terminator at the end
of `$ORIGIN` and pads the remainder of the original string storage with NULs.
"""
import re
import subprocess
import sys
from pathlib import Path

DESIRED = b"$ORIGIN"


def elf_files(root: Path):
    for path in sorted(p for p in root.rglob("*") if p.is_file() and not p.is_symlink()):
        try:
            if path.open("rb").read(4) == b"\x7fELF":
                yield path
        except OSError:
            continue


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: fix-elf-rpath.py <dir>", file=sys.stderr)
        return 2
    root = Path(sys.argv[1])
    if not root.is_dir():
        print(f"missing directory: {root}", file=sys.stderr)
        return 2
    changed = []
    for path in elf_files(root):
        dyn = subprocess.run(["readelf", "-d", str(path)], text=True, capture_output=True).stdout
        match = re.search(r"\((?:RPATH|RUNPATH)\)\s+Library r(?:un)?path: \[(.*)\]", dyn)
        if not match or match.group(1) == "$ORIGIN":
            continue
        old = match.group(1).encode() + b"\0"
        if len(old) < len(DESIRED) + 1:
            print(f"{path}: RUNPATH shorter than $ORIGIN", file=sys.stderr)
            return 1
        replacement = DESIRED + b"\0" + b"\0" * (len(old) - len(DESIRED) - 1)
        data = path.read_bytes()
        count = data.count(old)
        if count == 0:
            print(f"{path}: RUNPATH string not found in file bytes", file=sys.stderr)
            return 1
        path.write_bytes(data.replace(old, replacement))
        changed.append((path, count))
    print(f"fixed {len(changed)} ELF RUNPATHs")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
