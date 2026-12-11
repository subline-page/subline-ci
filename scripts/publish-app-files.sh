#!/bin/bash
# Put the app downloads (disk images, Windows installer, browser add-on zip) of
# THIS version into a release that went out mod-only (scripts/publish-hotfix.sh
# carries the previous version's app files). Owner rule 2026-11-07: a release is
# live EVERYWHERE at once - feed, site downloads, store add-on.
#
# Run from the release checkout after
#   cd installer && APPLE_KEYCHAIN_PROFILE=subline-notary SUBLINE_NOTARIZE=1 pnpm release --win
#
# Never touches the feed: subline-release.json and the mod zip stay the bytes
# already published (helpers checked their sha256). Checks the local build is
# the same build id as the live feed before uploading anything.
set -euo pipefail
DEV="${DEV:-$(cd "$(dirname "$0")/.." && pwd)}"   # the release checkout (DEV=~/dev/dt-0211)
REL="$DEV/installer/release"
R=subline-page/subline
stop() { echo "STOP: $*"; exit 1; }
gh_pub() { GH_TOKEN="$(gh auth token --user subline-page)" gh "$@"; }

STAMP="$(cd "$DEV" && node -e 'import("./scripts/stampBuild.mjs").then(m => { const s = m.computeStamp(); console.log(s.version + " " + s.buildId); })')"
VERSION="${STAMP% *}"; BUILD="${STAMP#* }"; TAG="v$VERSION"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

echo "== 0. Checks (nothing is changed yet)"
[ -z "$(git -C "$DEV" status --porcelain)" ] || stop "uncommitted changes in $DEV"
[ "$(gh_pub release view -R $R --json tagName --jq .tagName)" = "$TAG" ] || stop "$TAG is not the latest release"
gh_pub release download "$TAG" -R $R -p subline-release.json -D "$WORK" >/dev/null
grep -q "\"buildId\": \"$BUILD\"" "$WORK/subline-release.json" || stop "the live feed is not build $BUILD"
NEWF=("Subline-$VERSION-arm64.dmg" "Subline-$VERSION-x64.dmg" "Subline-Setup-$VERSION.exe" "subline-chromium-$VERSION.zip")
for f in "${NEWF[@]}"; do [ -s "$REL/$f" ] || stop "missing $REL/$f (run pnpm release --win)"; done
(cd "$REL" && shasum -a 256 -c SHA256SUMS >/dev/null) || stop "local SHA256SUMS does not match the built files"
for d in "$REL"/Subline-"$VERSION"-*.dmg; do
  xcrun stapler validate "$d" >/dev/null 2>&1 || stop "$(basename "$d") is not notarized and stapled"
done
# grep -c reads to the end: grep -q would close the pipe early and, under pipefail, fail on unzip's SIGPIPE.
[ "$(unzip -p "$REL/subline-chromium-$VERSION.zip" dist/Vencord.js | grep -c "$BUILD")" -ge 1 ] || stop "the add-on zip is not build $BUILD"
echo "   $TAG, build $BUILD: app files verified"

echo "== 1. Upload this version's app files"
gh_pub release upload "$TAG" -R $R --clobber "${NEWF[@]/#/$REL/}"

echo "== 2. Remove the carried files of older versions"
for a in $(gh_pub release view "$TAG" -R $R --json assets --jq '.assets[].name'); do
  case "$a" in
    Subline-*.dmg|Subline-Setup-*.exe|subline-chromium-*.zip)
      case " ${NEWF[*]} " in *" $a "*) ;; *) gh_pub release delete-asset "$TAG" "$a" -R $R --yes; echo "   removed $a";; esac;;
  esac
done

echo "== 3. SHA256SUMS over what is published (the live mod zip, not a rebuild)"
gh_pub release download "$TAG" -R $R -p 'subline-mod-*.zip' -D "$WORK" >/dev/null
for f in "${NEWF[@]}"; do cp "$REL/$f" "$WORK/"; done
(cd "$WORK" && shasum -a 256 *.dmg *.exe *.zip | sort -k2 > SHA256SUMS)
gh_pub release upload "$TAG" -R $R --clobber "$WORK/SHA256SUMS"

echo "== 4. Verify"
gh_pub release download "$TAG" -R $R -p subline-release.json -D "$WORK/after" >/dev/null
cmp -s "$WORK/subline-release.json" "$WORK/after/subline-release.json" || stop "the feed changed (it must not)"
gh_pub release view "$TAG" -R $R --json assets --jq '.assets[].name' | sort
echo "published app files"
