# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

# ---------------------------------------------------------------------------
# 依存の解決だけを分ける。ソースを変えてもここは再実行されない
# ---------------------------------------------------------------------------
FROM docker.io/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS deps
WORKDIR /app
COPY package.json bun.lock* ./
# ワークスペース (packages/) の package.json も、依存を解決するのに要る
COPY packages/arib/package.json packages/arib/
RUN bun install

# ---------------------------------------------------------------------------
# 放送の MPEG-2・AAC と、互換モードの Opus をブラウザでデコードする WebAssembly (docs/stream.md#デコーダ)
#
# **ブラウザには MPEG-2 のデコーダが無い**ので、FFmpeg を組んで持ち込む。出てくるのは decoder.mjs と
# decoder.wasm の 2 つで (大きさは docs/stream.md#デコーダ)、どの arch で組んでも中身は同じ (wasm なので)。
# **置き場はアプリの外** (/opt/denpa/mpeg2)。開発と E2E の compose はソースを /app に被せるので、
# /app の中に置くと隠れる。配るのは `/api/live/mpeg2/<名前>` (MPEG2_DIR を読む)。
#
# FFmpeg は下の `ffmpeg` 段と同じバージョンに揃える (Renovate が同じ PR で 2 か所とも上げる)。
# 組むのは要るデコーダだけなので、2 分ほどで終わる
#
# **組むのは mpeg2video のデコーダと、フレームの区切りを探す parser と、AAC・Opus のデコーダだけ。**
# 他は全部切る (`--disable-everything`)。AAC の parser は組まない。ADTS の区切りと時刻は JS
# (packages/arib/src/pes.ts の AdtsSplitter) が付ける。Opus は AV1 と組んで送られてくる fMP4 の音 (互換モード)。
# Opus のデコーダは swresample を当てにする (SILK の 8〜24kHz を 48kHz に揃える) ので、swresample だけは切らずに残す
#
# - `--disable-asm` … x86 の手書きアセンブリは wasm では使えない
# - スレッドは使わない。SharedArrayBuffer のために COOP/COEP (crossOriginIsolated) が要り、効くのは
#   https の Chrome・Edge・Firefox だけで、重くて困るはずの iPhone・iPad には効かない
#   (docs/stream.md「スライスのスレッドを見送った理由」)
# - **SIMD は付けておく** (`-msimd128`。コンパイラが自動でベクトルにする)。MPEG-2 では測っても差が揺れの中だった
#   (FFmpeg の WASM の SIMD は HEVC にしか無い。docs/stream-history.md「WASM のデコーダの組み方を決めたときの測定」)。今のブラウザはどれも対応している
# - **LTO を掛ける** (`-flto`)。デコードが 2〜8% 速くなり、brotli 後はかえって 2 KB ほど縮む (同じ節)
# - **ローダーは ES の module にして、ワーカーの中からだけ読む** (`ENVIRONMENT=worker`)。
#   ファイルの読み書き (`FILESYSTEM`) は使わないので外す。それだけで 40 KB ほど縮む
# ---------------------------------------------------------------------------
FROM docker.io/emscripten/emsdk:7.0.5@sha256:b65cf3fb6a6737d45401458342164e1e5a1f20b5917bc4dc6c445bae6a0f10c1 AS mpeg2wasm
# renovate: datasource=github-tags depName=FFmpeg/FFmpeg extractVersion=^n(?<version>.*)$
ARG FFMPEG_VERSION=9.1
COPY wasm/decoder.c /src/decoder.c
RUN <<'EOF'
#!/bin/bash
set -euo pipefail
mkdir /tmp/ffmpeg /tmp/build
curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors --connect-timeout 20 \
  "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.bz2" | tar -xj --strip-components=1 -C /tmp/ffmpeg
cd /tmp/build
emconfigure /tmp/ffmpeg/configure \
  --prefix=/tmp/build/prefix --target-os=none --arch=x86_32 --enable-cross-compile \
  --disable-asm --disable-inline-asm --disable-x86asm --disable-stripping \
  --disable-programs --disable-doc --disable-debug --disable-runtime-cpudetect \
  --disable-autodetect --disable-network --disable-pthreads \
  --disable-avdevice --disable-avformat --disable-avfilter --disable-swscale \
  --disable-everything --enable-decoder=mpeg2video,aac,opus --enable-parser=mpegvideo \
  --nm=emnm --ar=emar --ranlib=emranlib --cc=emcc --cxx=em++ --objcc=emcc --dep-cc=emcc \
  --extra-cflags="-O3 -msimd128 -flto" >configure.log
emmake make -j"$(nproc)" >make.log 2>&1 || { tail -50 make.log; exit 1; }
emmake make install >/dev/null
mkdir -p /opt/denpa/mpeg2
emcc -O3 -msimd128 -flto /src/decoder.c -I/tmp/build/prefix/include -L/tmp/build/prefix/lib -lavcodec -lswresample -lavutil \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=64MB -sMAXIMUM_MEMORY=1GB \
  -sENVIRONMENT=worker -sFILESYSTEM=0 \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createDecoder \
  -sEXPORTED_FUNCTIONS=_malloc,_free \
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAP32 \
  -o /opt/denpa/mpeg2/decoder.mjs
ls -l /opt/denpa/mpeg2
rm -rf /tmp/ffmpeg /tmp/build
EOF

# 組んだ 2 つだけを取り出す段。**CI の E2E はイメージを使わずランナーで回す**ので、
# `docker buildx build --target mpeg2wasm-out --output type=local,dest=…` でここだけ手元へ出す
# (上の段をそのまま出すと emsdk ごと 3 GB 出てくる)
FROM scratch AS mpeg2wasm-out
COPY --from=mpeg2wasm /opt/denpa/mpeg2 /

# ---------------------------------------------------------------------------
# データ放送と字幕、画面の放送の文字を描くブラウザに渡すフォント (Denpa Font。danything/denpa-font のリリースの woff2 の 2 つ
# (基本の文字と JIS X 0213 で足された漢字) と、後のほうの文字の範囲 (CSS の unicode-range)。
# `/api/font/` が配る)。BML は**等幅・丸ゴシック・ARIB 外字**を要求していて、
# このフォントが 3 つとも満たす。
# **留めるのはタグだけ** (Renovate はタグだけ上げればよい)。中身は同じリリースの SHA256SUMS で照らす。
# 画面はこのタグを URL に付けて 1 年持たせる (vite.config.ts がこの行を読む)。配る側は VERSION と
# 照らし、合うときだけ immutable にする (src/lib/server/font.ts)。
# 段を分けてあるのは、本番イメージ・Windows と Mac の配布物 (`native-files` 段)・画像を撮るイメージ (`docs` 段) のどれにも同じものを置くため
# ---------------------------------------------------------------------------
FROM docker.io/library/debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS denpa-font
# renovate: datasource=github-releases depName=danything/denpa-font
ARG DENPA_FONT_VERSION=v3.7
ADD --chmod=644 https://github.com/danything/denpa-font/releases/download/${DENPA_FONT_VERSION}/SHA256SUMS \
    https://github.com/danything/denpa-font/releases/download/${DENPA_FONT_VERSION}/denpa-font.woff2 \
    https://github.com/danything/denpa-font/releases/download/${DENPA_FONT_VERSION}/denpa-font-jisx0213.woff2 \
    https://github.com/danything/denpa-font/releases/download/${DENPA_FONT_VERSION}/denpa-font-jisx0213.txt \
    /usr/share/denpa-font/
