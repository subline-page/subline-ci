#!/usr/bin/env bash
# Cherry-pick a patch fix's commits (BASE..FIX) onto the checked-out branch
# (patch-fix-publish.yml: main gets the fix). A commit the branch already
# carries (a "cherry picked from commit <sha>" line in its history) is skipped.
#   bash scripts/fixToMain.sh BASE FIX
# Exit 0: done (prints "picked N"); 3: a conflict (the branch is left exactly
# as it was); 4: BASE or FIX is not a readable commit. Never pushes.
set -u
BASE="$1"; FIX="$2"
start=$(git rev-parse HEAD)
git cat-file -e "$FIX^{commit}" 2>/dev/null && git cat-file -e "$BASE^{commit}" 2>/dev/null || { echo "unreadable"; exit 4; }
picked=0
for c in $(git rev-list --reverse "$BASE..$FIX"); do
  if git log --format=%B "$start" | grep -q "cherry picked from commit $c"; then continue; fi
  if git -c user.name="Subline patch fix" -c user.email="patch-fix@users.noreply.github.com" cherry-pick -x "$c" >/dev/null 2>&1; then
    picked=$((picked + 1))
  else
    git cherry-pick --abort >/dev/null 2>&1 || true
    git reset --quiet --hard "$start"
    echo "conflict at $c"
    exit 3
  fi
done
echo "picked $picked"
