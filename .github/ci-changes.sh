#!/bin/bash
# PR で触ったファイルから、test.yml の重いジョブの中身を回すかを決める。
#
# **絞るのは PR だけ。** main への push と手で回したとき (workflow_dispatch) は全部回す (PR の番号が無いとき)。
# PR で飛ばしたものが壊れていれば、main で気づいて直す。
#
# e2e (n) は飛ばすときも走らせ、中身の段を飛ばして成功で終え、飛ばした理由をジョブの注記に出す (test.yml)。
# ほかのジョブ (agent-windows・agent-windows-install・agent-macos・agent-macos-install・agent-macos-x64・tray-macos・agent-android・server-*・images) は、
# ジョブごと飛ばす。必須チェックのジョブも、if で飛ばしたものは成功として数えられる。
#
# 使い方 (GH_TOKEN と GITHUB_REPOSITORY が要る):
#
#   PR=123 .github/ci-changes.sh   # PR の触ったファイルから決める
#   .github/ci-changes.sh          # PR が空なら全部 true
#   .github/ci-changes.sh < files  # FILES=- なら、触ったファイル (1 行に 1 つ) を標準入力から読む (手元で試すとき)
#
# 出力は `名前=true|false` の行 ($GITHUB_OUTPUT にそのまま足せる形)。
#
# | 名前    | 中身を回すジョブ                                                          | true にするファイル                                      |
# | ------- | ------------------------------------------------------------------------- | -------------------------------------------------------- |
# | e2e     | e2e (1)〜(14)                                                             | 下の「E2E と関係ないもの」以外の全部                     |
# | windows | agent-windows・agent-windows-install・agent-asicen-windows                 | エージェント・Windows の通知領域のアプリ・install.ps1    |
# | macos   | agent-macos・agent-macos-install・agent-macos-x64・tray-macos              | エージェント・Mac のメニューバーのアプリ・install.sh     |
# | android | agent-android                                                             | エージェント・Android のアプリ・組んで確かめる部品・ffmpeg |
# | bundle  | server-windows-bundle・server-windows・server-macos-bundle・server-macos | 配布物の組み方・ffmpeg・入れ方・native-smoke が使うもの |
# | image   | images / image (denpa, …)                                                 | denpa のイメージに入るもの・起動の確認に使うもの         |
# | agent-image | images / image (denpa-agent, …)                                       | エージェントのイメージに入るもの                         |
# | dist    | images / dist (…)                                                         | 配布用の 2 つのイメージの組み方                          |
#
# image・agent-image・dist は PR だけで回す (main では build-and-deploy が組んで起動してから push する)。
#
# bundle が true なら windows と macos も true にする (配布物を確かめるジョブが、そちらで組んだエージェントを使う)。
# android も true にする (Android のアプリの APK にも同じ denpa 本体を入れ、エミュレータで起動する)。
# test.yml・このスクリプト・.github/actions/ (いくつもの workflow が使う composite action)・global.json (.NET の SDK の使い方) を触ったときは全部 true。
set -euo pipefail

if [ "${FILES:-}" != - ] && [ -z "${PR:-}" ]; then
  for name in e2e windows macos android bundle; do echo "$name=true"; done
  for name in image agent-image dist; do echo "$name=false"; done
  exit 0
fi

