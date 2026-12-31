#!/usr/bin/env bash
# 偽 ffmpeg。E2E で「エンコードが走って mkv が出来る」ところまでを実 ffmpeg 無しで通す。
# 本物と同じく stderr に Duration を、-progress の key=value ブロックを fd 3 (エンコードするほうの `-progress pipe:3`。
# 開いていなければ stdout) に書き出す。
#
# **pipefail は付けない。** 引数は `printf '%s\n' "$@" | grep -q …` で探す。grep -q は見つけた所で終わり、
# printf は残りの引数を閉じたパイプへ書いて SIGPIPE で終わる。pipefail だとこれがパイプライン全体の失敗になり、
# 見つかったのに見つからなかったことになる。CM 検出を一緒にするエンコードが無音を返さず、作業ファイルも書かずに
# 0 で終わり、置くところで `ENOENT ... rename` になった (CI でたまに。`src/lib/server/fake-ffmpeg.test.ts`)
set -u

# **渡された引数を、控えのファイルへ 1 回ぶん足す** (`---` の行に続けて 1 行に 1 つ)。テスト側は `---` で切って読む。
#
# **ファイルをロックしてから書く** (flock)。bash は標準出力を行ごとに書き出すので、printf 1 回でも
# 1 行ずつ別の書き込みになる。コーデックを同時にエンコードすると (encoder.ts) 何本もが同時に書き、
# 行が混ざって 1 回ぶんが別の回の中に紛れ込んでいた (`26-hwenc` で 1 本ぶんの引数が時々消えた)
record_args() {
    local file="$1"
    shift
    {
        flock 1
        printf -- '---\n'
        printf '%s\n' "$@"
    } >>"$file"
}

# 最後の引数が出力ファイル。ただし `-` は本物と同じく「ファイルではない」
# (stdout の意味)。fps の実測が `-f null -` で呼ぶので、素直に書くと
# リポジトリ直下に `-` という名前のゴミが生える (実際に 2 度 git に紛れ込んだ)
output="${!#}"
input=""
prev=""
for arg in "$@"; do
    if [ "$prev" = "-i" ]; then input="$arg"; fi
    prev="$arg"
done

# 音声から字幕を作るときの 2 つ (`server/asr.ts`・`playback.speechInput`)。PCM の中身は見ないので、少しだけ出す
if printf '%s\n' "$@" | grep -qx -- 'pcm_s16le'; then
    if [ "$input" = "pipe:0" ]; then cat; else head -c 3200 /dev/zero; fi
    exit 0
fi

# 切り抜きの画像が読めるかの確かめ (`server/clips.ts` の `readableArgs`)。本物はデコードして捨てるだけなので、何もせずに通す
if printf '%s\n' "$@" | grep -qx -- '-xerror'; then
    exit 0
fi

# 切り抜きの AVIF (`server/clips.ts` の `avifArgs`)。本物は 2 枚 (そのままと一覧用) を書く。ここでは
# 受けた映像 (最初の `-i`。字幕・コメントの重ねは後ろの `-i`) をそのまま両方へ写す (中身は WebP などのままだが、
# ブラウザは中身で読むので映る)。重ねは写さない (出し入れしても画像は替わらない)。
# エンコードの引数の控えには残さない (エンコードを見るテストに混ざらないように)
if printf '%s\n' "$@" | grep -qx -- 'avif'; then
    prev=""
    frame=""
    for arg in "$@"; do
        if [ "$prev" = "-i" ] && [ -z "$frame" ]; then frame="$arg"; fi
        prev="$arg"
    done
    prev=""
    for arg in "$@"; do
        if [ "$prev" = "avif" ]; then cp "$frame" "$arg" || exit 1; fi
        prev="$arg"
    done
    exit 0
fi

# **何を渡されたかを残す** (ライブの FAKE_FFMPEG_ARGS_FILE と同じ形式)。エンコードするときに
# GPU の方式 (`h264_vaapi` など) を選べているか、落ちたらソフトウェアへ倒れているかを
# テストから見るため。**どの方式でも、落ちる前に**残す。1 回ぶんずつ足す
if [ -n "${FAKE_FFMPEG_ENCODE_ARGS_FILE:-}" ]; then
    record_args "$FAKE_FFMPEG_ENCODE_ARGS_FILE" "$@"
fi

