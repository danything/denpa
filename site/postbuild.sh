#!/bin/sh
# docfx のあとに走らせる (リポジトリの根から)。site/_site を書き直す
#   - docs の外のファイル (../src など、サイトに無いもの) へのリンクを GitHub に向ける。
#     _site は README を根に、docs を docs/ に置くので、サイトの中のパスがそのままリポジトリの中のパスになる
#   - Amazon のアソシエイトのリンクに rel="sponsored nofollow" を書き込む
#   - 横にスクロールするコード (pre > code) をキーボードでフォーカスできるようにする (tabindex="0"。axe の指摘)
#   - トップ (/denpa/) を README.html に、前のサイト (Astro) の URL /denpa/<名前>/ を /denpa/docs/<名前>.html に
#     転送する (見出しのアンカーも引き継ぐ)
#   - 前のサイトが出していた sitemap-index.xml の名前でも、sitemap.xml と同じ中身を置く
set -eu
out=site/_site
repo=https://github.com/danything/denpa/blob/main/

redirect() {
  mkdir -p "$(dirname "$1")"
  cat > "$1" <<HTML
<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<title>denpa</title>
<link rel="canonical" href="https://danything.github.io/denpa/$2">
<meta http-equiv="refresh" content="0; url=$3">
<script>location.replace("$3" + location.hash)</script>
</head>
</html>
HTML
}
redirect "$out/index.html" README.html README.html

# 前のサイトの URL の転送のページは、書き換えたあとに作る (<名前>/ をサイトにあるものと見ないように)。
# トップの index.html はサイトにあるものなので、先に作る
find "$out" -name '*.html' ! -path "$out/public/*" | while read -r f; do
  OUT="$out" REPO="$repo" perl -pi -e '
    BEGIN { ($dir) = $ARGV[0] =~ m{^(.*)/}; }
    sub norm { my @p; for (split m{/}, shift) { next if $_ eq "." || $_ eq ""; $_ eq ".." ? pop @p : push @p, $_ } join "/", @p }
    s{(<a [^>]*?href=")(?![a-z][a-z0-9+.-]*:|#|/)([^"#]+)}{
      my $t = norm("$dir/$2");
      my $root = norm($ENV{OUT});
      (-e $t) ? "$1$2" : "$1$ENV{REPO}" . substr($t, length($root) + 1)
    }ge;
    s{<a href="https://www\.amazon\.co\.jp/}{<a rel="sponsored nofollow" href="https://www.amazon.co.jp/}g;
    s{<pre><code(?! tabindex)}{<pre><code tabindex="0"}g;
  ' "$f"
done

for f in docs/*.md; do
  n=$(basename "$f" .md)
  redirect "$out/$n/index.html" "docs/$n.html" "../docs/$n.html"
done
cp "$out/sitemap.xml" "$out/sitemap-index.xml"
