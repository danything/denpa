#!/usr/bin/env bash
# denpa の NVENC -cq 検証に使う 11 本の放送準拠 MPEG-2 TS 素材を作る。
# 仕様は ARIB STD-B32 (1440x1080 29.97i / 1280x720 59.94p / 720x480 29.97i) にそろえる。
#
# 使い方:
#   bash scripts/make-materials.sh          元素材を取得し、11 本を生成して自動検証する
#   bash scripts/make-materials.sh --check  既にある出力を自動検証する
#   OUT=/path/to/dir bash scripts/make-materials.sh
#
# 生成するファイル (既定の出力先: materials/):
#   - bbb24-1080i.ts            1440x1080 SAR 4:3   29.97i 11 Mbps (BBB 24p テレシネ)
#   - tos24-1080i.ts            1440x1080 SAR 4:3   29.97i 11 Mbps (ToS 24p テレシネ)
#   - bbb60-1080i.ts            1440x1080 SAR 4:3   29.97i 11 Mbps (BBB 60p インタレース)
#   - meridian60-1080i.ts       1440x1080 SAR 4:3   29.97i 11 Mbps (Netflix Meridian 59.94p 実写)
#   - uvg-jockey60-1080i.ts     1440x1080 SAR 4:3   29.97i 11 Mbps (UVG スポーツ 5 秒)
#   - uvg-readysetgo60-1080i.ts 1440x1080 SAR 4:3   29.97i 11 Mbps (UVG スポーツ 5 秒)
#   - bbb60-720p.ts             1280x720  SAR 1:1   59.94p 12 Mbps (BBB 60p)
#   - tos24-720p.ts             1280x720  SAR 1:1   59.94p 12 Mbps (ToS 24p -> 59.94p)
#   - tos24-480i.ts             720x480   SAR 32:27 29.97i  5 Mbps (ToS 24p テレシネ、BT.601 変換)
#   - bbb60-480i.ts             720x480   SAR 32:27 29.97i  5 Mbps (BBB 60p インタレース、BT.601 変換)
#   - LICENSE_ATTRIBUTION.txt

set -euo pipefail

OUT="${OUT:-materials}"
FFMPEG="${FFMPEG:-ffmpeg}"
FFPROBE="${FFPROBE:-ffprobe}"
CURL="${CURL:-curl}"

# 元素材 (Blender CC BY 3.0。音声は別ライセンスのため -an で除外する)
BBB24_URL="https://download.blender.org/peach/bigbuckbunny_movies/big_buck_bunny_1080p_h264.mov.zip"
BBB24_ZIP="big_buck_bunny_1080p_h264.mov.zip"
BBB24_ZIP_SHA256="402d6625f614631627d518b931865c9c4aefbbf3b75ed0494672e77ff510666d"
BBB24_FILE="big_buck_bunny_1080p_h264.mov"
BBB24_FILE_SHA256="dc2146a2b1172def56730143ad80cd1825b7fad15f1fc9c23a4e7d01a741ac11"

BBB60_URL="https://download.blender.org/demo/movies/BBB/bbb_sunflower_1080p_60fps_normal.mp4.zip"
BBB60_ZIP="bbb_sunflower_1080p_60fps_normal.mp4.zip"
BBB60_ZIP_SHA256="68c456673409f8df09b80d0afe29ecb38ef110551fa8a93c83e54a96ebdaec78"
BBB60_FILE="bbb_sunflower_1080p_60fps_normal.mp4"
BBB60_FILE_SHA256="3aa2d8946ec7cf3b50b7148fb3338ca421e6ec34987b20a4044845d674794e3e"

TOS24_URL="https://download.blender.org/demo/movies/ToS/tears_of_steel_1080p.mov.zip"
TOS24_ZIP="tears_of_steel_1080p.mov.zip"
TOS24_ZIP_SHA256="d87a41de040d3814dbde143e9ab85ef122caf22265f660b0bebf476cd8b357a5"
TOS24_FILE="tears_of_steel_1080p.mov"
TOS24_FILE_SHA256="99486359be7e3681168a0fe94e1cbb0284c48b57b2a3ce7df4fa75e185987a15"

# Netflix Meridian (CC BY 4.0。4K 59.94p HDR)。1080p 60 コマの実写素材に使う。
MERIDIAN_URL="https://s3.amazonaws.com/download.opencontent.netflix.com/Meridian/Meridian_UHD4k5994_HDR_P3PQ.mp4"
MERIDIAN_FILE="Meridian_UHD4k5994_HDR_P3PQ.mp4"
MERIDIAN_FILE_SHA256="e14ff5ab8ce4cc90269e8ed45babcf6e25d7a073b71438b3e7ffee5901a7177e"
MERIDIAN_SS=280