# GPU (VA-API) の方式。`-init_hw_device` が付いていたら、それ。
#
# 本物はデバイス (/dev/dri/renderD128) が無ければ初期化で落ちる。ここでも同じで、
# **渡されたデバイス (`vaapi=va:…`) がファイルとして在れば「GPU がある」**
# ことにする。起動時の試しのエンコード (server/hwenc.ts、入力は lavfi) は黙って通し、
# 本番のエンコードはそのまま下の普通の経路へ流す。無ければ本物と同じく落ちる
# (エンコードの途中で GPU が駄目になったときの、次の方式での再エンコードもこれで通る)
prev=""
for arg in "$@"; do
    if [ "$prev" = "-init_hw_device" ]; then
        dev="${arg##*vaapi=va:}"
        if [ ! -e "$dev" ]; then
            echo "Device creation failed: -19." >&2
            echo "Failed to set value '$arg' for option 'init_hw_device': No such device" >&2
            exit 1
        fi
        if printf '%s\n' "$@" | grep -qx -- 'lavfi'; then
            exit 0
        fi
    fi
    prev="$arg"
done

# Rockchip MPP (`h264_rkmpp` / `hevc_rkmpp`)。本物は引数でデバイスを受けず、MPP が /dev/mpp_service を自分で開く。
# ここでは denpa と同じ `RKMPP_DEVICE` を見て、**在れば上の GPU と同じく通し、無ければ初期化で落ちる**
if printf '%s\n' "$@" | grep -qE -- '^(h264|hevc)_rkmpp$'; then
    if [ ! -e "${RKMPP_DEVICE:-/dev/mpp_service}" ]; then
        echo "mpp_open failed: no such device" >&2
        exit 1
    fi
    if printf '%s\n' "$@" | grep -qx -- 'lavfi'; then
        exit 0
    fi
fi

# NVIDIA の NVENC (`h264_nvenc` / `hevc_nvenc` / `av1_nvenc`)。本物はデバイスファイルを受けず、GPU を番号 (`-gpu N`) で受ける。
# ここでは denpa と同じく `NVIDIA_DIR` の nvidia<番号> を番号の順に並べ、**N 番目が在れば上の GPU と同じく通し、
# 無ければ初期化で落ちる** (本物も、コンテナから見える GPU の数を超えた番号では失敗して終了する)
if printf '%s\n' "$@" | grep -qE -- '^(h264|hevc|av1)_nvenc$'; then
    gpu=0
    prev=""
    for arg in "$@"; do
        if [ "$prev" = "-gpu" ]; then gpu="$arg"; fi
        prev="$arg"
    done
    found=$(ls "${NVIDIA_DIR:-/dev}" 2>/dev/null | grep -E '^nvidia[0-9]+$' | sed 's/^nvidia//' | sort -n | sed -n "$((gpu + 1))p")
    if [ -z "$found" ]; then
        echo "Requested GPU $gpu, but no such GPU is available!" >&2
        exit 1
    fi
    if printf '%s\n' "$@" | grep -qx -- 'lavfi'; then
        exit 0
    fi
fi

# CM 検出 (silencedetect)。300 秒と 360 秒に境界が来るので、300-360 の 60 秒が CM ブロックとして検出される。
# エンコードする出口 (`-f matroska`) があればエンコードと一緒に行っている (encoder.ts) ので、材料を出してから
# 下のエンコードする処理へ進む。無ければ材料だけ読む (CM 検出だけやり直すとき・音だけ読み直すとき)
mkv=""
prev=""
for arg in "$@"; do
    if [ "$prev" = "matroska" ]; then mkv="$arg"; fi
    prev="$arg"
done
if printf '%s\n' "$@" | grep -q silencedetect; then
    echo "  Duration: 00:10:00.00, start: 0.000000, bitrate: 15000 kb/s" >&2
    # 無音は ametadata の書き出し先 (`file=`) へ。本物と同じ形式 (@danything/arib/cm-scan の parseSilences)
    silences="$(printf '%s\n' "$@" | grep -o 'ametadata=mode=print:file=[^,]*' | head -1)"
    silences="${silences#ametadata=mode=print:file=}"
    # パスはフィルタの引数として '…' で囲んである (@danything/arib/cm-scan の filterPath)。一時フォルダのパスに : や ' は無いので、囲みだけ外す
    silences="${silences#\'}"
    silences="${silences%\'}"
    if [ -n "$silences" ]; then
        printf 'frame:1 pts:1 pts_time:299.5\nlavfi.silence_start=299.5\nframe:2 pts:2 pts_time:300.5\nlavfi.silence_end=300.5\nlavfi.silence_duration=1\nframe:3 pts:3 pts_time:359.5\nlavfi.silence_start=359.5\nframe:4 pts:4 pts_time:360.5\nlavfi.silence_end=360.5\nlavfi.silence_duration=1\n' > "$silences"
    fi
    if [ -z "$mkv" ]; then exit 0; fi
    output="$mkv"
