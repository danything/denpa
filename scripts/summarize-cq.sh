#!/usr/bin/env bash
# eval-cq.sh が出した vmaf.csv から、バケット × コーデックごとに
# 全素材で VMAF 基準を満たす最大 cq を集計し summary.md へ書く。
#
# 使い方:
#   bash scripts/summarize-cq.sh --results materials/results [--exclude uvg-readysetgo60-1080i]

set -euo pipefail

RESULTS="materials/results"
EXCLUDE=""
VMAF_MEAN_MIN="-1.0"
VMAF_P1_MIN="-2.0"
NEG_MEAN_MIN="-1.0"
NEG_P1_MIN="-2.0"

die() { echo "error: $*" >&2; exit 1; }
need_arg() { [ $# -ge 2 ] || die "$1 には値が必要です"; }

usage() {
  cat <<'EOF'
使い方: bash scripts/summarize-cq.sh [オプション]

  --results <dir>       measure-cq.sh / eval-cq.sh の出力先 (既定: materials/results)
  --exclude <name,...>  除外する素材 (ストレス枠など)
  --vmaf-mean <n>       VMAF 平均の下限 (既定: -1.0)
  --vmaf-p1 <n>         VMAF 下位 1% の下限 (既定: -2.0)
  --neg-mean <n>        VMAF NEG 平均の下限 (既定: -1.0)
  --neg-p1 <n>          VMAF NEG 下位 1% の下限 (既定: -2.0)
  -h, --help            この説明
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --results)   need_arg "$@"; RESULTS="$2"; shift 2 ;;
    --exclude)   need_arg "$@"; EXCLUDE="$2"; shift 2 ;;
    --vmaf-mean) need_arg "$@"; VMAF_MEAN_MIN="$2"; shift 2 ;;
    --vmaf-p1)   need_arg "$@"; VMAF_P1_MIN="$2"; shift 2 ;;
    --neg-mean)  need_arg "$@"; NEG_MEAN_MIN="$2"; shift 2 ;;
    --neg-p1)    need_arg "$@"; NEG_P1_MIN="$2"; shift 2 ;;
    -h|--help)   usage; exit 0 ;;
    *)           die "不明な引数です: $1" ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TABLE="$SCRIPT_DIR/cq-materials.tsv"
[ -f "$TABLE" ] || die "素材定義が見つかりません: $TABLE"
[ -f "$RESULTS/vmaf.csv" ] || die "vmaf.csv が見つかりません: $RESULTS/vmaf.csv (先に eval-cq.sh を実行)"
command -v python3 >/dev/null 2>&1 || die "python3 が見つかりません"

python3 - "$TABLE" "$RESULTS" "$EXCLUDE" "$VMAF_MEAN_MIN" "$VMAF_P1_MIN" "$NEG_MEAN_MIN" "$NEG_P1_MIN" <<'PYEOF'
import collections
import csv
import json
import os
import re
import sys

table_path, results_dir, exclude, vm_min, vp_min, nm_min, np_min = sys.argv[1:8]
vm_min, vp_min, nm_min, np_min = map(float, (vm_min, vp_min, nm_min, np_min))
excluded = {x.strip() for x in re.split(r"[,\s]+", exclude) if x.strip()}

bucket_of = {}
with open(table_path, encoding="utf-8") as f:
    for row in csv.DictReader(f, delimiter="\t"):
        bucket_of[row["name"]] = row["bucket"]


def parse_num(v):
    if v is None:
        return None
    s = str(v).replace("+", "").replace("dB", "").replace("倍", "").replace("x", "").strip()
    try:
        return float(s)
    except ValueError:
        return None


csv_path = os.path.join(results_dir, "vmaf.csv")
out_path = os.path.join(results_dir, "summary.md")
meta_path = os.path.join(results_dir, "meta.json")
meta = {}
if os.path.isfile(meta_path):
    try:
        meta = json.load(open(meta_path, encoding="utf-8"))
    except Exception:
        meta = {}

groups = collections.defaultdict(lambda: collections.defaultdict(dict))
bucket_mats = collections.defaultdict(set)

