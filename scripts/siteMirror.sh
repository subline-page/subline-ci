#!/bin/bash
# The copy of the whole built site onto a gh-pages checkout, used by
# publish-site.sh (sourced, not run).
#
#   mirror_site DEV PUB
#
# Every file in DEV/site goes to PUB, and anything in PUB that site/ no longer
# has is deleted, so a generated page (design/site/pages) is published, and
# removed, with no list to keep up to date here. Kept on gh-pages: .git,
# CNAME (the subline.page address) and .nojekyll (GitHub serves files as
# they are). Never published: vercel.json and .DS_Store. The old /buy page
# stays off the live site (0.2.8: the site sells nothing).
mirror_site() {
  local dev="$1" pub="$2"
  [ -f "$dev/site/index.html" ] || { echo "STOP: $dev/site/index.html is missing"; return 1; }
  [ -d "$pub/.git" ] || { echo "STOP: $pub is not a gh-pages checkout"; return 1; }
  rsync -a --delete --exclude .git --exclude CNAME --exclude .nojekyll --exclude vercel.json --exclude .DS_Store "$dev/site/" "$pub/"
  rm -rf "$pub/buy"
  printf 'subline.page\n' > "$pub/CNAME"; : > "$pub/.nojekyll"
}
