#!/usr/bin/env bash
# Build the xcc C compiler for the browser into app/c/.
# Output: cc.wasm (the compiler, itself WebAssembly), sysroot.json (headers and
# libc archives, base64) and LICENSE-xcc.txt. Publish all three under c/.
#
# Needs: git, make, a C compiler, node, and llvm-ar (any version). GNU ar cannot
# index wasm objects, and xcc's linker needs that index.
# Set LLVM_AR=/path/to/llvm-ar if it is not on PATH as llvm-ar or llvm-ar-NN.
set -euo pipefail

# Pinned so the patch below applies and builds are repeatable.
XCC_REPO="https://github.com/tyfkda/xcc.git"
XCC_COMMIT="465449dbfa2be73b8d9bd867f7c8b9af76d27438"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/app/c"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if [ -z "${LLVM_AR:-}" ]; then
  LLVM_AR="$(command -v llvm-ar || compgen -c llvm-ar- | sort -V | tail -1 | xargs -r command -v || true)"
fi
if [ -z "$LLVM_AR" ] || [ ! -x "$LLVM_AR" ]; then
  echo "vendor-xcc: llvm-ar not found. Install llvm (apt install llvm) or set LLVM_AR=/path/to/llvm-ar." >&2
  exit 1
fi
# xcc's Makefile calls "llvm-ar" by name, so put the one we found first on PATH under that name.
mkdir -p "$TMP/bin"
ln -s "$LLVM_AR" "$TMP/bin/llvm-ar"
export PATH="$TMP/bin:$PATH"

git clone --quiet "$XCC_REPO" "$TMP/xcc"
cd "$TMP/xcc"
git checkout --quiet "$XCC_COMMIT"
# Fixes INT_MIN/UINT_MAX/LONG_MIN types (they broke printf varargs), puts(""), printf's h and hh
# modifiers, and the size of (char[]){"text"} compound literals (it was 1).
git apply "$ROOT/scripts/xcc.patch"

# wcc-gen2 builds the native wcc, its libc, then wcc compiling itself to cc.wasm.
make -j"$(nproc 2>/dev/null || echo 4)" wcc-gen2 >/dev/null

mkdir -p "$DEST"
cp cc.wasm "$DEST/cc.wasm"
cp LICENSE "$DEST/LICENSE-xcc.txt"
# Same file list upstream's web demo ships, minus cc.wasm. Artifacts do not serve
# archives, so the .h and .a files travel as one JSON object: absolute path -> base64.
node - src/wcc/www/lib_list.json "$DEST/sysroot.json" <<'EOF'
const fs = require("fs");
const [list, out] = process.argv.slice(2);
const files = {};
(function walk(node, dir) {
  for (const [name, value] of Object.entries(node)) {
    const path = dir + "/" + name;
    if (typeof value === "object") walk(value, path);
    else if (!value.endsWith(".wasm")) files[path] = fs.readFileSync(value).toString("base64");
  }
})(JSON.parse(fs.readFileSync(list, "utf8")), "");
fs.writeFileSync(out, JSON.stringify(files));
console.log("sysroot.json: " + Object.keys(files).length + " files");
EOF

echo "xcc $XCC_COMMIT built into $DEST"
ls -la "$DEST"