with open(csv_path, encoding="utf-8") as f:
    for r in csv.DictReader(f):
        codec = r.get("コーデック")
        mat = r.get("素材")
        if not mat or not codec or codec == "x264" or mat in excluded:
            continue
        dv = parse_num(r.get("VMAF平均差"))
        dp = parse_num(r.get("VMAF下位1%差"))
        dn = parse_num(r.get("NEG平均差"))
        dnp = parse_num(r.get("NEG下位1%差"))
        if None in (dv, dp, dn, dnp):
            continue
        try:
            cq = int(r["cq"])
        except (KeyError, ValueError, TypeError):
            continue
        ratio = parse_num(r.get("サイズ比"))
        ok = dv >= vm_min and dp >= vp_min and dn >= nm_min and dnp >= np_min
        margin = min(dv - vm_min, dp - vp_min, dn - nm_min, dnp - np_min)
        b = bucket_of.get(mat, "?")
        bucket_mats[b].add(mat)
        groups[(b, codec)][cq][mat] = (ok, dv, dp, dn, dnp, ratio, margin)

lines = ["# NVENC `-cq` のまとめ", ""]
if meta:
    if meta.get("gpu_label"):
        lines.append(f"- GPU: {meta['gpu_label']}")
    if meta.get("ffmpeg"):
        lines.append(f"- ffmpeg: {meta['ffmpeg']}")
    if meta.get("nvenc_extra"):
        lines.append(f"- NVENC 追加引数: `{meta['nvenc_extra']}`")
lines.append(f"- 合格基準: VMAF 平均 >= {vm_min}, 下位 1% >= {vp_min}, NEG 平均 >= {nm_min}, NEG 下位 1% >= {np_min}")
if excluded:
    lines.append(f"- 除外した素材: {', '.join(sorted(excluded))}")
lines += [
    "",
    "## 全素材で合格する最大 cq",
    "",
    "| バケット | コーデック | cq | 対象素材数 | 根拠 (最も厳しい素材) |",
    "|---|---|---:|---:|---|",
]

for key in sorted(groups):
    b, c = key
    req_mats = bucket_mats[b]
    found = None
    for cq in sorted(groups[key], reverse=True):
        by_mat = groups[key][cq]
        # バケット内の全素材が計測済みかつ合格している cq のみを採用する。
        if req_mats.issubset(by_mat.keys()) and all(by_mat[m][0] for m in req_mats):
            found = (cq, by_mat)
            break
    if found:
        cq, by_mat = found
        w_mat = min(req_mats, key=lambda m: by_mat[m][6])
        _, dv, dp, _, _, ratio, _ = by_mat[w_mat]
        r_str = f"{ratio:.2f}x" if ratio is not None else "-"
        lines.append(f"| {b} | {c} | **{cq}** | {len(req_mats)} | {w_mat}: VMAF {dv:+.2f} / p1 {dp:+.2f} / {r_str} |")
    else:
        lines.append(f"| {b} | {c} | 該当なし | {len(req_mats)} | - |")

lines += ["", "## 全 cq の判定", ""]
for key in sorted(groups):
    b, c = key
    req_mats = bucket_mats[b]
    lines += [
        f"### {b} {c}",
        "",
        "| cq | 合格 | 不合格 | 未計測 | サイズ比の範囲 |",
        "|---:|---:|---:|---:|---|",
    ]
    for cq in sorted(groups[key], reverse=True):
        by_mat = groups[key][cq]
        npass = sum(1 for m in req_mats if m in by_mat and by_mat[m][0])
        nfail = sum(1 for m in req_mats if m in by_mat and not by_mat[m][0])
        nmiss = len(req_mats) - npass - nfail
        ratios = [by_mat[m][5] for m in req_mats if m in by_mat and by_mat[m][5] is not None]
        r_range = f"{min(ratios):.2f}x - {max(ratios):.2f}x" if ratios else "-"
        lines.append(f"| {cq} | {npass} | {nfail} | {nmiss} | {r_range} |")
    lines.append("")

tmp_out = f"{out_path}.tmp.{os.getpid()}"
with open(tmp_out, "w", encoding="utf-8") as f:
    f.write("\n".join(lines) + "\n")
os.replace(tmp_out, out_path)
print(f"出力済み: {out_path}")
PYEOF
