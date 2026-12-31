#!/bin/sh
# 本体を `bun build --compile --trim` で 1 つの実行ファイルにする。adapter-bun の出力 (build/) の隣で流す。
# 本番イメージ (Dockerfile の `compiled` 段) と、Windows・Mac の配布物 (windows-server.yml・macos-server.yml) が使う。
#
# `--trim` はコードが呼ばない bun と Node.js の API を外し、bun のコマンドも入れない。
# 静的ファイル (build/client。組むときに縮めた br・gz を含む) は埋め込まずに隣の build/ から配る。
# adapter はその置き場をモジュールの場所から決めるが、実行ファイルの中ではそこが /$bunfs になるので、
# 実行ファイルの場所から決めるよう書き換える (書き換えられなければ止まる)。使う関数もここで読み込む
#
# 使い方: compile.sh <入口> <出力> [--target=bun-windows-x64-baseline など]
set -eu
sed -i 's|^export const dir = .*|import { dirname as execDir } from "node:path";\nexport const dir = execDir(process.execPath) + "/build";|' build/adapter-bun.js
grep -qF 'execDir(process.execPath)' build/adapter-bun.js
entry=$1
out=$2
shift 2
exec bun build --compile --trim "$@" --outfile "$out" "$entry"
