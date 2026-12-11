# The files of a Subline GitHub release, for scripts/publish-release.sh (and
# its test, installer/tests/addonRelease.test.ts). Sourced, never run.
#
# release_assets VERSION BUILD NO_ADDON
#   One file name per line: the feed, the sums, the two disk images, the
#   Windows installer and the mod bundle, then the browser add-on's released
#   store zips, unless NO_ADDON is 1 (the add-on did not pass its side-by-side
#   test, 0.2.8 spec decision 1: then the release carries no add-on at all).

# The add-on packages a release carries. Chromium only: the Firefox add-on is
# held back (docs/BACKLOG.md). Must equal RELEASED_ADDON_TARGETS in
# installer/packaging/addonRelease.ts (a test keeps them equal).
RELEASED_ADDON_TARGETS="chromium"

release_assets() {
  local version="$1" build="$2" no_addon="$3" target
  printf '%s\n' "subline-release.json" "SHA256SUMS" "Subline-$version-arm64.dmg" "Subline-$version-x64.dmg" \
    "Subline-Setup-$version.exe" "subline-mod-$build.zip"
  if [ "$no_addon" != 1 ]; then
    for target in $RELEASED_ADDON_TARGETS; do printf '%s\n' "subline-$target-$version.zip"; done
  fi
}

# sums_list_addon SUMS_FILE
#   Succeeds when the SHA256SUMS file names an add-on zip: a release built
#   with the add-on, which --no-addon must not publish. A held-back target's
#   zip counts too, so no add-on zip of any kind slips through.
sums_list_addon() {
  grep -q -E 'subline-(chromium|firefox)-[^ ]*\.zip' "$1"
}
