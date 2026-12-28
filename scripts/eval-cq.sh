#!/usr/bin/env bash
# scripts/measure-cq.sh が残したクリップに VMAF を測り、結果を vmaf.csv へ書く。
# 素材ごとのフィルタは scripts/cq-materials.tsv から読み、eval-vmaf.py の --json 出力を直接読む。
#
# 使い方:
#   bash scripts/eval-cq.sh --results materials/results [オプション]

set -euo pipefail

RESULTS="materials/results"
MAT=""
ONLY_MATERIALS=""
CODECS=""
CACHE=""
THREADS=""

die() { echo "error: $*" >&2; exit 1; }
need_arg() { [ $# -ge 2 ] || die "$1 には値が必要です"; }
split_list() { printf '%s' "${1//,/ }"; }

usage() {
  cat <<'EOF'
使い方: bash scripts/eval-cq.sh [オプション]

  --results <dir>    measure-cq.sh の出力先 (既定: materials/results)
  --materials <dir>  素材のディレクトリ (省略時は <results>/meta.json または materials)
  --only <name,...>  素材を絞る
  --codecs <c,...>   コーデックを絞る (h264,hevc,av1)
  --cache <dir>      VMAF の計測キャッシュ (既定: <results>/vmaf-cache)
  --threads <n>      libvmaf のスレッド数
  -h, --help         この説明
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --results)   need_arg "$@"; RESULTS="$2"; shift 2 ;;
    --materials) need_arg "$@"; MAT="$2"; shift 2 ;;
    --only)      need_arg "$@"; ONLY_MATERIALS="$(split_list "$2")"; shift 2 ;;
    --codecs)    need_arg "$@"; CODECS="$(split_list "$2")"; shift 2 ;;
    --cache)     need_arg "$@"; CACHE="$2"; shift 2 ;;
    --threads)   need_arg "$@"; THREADS="$2"; shift 2 ;;
    -h|--help)   usage; exit 0 ;;
    *)           die "不明な引数です: $1" ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TABLE="$SCRIPT_DIR/cq-materials.tsv"
EVAL="${EVAL_VMAF:-$SCRIPT_DIR/eval-vmaf.py}"
FF="${FF:-${FFMPEG:-ffmpeg}}"
FFPROBE="${FFPROBE:-ffprobe}"

[ -f "$TABLE" ] || die "素材定義が見つかりません: $TABLE"
[ -f "$EVAL" ] || die "eval-vmaf.py が見つかりません: $EVAL"
[ -d "$RESULTS/clips" ] || die "クリップが見つかりません: $RESULTS/clips (先に measure-cq.sh を実行)"
command -v python3 >/dev/null 2>&1 || die "python3 が見つかりません"

if [ -z "${EVAL_VMAF:-}" ]; then
  if ! "$FF" -hide_banner -v error -h filter=libvmaf 2>&1 | grep -q "Filter libvmaf"; then
    die "ffmpeg に libvmaf がありません。ffmpeg-full など libvmaf 入りのバイナリを FF=... で指定してください"
  fi
fi

CACHE="${CACHE:-$RESULTS/vmaf-cache}"
mkdir -p "$CACHE"

python3 - "$TABLE" "$EVAL" "$RESULTS" "$MAT" "$ONLY_MATERIALS" "$CODECS" "$CACHE" "$THREADS" "$FF" "$FFPROBE" <<'PYEOF'
import csv
import json
import os
import re
import subprocess
import sys

table_path, eval_py, results_dir, mat_arg, only_raw, codecs_raw, cache_dir, threads, ff, ffprobe = sys.argv[1:11]
only_set = set(only_raw.split()) if only_raw.strip() else None
codec_set = set(codecs_raw.split()) if codecs_raw.strip() else None

if not mat_arg:
    meta_path = os.path.join(results_dir, "meta.json")
    if os.path.isfile(meta_path):
        try:
            mat_arg = json.load(open(meta_path, encoding="utf-8")).get("materials_dir") or ""
        except Exception:
            mat_arg = ""

filters = {}
with open(table_path, encoding="utf-8") as f:
    for row in csv.DictReader(f, delimiter="\t"):
        vf = "bwdif=deint=interlaced" if row["smooth"] == "1" else "bwdif=mode=send_frame:deint=interlaced"
        if row["scale"] and row["scale"] != "none":
            vf += f",scale={row['scale']},setsar=1"
        filters[row["name"]] = vf

