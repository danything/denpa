#!/usr/bin/env bash
# denpa の NVENC -cq を測る。素材は scripts/make-materials.sh で作ったものを使い、
# 素材ごとのフィルタと既定 cq は scripts/cq-materials.tsv から読む。
#
# 使い方:
#   bash scripts/measure-cq.sh [オプション]
#
# 例:
#   bash scripts/measure-cq.sh --out materials/results --gpu "RTX 5090"
#   bash scripts/measure-cq.sh --out materials/results --codecs hevc,av1 --cq 26,28,30
#   bash scripts/measure-cq.sh --out materials/results --only tos24-1080i --maxrate 50M

set -euo pipefail

OUT="materials/results"
GPU_NAME=""
MAT="materials"
MAXRATE="none"
LEVEL=""
CODECS="h264 hevc av1"
CQ_H264=""
CQ_HEVC=""
CQ_AV1=""
ONLY_MATERIALS=""
TMP_PATHS=()

die() { echo "error: $*" >&2; exit 1; }
need_arg() { [ $# -ge 2 ] || die "$1 には値が必要です"; }
split_list() { printf '%s' "${1//,/ }"; }

cleanup_temps() {
  local p
  for p in "${TMP_PATHS[@]}"; do
    [ -e "$p" ] && rm -rf "$p"
  done
  TMP_PATHS=()
}
trap cleanup_temps EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

usage() {
  cat <<'EOF'
使い方: bash scripts/measure-cq.sh [オプション]

  --out <dir>         出力先 (既定: materials/results)
  --gpu <name>        GPU 名 (省略時は nvidia-smi から自動取得)
  --materials <dir>   素材のディレクトリ (既定: materials)
  --only <name,...>   素材を絞る (例: tos24-1080i,bbb24-1080i)
  --codecs <c,...>    コーデックを絞る (h264,hevc,av1。既定: 全部)
  --cq <n,...>        cq 候補を上書きする (全コーデック共通)
  --cq-h264 <n,...>   H.264 の cq 候補
  --cq-hevc <n,...>   H.265 の cq 候補
  --cq-av1 <n,...>    AV1 の cq 候補
  --maxrate <rate>    -maxrate の値 (既定: none。50M などで上限を付ける)
  --level <n>         -level を付ける (例: 5.1)
  -h, --help          この説明
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --out)       need_arg "$@"; OUT="$2"; shift 2 ;;
    --gpu)       need_arg "$@"; GPU_NAME="$2"; shift 2 ;;
    --materials) need_arg "$@"; MAT="$2"; shift 2 ;;
    --only)      need_arg "$@"; ONLY_MATERIALS="$(split_list "$2")"; shift 2 ;;
    --codecs)    need_arg "$@"; CODECS="$(split_list "$2")"; shift 2 ;;
    --cq)        need_arg "$@"; CQ_H264="$(split_list "$2")"; CQ_HEVC="$CQ_H264"; CQ_AV1="$CQ_H264"; shift 2 ;;
    --cq-h264)   need_arg "$@"; CQ_H264="$(split_list "$2")"; shift 2 ;;
    --cq-hevc)   need_arg "$@"; CQ_HEVC="$(split_list "$2")"; shift 2 ;;
    --cq-av1)    need_arg "$@"; CQ_AV1="$(split_list "$2")"; shift 2 ;;
    --maxrate)   need_arg "$@"; MAXRATE="$2"; shift 2 ;;
    --level)     need_arg "$@"; LEVEL="$2"; shift 2 ;;
    -h|--help)   usage; exit 0 ;;
    *)           die "不明な引数です: $1" ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TABLE="$SCRIPT_DIR/cq-materials.tsv"
[ -f "$TABLE" ] || die "素材定義が見つかりません: $TABLE"

FF="${FF:-${FFMPEG:-ffmpeg}}"
FFPROBE="${FFPROBE:-ffprobe}"
for t in "$FF" "$FFPROBE" awk python3; do
  command -v "$t" >/dev/null 2>&1 || die "$t が見つかりません"
done
[ -d "$MAT" ] || die "素材ディレクトリが見つかりません: $MAT"

