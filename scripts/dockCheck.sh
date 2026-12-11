#!/bin/bash
# DOCK CHECK (macOS only, used by .github/workflows/dock-check.yml).
#
#   bash scripts/dockCheck.sh <Subline.app> <out dir> [helper|window]
#
# Runs the app as launchd runs the helper (Subline --helper), or as a user
# opens it (window), and reads the app type macOS gives that process every
# moment it runs (lsappinfo). "Foreground" means a Dock icon (and, at launch,
# a bounce); "UIElement" or "BackgroundOnly" means none. Prints one line:
#   types=<every type seen, in order> runs=<n>
# and writes <out dir>/<mode>.txt (the raw lsappinfo lines) and, for a window
# run, <out dir>/window.png (a screenshot). It never judges: the workflow does.
set -u
APP="$1"; OUT="$2"; MODE="${3:-helper}"
BIN="$APP/Contents/MacOS/Subline"
[ -x "$BIN" ] || { echo "no executable: $BIN"; exit 2; }
mkdir -p "$OUT"
RAW="$OUT/$MODE.txt"; : > "$RAW"
seen=""
note() { case " $seen " in *" $1 "*) ;; *) seen="${seen:+$seen }$1" ;; esac; }
watch() { # pid, seconds: read the type until the process ends or time is up
  local pid="$1" end=$((SECONDS + $2)) line t
  while kill -0 "$pid" 2>/dev/null && [ "$SECONDS" -lt "$end" ]; do
    line=$(lsappinfo list 2>/dev/null | grep -E "pid = $pid[^0-9]" | head -n 1)
    if [ -n "$line" ]; then
      echo "$line" >> "$RAW"
      t=$(printf '%s' "$line" | sed -nE 's/.*type="([^"]+)".*/\1/p')
      [ -n "$t" ] && note "$t"
    fi
  done
}
runs=0
if [ "$MODE" = helper ]; then
  # Three runs: one helper run can end in well under a second.
  for i in 1 2 3; do
    "$BIN" --helper > "$OUT/helper-$i.log" 2>&1 &
    pid=$!; runs=$((runs + 1))
    watch "$pid" 90
    kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  done
else
  "$BIN" > "$OUT/window.log" 2>&1 &
  pid=$!; runs=1
  watch "$pid" 12
  front=$(lsappinfo front 2>/dev/null)
  echo "front: $(lsappinfo info -only name "$front" 2>/dev/null)" >> "$RAW"
  screencapture -x "$OUT/window.png" 2>/dev/null || echo "screenshot failed" >> "$RAW"
  watch "$pid" 3
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
fi
echo "types=${seen:-none} runs=$runs"
