#!/usr/bin/env bash
# 素材の作成から XPSNR 測定・VMAF 判定・まとめまでを 1 コマンドで実行する。
#
# 使い方:
#   bash scripts/run-cq-bench.sh --gpu "RTX 5090" --out materials/bench-5090
#
# 必要なもの:
#   ffmpeg (libvmaf 入り。ffmpeg-full など)、ffprobe、curl、unzip、python3、sha256sum

set -euo pipefail

GPU_NAME=""
OUT="materials/bench"
MAT="materials"
SKIP_MATERIALS=0
SKIP_MEASURE=0
MAXRATE=""
LEVEL=""
CODECS=""
ONLY_MATERIALS=""
EXCLUDE=""
CQ_H264=""
CQ_HEVC=""
CQ_AV1=""

die() { echo "error: $*" >&2; exit 1; }
need_arg() { [ $# -ge 2 ] || die "$1 には値が必要です"; }

usage() {
  cat <<'EOF'
使い方: bash scripts/run-cq-bench.sh [オプション]

  --gpu <name>         GPU 名 (省略時は nvidia-smi から自動取得)
  --out <dir>          出力先 (既定: materials/bench)
  --materials <dir>    素材のディレクトリ (既定: materials)
  --only <name,...>    素材を絞る
  --codecs <c,...>     コーデックを絞る (h264,hevc,av1)
  --maxrate <rate>     -maxrate を指定 (既定: measure-cq.sh の none。50M などで上限を付ける)
  --level <n>          -level を指定 (例: 5.1)
  --cq <n,...>         cq 候補 (全コーデック共通)
  --cq-h264 <n,...>    H.264 の cq 候補
  --cq-hevc <n,...>    H.265 の cq 候補
  --cq-av1 <n,...>     AV1 の cq 候補
  --exclude <name,...> まとめから除外する素材 (ストレス枠など)
  --skip-materials     素材を作らない (既にある前提)
  --skip-measure       XPSNR を測らない (クリップが既にある前提)
  -h, --help           この説明
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --gpu)            need_arg "$@"; GPU_NAME="$2"; shift 2 ;;
    --out)            need_arg "$@"; OUT="$2"; shift 2 ;;
    --materials)      need_arg "$@"; MAT="$2"; shift 2 ;;
    --only)           need_arg "$@"; ONLY_MATERIALS="$2"; shift 2 ;;
    --codecs)         need_arg "$@"; CODECS="$2"; shift 2 ;;
    --maxrate)        need_arg "$@"; MAXRATE="$2"; shift 2 ;;
    --level)          need_arg "$@"; LEVEL="$2"; shift 2 ;;
    --cq)             need_arg "$@"; CQ_H264="$2"; CQ_HEVC="$2"; CQ_AV1="$2"; shift 2 ;;
    --cq-h264)        need_arg "$@"; CQ_H264="$2"; shift 2 ;;
    --cq-hevc)        need_arg "$@"; CQ_HEVC="$2"; shift 2 ;;
    --cq-av1)         need_arg "$@"; CQ_AV1="$2"; shift 2 ;;
    --exclude)        need_arg "$@"; EXCLUDE="$2"; shift 2 ;;
    --skip-materials) SKIP_MATERIALS=1; shift ;;
    --skip-measure)   SKIP_MEASURE=1; shift ;;
    -h|--help)        usage; exit 0 ;;
    *)                die "不明な引数です: $1" ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "========================================"
echo "出力先: $OUT / 素材: $MAT"
[ -n "$GPU_NAME" ] && echo "GPU: $GPU_NAME"
[ -n "$MAXRATE" ] && echo "-maxrate: $MAXRATE"
[ -n "$LEVEL" ] && echo "-level: $LEVEL"
echo "========================================"

if [ "$SKIP_MATERIALS" -eq 0 ]; then
  echo -e "\n=== 1/4 素材を作る ==="
  OUT="$MAT" bash "$SCRIPT_DIR/make-materials.sh"
else
  echo -e "\n=== 1/4 素材を作る (skip) ==="
fi

if [ "$SKIP_MEASURE" -eq 0 ]; then
  echo -e "\n=== 2/4 XPSNR を測る ==="
  args=(--out "$OUT" --materials "$MAT")
  [ -n "$GPU_NAME" ] && args+=(--gpu "$GPU_NAME")
  [ -n "$ONLY_MATERIALS" ] && args+=(--only "$ONLY_MATERIALS")
  [ -n "$CODECS" ] && args+=(--codecs "$CODECS")
  [ -n "$MAXRATE" ] && args+=(--maxrate "$MAXRATE")
  [ -n "$LEVEL" ] && args+=(--level "$LEVEL")
  [ -n "$CQ_H264" ] && args+=(--cq-h264 "$CQ_H264")
  [ -n "$CQ_HEVC" ] && args+=(--cq-hevc "$CQ_HEVC")
  [ -n "$CQ_AV1" ] && args+=(--cq-av1 "$CQ_AV1")
  bash "$SCRIPT_DIR/measure-cq.sh" "${args[@]}"
else
  echo -e "\n=== 2/4 XPSNR を測る (skip) ==="
fi

echo -e "\n=== 3/4 VMAF を測る ==="
args=(--results "$OUT" --materials "$MAT")
[ -n "$ONLY_MATERIALS" ] && args+=(--only "$ONLY_MATERIALS")
[ -n "$CODECS" ] && args+=(--codecs "$CODECS")
bash "$SCRIPT_DIR/eval-cq.sh" "${args[@]}"

echo -e "\n=== 4/4 まとめる ==="
args=(--results "$OUT")
[ -n "$EXCLUDE" ] && args+=(--exclude "$EXCLUDE")
bash "$SCRIPT_DIR/summarize-cq.sh" "${args[@]}"

echo -e "\n========================================"
echo "完了: $OUT/{results.csv,vmaf.csv,summary.md,meta.json,clips/}"
echo "========================================"