fi

# エンコードしたものから字幕をそのまま抜くパス (`api/recordings/<id>/captions.json`)。
# 本物は入れ物の中の S_ARIBSUB をそのまま出す。ここでは作り置きの mkv を返す
# (中身は作り物の字幕。本物の ffmpeg に `-map 0:s:0 -c:s copy -f matroska` で書かせたもの)。
# スクリーンショットを撮るときは FAKE_FFMPEG_CAPTIONS の作り物の台詞に替える (scripts/capture-docs.ts)
if [ "$output" = "pipe:1" ] && printf '%s\n' "$@" | grep -qx -- '-c:s' && printf '%s\n' "$@" | grep -qx -- 'matroska'; then
    cat "${FAKE_FFMPEG_CAPTIONS:-$(dirname "$0")/captions.mkv}"
    exit 0
fi

# 再エンコードせずに書き直すパス (-c copy。チャプターを足す)。
# 進捗も Duration も出さず、出力ファイルだけ作って終わる本物と同じ振る舞いにする
if printf '%s\n' "$@" | grep -qx -- '-c' && printf '%s\n' "$@" | grep -qx -- 'copy'; then
    mkdir -p "$(dirname "$output")"
    head -c 4096 /dev/zero > "$output"
    exit 0
fi

# 録画をその場で流す API (`server/playback.ts`) の fMP4。中身は作らず、先頭の塊の時刻だけ本物と同じに出す
# (`fmp4-out.ts`)。TS を標準入力から変換する (`-output_ts_offset`) か、ファイルを fMP4 で流すもの。
# ライブ・追っかけ (標準入力から、ずらさない) は下の素通しのまま
if [ "$output" = "pipe:1" ] && printf '%s\n' "$@" | grep -qx -- 'mp4' &&
    { printf '%s\n' "$@" | grep -qx -- '-output_ts_offset' || [ "$input" != "pipe:0" ]; }; then
    exec bun "$(dirname "$0")/fmp4-out.ts" "$@"
fi

