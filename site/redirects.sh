#!/bin/sh
# docfx のあとに走らせる (リポジトリの根から)。前のサイト (Astro) の URL を今の文書に転送する
#   /denpa/<名前>/ → /denpa/docs/<名前>.html (見出しのアンカーも引き継ぐ)
#   /denpa/sitemap-index.xml (前のサイトが Search Console に出していた名前) → sitemap.xml と同じ中身
set -eu
out=site/_site
for f in docs/*.md; do
  n=$(basename "$f" .md)
  mkdir -p "$out/$n"
  cat > "$out/$n/index.html" <<HTML
<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<title>denpa</title>
<link rel="canonical" href="https://danything.github.io/denpa/docs/$n.html">
<meta http-equiv="refresh" content="0; url=../docs/$n.html">
<script>location.replace("../docs/$n.html" + location.hash)</script>
</head>
</html>
HTML
done
cp "$out/sitemap.xml" "$out/sitemap-index.xml"
