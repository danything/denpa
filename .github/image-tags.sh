#!/bin/sh
# イメージごとの「そのイメージの中身を最後に変えたコミット」を出す。
#
# 全部を HEAD で揃えると、denpa を直しただけの push でエージェントのタグまで
# 変わり、録画中に選局が落ちる。
#
# **2 つのワークフローが同じ答えを要る。** main の build-and-deploy と、
# リリースのときに latest を貼り替える release で、指す先が違ったら意味が無い。
# 書き写すと片方だけ直したときに食い違うので、ここ 1 つに置く。
#
# 使い方: . .github/image-tags.sh  → $AGENT_TAG と $DENPA_TAG が入る
set -eu

# denpa はリポジトリ直下なので、エージェントなど別物のパスを除いて見る。
# **イメージに入るものは全部並べる** (build-and-deploy.yml の paths と揃える)。漏れると、
# そこだけの修正がイメージに入らないまま release まで素通りする (server.js で実際に起きた)。
# wasm はライブを変換せずに見るためのデコーダ、asr は音声を文字にする子プロセス、drizzle はマイグレーション、.dockerignore はイメージに入れるものの選別
denpa_paths="Dockerfile .dockerignore src packages static package.json bun.lock vite.config.ts server.js .github/image-entry.ts .github/compile.sh .github/aio-entrypoint.ts patches wasm asr drizzle"

AGENT_TAG="sha-$(git log -1 --format=%H -- agent | cut -c1-12)"
DENPA_TAG="sha-$(git log -1 --format=%H -- $denpa_paths | cut -c1-12)"