# ライブ配信(TS): stdin をそのまま stdout に流し続ける。
# 中身は本物の TS ではないが、「切るまで流れ続ける」という性質だけは同じ。
#
# **見分けるのは入口。** 出口 (最後の引数) で見ていた頃は、字幕を同じ ffmpeg で
# エンコードするようにした時点で最後の引数が pipe:3 になり、丸ごと素通りしていた
if [ "$input" = "pipe:0" ]; then
    # E2E から「映像側は入口で落ちる」と指示するための目印。
    #
    # 実機の tvk (T15) で出た形をそのまま真似る。局が 3 つ入っている TS で
    # -probesize が足りず、-map が解決できないまま終了する。**1 バイトも出さずに
    # 終了するので、伝えないと画面は前のコマを貼ったまま 6 秒たって黒くなるだけ**。
    # 字幕側は落とさない (映像の ffmpeg だけが終了する場合を試したい)
    if [ -f "${FAKE_FFMPEG_LIVE_FAIL_FILE:-/nonexistent}" ] &&
        printf '%s\n' "$@" | grep -qx -- 'libx264'; then
        echo "Failed to set value '0:p:24632:v:0' for option 'map': Invalid argument" >&2
        echo "Error opening output files: Invalid argument" >&2
        exit 1
    fi
    # **何を渡されたかを残す。** エンコード方式の指定は間違えても E2E では映像が要らないぶん
    # 素通りするので、テストから中身を見られるようにしておく。
    #
    # **1 回ぶんずつ足していく。** 選局のたびに起きるので、上書きにしていると
    # 前の 1 回が消える。テスト側は `---` で切って選ぶ
    #
    # 2 本が同時に起きても混ざらないように、ロックしてから書く (`record_args`)
    if [ -n "${FAKE_FFMPEG_ARGS_FILE:-}" ]; then
        record_args "$FAKE_FFMPEG_ARGS_FILE" "$@"
    fi

    # 字幕を持たない放送 (E2E が偽の放送の PMT から字幕を外すのと一緒に置く)。本物と同じ言い分で、
    # 字幕の出口をリクエストされていたら組み立ての時点で終了する (`server/captions.ts` の `NO_SUBTITLE`)。
    # 起こしたことは上で残してあるので、テストから起こし直したかを数えられる
    if [ -f "${FAKE_FFMPEG_NO_CAPTIONS_FILE:-/nonexistent}" ]; then
        map="$(printf '%s\n' "$@" | grep -E '^0(:p:[0-9]+)?:s:[0-9]+$' | head -1)"
        if [ -n "$map" ]; then
            echo "Stream map '$map' matches no streams." >&2
            echo "To ignore this, add a trailing '?' to the map." >&2
            echo "Failed to set value '$map' for option 'map': Invalid argument" >&2
            echo "Error parsing options for output file pipe:3." >&2
            echo "Error opening output files: Invalid argument" >&2
            exit 1
        fi
    fi

    # **互換モード (canvas に描く方式) の E2E から「本物の映像を流せ」と指示する目印。**
    # 置いてあれば、本物の ffmpeg に書かせた fMP4 (H.264 + AAC / AV1 + Opus。エンコード方式はライブと同じ組。AV1 はソフトウェアでも VA-API でも同じもの) を
    # 時刻を進めながら繰り返し流す (`fmp4-loop.ts`)。置いていなければ今までどおり素通し
    # (映像の要らないテストは MSE に何も映らなくてよい)
    if [ -f "${FAKE_FFMPEG_LIVE_FMP4_FILE:-/nonexistent}" ]; then
        if printf '%s\n' "$@" | grep -qxE -- 'libsvtav1|av1_vaapi'; then
            exec bun "$(dirname "$0")/fmp4-loop.ts" "$(dirname "$0")/live-av1.mp4"
        fi
        if printf '%s\n' "$@" | grep -qx -- 'libx264'; then
            exec bun "$(dirname "$0")/fmp4-loop.ts" "$(dirname "$0")/live-h264.mp4"
        fi
        # 音声だけ (映像を名指しせずに音声をエンコードする。`server/live.ts` の `encodeArgs` の `audio`) は、映像を外したものを流す。
        # 出口が fMP4 (`-frag_duration`) のものだけ。ADTS で出す `file?audio=only` は外す。観る画面の `stream?codec=audio` も当たるが、
        # 今の E2E は観る画面の応答を `page.route` で返している
        if ! printf '%s\n' "$@" | grep -qE -- ':v:0$' &&
            printf '%s\n' "$@" | grep -qx -- '-c:a' &&
            printf '%s\n' "$@" | grep -qx -- '-frag_duration'; then
            exec bun "$(dirname "$0")/fmp4-loop.ts" "$(dirname "$0")/live-h264.mp4" audio
        fi
    fi

    # **渡された TS の先頭を残す。** ライブは 1 局に絞ってから ffmpeg へ渡すので
    # (`server/live.ts` の pump)、渡ったものの PAT に局が 1 つしか無いことを
    # テストから確かめられるようにする。**先頭だけ。** 全部残すと際限なく太る
    #
    # **写し先が閉じても tee は終了しない** (`--output-error=warn-nopipe`)。head は 200KB で
    # 抜けるので、既定の tee はそこで SIGPIPE を受けて死に、**偽 ffmpeg ごと終わって**
    # 「映像を出せませんでした」になる。偽の放送が本物の映像を流すようになって量が増え、
    # 10 秒ほどのテストでも 200KB に届くようになった (docs/stream.md#放送そのままmpeg-2を送る)
    if [ -n "${FAKE_FFMPEG_TS_FILE:-}" ] &&
        printf '%s\n' "$@" | grep -qx -- 'libx264'; then
        exec tee --output-error=warn-nopipe >(head -c 200000 > "$FAKE_FFMPEG_TS_FILE" 2>/dev/null) 2>/dev/null
    fi
    exec cat
fi

echo "Input #0, mpegts, from '${input}':" >&2
echo "  Duration: 00:00:10.00, start: 0.000000, bitrate: 15000 kb/s" >&2

# E2E から「この先のエンコードは失敗させる」と指示するための目印。
# 失敗したときの表示と後始末を確かめるのに要る
if [ -f "${FAKE_FFMPEG_FAIL_FILE:-/nonexistent}" ]; then
    echo "[libsvtav1 @ 0x1] Error initializing the encoder" >&2
    echo "Conversion failed!" >&2
    exit 1
fi
# 名指ししたエンコーダ (ファイルの中身。`libx264` など) を使うエンコードだけ失敗させる。
# コーデックを同時にエンコードするとき、1 本が落ちてもほかが止まらないことを確かめるのに要る
if [ -s "${FAKE_FFMPEG_FAIL_ENCODER_FILE:-/nonexistent}" ] &&
    printf '%s\n' "$@" | grep -qxF -- "$(cat "$FAKE_FFMPEG_FAIL_ENCODER_FILE")"; then
    echo "[$(cat "$FAKE_FFMPEG_FAIL_ENCODER_FILE") @ 0x1] Error initializing the encoder" >&2
    echo "Conversion failed!" >&2
    exit 1
fi