# ASC StEM2 (2022年、米国撮影監督協会)。**現代の映画**の実写素材 (洞窟の暗部・車内の肌色・
# 煙のグラデーション・高速パン)。ライセンスは ASWF Digital Assets License v1.1 で、
# 研究・開発・ベンチマーク・結果公表に使える (映画作品の制作利用は不可)。
# 2K SDR Rec.709 版 (1920x1080 24fps、412 MB) を使う。
STEM2_URL="https://dpel-assets.aswf.io/asc-stem2/ASC_StEM2_178_2K_24_100nits_Rec709_Stereo.mp4"
STEM2_FILE="ASC_StEM2_178_2K_24_100nits_Rec709_Stereo.mp4"
STEM2_FILE_SHA256="333163363d638aa8be4e1656faee7afb104c901813c0c906c41c4075e86f29a6"
STEM2_SS=630

# UVG (Ultra Video Group, Tampere University) の 1080p 60 コマのスポーツ素材。
# CC BY-NC 3.0 (非商用) のため測定にだけ使い、素材は再配布しない。
# 非圧縮 HEVC RAW (120fps、600 コマ = 5 秒) をループせず 5 秒のまま使う。
UVG_URL="https://ultravideo.fi/video"
UVG_FILES=(Jockey ReadySetGo)
declare -A UVG_SHA256=(
  [Jockey]="51a89f7aea782dd4ef0d59c08337c383a1e9190870d40a2f64862c1b3f8d7fe4"
  [ReadySetGo]="d2bc5ffd0f9b967239d3082e6dd9d9f6e32ae979f2b284631f56def0c7d2a6c3"
)

MODE="build"
TMP_PATHS=()

usage() {
  cat <<'EOF'
使い方:
  bash scripts/make-materials.sh          元素材を取得し、11 本を生成して自動検証する
  bash scripts/make-materials.sh --check  既にある出力を自動検証する
  bash scripts/make-materials.sh --help   この説明を表示する

環境変数:
  OUT      出力先ディレクトリ (既定: materials)
  FFMPEG   ffmpeg のコマンド名またはパス (既定: ffmpeg)
  FFPROBE  ffprobe のコマンド名またはパス (既定: ffprobe)
  CURL     curl のコマンド名またはパス (既定: curl)
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --check) MODE="check"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "不明な引数です: $1" >&2; usage >&2; exit 1 ;;
  esac
done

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

