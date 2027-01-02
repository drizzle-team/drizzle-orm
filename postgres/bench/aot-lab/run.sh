#!/usr/bin/env bash
# Every variant twice per round: `bun vN.ts` (JIT) and its own `bun build --compile --aot` binary. Prints a
# table (best of rounds, ns per row) relative to v4, the hand-written per-shape ceiling under the JIT.
#   bash bench/aot-lab/run.sh [rounds=2] [variant files… (default: every v*.ts)]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="${AOT_LAB_OUT:-${TMPDIR:-/tmp}/aot-lab}"
ROUNDS="${1:-2}"
shift || true
cd "$HERE"
if [ $# -gt 0 ]; then FILES=("$@"); else FILES=(v*.ts); fi
mkdir -p "$OUT_DIR/bin"
RES="$OUT_DIR/results.jsonl"
: > "$RES"
for f in "${FILES[@]}"; do
	base="${f%.ts}"
	bun build --compile --aot "$f" --outfile "$OUT_DIR/bin/$base" > "$OUT_DIR/bin/$base.build.log" 2>&1 \
		|| { echo "AOT build failed for $f (see $OUT_DIR/bin/$base.build.log)" >&2; exit 1; }
done
for r in $(seq 1 "$ROUNDS"); do
	for f in "${FILES[@]}"; do
		base="${f%.ts}"
		echo "round $r: $base" >&2
		bun "$f" --label=jit >> "$RES"
		"$OUT_DIR/bin/$base" --label=aot >> "$RES"
	done
done
bun "$HERE/report.ts" "$RES"