# **エンコードしている間を残す** (始まりと終わりの時刻 (ミリ秒)・入力・出力をタブで区切る)。コーデックを同時にエンコードしているか
# (2 本の間が重なるか)、中止で全部止まったか (終わりが無い) をテストから見るため。1 行ずつ 1 回で書く
#
# **時刻は bash の EPOCHREALTIME から作る。`date +%s%3N` は使わない。** Ubuntu 26.04 の date (uutils coreutils 0.10.0) は
# `%3N` で秒の端数の先頭の 0 を落としてから 3 桁を出す (12.052 秒が 12.526 秒になる)。毎秒の最初の 0.1 秒は
# 最大 0.9 秒ずれ、CI で 2 本のエンコードが重ならないように見えた (`src/lib/server/fake-ffmpeg.test.ts`)
now_ms() {
    local t="${EPOCHREALTIME//[!0-9]/}"
    printf '%s' "${t:0:-3}"
}
spans="${FAKE_FFMPEG_ENCODE_SPANS_FILE:-}"
if [ -n "$spans" ] && [ "$output" != "-" ]; then
    printf 'start\t%s\t%s\t%s\n' "$(now_ms)" "$input" "$output" >> "$spans"
fi

# 進み具合の出口。エンコードするほうは fd 3 を開いて渡す (`-progress pipe:3`)。開いていなければ stdout
if { true >&3; } 2>/dev/null; then exec 4>&3; else exec 4>&1; fi

# E2E から「このエンコードを長引かせる」と指示するための目印。走っている最中に
# ボタン (エンコード中止) を試すのに要る。**刻みは細かいまま。** 1 回の sleep を
# 長くすると、trap に入るのがそのぶん遅れる (sh は走っている子を待ってから trap を回す)。
# **長引かせるのはエンコードする本番だけ。** エンコードする前の fps の実測 (`-f null -`、5 回呼ぶ) まで
# 1 回 20 秒に伸びて、「エンコード中」に着くまで 2 分近く掛かっていた
steps=4
if [ -f "${FAKE_FFMPEG_SLOW_FILE:-/nonexistent}" ] && [ "$output" != "-" ]; then
    steps=100
    # **止められてもすぐには消えない。本物もそう。** SIGTERM を受けてから溜めた
    # コマを書き出して mux を締めるので、実測で 1 秒ほどかかる (923ms / 1078ms)。
    # 中止が「後始末を終えてから返る」ことを試すには、この間が要る
    trap 'sleep 2; exit 143' TERM
fi
for i in $(seq 1 "$steps"); do
    out_time_us=$((i * 10000000 / steps))
    printf 'frame=%d\nfps=120\nbitrate=2000.0kbits/s\ntotal_size=%d\nout_time_us=%d\nspeed=8.0x\ndrop_frames=0\nprogress=continue\n' \
        "$((i * 300))" "$((i * 1000000))" "$out_time_us" >&4
    sleep 0.2
done

# E2E から「同じ録画を N 本そろってエンコードするまで終えない」と指示するための目印 (ファイルの中身が N)。
# コーデックを同時にエンコードしているかを、2 本の間が重なるかで確かめるのに要る。上のエンコードは 0.8 秒しかなく、
# 混んだ CI では 2 本目の起動がそれより遅れて重ならないことがあった。**始まった本数で待つので、時刻の差に頼らない。**
# 本当に 1 本ずつエンコードしていたら 2 本目は始まらないので、30 秒で諦めて終える (重ならず、テストが落ちる)
if [ -s "${FAKE_FFMPEG_ENCODE_TOGETHER_FILE:-/nonexistent}" ] && [ -n "$spans" ] && [ "$output" != "-" ]; then
    together="$(cat "$FAKE_FFMPEG_ENCODE_TOGETHER_FILE")"
    for _ in $(seq 1 300); do
        started=$(awk -F'\t' -v i="$input" '$1 == "start" && $3 == i { n++ } END { print n + 0 }' "$spans")
        if [ "$started" -ge "$together" ]; then break; fi
        sleep 0.1
    done
fi

if [ "$output" != "-" ]; then
    mkdir -p "$(dirname "$output")"
    # 中身は問わないが、サイズ 0 だと「失敗」と見分けが付かないので少しだけ書く
    head -c 4096 /dev/zero > "$output"
fi

printf 'frame=1200\nfps=120\nbitrate=2000.0kbits/s\ntotal_size=4096\nout_time_us=10000000\nspeed=8.0x\ndrop_frames=0\nprogress=end\n' >&4
if [ -n "$spans" ] && [ "$output" != "-" ]; then
    printf 'end\t%s\t%s\t%s\n' "$(now_ms)" "$input" "$output" >> "$spans"
fi
exit 0
