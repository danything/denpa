#!/bin/sh
# docfx のあとに走らせる (リポジトリの根から)。site/_site を書き直す
#   - Amazon のアソシエイトのリンクに rel="sponsored nofollow" を書き込む (JS を動かさないクローラにも出す)
#   - 前のサイト (Astro) の URL /denpa/<名前>/ を /denpa/docs/<名前>.html に転送する (見出しのアンカーも引き継ぐ)
#   - 前のサイトが出していた sitemap-index.xml の名前でも、sitemap.xml と同じ中身を置く
set -eu
out=site/_site
find "$out" -name '*.html' -exec sed -i 's|<a href="https://www\.amazon\.co\.jp/|<a rel="sponsored nofollow" href="https://www.amazon.co.jp/|g' {} +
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