# GPU 名・ドライバ・ffmpeg バージョンを自動記録する
DRIVER=""
if command -v nvidia-smi >/dev/null 2>&1; then
  det_gpu="" det_drv=""
  IFS=, read -r det_gpu det_drv < <(nvidia-smi --query-gpu=name,driver_version --format=csv,noheader 2>/dev/null | head -n 1) || true
  det_gpu="${det_gpu#"${det_gpu%%[![:space:]]*}"}"; det_gpu="${det_gpu%"${det_gpu##*[![:space:]]}"}"
  det_drv="${det_drv#"${det_drv%%[![:space:]]*}"}"; det_drv="${det_drv%"${det_drv##*[![:space:]]}"}"
  [ -z "$GPU_NAME" ] && [ -n "$det_gpu" ] && GPU_NAME="$det_gpu"
  DRIVER="$det_drv"
fi
GPU_NAME="${GPU_NAME:-unknown}"
GPU_LABEL="$GPU_NAME"
if [ -n "$DRIVER" ] && [[ "$GPU_LABEL" != *"$DRIVER"* ]]; then
  GPU_LABEL="$GPU_NAME ($DRIVER)"
fi
FF_VER="$("$FF" -version 2>/dev/null | head -n 1 || echo unknown)"

NVENC_EXTRA=()
if [ -n "$MAXRATE" ] && [ "$MAXRATE" != "none" ]; then
  NVENC_EXTRA+=(-maxrate "$MAXRATE")
fi
if [ -n "$LEVEL" ]; then
  NVENC_EXTRA+=(-level "$LEVEL")
fi
NVENC_EXTRA_STR="${NVENC_EXTRA[*]:-}"

mkdir -p "$OUT/clips"
CLIPS="$OUT/clips"
CSV="$OUT/results.csv"
echo "素材,コーデック,cq,サイズMiB,XPSNR,GPU,エンコード秒,追加引数,クリップ" > "$CSV"

python3 - "$OUT/meta.json" "$GPU_NAME" "$DRIVER" "$GPU_LABEL" "$FF_VER" "$NVENC_EXTRA_STR" "$MAT" "$CODECS" <<'PYEOF'
import datetime, json, sys
out, gpu, drv, label, ff_ver, extra, mat, codecs = sys.argv[1:9]
meta = {
    "gpu": gpu,
    "driver": drv,
    "gpu_label": label,
    "ffmpeg": ff_ver,
    "nvenc_extra": extra,
    "materials_dir": mat,
    "codecs": codecs.split(),
    "measured_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
}
with open(out, "w", encoding="utf-8") as f:
    json.dump(meta, f, ensure_ascii=False, indent=2)
    f.write("\n")
PYEOF

in_list() {
  local needle="$1" list="$2" item
  for item in $list; do
    [ "$item" = "$needle" ] && return 0
  done
  return 1
}

build_vf() {
  local smooth="$1" scale="$2"
  local vf="bwdif=mode=send_frame:deint=interlaced"
  [ "$smooth" = "1" ] && vf="bwdif=deint=interlaced"
  # scale が "none" なら縮めない (720p は素材が既に 1280x720)
  if [ -n "$scale" ] && [ "$scale" != "none" ]; then
    vf="${vf},scale=${scale},setsar=1"
  fi
  printf '%s,format=nv12' "$vf"
}

encode_and_measure() {
  local out="$1" src="$2" vf="$3"
  shift 3
  local tmp="${out}.tmp.$$.mkv"
  local errlog="${out}.err.$$.log"
  TMP_PATHS=("$tmp" "$errlog")

  local t0 t1 secs mb xpsnr
  t0="$(date +%s.%N)"
  if ! "$FF" -hide_banner -nostdin -nostats -i "$src" -map 0:v:0 -an -vf "$vf" "$@" -y "$tmp" 2>"$errlog"; then
    echo "    ffmpeg エンコード失敗 (末尾 5 行):" >&2
    tail -n 5 "$errlog" >&2 || true
    rm -f "$tmp" "$errlog"
    TMP_PATHS=()
    return 1
  fi
  t1="$(date +%s.%N)"
  mv "$tmp" "$out"
  rm -f "$errlog"
  TMP_PATHS=()

  secs="$(awk -v a="$t0" -v b="$t1" 'BEGIN { printf "%.3f", b - a }')"
  mb="$(stat -c %s "$out" | awk '{ printf "%.4f", $1 / 1048576 }')"
  xpsnr="$("$FF" -hide_banner -nostdin -nostats -i "$src" -i "$out" \
    -filter_complex "[0:v:0]$vf[r];[1:v:0]format=yuv420p[d];[r][d]xpsnr" \
    -f null - 2>&1 | awk '/XPSNR[[:space:]]+y:/ && !found { for (i = 1; i <= NF; i++) if ($i == "y:") { val = $(i+1); found = 1; break } } END { print val }')"
  if [ -z "$xpsnr" ]; then
    echo "    XPSNR の取得に失敗しました: $out" >&2
    return 1
  fi
  printf '%s|%s|%s\n' "$mb" "$xpsnr" "$secs"
}

echo "=== $GPU_LABEL で測定開始 ==="
[ -n "$NVENC_EXTRA_STR" ] && echo "NVENC 追加引数: $NVENC_EXTRA_STR"

failures=0
while IFS=$'\t' read -r name _bucket smooth scale h26x av1; do
  [ "$name" = "name" ] && continue
  [ -z "$name" ] && continue
  if [ -n "$ONLY_MATERIALS" ] && ! in_list "$name" "$ONLY_MATERIALS"; then
    continue
  fi
  src="$MAT/$name.ts"
  if [ ! -f "$src" ]; then
    echo "skip (素材が見つかりません): $src" >&2
    continue
  fi

  vf="$(build_vf "$smooth" "$scale")"
  clipdir="$CLIPS/$name"
  mkdir -p "$clipdir"

  echo "--- $name: x264 crf23 基準 ---"
  baseclip="$clipdir/$name-x264-crf23.mkv"
  if ! base="$(encode_and_measure "$baseclip" "$src" "$vf" -c:v libx264 -preset medium -crf 23)"; then
    failures=$((failures + 1))
    continue
  fi
  IFS='|' read -r base_mb base_x base_s <<<"$base"
  echo "  x264: ${base_mb} MiB / XPSNR ${base_x} (${base_s}s)"
  echo "$name,x264,23,$base_mb,$base_x,\"$GPU_LABEL\",$base_s,,$baseclip" >> "$CSV"

  for codec in $CODECS; do
    case "$codec" in
      h264) cands="${CQ_H264:-$h26x}" ;;
      hevc) cands="${CQ_HEVC:-$h26x}" ;;
      av1)  cands="${CQ_AV1:-$av1}" ;;
      *)    die "不明なコーデックです: $codec" ;;
    esac
    for cq in $cands; do
      echo "  $codec cq$cq ..."
      clip="$clipdir/$name-$codec-cq$cq.mkv"
      if ! res="$(encode_and_measure "$clip" "$src" "$vf" \
        -c:v "${codec}_nvenc" -preset p4 -rc vbr -cq "$cq" -b:v 0 -g 250 "${NVENC_EXTRA[@]}")"; then
        failures=$((failures + 1))
        continue
      fi
      IFS='|' read -r mb x s <<<"$res"
      stats="$(awk -v x="$x" -v bx="$base_x" -v m="$mb" -v bm="$base_mb" \
        'BEGIN { printf "%+.4f|%.4f", x - bx, m / bm }')"
      IFS='|' read -r diff ratio <<<"$stats"
      echo "    ${mb} MiB / XPSNR $x / 差 $diff / 比 $ratio (${s}s)"
      echo "$name,$codec,$cq,$mb,$x,\"$GPU_LABEL\",$s,\"$NVENC_EXTRA_STR\",$clip" >> "$CSV"
    done
  done
done < "$TABLE"

echo "=== 完了: $CSV (失敗: $failures 件) ==="
[ "$failures" -eq 0 ] || exit 1
echo "=== 次: bash scripts/eval-cq.sh --results $OUT --materials $MAT で VMAF を測る ==="