files=$(if [ "${FILES:-}" = - ]; then cat; else gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$PR/files" --jq '.[].filename'; fi)
# この API が返すのは 3000 件まで。それより多い PR は、取りこぼしがありうるので全部回す
if [ "$(printf '%s\n' "$files" | grep -c .)" -ge 3000 ]; then
  for name in e2e windows macos android bundle image agent-image dist; do echo "$name=true"; done
  exit 0
fi
e2e=false windows=false macos=false android=false bundle=false image=false agent_image=false dist=false
while IFS= read -r f; do
  [ -n "$f" ] || continue
  case "$f" in
    .github/workflows/test.yml | .github/ci-changes.sh | .github/actions/* | global.json)
      e2e=true windows=true macos=true android=true bundle=true image=true agent_image=true dist=true
      continue
      ;;
  esac

  # E2E と関係ないもの。E2E はランナーで組んだアプリと偽のエージェント (tests/fake) で流すので、
  # 本物のエージェント・通知領域のアプリ・入れ方・文書・配備には触らない
  case "$f" in
    docs/* | site/* | *.md | agent/* | android/* | tray/* | install.sh | install.ps1 | talos/* | charts/* | deploy/* | \
      scripts/build-wdi-simple.ps1 | tests/install-* | tests/native-* | compose.prod.yml | renovate.json | LICENSE | \
      .github/ISSUE_TEMPLATE/* | .github/FUNDING.yml) ;;
    .github/workflows/*.yml | .github/*.sh | .github/*.js | .github/*.Dockerfile | .github/*.ts) ;;
    *) e2e=true ;;
  esac

  case "$f" in
    agent/*) windows=true macos=true android=true ;;
    tray/Denpa.Tray/* | tray/Denpa.Tray.Tests/* | install.ps1 | scripts/build-wdi-simple.ps1) windows=true ;;
    tray/mac/* | install.sh) macos=true ;;
    android/* | .github/workflows/android.yml | .github/openssl-android.sh | .github/asicen-android.sh | .github/bun-android.sh | \
      .github/ffmpeg-android.sh | .github/android-app-smoke.sh | .github/android-apk-cert.sh | .github/android-bun-check.js) android=true ;;
    # Android の ffmpeg (Dockerfile の ffmpeg 段から組む) と、エミュレータで流す native-smoke が使うもの
    patches/* | Dockerfile | tests/native-* | packages/arib/src/* | src/lib/hw.ts | src/lib/server/config.ts | src/lib/server/awake.ts | \
      src/lib/server/stream.ts | src/lib/server/uhd.ts | src/lib/server/hwenc.ts) android=true ;;
  esac

  # 配布物 (windows-server.yml・macos-server.yml) と、それを確かめる server-windows・server-macos が使うもの。
  # アプリ全体の中身は E2E が見ているので、ここでは OS ごとに違う所 (ffmpeg・実行ファイルの組み方・入れ方・
  # 電源やプロセスの扱い) と、配布物の形を決めるもの (Dockerfile の native-files 段に入るもの・依存) だけを見る
  case "$f" in
    .github/workflows/windows-server.yml | .github/workflows/macos-server.yml | .github/ffmpeg-windows.sh | .github/ffmpeg-macos.sh | .github/compile.sh | \
      patches/* | Dockerfile | .dockerignore | install.sh | install.ps1 | tests/native-* | tests/install-mac-migrate.sh | \
      package.json | packages/*/package.json | bun.lock | server.js | vite.config.ts | drizzle/* | wasm/* | packages/arib/src/* | \
      src/lib/hw.ts | src/lib/server/config.ts | src/lib/server/awake.ts | src/lib/server/stream.ts | src/lib/server/uhd.ts | \
      src/lib/server/power.ts | src/lib/server/hwenc.ts | src/lib/server/auth.ts | src/lib/server/address.ts | src/lib/server/compress.ts | src/lib/server/fresh-worker.ts | \
      src/lib/server/hold-signals.ts)
      bundle=true
      ;;
  esac

  # イメージ (docker-build-check.yml)。Dockerfile の COPY で 1 つずつ入るものと組み立ての設定は、E2E が手元の木で動くので、
  # イメージに入れ忘れても E2E では分からない。最後の行は image-smoke がイメージの ffmpeg で確かめるもの
  case "$f" in
    .github/workflows/docker-build-check.yml | .github/image-smoke.sh) image=true agent_image=true dist=true ;;
    .github/aio.Dockerfile | .github/release.Dockerfile) dist=true ;;
    .github/aio-entrypoint.ts | .github/image-entry.ts | .github/compile.sh) image=true dist=true ;;
    .dockerignore) image=true agent_image=true ;;
    agent/Denpa.Agent.Tests/* | agent/*.test.ts | agent/*.md) ;;
    agent/*) agent_image=true ;;
    Dockerfile | patches/* | wasm/* | asr/* | package.json | packages/*/package.json | bun.lock | server.js | vite.config.ts | drizzle/* | \
      src/lib/server/address.ts | src/lib/server/compress.ts | src/lib/server/fresh-worker.ts | src/lib/server/hold-signals.ts | \
      src/lib/server/fps.ts | scripts/fps-smoke.ts | packages/arib/src/cm-scan.ts | packages/arib/src/cm-scan-ffmpeg.test.ts | packages/arib/src/logo-scan.ts) image=true ;;
  esac
done <<< "$files"

if [ "$bundle" = true ]; then windows=true macos=true android=true; fi
echo "e2e=$e2e"
echo "windows=$windows"
echo "macos=$macos"
echo "android=$android"
echo "bundle=$bundle"
echo "image=$image"
echo "agent-image=$agent_image"
echo "dist=$dist"