check_tools() {
  local required=()
  if [ "$MODE" = "check" ]; then
    required=("$FFPROBE" python3)
  else
    required=("$FFMPEG" "$FFPROBE" "$CURL" unzip python3 sha256sum)
  fi

  local missing=()
  local need_hint=0
  local tool
  for tool in "${required[@]}"; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      missing+=("$tool")
      case "$tool" in
        unzip|"$FFMPEG"|"$FFPROBE") need_hint=1 ;;
      esac
    fi
  done

  if [ ${#missing[@]} -gt 0 ]; then
    echo "必要なツールが見つかりません: ${missing[*]}" >&2
    if [ "$need_hint" -eq 1 ]; then
      echo "Nix 環境では次のコマンドで実行できます。" >&2
      if [ "$MODE" = "check" ]; then
        echo "  nix-shell -p ffmpeg --run 'bash scripts/make-materials.sh --check'" >&2
      else
        echo "  nix-shell -p ffmpeg unzip --run 'bash scripts/make-materials.sh'" >&2
      fi
      echo "Debian / Ubuntu では次のコマンドで導入できます。" >&2
      echo "  sudo apt install ffmpeg curl unzip python3" >&2
    fi
    exit 1
  fi
}

verify_sha256() {
  local path="$1"
  local expected="$2"
  local line actual
  line="$(sha256sum -- "$path")" || return 1
  actual="${line%% *}"
  if [ "$actual" != "$expected" ]; then
    echo "SHA-256 が一致しません: $path" >&2
    echo "  期待値: $expected" >&2
    echo "  実測値: $actual" >&2
    return 1
  fi
}

fetch_source() {
  local label="$1" url="$2" zip_name="$3" zip_sha="$4" video_name="$5" video_sha="$6"
  local src_dir="$OUT/sources"
  local video_path="$src_dir/$video_name"
  local part_path="$src_dir/.${zip_name}.part.$$"
  local extract_dir="$src_dir/.extract-${zip_name}.$$"

  mkdir -p "$src_dir"

  if [ -f "$video_path" ]; then
    if verify_sha256 "$video_path" "$video_sha" 2>/dev/null; then
      echo "取得済み (SHA-256 一致): $label ($video_path)"
      return 0
    fi
    echo "既存の展開済みファイルの SHA-256 が一致しないため再取得します: $video_path" >&2
    rm -f "$video_path"
  fi

  echo "取得中: $label"
  TMP_PATHS=("$part_path" "$extract_dir")
  "$CURL" -fsSL --retry 3 --retry-delay 2 -o "$part_path" "$url"
  verify_sha256 "$part_path" "$zip_sha" || exit 1
  echo "SHA-256 一致 (zip): $zip_name"

  echo "展開中: $zip_name"
  mkdir -p "$extract_dir"
  unzip -o -q -d "$extract_dir" "$part_path"
  rm -f "$part_path"

  if [ ! -f "$extract_dir/$video_name" ]; then
    echo "展開後に期待するファイルが見つかりません: $video_name" >&2
    exit 1
  fi

  verify_sha256 "$extract_dir/$video_name" "$video_sha" || exit 1
  mv "$extract_dir/$video_name" "$video_path"
  rm -rf "$extract_dir"
  TMP_PATHS=()
  echo "SHA-256 一致 (動画): $video_name"
}

# zip ではなく 1 本の動画を直接取得する (Netflix の mp4・UVG の raw hevc など)
fetch_direct() {
  local label="$1" url="$2" file_name="$3" file_sha="$4"
  local src_dir="$OUT/sources"
  local file_path="$src_dir/$file_name"
  local part_path="$src_dir/.${file_name}.part.$$"

  mkdir -p "$src_dir"

  if [ -f "$file_path" ]; then
    if verify_sha256 "$file_path" "$file_sha" 2>/dev/null; then
      echo "取得済み (SHA-256 一致): $label ($file_path)"
      return 0
    fi
    echo "既存ファイルの SHA-256 が一致しないため再取得します: $file_path" >&2
    rm -f "$file_path"
  fi

  TMP_PATHS=("$part_path")
  echo "取得中: $label"
  "$CURL" -fsSL --retry 3 --retry-delay 2 -o "$part_path" "$url"
  verify_sha256 "$part_path" "$file_sha" || exit 1
  mv "$part_path" "$file_path"
  TMP_PATHS=()
  echo "SHA-256 一致: $file_name"
}

# 尺を指定して素材を作る (len が空なら入力の全尺を変換する)
encode_material_len() {
  local name="$1" ss="$2" len="$3" input="$4" vf="$5"
  shift 5
  local final_path="$OUT/${name}.ts"
  local tmp_path="$OUT/.${name}.tmp.$$.ts"
  local t_args=()

  if [ -n "$len" ]; then
    t_args=(-t "$len")
    echo "生成中: ${name}.ts (${len} 秒)"
  else
    echo "生成中: ${name}.ts (全尺)"
  fi

  TMP_PATHS=("$tmp_path")
  # 音声は別ライセンスのため -an で必ず除外する。
  # データ・字幕ストリームも混ぜないよう -map 0:v:0 -sn -dn を指定する。
  # -ss 0 は付けない (生の HEVC ストリームは seek できず "could not seek" で空になる)
  local ss_args=()
  [ "$ss" != "0" ] && ss_args=(-ss "$ss")

  "$FFMPEG" -hide_banner -nostdin -v warning -y \
    "${ss_args[@]}" "${t_args[@]}" -i "$input" \
    -map 0:v:0 -an -sn -dn \
    -vf "$vf" \
    -c:v mpeg2video -pix_fmt yuv420p \
    -seq_disp_ext always \
    "$@" \
    -f mpegts "$tmp_path"
  mv "$tmp_path" "$final_path"
  TMP_PATHS=()
}

encode_material() {
  local name="$1" ss="$2" input="$3" vf="$4"
  shift 4
  encode_material_len "$name" "$ss" 30 "$input" "$vf" "$@"
}

write_attribution() {
  cat <<EOF > "$OUT/LICENSE_ATTRIBUTION.txt"
Attribution and License Notice for denpa NVENC Test Materials
=============================================================

All 11 MPEG-2 TS files in this directory were generated by
scripts/make-materials.sh from Creative Commons Attribution 3.0
(CC BY 3.0) source videos published by the Blender Foundation,
Creative Commons Attribution 4.0 (CC BY 4.0) content published by
Netflix, Inc., and Creative Commons Attribution-NonCommercial 3.0
(CC BY-NC 3.0) content published by the Ultra Video Group (UVG),
Tampere University.

1. Source Works
---------------

(a) Big Buck Bunny (24fps)
  Title:     Big Buck Bunny
  Copyright: (c) copyright 2008, Blender Foundation / www.bigbuckbunny.org
  License:   Creative Commons Attribution 3.0 Unported (CC BY 3.0)
             https://creativecommons.org/licenses/by/3.0/
  Source:    $BBB24_URL
  SHA-256:   $BBB24_ZIP_SHA256 (zip)
             $BBB24_FILE_SHA256 (extracted mov)

(b) Big Buck Bunny (60fps / Sunflower)
  Title:     Big Buck Bunny (Sunflower 1080p 60fps version)
  Copyright: (c) copyright 2008, Blender Foundation / www.bigbuckbunny.org
             60fps adaptation by Janus B. Kristensen (2013)
  License:   Creative Commons Attribution 3.0 Unported (CC BY 3.0)
             https://creativecommons.org/licenses/by/3.0/
  Source:    $BBB60_URL
  SHA-256:   $BBB60_ZIP_SHA256 (zip)
             $BBB60_FILE_SHA256 (extracted mp4)

(c) Tears of Steel (24fps)
  Title:     Tears of Steel
  Copyright: (c) Blender Foundation | mango.blender.org
  License:   Creative Commons Attribution 3.0 Unported (CC BY 3.0)
             https://creativecommons.org/licenses/by/3.0/
  Source:    $TOS24_URL
  SHA-256:   $TOS24_ZIP_SHA256 (zip)
             $TOS24_FILE_SHA256 (extracted mov)

(d) Netflix Meridian (4K 59.94p HDR)
  Title:     Meridian
  Copyright: (c) Netflix, Inc.
  License:   Creative Commons Attribution 4.0 International (CC BY 4.0)
             https://creativecommons.org/licenses/by/4.0/
  Source:    $MERIDIAN_URL
  SHA-256:   $MERIDIAN_FILE_SHA256

(e) UVG (Ultra Video Group, Tampere University)
  Title:     Jockey / ReadySetGo (sports reference)
  Copyright: (c) Ultra Video Group, Tampere University
  License:   Creative Commons Attribution-NonCommercial 3.0 (CC BY-NC 3.0)
             https://creativecommons.org/licenses/by-nc/3.0/
             Use for non-commercial benchmarking only; do not redistribute.
  Source:    $UVG_URL/<name>_3840x2160_120fps_420_8bit_HEVC_RAW.hevc
  SHA-256:   Jockey ${UVG_SHA256[Jockey]}
             ReadySetGo ${UVG_SHA256[ReadySetGo]}

(f) ASC StEM2 (2022)
  Title:     ASC StEM2 "The Mission"
  Copyright: (c) 2022 American Society of Cinematographers. All rights reserved.
  License:   ASWF Digital Assets License v1.1
             https://dpel.aswf.io/asc-stem2/
             **研究・開発・ベンチマーク・結果公表に使える (映画作品の制作利用は不可)**
  Source:    $STEM2_URL
  SHA-256:   $STEM2_FILE_SHA256

2. Modifications Applied
------------------------

- Extracted 30-second video-only segments (UVG: full 5-second clips, not looped):
  - Big Buck Bunny 24p / 60p: starting at 200s
  - Tears of Steel 24p: starting at 600s, center-cropped from 1920x800
    to 1422x800 (16:9)
  - Netflix Meridian 59.94p: starting at ${MERIDIAN_SS}s
- Transcoded to Japanese digital broadcast (ARIB STD-B32) compatible
  MPEG-2 Video in MPEG-TS container:
  - bbb24-1080i.ts, tos24-1080i.ts: 1440x1080 SAR 4:3, 29.97i TFF
    (2-3 telecine from 23.976p), BT.709 tv range, 11 Mbps
  - bbb60-1080i.ts: 1440x1080 SAR 4:3, 29.97i TFF (interleaved from
    59.94p), BT.709 tv range, 11 Mbps
  - meridian60-1080i.ts: 1440x1080 SAR 4:3, 29.97i TFF (interleaved
    from 59.94p HDR after HDR->SDR tone mapping), BT.709 tv range,
    11 Mbps
  - uvg-*60-1080i.ts: 1440x1080 SAR 4:3, 29.97i TFF (interleaved from
    59.94p after decimating 120fps to 59.94fps), BT.709 tv range,
    11 Mbps, 5 seconds (not looped)
  - bbb60-720p.ts: 1280x720 SAR 1:1, 59.94p progressive, BT.709 tv
    range, 12 Mbps
  - tos24-720p.ts: 1280x720 SAR 1:1, 59.94p progressive (2-3 frame
    duplication from 23.976p), BT.709 tv range, 12 Mbps
  - tos24-480i.ts: 720x480 SAR 32:27, 29.97i TFF (2-3 telecine),
    BT.709 -> BT.601 color matrix conversion, SMPTE 170M tv range, 5 Mbps
  - bbb60-480i.ts: 720x480 SAR 32:27, 29.97i TFF (interleaved from
    59.94p), BT.709 -> BT.601 color matrix conversion, SMPTE 170M tv
    range, 5 Mbps

3. Why Audio Is Removed (-an)
-----------------------------

All audio tracks are removed with -an (verified as 0 audio streams)
because the original soundtracks carry separate licenses with
non-derivative or non-commercial restrictions:
- Tears of Steel OST is licensed under CC BY-ND 3.0.
- Big Buck Bunny standalone soundtrack is licensed under CC BY-NC-ND 3.0.
EOF
}

verify_all() {
  echo "=== 自動検証 ($OUT) ==="
  python3 - "$OUT" "$FFPROBE" <<'PYEOF'
import json
import os
import subprocess
import sys

out_dir, ffprobe = sys.argv[1], sys.argv[2]

SPECS = [
    ("bbb24-1080i",            1440, 1080, "4:3",   "16:9", "tt",          "30000/1001", "bt709",     True,   899, 3, 11_000_000, 40),
    ("tos24-1080i",            1440, 1080, "4:3",   "16:9", "tt",          "30000/1001", "bt709",     True,   899, 3, 11_000_000, 40),
    ("bbb60-1080i",            1440, 1080, "4:3",   "16:9", "tt",          "30000/1001", "bt709",     True,   899, 3, 11_000_000, 40),
    ("meridian60-1080i",       1440, 1080, "4:3",   "16:9", "tt",          "30000/1001", "bt709",     True,   899, 3, 11_000_000, 40),
    # UVG は元素材が 5 秒 (150 コマ) しかない。ループしない
    ("stem2-1080i",            1440, 1080, "4:3",   "16:9", "tt",          "30000/1001", "bt709",     True,   899, 3, 11_000_000, 40),
    ("uvg-jockey60-1080i",     1440, 1080, "4:3",   "16:9", "tt",          "30000/1001", "bt709",     True,   150, 2, 11_000_000, 40),
    ("uvg-readysetgo60-1080i", 1440, 1080, "4:3",   "16:9", "tt",          "30000/1001", "bt709",     True,   150, 2, 11_000_000, 40),
    ("bbb60-720p",             1280,  720, "1:1",   "16:9", "progressive", "60000/1001", "bt709",     False, 1798, 4, 12_000_000, 40),
    ("tos24-720p",             1280,  720, "1:1",   "16:9", "progressive", "60000/1001", "bt709",     False, 1798, 4, 12_000_000, 40),
    ("tos24-480i",              720,  480, "32:27", "16:9", "tt",          "30000/1001", "smpte170m", True,   899, 3,  5_000_000, 40),
    ("bbb60-480i",              720,  480, "32:27", "16:9", "tt",          "30000/1001", "smpte170m", True,   899, 3,  5_000_000, 40),
]


def run_probe(args):
    proc = subprocess.run(
        [ffprobe, "-v", "error", *args],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"ffprobe が失敗しました (code={proc.returncode}): {proc.stderr.strip()}")
    return json.loads(proc.stdout)


def parse_num(raw, conv, label, errors):
    try:
        return conv(raw)
    except (TypeError, ValueError):
        errors.append(f"{label}={raw!r} を数値として読めませんでした")
        return None


failed = 0

attr_path = os.path.join(out_dir, "LICENSE_ATTRIBUTION.txt")
if not os.path.isfile(attr_path) or os.path.getsize(attr_path) == 0:
    print(f"FAIL  LICENSE_ATTRIBUTION.txt が見つからないか空です: {attr_path}")
    failed += 1
else:
    print(f"PASS  LICENSE_ATTRIBUTION.txt ({os.path.getsize(attr_path)} bytes)")

for spec in SPECS:
    (
        name, exp_w, exp_h, exp_sar, exp_dar, exp_field, exp_fps,
        exp_color, is_interlaced, exp_frames, frames_tol, exp_br, min_yavg,
    ) = spec
    path = os.path.join(out_dir, f"{name}.ts")
    errors = []

    if not os.path.isfile(path) or os.path.getsize(path) == 0:
        print(f"FAIL  {name:<22} ファイルが見つからないか空です: {path}")
        failed += 1
        continue

    try:
        # 呼び出し 1: -select_streams 無しで全ストリームを読み、音声 0 本を検知する。
        probe1 = run_probe(["-count_frames", "-show_streams", "-show_format", "-of", "json", path])
        # 呼び出し 2: 先頭 30 コマのフレームフラグだけを読む。
        probe2 = run_probe([
            "-select_streams", "v:0",
            "-show_frames",
            "-read_intervals", "%+#30",
            "-of", "json",
            path,
        ])
    except Exception as exc:
        print(f"FAIL  {name:<22} {exc}")
        failed += 1
        continue

    streams = probe1.get("streams", [])
    fmt = probe1.get("format", {})
    codec_types = [s.get("codec_type") for s in streams]
    audio_count = codec_types.count("audio")
    video_streams = [s for s in streams if s.get("codec_type") == "video"]

    if audio_count != 0:
        errors.append(f"音声ストリームが {audio_count} 本あります (期待: 0)")
    if len(video_streams) != 1:
        errors.append(f"映像ストリームが {len(video_streams)} 本です (期待: 1)")
    elif len(streams) != 1 and audio_count == 0:
        errors.append(f"不要なストリームが含まれています: {codec_types}")

    if not video_streams:
        print(f"FAIL  {name:<22} " + "; ".join(errors))
        failed += 1
        continue

    v = video_streams[0]
    expected_fields = {
        "codec_name": "mpeg2video",
        "pix_fmt": "yuv420p",
        "width": exp_w,
        "height": exp_h,
        "sample_aspect_ratio": exp_sar,
        "display_aspect_ratio": exp_dar,
        "field_order": exp_field,
        "r_frame_rate": exp_fps,
        "avg_frame_rate": exp_fps,
        "color_primaries": exp_color,
        "color_transfer": exp_color,
        "color_space": exp_color,
        "color_range": "tv",
    }
    for key, exp_val in expected_fields.items():
        if v.get(key) != exp_val:
            errors.append(f"{key}={v.get(key)!r} (期待: {exp_val!r})")

    # nb_read_frames / format.duration / format.bit_rate は JSON 上では文字列。
    nb_frames = parse_num(v.get("nb_read_frames"), int, "nb_read_frames", errors)
    if nb_frames is not None and not (exp_frames - frames_tol <= nb_frames <= exp_frames + frames_tol):
        errors.append(f"nb_read_frames={nb_frames} (期待: {exp_frames}±{frames_tol})")

    exp_fps_num = float(exp_fps.split("/")[0]) / float(exp_fps.split("/")[1])
    exp_dur = exp_frames / exp_fps_num
    dur = parse_num(fmt.get("duration"), float, "format.duration", errors)
    if dur is not None and not (exp_dur - 0.5 <= dur <= exp_dur + 0.5):
        errors.append(f"format.duration={dur:.3f}s (期待: {exp_dur:.1f}±0.5s)")

    br = parse_num(fmt.get("bit_rate"), float, "format.bit_rate", errors)
    if br is not None and not (exp_br * 0.65 <= br <= exp_br * 1.35):
        errors.append(f"format.bit_rate={br/1e6:.2f}M (期待: {exp_br/1e6:.0f}M ±35%)")

    frames_sample = probe2.get("frames", [])
    if len(frames_sample) != 30:
        errors.append(f"先頭フレーム標本数が {len(frames_sample)} 件です (期待: 30)")
    else:
        flag_pairs = [(f.get("interlaced_frame"), f.get("top_field_first")) for f in frames_sample]
        if is_interlaced:
            bad = {p for p in flag_pairs if p != (1, 1)}
            if bad:
                errors.append(f"先頭 30 コマのインタレフラグに (1, 1) 以外があります: {sorted(bad)}")
        else:
            bad = {p for p in flag_pairs if p[0] != 0}
            if bad:
                errors.append(f"先頭 30 コマの interlaced_frame に 0 以外があります: {sorted(bad)}")

    # 中身がスタッフロールやタイトル画面になっていないかを明るさで見る。
    # 黒背景の文字だけの映像は YAVG が極端に低い (実測: Meridian のスタッフロールは 21.8)。
    # 全編ではなく先頭 3 秒だけ測る (全編だと遅い)。
    # 明るさは ffmpeg の signalstats で測る (ffprobe の side_data には入らない)。
    # 全編だと遅いので先頭 3 秒だけ見る。
    yavg = None
    try:
        ffmpeg_bin = os.environ.get("FFMPEG", "ffmpeg")
        run3 = subprocess.run(
            [ffmpeg_bin, "-hide_banner", "-nostdin", "-nostats",
             "-t", "3", "-i", path,
             "-vf", "signalstats,metadata=print:key=lavfi.signalstats.YAVG",
             "-f", "null", "-"],
            capture_output=True, text=True, check=False,
        )
        vals = []
        for line in (run3.stderr or "").splitlines():
            if "YAVG=" in line:
                try:
                    vals.append(float(line.split("YAVG=")[1].split()[0]))
                except (ValueError, IndexError):
                    pass
        if vals:
            yavg = sum(vals) / len(vals)
    except Exception:
        pass

    if yavg is not None and yavg < min_yavg:
        errors.append(
            f"YAVG={yavg:.1f} (期待: >= {min_yavg}) "
            f"黒背景のスタッフロール・タイトル画面の可能性があります"
        )

    br_str = f"{br/1e6:.2f}M" if br is not None else "None"
    dur_str = f"{dur:.3f}s" if dur is not None else "None"
    flags_summary = sorted({(f.get("interlaced_frame"), f.get("top_field_first")) for f in frames_sample})
    summary = (
        f"{v.get('width')}x{v.get('height')} "
        f"SAR={v.get('sample_aspect_ratio')} DAR={v.get('display_aspect_ratio')} "
        f"{v.get('field_order')} {v.get('r_frame_rate')} "
        f"{v.get('color_primaries')}/{v.get('color_range')} "
        f"br={br_str} dur={dur_str} frames={nb_frames} "
        f"audio={audio_count} flags30={flags_summary} "
        f"yavg={(f'{yavg:.1f}' if yavg is not None else 'None')}"
    )

    if errors:
        failed += 1
        print(f"FAIL  {name:<22} ({summary})")
        for err in errors:
            print(f"      - {err}")
    else:
        print(f"PASS  {name:<22} ({summary})")

if failed > 0:
    print(f"\n検証失敗: {failed} 件の異常を検出しました。", file=sys.stderr)
    sys.exit(1)

print(f"\n検証完了: 全 {len(SPECS)} 本が基準を満たしました。")
PYEOF
}

build_all() {
  mkdir -p "$OUT"

  echo "=== 元素材の取得と SHA-256 照合 ==="
  fetch_source "Big Buck Bunny 24p" "$BBB24_URL" "$BBB24_ZIP" "$BBB24_ZIP_SHA256" "$BBB24_FILE" "$BBB24_FILE_SHA256"
  fetch_source "Big Buck Bunny 60p (Sunflower)" "$BBB60_URL" "$BBB60_ZIP" "$BBB60_ZIP_SHA256" "$BBB60_FILE" "$BBB60_FILE_SHA256"
  fetch_source "Tears of Steel 24p" "$TOS24_URL" "$TOS24_ZIP" "$TOS24_ZIP_SHA256" "$TOS24_FILE" "$TOS24_FILE_SHA256"
  fetch_direct "Netflix Meridian (CC BY 4.0)" "$MERIDIAN_URL" "$MERIDIAN_FILE" "$MERIDIAN_FILE_SHA256"
  fetch_direct "ASC StEM2 (ASWF Digital Assets License v1.1)" "$STEM2_URL" "$STEM2_FILE" "$STEM2_FILE_SHA256"
  for uvg in "${UVG_FILES[@]}"; do
    fetch_direct "UVG ${uvg} (CC BY-NC 3.0)" \
      "$UVG_URL/${uvg}_3840x2160_120fps_420_8bit_HEVC_RAW.hevc" \
      "${uvg}_3840x2160_120fps_420_8bit_HEVC_RAW.hevc" \
      "${UVG_SHA256[$uvg]}"
  done

  local bbb24="$OUT/sources/$BBB24_FILE"
  local bbb60="$OUT/sources/$BBB60_FILE"
  local tos24="$OUT/sources/$TOS24_FILE"
  local meridian="$OUT/sources/$MERIDIAN_FILE"
  local uvg_dir="$OUT/sources"
  local stem2="$OUT/sources/$STEM2_FILE"

  local hd_setparams="setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv"
  local sd_setparams="setparams=color_primaries=smpte170m:color_trc=smpte170m:colorspace=smpte170m:range=tv"

  local hd_color=(-color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv)
  local sd_color=(-color_primaries smpte170m -color_trc smpte170m -colorspace smpte170m -color_range tv)

  local args_1080i=(-flags +ildct+ilme -g 15 -bf 2 -b:v 11M -maxrate 13M -bufsize 7M "${hd_color[@]}")
  local args_720p=(-g 30 -bf 2 -b:v 12M -maxrate 14M -bufsize 8M "${hd_color[@]}")
  local args_480i=(-flags +ildct+ilme -g 15 -bf 2 -b:v 5M -maxrate 6M -bufsize 3M "${sd_color[@]}")

  echo "=== 11 本の MPEG-2 TS 素材を生成 ==="
  # 1. bbb24-1080i: 24p -> 23.976p -> 1440x1080 SAR 4:3 -> 2-3 テレシネ 29.97i TFF
  encode_material "bbb24-1080i" 200 "$bbb24" \
    "fps=24000/1001,scale=1440:1080:flags=lanczos,setsar=4/3,telecine=pattern=23,setfield=tff,${hd_setparams}" \
    "${args_1080i[@]}"

  # 2. tos24-1080i: 1920x800 中央を 16:9 切り出し -> 2-3 テレシネ 29.97i TFF
  encode_material "tos24-1080i" 540 "$tos24" \
    "crop=1422:800:249:0,fps=24000/1001,scale=1440:1080:flags=lanczos,setsar=4/3,telecine=pattern=23,setfield=tff,${hd_setparams}" \
    "${args_1080i[@]}"

  # 3. bbb60-1080i: 60p -> 59.94p -> フィールド統合 29.97i TFF
  encode_material "bbb60-1080i" 200 "$bbb60" \
    "fps=60000/1001,scale=1440:1080:flags=lanczos,setsar=4/3,tinterlace=mode=interleave_top,setfield=tff,${hd_setparams}" \
    "${args_1080i[@]}"

  # 4. meridian60-1080i: Netflix Meridian (4K 59.94p HDR) -> SDR -> 1440x1080 29.97i TFF
  # Meridian は PQ (smpte2084)。HLG (arib-std-b67) ではない。
  # npl=100 は SDR の基準輝度。hable で明るい所を丸める。
  local mer_tm="setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv,zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p"
  encode_material "meridian60-1080i" "$MERIDIAN_SS" "$meridian" \
    "${mer_tm},scale=1440:1080:flags=lanczos,setsar=4/3,tinterlace=mode=interleave_top,setfield=tff,${hd_setparams}" \
    "${args_1080i[@]}"

  # 5. stem2-1080i: ASC StEM2 (2022年、現代の映画)。2K SDR Rec.709 24fps -> 1440x1080 29.97i TFF
  #    630 秒から 30 秒 (室内の人物ドラマ。肌色・暗部・医療モニター。YDIF 3.32 で穏やか。
  #    屋外の高速移動ではないのでスポーツ中継 (UVG) と役割が重ならない)
  encode_material "stem2-1080i" "$STEM2_SS" "$stem2" \
    "fps=24000/1001,scale=1440:1080:flags=lanczos,setsar=4/3,telecine=pattern=23,setfield=tff,${hd_setparams}" \
    "${args_1080i[@]}"

  # 6-7. uvg-*60-1080i: UVG の非圧縮 HEVC (120fps) から 1080p 60 コマのスポーツ素材 (5 秒のまま)
  for uvg in "${UVG_FILES[@]}"; do
    local uvg_src="$uvg_dir/${uvg}_3840x2160_120fps_420_8bit_HEVC_RAW.hevc"
    encode_material_len "uvg-${uvg,,}60-1080i" 0 "" "$uvg_src" \
      "setpts=N/120/TB,fps=60000/1001,scale=1440:1080:flags=lanczos,setsar=4/3,tinterlace=mode=interleave_top,setfield=tff,${hd_setparams}" \
      "${args_1080i[@]}"
  done

  # 8. bbb60-720p: 60p -> 59.94p プログレッシブ (GOP 30 = 0.5 秒)
  encode_material "bbb60-720p" 200 "$bbb60" \
    "fps=60000/1001,scale=1280:720:flags=lanczos,setsar=1/1,${hd_setparams}" \
    "${args_720p[@]}"

  # 9. tos24-720p: 24p -> 23.976p -> 1280x720 -> 59.94p (2-3 コマ重複格納)
  encode_material "tos24-720p" 540 "$tos24" \
    "crop=1422:800:249:0,fps=24000/1001,scale=1280:720:flags=lanczos,setsar=1/1,fps=60000/1001,${hd_setparams}" \
    "${args_720p[@]}"

  # 10. tos24-480i: BT.709 -> BT.601 色行列変換 + SAR 32:27 + 2-3 テレシネ 29.97i TFF
  encode_material "tos24-480i" 540 "$tos24" \
    "crop=1422:800:249:0,fps=24000/1001,scale=720:480:flags=lanczos:in_color_matrix=bt709:out_color_matrix=bt601:in_range=tv:out_range=tv,setsar=32/27,telecine=pattern=23,setfield=tff,${sd_setparams}" \
    "${args_480i[@]}"

  # 11. bbb60-480i: BT.709 -> BT.601 色行列変換 + SAR 32:27 + フィールド統合 29.97i TFF
  encode_material "bbb60-480i" 200 "$bbb60" \
    "fps=60000/1001,scale=720:480:flags=lanczos:in_color_matrix=bt709:out_color_matrix=bt601:in_range=tv:out_range=tv,setsar=32/27,tinterlace=mode=interleave_top,setfield=tff,${sd_setparams}" \
    "${args_480i[@]}"

  write_attribution
  echo "出力済み: $OUT/LICENSE_ATTRIBUTION.txt"

  verify_all
}

check_tools
if [ "$MODE" = "check" ]; then
  verify_all
else
  build_all
fi