RUN cd /usr/share/denpa-font && \
    grep -E ' (denpa-font\.woff2|denpa-font-jisx0213\.woff2|denpa-font-jisx0213\.txt)$' SHA256SUMS > want && \
    [ "$(wc -l < want)" = 3 ] && sha256sum -c want && rm SHA256SUMS want && \
    printf '%s\n' "$DENPA_FONT_VERSION" > VERSION
# ---------------------------------------------------------------------------
# 開発用。compose からソースを bind mount して使う
# ---------------------------------------------------------------------------
FROM docker.io/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS dev
WORKDIR /app
ENV NODE_ENV=development
# 型の検査 (bun check) は .svelte の変換 (@sveltejs/ts-content-mapper) に本物の node が要る (oven/bun の node は bun の別名)
COPY --from=docker.io/library/node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e /usr/local/bin/node /usr/local/bin/node
RUN apt-get update && \
    apt-get -y --no-install-recommends install libatomic1 && \
    rm -rf /var/lib/apt/lists/*
COPY --from=deps /app/node_modules ./node_modules
# **ブラウザへ配るデコーダ** (上の `mpeg2wasm` 段)。/app の外に置くので bind mount に隠れない
COPY --from=mpeg2wasm /opt/denpa/mpeg2 /opt/denpa/mpeg2
COPY . .
EXPOSE 5173
CMD ["bun", "run", "dev", "--host", "0.0.0.0", "--port", "5173"]

# ---------------------------------------------------------------------------
# E2E 用。Playwright のブラウザを入れる
# ---------------------------------------------------------------------------
FROM dev AS test
ENV CI=1
RUN bunx playwright install --with-deps chromium && \
    rm -rf /var/lib/apt/lists/*
CMD ["bunx", "playwright", "test"]

# ---------------------------------------------------------------------------
# README・docs の画像を撮る (scripts/capture-docs.ts。docs/development.md「README の画像」)。
# E2E のイメージに、画像に出るフォントと、本物の ffmpeg (作り物の録画を組み、撮った画像を WebP にする) を足す
# ---------------------------------------------------------------------------
FROM test AS docs
RUN apt-get update && \
    apt-get -y --no-install-recommends install ffmpeg && \
    rm -rf /var/lib/apt/lists/*
# 画面のフォント。app.css が最初に挙げる BIZ UDPゴシックは Windows には入っているが、ここには無い。
# OFL で配られているもの (google/fonts) をコミットで留め、中身を照らす
ARG BIZ_UD_COMMIT=6ce172f74aa355ea43eb964fa4a91570a4d3064d
ADD --chmod=644 https://raw.githubusercontent.com/google/fonts/${BIZ_UD_COMMIT}/ofl/bizudpgothic/BIZUDPGothic-Regular.ttf \
    https://raw.githubusercontent.com/google/fonts/${BIZ_UD_COMMIT}/ofl/bizudpgothic/BIZUDPGothic-Bold.ttf \
    /usr/share/fonts/truetype/biz-ud/
RUN cd /usr/share/fonts/truetype/biz-ud && \
    printf '%s  %s\n' \
      258d7156c165f2ff774b6efee637c22c3b950de0d8a10e501137061bc8085d01 BIZUDPGothic-Regular.ttf \
      30eba52fc837e8b62c97d4b82e6706583149fb7294e3712dd71a655eaea80a90 BIZUDPGothic-Bold.ttf | sha256sum -c - && \
    fc-cache -f
# 放送の文字のフォント (Denpa Font)。本番と同じものを同じ場所に置く (`/api/font/denpa-font.woff2` が読む)
COPY --from=denpa-font /usr/share/denpa-font /usr/share/denpa-font
ENV FFPROBE=/usr/bin/ffprobe
CMD ["bun", "scripts/capture-docs.ts"]

# ---------------------------------------------------------------------------
# ffmpeg (自前ビルド。AV1 libsvtav1/dav1d + H.264 x264 + H.265 x265 + Opus + Intel・AMD の GPU (VA-API) + NVIDIA NVENC (amd64) + Rockchip MPP (arm64)。
# 上流に送る直しがあれば patches/ から当てる。ARIB 字幕はデコードせずに写すだけなので
# デコーダ (libaribcaption) は組み込まない。`-c:s copy` にデコーダは要らない)
# ---------------------------------------------------------------------------
# **土台のイメージはどれも digest で固定する** (debian は ffmpeg / runtime-libs / denpa-font で同じもの。
# agent/Dockerfile も同じ)。タグだけだと月に何度か中身が入れ替わり、CI は `pull: true` なので
# CSS を 1 行直しただけの push でも ffmpeg の組み直し (10 分強) に巻き込まれる。
# 固定しておけば組み直すのは Renovate が digest を上げる PR のときだけになる
FROM docker.io/library/debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS ffmpeg
SHELL ["/bin/bash", "-c"]
# **arch ごとに、その arch のランナーで組む** (CI は amd64 と arm64 を別の機械で。QEMU で
# ffmpeg を組むと何倍も掛かる)。digest は複数 arch の索引を指しているので、上の FROM は
# 組む arch のものを引く。違うのは NVIDIA の NVENC と Rockchip の MPP だけ (下の説明)
ARG TARGETARCH

# ダウンロードは CI で切られることがあるので必ずリトライさせる。
# 一度これで ffmpeg の取得に失敗してデプロイが止まった
ENV CURL="curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors --connect-timeout 20"

# libva-dev は Intel・AMD の GPU (VA-API) 向け (docs/encode.md「GPU でエンコードする」)。
# 実行イメージにドライバを入れてあり、コンテナから /dev/dri が見えれば、起動時に
# src/lib/server/hwenc.ts が試しのエンコードで見つけて使い、無ければソフトウェア
# (libsvtav1 / libx264) でエンコードする。
# **Intel の QSV (libvpl) は組み込まない。** QSV は VA-API の上にかぶさる層で、denpa が使う
# 指定 (ICQ・キーフレーム) は VA-API だけで足りる。Tiger Lake より前の世代ではそもそも動かない
# (docs/encode.md「QSV を使わない理由」)
#
# **Rockchip の MPP (h264_rkmpp・hevc_rkmpp) は arm64 だけ。** RK3588 / RK3588S のハードウェアエンコーダを
# FFmpeg 本家のエンコーダ (8.1 から) で使う (docs/encode.md「Rockchip (RK3588) でエンコードする」)。
# MPP は Debian に無いのでソースから組み、`librockchip_mpp.so.1` を /usr/local/lib に置く
# (下の runtime-libs 段が ldd で辿って運ぶ)。イメージは分けず、arm64 の全員に入る。
# /dev/mpp_service が無ければ試しのエンコードが落ちて使わないだけ。
# FFmpeg の configure は rkmpp を version3 の一覧に入れているので、**両方の arch で
# `--enable-version3` にそろえる** (出来上がる ffmpeg は GPL-3.0-or-later。docs/licenses.md)。
# rkmpp は libdrm も要る (`--enable-libdrm`)
#
# **NVIDIA の NVENC (h264_nvenc・av1_nvenc・hevc_nvenc) は amd64 だけ。** NVIDIA の GPU を挿した arm64 の家庭用サーバは
# まず無い (Jetson はエンコーダの仕組みが別)。組むのに要るのは nv-codec-headers (Debian の
# libffmpeg-nvenc-dev。MIT のヘッダだけで、nonfree にはならない) で、ドライバのライブラリ (libcuda・
# libnvidia-encode) は ffmpeg が実行時に dlopen する。**実行イメージには何も足さない。** NVIDIA Container
# Toolkit がホストのドライバのライブラリをコンテナに差し込む (docs/encode.md「NVIDIA でエンコードする」)。
# GPU が無ければ試しのエンコードが落ちて使わないだけなのは VA-API と同じ。
# デコードとインタレ解除は CPU でするので、NVIDIA のデコーダ (nvdec) と CUDA のフィルタは組まない
# (GPU に寄せるときは `--enable-nvdec`・`--enable-cuda-llvm` と clang を足す。docs/encode.md「NVIDIA でエンコードする」)
#
# **V4L2 mem2mem (h264_v4l2m2m・hevc_v4l2m2m) は両方の arch。** Raspberry Pi 4 などの SBC のエンコーダを使う
# (docs/encode.md「V4L2 M2M でエンコードする」)。要るのはカーネルのヘッダ (linux/videodev2.h。build-essential の
# libc6-dev が連れてくる linux-libc-dev) だけで、ライブラリは足さない。configure は自分で見つけるが、
# 見つからないまま組み上がらないよう `--enable-v4l2-m2m` で求め、組んだあとにエンコーダがあるかも見る。
# /dev/video* が無ければ試さないだけ
ENV DEV="curl ca-certificates build-essential cmake pkg-config nasm patch zlib1g-dev libx264-dev libdav1d-dev libva-dev libzimg-dev"

# renovate: datasource=github-tags depName=FFmpeg/FFmpeg extractVersion=^n(?<version>.*)$
ENV FFMPEG_VERSION=9.1
# SVT-AV1 は**上流の最新をソースから組む** (Debian trixie のパッケージは 2 系で古い。
# 3 系以降は速度も画質も別物)。libavcodec の .so に静的に繋ぐので、SVT-AV1 の共有ライブラリは要らない
# (そのために `-DCMAKE_POSITION_INDEPENDENT_CODE=ON` で組む)
# renovate: datasource=gitlab-tags depName=AOMediaCodec/SVT-AV1 registryUrl=https://gitlab.com
ARG SVT_AV1_VERSION=v4.3.0
# Opus も**ソースから組んで libavcodec に静的に繋ぐ**。Debian の libopus (1.5) は、パケットの欠けを AI で補う
# 機能 (deep PLC・DRED・OSCE) の重みを抱えて 3.5 MB あり、そのうち 3 MB が重み。denpa は Opus をエンコードする
# だけで (デコードは FFmpeg 自前の opus デコーダ)、どれも使わないので、既定 (どれも切れている) で組むと 0.6 MB ほどで済む。
# 配布物は xiph のもの (GitHub の tar には組むときに生成するファイルが無い)
# renovate: datasource=github-tags depName=xiph/opus extractVersion=^v(?<version>.*)$
ARG OPUS_VERSION=1.6.1
# x265 も**ソースから組んで libavcodec に静的に繋ぐ**。ライブとその場の変換で、AV1 を再生できない端末に送る H.265 に使う
# (録画には使わない)。Debian の libx265 は libnuma を繋いで組まれていて、コンテナの中では NUMA のノードにスレッドを
# 割り当てられず、スレッドの束を作らずに 1 本で動く (`No thread pool allocated, --wpp disabled`。trixie のコンテナで確かめた)。
# libnuma を外して組むと、使えるコアの数だけスレッドを作る。ライブは 8 ビットで出すので、8 ビットだけを組む
# renovate: datasource=bitbucket-tags depName=multicoreware/x265_git
ARG X265_VERSION=4.2
# Rockchip MPP (arm64 だけ。上の説明)。FFmpeg の configure が求めるのは pkg-config で `rockchip_mpp >= 1.3.8`
# renovate: datasource=github-tags depName=rockchip-linux/mpp
ARG MPP_VERSION=1.1.0

# **上流に送るつもりの直しだけを当てる** (patches/README.md。いまは無い)。`--fuzz=0` は、
# ffmpeg を上げて当たらなくなったら黙ってずれて当たるより、ビルドを止めてほしいため
COPY patches/ /patches/

# **libav* は共有ライブラリで組む** (`--enable-shared --disable-static`)。静的に組むと ffmpeg と
# ffprobe がそれぞれ libav* と SVT-AV1 を丸ごと抱え、同じ中身 (37 MB ずつ) がイメージに 2 つ入る。
# ライブラリは /usr/local/lib に置き、`--enable-rpath` で ffmpeg / ffprobe にその場所を書き込む
# (ld.so の既定の検索先ではないので、ldconfig や LD_LIBRARY_PATH に頼らない)。
# 実行イメージへ運ぶものは /out にまとめる。.so のバージョン付きの symlink は運ばず、実行時に読まれる
# SONAME の名前 (libavcodec.so.63 など) の実体だけを置く。COPY で symlink を辿ると同じ中身が並ぶため。
# 名前の形では見分けない (MPP は実体が `.so.0` で SONAME が `.so.1`)。MPP が一緒に入れる
# librockchip_vpu (古い API) は ffmpeg が使わないので消す
#
# **組むのは denpa が使う部品だけ** (`--disable-everything` のうえで下の一覧を足す)。全部組むと
# libavcodec だけで 26 MB あり、ほとんどは放送にも録画にも出てこないコーデックだった。
# 名前は src/lib/server と packages/arib/src/cm-scan.ts・logo-scan.ts の ffmpeg の引数から取り出したもの。**引数に新しいフィルタ・コーデック・形式を足したら、
# ここにも足すこと。** テストは偽の ffmpeg で回るので気づけず、イメージの確かめ (.github/image-smoke.sh) が
# 同じ経路を本物の ffmpeg で通して初めて分かる。名前の出どころ:
# - デコーダ: 放送 (mpeg2video・h264・aac)、録画 (libdav1d・h264・opus)、切り抜きの画像 (png・mjpeg・webp)。
#   hevc は GPU で H.265 にエンコードした録画 (その場の変換・CM 検出のやり直し) と、ほかの録画ソフトから移した録画。
#   ac3・eac3・mp2・aac_latm は、ほかの録画ソフトから移した録画 (サムネイル・音声だけ) のため
# - lavfi の入力 (GPU の試しの素材) は wrapped_avframe で届くので、その「デコーダ」も要る。
#   pcm_s16le のデコーダは lavfi の音 (sine) を受ける。データ放送だけの局のライブの無音 (live.ts の SILENCE) と、イメージの確かめで使う
# - エンコーダ: wrapped_avframe と pcm_s16le は `-f null` の既定。mpeg2video は GPU の試しの素材、mjpeg はサムネイル、
#   rawvideo は CM 検出のロゴのコマ。libx265 はライブとその場の変換で、AV1 を再生できない端末に送る H.265 にだけ使う。
#   録画は H.265 を GPU でだけエンコードする (docs/encode.md「録画の H.265 は GPU でだけエンコードする」)。組んだあとに libx265 があるかも見る。
#   nvenc は amd64、rkmpp は arm64 だけで、相手の arch では configure が黙って外す
# - パーサ: demuxer が頼るのに configure が自分で足さないもの。画像の *_pipe は区切りをパーサに任せる
# - bsf: extract_extradata は libavformat が入力を調べるときに使う (無いと `-ss` で途中から読んだ MPEG-2 が次のシーケンスヘッダまで
#   デコードできず、エラーを並べる)
# - フィルタ: 引数に書いたもののほか、ffmpeg が自分で差し込むもの (buffer・null・format・aformat・scale・
#   aresample・trim・atrim・fps、回転の印がある画像の transpose・hflip・vflip・rotate)
# - overlay は切り抜きに字幕・コメントを重ねる (clips.ts)
# - scale_vaapi は回線に合わせて画質を下げたライブ・変換で、VA-API でデコードした映像を GPU の上で縮める
#   (hwenc.ts の liveHwArgs の `cap`。フレームを CPU に降ろさないため)
# - setparams・zscale・tonemap (libzimg) は 4K の局のライブで、HLG (BT.2020・10 ビット) を SDR (BT.709・8 ビット) に直す
#   (live.ts の HLG_TO_SDR)
# - xpsnr・settb・setpts はエンコーダの画質を測る (encode-measure.ts。エンコードしたものと元の映像を、コマの番号をそろえて輝度で比べる)
# - sine はデータ放送だけの局のライブの無音 (live.ts の SILENCE) と、イメージの確かめの素材に使う
# - testsrc2・telecine・tinterlace・noise は denpa は使わず、イメージの確かめで素材を作るためだけ
#   (.github/image-smoke.sh と scripts/fps-smoke.ts)。合わせても数百 KB
RUN case "${TARGETARCH}" in \
      amd64) arch_dev=libffmpeg-nvenc-dev arch_flags="--enable-ffnvcodec --enable-nvenc" ;; \
      arm64) arch_dev=libdrm-dev arch_flags="--enable-libdrm --enable-rkmpp" ;; \
      *) echo "対応していない arch: ${TARGETARCH}" >&2; exit 1 ;; \
    esac && \
    apt-get update && \
    apt-get -y --no-install-recommends install $DEV $arch_dev && \
    if [ "${TARGETARCH}" = arm64 ]; then \
      mkdir /tmp/mpp && cd /tmp/mpp && \
      $CURL https://github.com/rockchip-linux/mpp/archive/refs/tags/${MPP_VERSION}.tar.gz | tar -xz --strip-components=1 && \
      cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_LIBDIR=lib -DBUILD_TEST=OFF && \
      cmake --build build -j$(nproc) && cmake --install build && \
      rm /usr/local/lib/librockchip_vpu.* && \
      mkdir -p /out/doc/rockchip-mpp && cp LICENSES/* /out/doc/rockchip-mpp/; \
    fi && \
    mkdir /tmp/opus && cd /tmp/opus && \
    $CURL https://downloads.xiph.org/releases/opus/opus-${OPUS_VERSION}.tar.gz | tar -xz --strip-components=1 && \
    cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
      -DOPUS_BUILD_PROGRAMS=OFF -DOPUS_BUILD_TESTING=OFF && \
    cmake --build build -j$(nproc) && cmake --install build && \
    mkdir -p /out/doc/opus && cp COPYING /out/doc/opus/ && \
    mkdir /tmp/svtav1 && cd /tmp/svtav1 && \
    $CURL https://gitlab.com/AOMediaCodec/SVT-AV1/-/archive/${SVT_AV1_VERSION}/SVT-AV1-${SVT_AV1_VERSION}.tar.gz | tar -xz --strip-components=1 && \
    cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DBUILD_APPS=OFF \
      -DCMAKE_POSITION_INDEPENDENT_CODE=ON && \
    cmake --build build -j$(nproc) && cmake --install build && \
    mkdir -p /out/doc/svt-av1 && cp LICENSE.md PATENTS.md /out/doc/svt-av1/ && \
    mkdir /tmp/x265 && cd /tmp/x265 && \
    $CURL https://bitbucket.org/multicoreware/x265_git/downloads/x265_${X265_VERSION}.tar.gz | tar -xz --strip-components=1 && \
    cmake -S source -B build -DCMAKE_BUILD_TYPE=Release -DENABLE_SHARED=OFF -DENABLE_CLI=OFF -DENABLE_LIBNUMA=OFF \
      -DENABLE_HDR10_PLUS=OFF -DCMAKE_POSITION_INDEPENDENT_CODE=ON && \
    cmake --build build -j$(nproc) && cmake --install build && \
    mkdir -p /out/doc/x265 && cp COPYING /out/doc/x265/ && \
    mkdir /tmp/ffmpeg_sources && cd /tmp/ffmpeg_sources && \
    $CURL https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.bz2 | tar -xj --strip-components=1 && \
    for p in /patches/ffmpeg-*.patch; do [ -e "$p" ] || continue; patch -p1 --fuzz=0 < "$p"; done && \
    ./configure \
      --enable-gpl \
      --enable-version3 \
      --enable-shared \
      --disable-static \
      --enable-rpath \
      --pkg-config-flags="--static" \
      --enable-libopus \
      --enable-libsvtav1 \
      --enable-libx264 \
      --enable-libx265 \
      --enable-libdav1d \
      --enable-libzimg \
      --enable-vaapi \
      $arch_flags \
      --enable-v4l2-m2m \
      --disable-everything \
      --disable-network \
      --enable-decoder=mpeg2video,h264,aac,opus,libdav1d,png,mjpeg,webp,hevc,ac3,eac3,mp2,aac_latm,wrapped_avframe,pcm_s16le \
      --enable-encoder=libsvtav1,libx264,libx265,libopus,aac,h264_vaapi,av1_vaapi,hevc_vaapi,h264_nvenc,av1_nvenc,hevc_nvenc,h264_rkmpp,hevc_rkmpp,h264_v4l2m2m,hevc_v4l2m2m,mpeg2video,mjpeg,rawvideo,wrapped_avframe,pcm_s16le \
      --enable-hwaccel=mpeg2_vaapi,h264_vaapi \
      --enable-demuxer=mpegts,matroska,mov,ffmetadata,image2,png_pipe,jpeg_pipe,webp_pipe \
      --enable-muxer=matroska,mp4,adts,avif,rawvideo,pcm_s16le,null,image2,mpegts \
      --enable-parser=mpegvideo,h264,aac,av1,opus,png,mjpeg,webp,hevc,ac3,mpegaudio,aac_latm \
      --enable-bsf=aac_adtstoasc,extract_extradata \
      --enable-filter=buffer,buffersink,abuffer,abuffersink,null,anull,format,aformat,scale,aresample,trim,atrim,fps,transpose,hflip,vflip,rotate,bwdif,setsar,scdet,metadata,ametadata,silencedetect,channelsplit,pan,hwupload,deinterlace_vaapi,scale_vaapi,crop,split,vstack,field,separatefields,signalstats,thumbnail,nullsrc,testsrc2,sine,telecine,tinterlace,noise,overlay,setparams,zscale,tonemap,xpsnr,settb,setpts \
      --enable-indev=lavfi \
      --enable-protocol=file,pipe \
    && \
    make -j$(nproc) && make install && \
    want="libx265 h264_v4l2m2m hevc_v4l2m2m" && \
    if [ "${TARGETARCH}" = arm64 ]; then want="$want h264_rkmpp hevc_rkmpp"; fi && \
    for e in $want; do \
      /usr/local/bin/ffmpeg -hide_banner -encoders | grep -qw "$e" || { echo "ffmpeg に $e が組み込まれていません" >&2; exit 1; }; \
    done && \
    mkdir -p /out/bin /out/lib /out/doc && \
    cp /usr/local/bin/ffmpeg /usr/local/bin/ffprobe /out/bin/ && \
    for lib in /usr/local/lib/lib*.so.*; do \
      soname=$(objdump -p "$lib" | awk '$1 == "SONAME" { print $2 }'); \
      if [ "$soname" = "$(basename "$lib")" ]; then cp -L "$lib" /out/lib/; fi; \
    done && \
    rm -rf /var/lib/apt/lists/* /tmp/*

# ---------------------------------------------------------------------------
# AMD の GPU の VA-API ドライバ (radeonsi_drv_video.so。docs/encode.md「GPU でエンコードする」)。amd64 だけ
#
# **Debian の mesa-va-drivers は使わず、Mesa をソースから組む。** パッケージは全部の GPU のドライバと
# LLVM (libLLVM 120 MB) を引き込み、イメージが展開後で約 170 MB 増える。radeonsi と VA-API だけを
# LLVM 無しで組むと 1 ファイルで済む (radeonsi は Mesa 24.0 から LLVM 無しで組め、シェーダは ACO で組む)。
# **大きさを優先して組む** (`buildtype=minsize`)。release の 18 MB が 13 MB になる (LTO を足しても 0.4 MB しか減らない)。
# エンコードは GPU の回路がやり、ドライバの CPU 側は命令を渡すくらいなので、速さへの影響は小さいはず (実機では見ていない)。
# `video-codecs=all` は、既定では外れる H.264・H.265 のエンコードとデコードを入れるため (AV1 は既定で入る)。
# ドライバが繋ぐ libdrm_amdgpu・libelf・libexpat・libzstd は Debian のもので、runtime-libs 段が ldd で辿って運ぶ
#
# **Mesa は 25 系に留める** (renovate.json)。26 系は libdrm 2.4.133 以上を求め、trixie の libdrm は 2.4.124。
# arm64 では組まない (AMD の GPU を載せた arm の機械はまず無い)。空の /out を残し、runtime-libs 段の COPY が通るようにする
# ---------------------------------------------------------------------------
FROM docker.io/library/debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS mesa
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ARG TARGETARCH
# renovate: datasource=gitlab-tags depName=mesa/mesa registryUrl=https://gitlab.freedesktop.org extractVersion=^mesa-(?<version>\d+\.\d+\.\d+)$
ARG MESA_VERSION=25.3.6
RUN mkdir -p /out/dri /out/doc && \
    if [ "${TARGETARCH}" = amd64 ]; then \
      apt-get update && \
      apt-get -y --no-install-recommends install curl ca-certificates xz-utils build-essential meson ninja-build pkg-config \
        python3-mako python3-yaml python3-packaging bison flex libdrm-dev libva-dev libexpat1-dev zlib1g-dev libelf-dev && \
      mkdir /tmp/mesa && cd /tmp/mesa && \
      curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors --connect-timeout 20 \
        "https://archive.mesa3d.org/mesa-${MESA_VERSION}.tar.xz" | tar -xJ --strip-components=1 && \
      meson setup build --prefix=/usr --buildtype=minsize -Db_ndebug=true \
        -Dllvm=disabled -Dgallium-drivers=radeonsi -Dvulkan-drivers= -Dplatforms= \
        -Dglx=disabled -Degl=disabled -Dgbm=disabled -Dopengl=false -Dgles1=disabled -Dgles2=disabled \
        -Dgallium-va=enabled -Dvideo-codecs=all && \
      ninja -C build && \
      strip --strip-unneeded -o /out/dri/radeonsi_drv_video.so build/src/gallium/targets/va/libgallium_drv_video.so && \
      mkdir /out/doc/mesa && cp docs/license.rst /out/doc/mesa/ && \
      rm -rf /var/lib/apt/lists/* /tmp/*; \
    fi

# ---------------------------------------------------------------------------
# Intel の GPU の VA-API ドライバ (iHD_drv_video.so。docs/encode.md「GPU でエンコードする」)。amd64 だけ
#
# **Debian の intel-media-va-driver-non-free は使わず、Intel Media Driver をソースから組む。** trixie のパッケージは
# 25.2.3 で、Wildcat Lake (8086:fd80 など) の ID が入っておらず、ドライバの初期化に失敗する。上流のリリースを Renovate で上げる。
# **シェーダ (カーネル) を全部入れて組む** (上流の既定の `ENABLE_KERNELS`・`ENABLE_NONFREE_KERNELS`)。ソースの無いシェーダを
# 抜くと、シェーダを使うエンコード (Skylake〜Comet Lake の H.265、Broadwell のエンコード全部) ができない。世代は外さない。
#
# **大きさを優先して組む** (`UFO_VARIANT=nano`。上流が用意している、速さより大きさを取る組み方で、-Os と LTO)。
# 速さへの影響は mesa 段と同じく小さいはず (実機では見ていない)。上流はドライバ (nano のとき) にも gmmlib にも `_FORTIFY_SOURCE` を付けないので、
# Debian のパッケージと同じく足す。
# **denpa が使わないコーデックも外す。** ffmpeg 段で VA-API に入れてあるのは H.264・H.265・AV1 のエンコードと、
# MPEG-2・H.264 のデコード (`--enable-hwaccel`)、インタレ解除と縮小だけ。外すのは VC-1・AV1・VVC のデコード、
# VP8・JPEG のデコードとエンコード、VP9・MPEG-2 のエンコード。H.265 のデコードは外すとコンパイルが、VP9 のデコードは外すとリンクが失敗するので残す
#
# ドライバが繋ぐ gmmlib (libigdgmm) も組む。バージョンは media-driver のリリースノートの Dependencies に書かれたものに合わせる
# (renovate.json)。上流の CMake は共有ライブラリしか組まないので、`libigdgmm.so.12` を runtime-libs 段で ffmpeg の libav* と同じ
# /usr/local/lib に置き、ドライバにその場所を RUNPATH で書き込む (ffmpeg の `--enable-rpath` と同じ)。
# libdrm はドライバの中に上流のコードを持っていて、繋がない
#
# **libva は trixie の 2.22 のまま組む。** CMake が求めるのは VA-API 1.8 (libva 2.8) 以上で、ドライバは `__vaDriverInit_1_22` を出すので、
# 同じ libva の ffmpeg と libva2 がそのまま読める (上流のノートの 2.24 に上げると ffmpeg 段と runtime-libs 段も入れ替えになる)。
# arm64 では組まない (Intel の GPU を載せた arm の機械はまず無い)。空の /out を残し、runtime-libs 段の COPY が通るようにする
# ---------------------------------------------------------------------------
FROM docker.io/library/debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS intel-media
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ARG TARGETARCH
# Renovate では上げない (renovate.json)。media-driver を上げる PR で、そのリリースノートに書かれたバージョンに手で合わせる
# renovate: datasource=github-tags depName=intel/gmmlib extractVersion=^intel-gmmlib-(?<version>\d+\.\d+\.\d+)$
ARG GMMLIB_VERSION=22.10.2
# 上流はリリースより先に次のバージョンのタグを打つので、タグではなくリリースで追う
# renovate: datasource=github-releases depName=intel/media-driver extractVersion=^intel-media-(?<version>\d+\.\d+\.\d+)$
ARG INTEL_MEDIA_VERSION=26.3.5
# **組むのは要るものだけ** (ドライバの .so と gmmlib だけ。試験の ULT・`MEDIA_RUN_TEST_SUITE`・gmmlib の `RUN_TEST_SUITE`、cmrtlib は外す)。
# コードの COPY が無いので、組み直すのは土台の digest かバージョンが変わったときだけ (ffmpeg 段と同じ)
RUN mkdir -p /out/dri /out/lib /out/doc && \
    if [ "${TARGETARCH}" = amd64 ]; then \
      apt-get update && \
      apt-get -y --no-install-recommends install curl ca-certificates build-essential cmake ninja-build pkg-config libdrm-dev libva-dev && \
      curl="curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors --connect-timeout 20" && \
      mkdir -p /tmp/gmmlib /tmp/media && \
      $curl "https://github.com/intel/gmmlib/archive/refs/tags/intel-gmmlib-${GMMLIB_VERSION}.tar.gz" | tar -xz -C /tmp/gmmlib --strip-components=1 && \
      cmake -S /tmp/gmmlib -B /tmp/gmmlib/build -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr/local -DCMAKE_INSTALL_LIBDIR=lib \
        -DRUN_TEST_SUITE=OFF -DCMAKE_C_FLAGS=-D_FORTIFY_SOURCE=2 -DCMAKE_CXX_FLAGS=-D_FORTIFY_SOURCE=2 && \
      ninja -C /tmp/gmmlib/build install && \
      $curl "https://github.com/intel/media-driver/archive/refs/tags/intel-media-${INTEL_MEDIA_VERSION}.tar.gz" | tar -xz -C /tmp/media --strip-components=1 && \
      cmake -S /tmp/media -B /tmp/media/build -G Ninja -DCMAKE_BUILD_TYPE=Release -DUFO_VARIANT=nano \
        -DBUILD_CMRTLIB=OFF -DMEDIA_RUN_TEST_SUITE=OFF \
        -DCMAKE_C_FLAGS=-D_FORTIFY_SOURCE=2 -DCMAKE_CXX_FLAGS=-D_FORTIFY_SOURCE=2 \
        -DVC1_Decode_Supported=no -DAV1_Decode_Supported=no \
        -DVP8_Decode_Supported=no -DVP8_Encode_Supported=no \
        -DVP9_Encode_VDEnc_Supported=no -DVVC_Decode_Supported=no \
        -DJPEG_Decode_Supported=no -DJPEG_Encode_Supported=no -DMPEG2_Encode_VME_Supported=no \
        -DCMAKE_SKIP_BUILD_RPATH=ON -DCMAKE_SHARED_LINKER_FLAGS=-Wl,-rpath,/usr/local/lib && \
      ninja -C /tmp/media/build iHD_drv_video && \
      strip --strip-unneeded -o /out/dri/iHD_drv_video.so /tmp/media/build/media_driver/iHD_drv_video.so && \
      strip --strip-unneeded -o /out/lib/libigdgmm.so.12 /usr/local/lib/libigdgmm.so.12 && \
      install -D -m 644 /tmp/media/LICENSE.md /out/doc/intel-media-driver/LICENSE.md && \
      install -D -m 644 /tmp/gmmlib/LICENSE.md /out/doc/gmmlib/LICENSE.md && \
      rm -rf /var/lib/apt/lists/* /tmp/*; \
    fi

# ---------------------------------------------------------------------------
# 音声を文字にする子プロセス `denpa-asr` (asr/main.cpp)
#
# Haas-ASR の公式の C++ 実装 (Apache-2.0) と ggml (MIT) を、denpa の短い main と 1 つの実行ファイルにする。
# モデルはイメージに入れない。Haas-ASR にはリリースもタグも無いので、コミットで固定する (Renovate は上げない)。
# amd64 は AVX2 などを使うので、無い CPU では動かない。動くかどうかは `denpa-asr --check` の終了コードで分かる
# (命令が無ければ 1。main に入る前に不正な命令で止まれば 132)。
# 命令は ggml と denpa-asr の両方に許す (GGML_* は ggml のソースにしか効かない)
# ---------------------------------------------------------------------------
FROM docker.io/library/debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS asr
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ARG TARGETARCH
ARG HAAS_ASR_COMMIT=e8764a8b01a3db66b1260eb43b424c3a3536828a
RUN apt-get update && \
    apt-get -y --no-install-recommends install curl ca-certificates g++ cmake ninja-build && \
    rm -rf /var/lib/apt/lists/* && \
    mkdir /tmp/haas && \
    curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors --connect-timeout 20 \
      "https://github.com/third-intelligence/Haas-ASR/archive/${HAAS_ASR_COMMIT}.tar.gz" | tar -xz -C /tmp/haas --strip-components=1
COPY asr/ /src/asr/
RUN isa=() flags="" && \
    if [ "${TARGETARCH}" = amd64 ]; then \
      isa=(-DGGML_SSE42=ON -DGGML_AVX=ON -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON -DGGML_BMI2=ON); \
      flags="-mavx2 -mfma -mf16c -mbmi2"; \
    fi && \
    cmake -S /src/asr -B /tmp/build -G Ninja -DCMAKE_BUILD_TYPE=Release -DHAAS_DIR=/tmp/haas/ondevice/gguf \
      -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF "${isa[@]}" -DCMAKE_CXX_FLAGS="$flags" -DCMAKE_EXE_LINKER_FLAGS=-static && \
    ninja -C /tmp/build denpa-asr && \
    mkdir -p /out/bin && strip -o /out/bin/denpa-asr /tmp/build/denpa-asr && \
    install -D -m 644 /tmp/haas/LICENSE /out/doc/haas-asr/LICENSE && \
    install -D -m 644 /tmp/build/_deps/ggml-src/LICENSE /out/doc/ggml/LICENSE && \
    { /out/bin/denpa-asr --check || [[ $? =~ ^(1|132)$ ]]; } && \
    rm -rf /tmp/*

# ---------------------------------------------------------------------------
# 本番ビルド
# ---------------------------------------------------------------------------
FROM deps AS build
WORKDIR /app
COPY . .
# ソースマップ (*.map。サーバの分で 6 MB ほど) は本番に入れない。サーバのコードは圧縮していないので、
# エラーの場所はマップが無くても読める
RUN bun run build && find build -name "*.map" -delete

# ---------------------------------------------------------------------------
# Windows・Mac・Android の配布物に入れるアプリ (下の `native-files` 段)。Windows・Mac は windows-server.yml・macos-server.yml が
# .github/compile.sh で OS ごとの実行ファイルにし、Android は APK の bun で server.js をそのまま動かす。本番イメージは下の `compiled` 段で組む
#
# **node_modules は載せない。**
#
# adapter-bun の出力は要るものを取り込んでいて、外から引くのは `node:*` と
# bun の組み込み (`bun:sqlite`・`bun:ffi`) だけ。
# 置くのは下のものだけ: build/ (アプリ)、server.js (入口) とそれが読む
# src/lib/server/address.ts・compress.ts・fresh-worker.ts・hold-signals.ts、package.json (`"type": "module"` の宣言)、drizzle/
# (マイグレーション)。これで起動して /api/health が答えるかは CI で毎回見ている
# (Windows・Mac は test.yml の server-windows・server-macos、Android は .github/android-app-smoke.sh)
#
# 引き換えに、**外から引くものを増やすなら取り込ませること。** package.json の
# `dependencies` に足すと adapter-bun がそれを外に出すので、ここで転ぶ。
# 依存を全部 devDependencies に置いて `dependencies` を空にしてあるのはそのため
# ---------------------------------------------------------------------------
FROM scratch AS app-files
COPY --from=build /app/build /app/build
COPY --from=build /app/package.json /app/package.json
# DB のマイグレーション (drizzle-kit が出した SQL)。起動時に `drizzle/` を cwd から
# 読んで当てる (src/lib/server/db.ts)。束ねられないので SQL ファイルのまま置く
COPY --from=build /app/drizzle /app/drizzle
# ライブ視聴の WebSocket を受ける入口。中身の理由はファイルの冒頭に書いてある
COPY --from=build /app/server.js /app/server.js
# 入口が接続元を決めるのに使う (アプリと同じものを共有する。bun は .ts をそのまま読む)
COPY --from=build /app/src/lib/server/address.ts /app/src/lib/server/address.ts
# 入口が画面の HTML とデータを縮めるのに使う (`src/lib/server/compress.ts`。同じく `node:zlib` しか引かない)
COPY --from=build /app/src/lib/server/compress.ts /app/src/lib/server/compress.ts
# 入口がサービスワーカーに Cache-Control: no-cache を付けるのに使う (`src/lib/server/fresh-worker.ts`。何も引かない)
COPY --from=build /app/src/lib/server/fresh-worker.ts /app/src/lib/server/fresh-worker.ts
# 入口がいちばん先に読む。起動の途中に来た止まれの合図を取っておく (`src/lib/server/hold-signals.ts`。何も引かない)
COPY --from=build /app/src/lib/server/hold-signals.ts /app/src/lib/server/hold-signals.ts

# ---------------------------------------------------------------------------
# 本番イメージで動かす実行ファイル (`/app/denpa`)。入口 (server.js) と build/ のサーバのコード、
# denpa-aio の入口 (.github/aio-entrypoint.ts) を 1 つにまとめる (どちらを動かすかは .github/image-entry.ts)。
# 組み方は .github/compile.sh。bun を丸ごと置くより 70 MB ほど小さい
# ---------------------------------------------------------------------------
FROM build AS compiled
RUN sh .github/compile.sh ./.github/image-entry.ts denpa

# ---------------------------------------------------------------------------
# Windows・Mac の配布物 (`denpa-<バージョン>-windows-x64.zip`・`denpa-<バージョン>-darwin-<arm64 | x64>.tar.gz`) と Android の APK に入れる、OS に依らないもの。
# アプリ (`app-files`) と、本番イメージと同じ段からフォント (`denpa-font`)・ブラウザへ配るデコーダ (`mpeg2wasm`) を写す。
# 実行ファイル (Android は bun) と ffmpeg は OS ごとに、.github/workflows/windows-server.yml・macos-server.yml・android.yml が組んで足す
# ---------------------------------------------------------------------------
FROM scratch AS native-files
COPY --from=app-files /app/ /app/
COPY --from=denpa-font /usr/share/denpa-font /font
COPY --from=mpeg2wasm /opt/denpa/mpeg2 /mpeg2

# ---------------------------------------------------------------------------
# 本番イメージの土台 (distroless。Debian 13 = trixie から glibc・ca-certificates・tzdata など
# 要るものだけを置いたもの)。**libssl の無い base-nossl を使う。** bun は TLS を自分で持ち (BoringSSL を静的に繋ぐ)、
# ffmpeg も OpenSSL を繋がないので、cc の土台にある libssl・libcrypto・libgomp (8 MB ほど) は誰も読まない。
# ffmpeg と GPU のドライバが繋ぐ libstdc++・libgcc_s・zlib は、下の `runtime-libs` 段が ldd で辿って写す
# (エージェントを同じコンテナに入れる denpa-aio は libssl を要るので、あちらで足す。.github/aio.Dockerfile)。
# その段が「土台にもうあるライブラリ」を見分けるのにも使うので、段に名前を付けておく
# ---------------------------------------------------------------------------
FROM gcr.io/distroless/base-nossl-debian13:latest@sha256:aab9cf53da97798026be648b5437aedac7ea65ef03cdc43b2a5f362e07f4f603 AS distroless

# ---------------------------------------------------------------------------
# 本番イメージへ写すライブラリを集める段。**本番イメージにはシェルも apt も無い**ので、
# ここで Debian のパッケージを入れて ffmpeg を置き、要るファイルだけを /rootfs にまとめる。
# 土台は ffmpeg 段と同じ digest (どちらも trixie なので、glibc のバージョンは distroless と揃う)
#
# libva* は Intel・AMD の GPU (VA-API) 向け (上の ffmpeg 段の説明)。
# GPU の無い機械でも害は無い
# (起動時の試しのエンコードが落ちて、ソフトウェアでエンコードするだけ)。**GPU のドライバは amd64 だけ**
# (`intel-media` 段・`mesa` 段の説明)。libva は arm64 にも入れる。
# arm64 の Rockchip MPP (librockchip_mpp.so.1) は ffmpeg 段で組んで /usr/local/lib に一緒に来る。
# libdrm (rkmpp と VA-API が繋ぐ) は libva-drm2 の依存で入り、どちらも下の ldd で /rootfs に運ばれる
# Intel の VA-API ドライバ (iHD) と、それが繋ぐ gmmlib (libigdgmm.so.12) は `intel-media` 段で組んだもの。
# i965-va-driver は iHD が対応しない古い世代 (Haswell など) の内蔵 GPU 用。
# AMD の VA-API ドライバ (radeonsi) は `mesa` 段で組んだもの。それが繋ぐライブラリ (libdrm-amdgpu1 など) と、
# GPU の名前の一覧 (libdrm-common の amdgpu.ids) は Debian から入れる。これも amd64 だけ
# ---------------------------------------------------------------------------
FROM docker.io/library/debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS runtime-libs
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ARG TARGETARCH
RUN case "${TARGETARCH}" in \
      amd64) gpu="i965-va-driver libdrm-amdgpu1 libdrm-common libelf1t64 libexpat1 libzstd1" ;; \
      arm64) gpu="" ;; \
      *) echo "対応していない arch: ${TARGETARCH}" >&2; exit 1 ;; \
    esac && \
    apt-get update && \
    apt-get -y --no-install-recommends install \
      libx264-164 libdav1d7 libzimg2 \
      libva2 libva-drm2 $gpu && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# ffmpeg / ffprobe と、2 つが共有する libav* (`ffmpeg` 段の説明)
COPY --from=ffmpeg /out/bin/ /usr/local/bin/
COPY --from=ffmpeg /out/lib/ /usr/local/lib/
# Intel と AMD の VA-API ドライバ (`intel-media` 段・`mesa` 段。arm64 では空)。Debian のパッケージのものではないので、下で別に扱う。
# iHD が繋ぐ libigdgmm.so.12 は libav* と同じ /usr/local/lib に置く (iHD に RUNPATH で書き込んである)
COPY --from=intel-media /out/dri/ /usr/local/lib/dri/
COPY --from=intel-media /out/lib/ /usr/local/lib/
COPY --from=mesa /out/dri/ /usr/local/lib/dri/
# 自前で組んだもののうち、Debian のパッケージの copyright に載らないもののライセンス
# (Opus・SVT-AV1・x265・arm64 の Rockchip MPP・amd64 の Intel Media Driver・gmmlib・Mesa)
COPY --from=ffmpeg /out/doc/ /rootfs/usr/share/doc/
COPY --from=intel-media /out/doc/ /rootfs/usr/share/doc/
COPY --from=mesa /out/doc/ /rootfs/usr/share/doc/

# /rootfs に写すもの:
# - ffmpeg / ffprobe / libav* と、それらが繋ぐライブラリ (ldd で辿る)
# - **dlopen で読むもの** (ldd には出ない): libva のドライバ (Debian の dri/ の i965)。ドライバはディレクトリ
#   ごと写し、それらが繋ぐライブラリも ldd で辿る。`intel-media` 段と `mesa` 段で組んだドライバも同じ dri/ に置く
#   (パッケージの記録は無いので status.d には載らない。ライセンスは /usr/share/doc/intel-media-driver・gmmlib・mesa)
# **土台 (distroless) にもうあるもの (glibc など) は写さない** (名前で見分ける)。
# 写したライブラリのパッケージの記録 (status.d) と copyright も置く。distroless と同じ置き方で、
# 脆弱性の検査やライセンスの確かめが中身を読めるように。
# 依存が見つからなければここでビルドを止める (起動してからエンコードで落ちるより早く分かる)
RUN --mount=type=bind,from=distroless,target=/distroless \
    shopt -s nullglob && \
    ffmpeg -hide_banner -version > /dev/null && ffprobe -hide_banner -version > /dev/null && \
    lib="/usr/lib/$(uname -m)-linux-gnu" && \
    mkdir -p /rootfs/usr/local/bin /rootfs/usr/local/lib "/rootfs${lib}" /rootfs/var/lib/dpkg/status.d && \
    cp -a /usr/local/bin/ffmpeg /usr/local/bin/ffprobe /rootfs/usr/local/bin/ && \
    cp -a /usr/local/lib/lib*.so.* /rootfs/usr/local/lib/ && \
    targets=(/usr/local/bin/ffmpeg /usr/local/bin/ffprobe /usr/local/lib/lib*.so.*) && \
    owned=() && \
    if [ -d "${lib}/dri" ]; then \
      cp -a "${lib}/dri" "/rootfs${lib}/"; \
      targets+=("${lib}"/dri/*.so); owned+=("${lib}"/dri/*.so); \
    fi && \
    for drv in /usr/local/lib/dri/*.so; do \
      mkdir -p "/rootfs${lib}/dri" && cp "$drv" "/rootfs${lib}/dri/"; \
      targets+=("$drv"); \
    done && \
    if [ -e /usr/share/libdrm/amdgpu.ids ]; then \
      install -D -m 644 /usr/share/libdrm/amdgpu.ids /rootfs/usr/share/libdrm/amdgpu.ids; \
      owned+=(/usr/share/libdrm/amdgpu.ids); \
    fi && \
    if ldd "${targets[@]}" | grep 'not found'; then echo "足りないライブラリがあります" >&2; exit 1; fi && \
    for dep in $(ldd "${targets[@]}" | awk '$2 == "=>" && $3 ~ /^\// { print $3 }' | sort -u); do \
      name=$(basename "$dep"); \
      case "$dep" in /usr/local/lib/*) continue ;; esac; \
      [ -e "/distroless${lib}/${name}" ] && continue; \
      cp -L "$dep" "/rootfs${lib}/${name}"; \
      owned+=("$(realpath "$dep")"); \
    done && \
    owners=$(dpkg -S "${owned[@]}") && \
    for pkg in $(cut -d: -f1 <<< "$owners" | sort -u); do \
      dpkg -s "$pkg" > "/rootfs/var/lib/dpkg/status.d/${pkg}"; \
      if [ -f "/usr/share/doc/${pkg}/copyright" ]; then \
        install -D -m 644 "/usr/share/doc/${pkg}/copyright" "/rootfs/usr/share/doc/${pkg}/copyright"; \
      fi; \
    done && \
    find /rootfs -type f | sort

# ---------------------------------------------------------------------------
# 本番イメージ
#
# **土台は distroless** (上の `distroless` 段)。シェルも apt も coreutils も無い。
# denpa が子プロセスとして起こすのは ffmpeg / ffprobe / denpa-asr だけで、どれもシェルを通さずに起こす
# (Bun.spawn に引数の配列を渡す)。時刻 (TZ) と証明書は土台の tzdata と ca-certificates を使う。
# **`latest` (root で動く) を使う。`nonroot` にはしない。** 今までどおり root で動かす
# (/data や録画の置き場の持ち主と、/dev/dri を開く権限を変えないため)。
# 中を見たいときはシェルのあるコンテナを横に付ける (docs/install.md「うまくいかないとき」)
# ---------------------------------------------------------------------------
FROM distroless AS runtime
# 上の説明のとおり root で動かすので、Trivy の DS-0002 (root で動く) は無視する
# trivy:ignore:DS-0002
USER root
WORKDIR /app
ENV NODE_ENV=production \
    TZ=Asia/Tokyo
# NVIDIA の GPU を渡されたとき (ffmpeg 段の説明) に、NVIDIA Container Toolkit が差し込むドライバのライブラリ。
# 既定 (compute,utility) には NVENC の libnvidia-encode が入らないので video を足す。
# CUDA の GPU の番号は PCI のバスの順にする。既定 (速い順) だと、`-gpu N` が /dev/nvidiaN の並びと合わない
# (src/lib/server/hwenc.ts はデバイスファイルの並びで番号を決める)
ENV NVIDIA_DRIVER_CAPABILITIES=compute,video,utility \
    CUDA_DEVICE_ORDER=PCI_BUS_ID

# B-CAS カードは触らない。掛かったまま録れた TS の復号はチューナーエージェントに
# 任せる (カードリーダーとやり取りするのはあちら)。recisdb も libpcsclite も要らない
COPY --from=runtime-libs /rootfs/ /

# 写したライブラリだけで ffmpeg / ffprobe が起きるかを、本番の中身でも見る (シェルが無いので exec の形で)
RUN ["/usr/local/bin/ffmpeg", "-hide_banner", "-loglevel", "error", "-version"]
RUN ["/usr/local/bin/ffprobe", "-hide_banner", "-loglevel", "error", "-version"]

# 音声を文字にする子プロセス (`asr` 段)。静的にリンクしてあるので、足すライブラリは無い
COPY --from=asr /out/bin/denpa-asr /usr/local/bin/denpa-asr
COPY --from=asr /out/doc/ /usr/share/doc/

# データ放送と字幕を描くブラウザに渡すフォント (Denpa Font。上の `denpa-font` 段)
COPY --from=denpa-font /usr/share/denpa-font /usr/share/denpa-font

# ブラウザへ配るデコーダ (MPEG-2・AAC・Opus。`mpeg2wasm` 段)
COPY --from=mpeg2wasm /opt/denpa/mpeg2 /opt/denpa/mpeg2

# アプリ。実行ファイル (`compiled` 段)、それが配る静的ファイル、起動時に当てる DB のマイグレーション (cwd の drizzle/)
COPY --from=compiled /app/denpa ./denpa
COPY --from=build /app/build/client ./build/client
COPY --from=build /app/drizzle ./drizzle

EXPOSE 3000
# 動いているバージョン。ここでは `dev` のまま。リリースのときに、このイメージを土台に
# バージョンを 1 層足す (.github/release.Dockerfile)。新しいバージョンの通知はそれと GitHub の
# 最新のリリースを数で比べて出す (src/lib/server/update.ts)。dev では出さない
ENV DENPA_VERSION=dev

CMD ["/app/denpa"]