clip_re = re.compile(r"-(h264|hevc|av1)-cq(\d+)\.mkv$")
csv_path = os.path.join(results_dir, "vmaf.csv")
tmp_csv = f"{csv_path}.tmp.{os.getpid()}"
clips_root = os.path.join(results_dir, "clips")

rows_out = []
errors = 0
print("=== VMAF を測る ===")

for name in sorted(os.listdir(clips_root)):
    mdir = os.path.join(clips_root, name)
    if not os.path.isdir(mdir):
        continue
    if only_set is not None and name not in only_set:
        continue
    base = os.path.join(mdir, f"{name}-x264-crf23.mkv")
    if not os.path.isfile(base):
        print(f"skip (基準が見つかりません): {name}", file=sys.stderr)
        continue
    vf = filters.get(name)
    if not vf:
        print(f"skip (cq-materials.tsv に未定義): {name}", file=sys.stderr)
        continue

    ref = None
    for cand in [
        os.path.join(mat_arg, f"{name}.ts") if mat_arg else "",
        os.path.join(os.path.dirname(os.path.abspath(results_dir)), f"{name}.ts"),
        os.path.join("materials", f"{name}.ts"),
    ]:
        if cand and os.path.isfile(cand):
            ref = cand
            break
    if not ref:
        print(f"skip (素材が見つかりません): {name}.ts", file=sys.stderr)
        continue

    for fname in sorted(os.listdir(mdir)):
        m = clip_re.search(fname)
        if not m:
            continue
        codec, cq = m.group(1), m.group(2)
        if codec_set is not None and codec not in codec_set:
            continue
        clip = os.path.join(mdir, fname)
        print(f"--- {name} {codec} cq{cq} ---", flush=True)

        cmd = [
            sys.executable, eval_py, "compare",
            "--ref", ref, "--base", base, "--target", clip,
            "--cache-dir", cache_dir, "--ref-vf", vf,
            "--ffmpeg", ff, "--ffprobe", ffprobe, "--json",
        ]
        if threads:
            cmd.extend(["--threads", threads])

        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode not in (0, 1):
            print(f"  ERROR (exit={proc.returncode}): {proc.stderr.strip()}", file=sys.stderr)
            errors += 1
            continue
        try:
            rep = json.loads(proc.stdout)
            checks = {c["id"]: c for c in rep["checks"]}
            verdict = rep["verdict"]
            dv = f"{checks['vmaf_mean']['diff']:+.4f}"
            dp = f"{checks['vmaf_p1']['diff']:+.4f}"
            dn = f"{checks['vmaf_neg_mean']['diff']:+.4f}"
            dnp = f"{checks['vmaf_neg_p1']['diff']:+.4f}"
            ds = f"{checks['ssim_mean']['diff']:+.6f}"
            dc = f"{checks['cambi_mean']['diff']:+.4f}"
            ratio_val = checks["size_ratio"].get("ratio")
            ratio = f"{ratio_val:.4f}" if ratio_val is not None else ""
        except Exception as exc:
            print(f"  ERROR (JSON 解析失敗): {exc}", file=sys.stderr)
            errors += 1
            continue

        rows_out.append([name, codec, cq, verdict, dv, dp, dn, dnp, ds, dc, ratio])
        print(f"  判定: {verdict}  VMAF差 {dv} / p1 {dp} / サイズ比 {ratio}x", flush=True)

with open(tmp_csv, "w", encoding="utf-8", newline="") as f:
    w = csv.writer(f, lineterminator="\n")
    w.writerow(["素材", "コーデック", "cq", "判定", "VMAF平均差", "VMAF下位1%差", "NEG平均差", "NEG下位1%差", "SSIM差", "CAMBI差", "サイズ比"])
    w.writerows(rows_out)
os.replace(tmp_csv, csv_path)

print(f"=== 完了: {csv_path} ({len(rows_out)} 件、エラー: {errors} 件) ===")
if errors > 0:
    sys.exit(1)
print(f"=== 次: bash scripts/summarize-cq.sh --results {results_dir} でまとめる ===")
PYEOF
