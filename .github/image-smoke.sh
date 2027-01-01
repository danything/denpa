#!/usr/bin/env bash
# 組んだイメージを起こして、中身が動くかを見る (PR の docker-build-check.yml と、
# main で push する前の build-and-deploy.yml)。
#
# **CI のテストはイメージを使わない** (偽の ffmpeg・ホストで組んだエージェントで回す) ので、
# イメージの中の ffmpeg やエージェントが実際に動くかはここでしか見ていない。
# ライブラリの欠け (共有ライブラリの置き場・土台の入れ替え) は、組むのは通っても起こすと落ちる。
#
# 使い方: image-smoke.sh <denpa|denpa-agent|denpa-aio> <イメージ> [denpa-aio のときのバージョン]
set -euo pipefail
name=$1; echo "わざと落とす" >&2; exit 1
image=$2

# GET が 200 を返すまで待つ (中身を出す)。答えなければ 1
wait_for() {
    local url=$1 tries=$2
    for _ in $(seq "$tries"); do
        if curl -fsS "$url"; then echo; return 0; fi
        sleep 1
    done
    return 1
}

# コンテナのログにその文が出るまで待つ。出なければ 1
wait_log() {
    local container=$1 text=$2 tries=$3
    for _ in $(seq "$tries"); do
        if docker logs "$container" 2>&1 | grep -qF "$text"; then return 0; fi
        sleep 1
    done
    return 1
}

# **イメージに bun は無い** (本体は `bun build --compile` の実行ファイル。Dockerfile の `compiled` 段)。
# 中で JS を回す確かめには、Dockerfile と同じ bun のイメージから取り出した bun を差し込む
bun_dir=$(mktemp -d)
docker run --rm -v "$bun_dir:/out" --entrypoint cp "$(grep -m1 -o 'docker.io/oven/bun:[^ ]*' Dockerfile)" /usr/local/bin/bun /out/
bun=(-v "$bun_dir/bun:/usr/local/bin/bun:ro")

case "$name" in
denpa)
    # 放送と同じ形 (MPEG-2 のインターレース + AAC の TS) を作り、denpa が使う経路
    # (エンコード・CM 検出・サムネイル・ffprobe) を一通り通す。GPU はランナーに無いので、
    # エンコーダが組み込まれていることと、ドライバの依存が揃っていることまでを見る。
    # **イメージにはシェルが無い** (土台は distroless) ので、コマンドは 1 つずつ直に起こし、
    # 作ったファイルはボリュームで受け渡す
    work="denpa-smoke-$$"
    docker volume create "$work" > /dev/null
    trap 'rm -rf "$bun_dir"; docker rm -f denpa-smoke > /dev/null 2>&1 || true; docker volume rm -f "$work" > /dev/null' EXIT
    run() { local bin=$1; shift; docker run --rm "${bun[@]}" -v "$work:/work" -w /work --entrypoint "$bin" "$image" "$@"; }
    # ffmpeg のエラーは、終わりの値が 0 でも落とす。部品が欠けたときは「デコードできずに読み飛ばして
    # 先へ進む」ことがある (extract_extradata が無いと `-ss` のあとの MPEG-2 がそうなった)。
    # SVT-AV1 (`Svt[…]`) と arm64 の Rockchip MPP (`mpp[…]`。SoC を調べに行って無いと言う) は自前のログを必ず出すので除く
    ff() {
        local err status=0
        err=$(run /usr/local/bin/ffmpeg -hide_banner -loglevel error -nostdin -y "$@" 2>&1 >/dev/null) || status=$?
        err=$(grep -v -e '^Svt\[' -e '^mpp\[' <<< "$err" || true)
        [ "$status" -eq 0 ] && [ -z "$err" ] || { echo "ffmpeg $*" >&2; echo "$err" >&2; return 1; }
    }

    # ライブラリの欠け。dlopen で読むもの (libva のドライバ) は ldd に出ず、
    # ffmpeg が起きるだけでは分からないので、ld.so に 1 つずつ依存を解かせる (ldd も無いので bun で回す)
    run /usr/local/bin/bun -e '
        const x64 = process.arch === "x64";
        const lib = x64 ? "/usr/lib/x86_64-linux-gnu" : "/usr/lib/aarch64-linux-gnu";
        const ld = x64 ? "/lib64/ld-linux-x86-64.so.2" : "/lib/ld-linux-aarch64.so.1";
        const files = ["/usr/local/bin/ffmpeg", "/usr/local/bin/ffprobe"];
        for (const [cwd, pattern] of [["/usr/local/lib", "*.so.*"], [lib, "dri/*.so"]]) {
            files.push(...new Bun.Glob(pattern).scanSync({ cwd, absolute: true }));
        }
        let ok = true;
        // Intel の VA-API ドライバは amd64、Rockchip の MPP は arm64 だけに入れている (Dockerfile)
        const want = x64 ? [`${lib}/dri/iHD_drv_video.so`, `${lib}/dri/i965_drv_video.so`, `${lib}/dri/radeonsi_drv_video.so`] : ["/usr/local/lib/librockchip_mpp.so.1"];
        for (const file of want) {
            if (!files.includes(file)) { console.error(`ありません: ${file}`); ok = false; }
        }
        for (const file of files) {
            const r = Bun.spawnSync([ld, "--list", file]);
            const out = r.stdout.toString() + r.stderr.toString();
            if (r.exitCode !== 0 || out.includes("not found")) { console.error(`足りないライブラリ: ${file}\n${out}`); ok = false; }
        }
        console.log(`依存を確かめたもの: ${files.length} 個`);
        process.exit(ok ? 0 : 1);
    '

    encoders=$(run /usr/local/bin/ffmpeg -hide_banner -encoders)
    want="libx264 libsvtav1 libx265 libopus aac mjpeg h264_vaapi av1_vaapi hevc_vaapi h264_v4l2m2m hevc_v4l2m2m"
    arch=$(docker image inspect -f '{{.Architecture}}' "$image")
    # NVIDIA の NVENC は amd64、Rockchip の MPP は arm64 だけ (Dockerfile の ffmpeg 段)。MPP の .so は上の ld.so の確かめに入る。
    # NVENC のドライバのライブラリはホストから差し込まれるもので、イメージには無い (ld.so の確かめにも入らない)
    [ "$arch" = amd64 ] && want="$want h264_nvenc av1_nvenc hevc_nvenc"
    [ "$arch" = arm64 ] && want="$want h264_rkmpp hevc_rkmpp"
    for e in $want; do
        grep -qw "$e" <<< "$encoders" || { echo "エンコーダがありません: $e" >&2; exit 1; }
    done
    # GPU の経路のフィルタ (hwenc.ts)。ランナーに GPU が無く通せないので、組み込まれているかだけ見る
    filters=$(run /usr/local/bin/ffmpeg -hide_banner -filters)
    for f in hwupload deinterlace_vaapi scale_vaapi; do
        grep -qw "$f" <<< "$filters" || { echo "フィルタがありません: $f" >&2; exit 1; }
    done
    # GPU の試しのエンコードの素材 (hwenc.ts)。lavfi の nullsrc からインタレの MPEG-2 の TS を作る
    ff -f lavfi -i nullsrc=s=256x256:r=30:d=0.2 -vf format=nv12 \
        -c:v mpeg2video -flags +ilme+ildct -f mpegts probe.ts
    ff -f lavfi -i testsrc2=size=1440x1080:rate=30000/1001:duration=3 \
        -f lavfi -i sine=frequency=1000:duration=3 \
        -c:v mpeg2video -flags +ilme+ildct -b:v 8M -c:a aac -ac 2 -f mpegts in.ts
    # **ffmpeg は denpa が使う部品だけで組んである** (Dockerfile の ffmpeg 段)。下は src/lib/server の
    # 経路を 1 つずつなぞったもので、部品が欠けていればここで落ちる。経路を足したら、ここにも足す
    run /usr/local/bin/ffprobe -v error -show_format -show_streams -of json in.ts > /dev/null
    run /usr/local/bin/ffprobe -v error -select_streams v -show_frames -read_intervals %+1 -of json in.ts > /dev/null
    # 録画のエンコード (encoder.ts)。H.264 は 2 ヶ国語の音声の分け方も通す
    ff -i in.ts -vf bwdif,scale=-2:720,setsar=1,format=yuv420p -c:v libx264 -preset ultrafast \
        -filter_complex "channelsplit[FL][FR];[FL]aformat=channel_layouts=mono[FLm];[FR]aformat=channel_layouts=mono[FRm]" \
        -map 0:v -map "[FLm]" -map "[FRm]" -c:a libopus -b:a 96k -f matroska h264.mkv
    ff -i in.ts -vf bwdif,scale=-2:720,format=yuv420p10le -c:v libsvtav1 -preset 12 \
        -c:a libopus -f matroska av1.mkv
    ff -i av1.mkv -f null -
    # エンコーダを測る (encode-measure.ts)。エンコードする回の `-benchmark` の行と、元と比べる回の xpsnr の輝度が読めるか
    bench=$(run /usr/local/bin/ffmpeg -hide_banner -nostdin -nostats -benchmark -y -i in.ts -map 0:v:0 -an -sn \
        -vf bwdif,format=yuv420p -c:v libx264 -preset ultrafast -f matroska measure.mkv 2>&1) || { echo "測るエンコードが失敗しました" >&2; echo "$bench" >&2; exit 1; }
    for want in "bench: utime=" "bench: maxrss="; do
        grep -qF "$want" <<< "$bench" || { echo "-benchmark の行がありません: $want" >&2; echo "$bench" >&2; exit 1; }
    done
    xpsnr=$(run /usr/local/bin/ffmpeg -hide_banner -nostdin -nostats -i in.ts -i measure.mkv \
        -filter_complex "[0:v:0]bwdif,format=yuv420p,settb=1/1,setpts=N[r];[1:v:0]format=yuv420p,settb=1/1,setpts=N[d];[r][d]xpsnr" -f null - 2>&1) || { echo "xpsnr で比べられませんでした" >&2; echo "$xpsnr" >&2; exit 1; }
    grep -qE "XPSNR +y: *[0-9]" <<< "$xpsnr" || { echo "xpsnr の値がありません" >&2; echo "$xpsnr" >&2; exit 1; }
    # ライブと録画の変換 (live.ts・playback.ts)。fMP4、主音声だけ、H.264 の mkv の変換、音声だけ
    ff -i in.ts -vf bwdif=mode=send_frame -af "pan=stereo|c0=c0|c1=c0" -c:v libx264 -preset ultrafast -g 60 \
        -c:a aac -b:a 256k -ac 2 -f mp4 -movflags frag_keyframe+empty_moov+default_base_moof live.mp4
    # AV1 を再生できない端末に送るライブの H.265 の引数 (libx265。GPU の H.265 と同じく hev1 で書かせる)
    ff -i in.ts -vf bwdif=mode=send_frame,format=yuv420p -c:v libx265 -preset ultrafast -tune zerolatency \
        -x265-params open-gop=0:repeat-headers=1:lookahead-slices=0:log-level=warning -tag:v hev1 -g 60 -c:a aac -b:a 256k -ac 2 \
        -f mp4 -movflags frag_keyframe+empty_moov+default_base_moof live-hevc.mp4
    # 4K の局のライブ (live.ts の uhdVideoArgs)。10 ビットの映像を縮めて、HLG を SDR に直す (HLG_TO_SDR)
    ff -f lavfi -i testsrc2=size=640x360:rate=60000/1001:duration=1 \
        -vf "format=yuv420p10le,scale=-2:180,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv,zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p" \
        -c:v libx264 -preset ultrafast -f mp4 uhd.mp4
    ff -ss 0.5 -i h264.mkv -c:v libx264 -preset ultrafast -c:a aac -ac 2 \
        -f mp4 -movflags frag_keyframe+empty_moov stream.mp4
    ff -i h264.mkv -vn -c:a aac -f adts audio.aac
    # ライブのソフトウェアの AV1・H.265 の段 3 (live.ts の softwareArgs。段 0 の引数に段の上限)。測るとき (encode-measure.ts) と同じく映像だけ。
    # SVT-AV1 の上限つきの crf (`-crf 37 -maxrate`) が `lookahead=0` でも効き、段 3 の 600k に収まるかを、動きの多い 10 秒で見る
    ff -f lavfi -i testsrc2=size=1440x1080:rate=30000/1001:duration=10 -vf noise=alls=40:allf=t \
        -c:v mpeg2video -flags +ilme+ildct -b:v 15M -f mpegts busy.ts
    ff -i busy.ts -map 0:v:0 -an -vf bwdif=mode=send_frame:deint=interlaced,fps=30000/1001,scale=-2:360 \
        -fpsmax 60000/1001 -c:v libsvtav1 -preset 12 -crf 37 -maxrate 600000 -g 30 -svtav1-params lookahead=0 \
        -f matroska rung3-av1.mkv
    rate=$(run /usr/local/bin/ffprobe -v error -show_entries format=bit_rate -of csv=p=0 rung3-av1.mkv)
    [ "$rate" -le 720000 ] || { echo "SVT-AV1 の段 3 が上限を超えました: ${rate} bit/s" >&2; exit 1; }
    ff -i busy.ts -map 0:v:0 -an -vf bwdif=mode=send_frame:deint=interlaced,fps=30000/1001,scale=-2:360 \
        -fpsmax 60000/1001 -c:v libx265 -preset ultrafast -tune zerolatency \
        -x265-params open-gop=0:repeat-headers=1:lookahead-slices=0:log-level=warning -crf 28 -maxrate:v 600000 -bufsize:v 600000 \
        -g 30 -tag:v hev1 -f matroska rung3-hevc.mkv
    # CM のチャプターを書き足す (cm.ts の chapterArgs)。H.264 の mkv にそのまま写して付ける
    run /usr/local/bin/bun -e '
        await Bun.write("chapters.txt", ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=A\n");
    '
    ff -i h264.mkv -i chapters.txt -map 0 -map_chapters 1 -c copy -f matroska chapters.mkv
    # 途中から現れる音声 (late-audio.ts の lateAudioArgs) を音声だけにし、チャプターと一緒に足す (chapterArgs の extra)。
    # in.ts の音声の PID は mpegts の muxer の既定の 0x101 (257)、先頭の時刻は 1.4 秒。h264.mkv の音声は左右に割った 2 本なので、足す音声は a:2
    # 本物は 1 つ目の出力をパイプで渡す。渡す間は 1 時間 (PIPE_SHIFT) を足しておく
    ff -copyts -itsoffset 3598.600000 -skip_initial_bytes 0 -i in.ts -map 0:i:257 \
        -ar 48000 -ac 2 -c:a pcm_s16le -f matroska late-pcm.mka
    ff -copyts -itsoffset -3600 -f matroska -i late-pcm.mka -map 0:a:0 \
        -af aresample=async=1:first_pts=0 -c:a libopus -b:a 256k -f matroska late.mka
    ff -copyts -i h264.mkv -i chapters.txt -i late.mka -map "0:v?" -map "0:a?" -map 2:a -map "0:s?" \
        -map_chapters 1 -metadata:s:a:2 title=副音声 -c copy -f matroska late.mkv
    # サムネイル (metadata.ts) と、それを切り抜きに見立てた AVIF (clips.ts)
    ff -ss 1 -i in.ts -vf field=top,thumbnail,scale=320:-2,setsar=1 -frames:v 1 thumb.jpg
    # 切り抜きを受けたときの、読めるかだけの確かめ (clips.ts の readableArgs)
    ff -xerror -i thumb.jpg -i thumb.jpg -map 0:v:0 -map 1:v:0 -frames:v 1 -f null -
    ff -i thumb.jpg -map_metadata -1 \
        -filter_complex "[0:v:0]split[a][b];[a]scale=w=trunc(iw/2)*2:h=trunc(ih/2)*2:out_color_matrix=bt709:out_range=full,format=yuv420p[full];[b]scale=w='min(160,trunc(iw/2)*2)':h=-2:out_color_matrix=bt709:out_range=full,format=yuv420p[small]" \
        -map "[full]" -frames:v 1 -c:v libsvtav1 -preset 8 -crf 30 -svtav1-params avif=1 -f avif full.avif \
        -map "[small]" -frames:v 1 -c:v libsvtav1 -preset 8 -crf 30 -svtav1-params avif=1 -f avif small.avif
    # 字幕・コメントを重ねた切り抜き (clips.ts の overlay)。本番の重ねは透明な PNG だが、イメージには PNG の
    # エンコーダが無いので、lavfi の RGBA の 1 枚を重ねに見立てる
    ff -i thumb.jpg -f lavfi -i testsrc2=size=320x180,format=rgba -map_metadata -1 \
        -filter_complex "[0:v:0][1:v:0]overlay=format=rgb[l1];[l1]split[a][b];[a]scale=w=trunc(iw/2)*2:h=trunc(ih/2)*2:out_color_matrix=bt709:out_range=full,format=yuv420p[full];[b]scale=w='min(160,trunc(iw/2)*2)':h=-2:out_color_matrix=bt709:out_range=full,format=yuv420p[small]" \
        -map "[full]" -frames:v 1 -c:v libsvtav1 -preset 8 -crf 30 -svtav1-params avif=1 -f avif layered.avif \
        -map "[small]" -frames:v 1 -c:v libsvtav1 -preset 8 -crf 30 -svtav1-params avif=1 -f avif layered-small.avif
    # コマ数の見分け方 (src/lib/server/fps.ts)。テレシネ・60i・30p の合成の映像で、判定が分かれるか。
    # イメージには src が無いので、チェックアウトを読み取り専用で渡す (fps.ts はほかのモジュールを読まない)
    docker run --rm "${bun[@]}" -v "$PWD:/src:ro" -v "$work:/work" -w /work --entrypoint /usr/local/bin/bun "$image" \
        /src/scripts/fps-smoke.ts /work
    # CM 検出の引数と読み取り (@danything/arib の cm-scan・logo-scan) を、イメージの ffmpeg で通す。書き出しの形が変わったら落ちる。
    # FFMPEG を渡すので、ffmpeg が見つからずにテストが外れることは無い
    docker run --rm "${bun[@]}" -v "$PWD:/src:ro" -w /src -e FFMPEG=/usr/local/bin/ffmpeg --entrypoint /usr/local/bin/bun "$image" \
        test ./packages/arib/src/cm-scan-ffmpeg.test.ts
    run /usr/local/bin/bun -e '
        for (const name of ["in.ts", "h264.mkv", "av1.mkv", "live.mp4", "uhd.mp4", "stream.mp4", "audio.aac", "chapters.mkv", "late.mka", "late.mkv", "thumb.jpg", "full.avif", "small.avif", "layered.avif", "layered-small.avif"]) {
            const size = Bun.file(name).size;
            console.log(`${name}: ${size} バイト`);
            if (size === 0) process.exit(1);
        }
    '

    # 本番と同じ入口 (CMD) で起こして、DB まで触る /api/health が答えるか。
    # /api/health が見るのは DB だけで、エージェントもチューナーも要らない
    # (自動の処理はエージェントに繋がらなくても起動は止めない)
    docker run -d --name denpa-smoke -p 3000:3000 "$image" > /dev/null
    wait_for localhost:3000/api/health 60 && exit 0
    docker logs denpa-smoke
    echo "denpa が答えません" >&2
    exit 1
    ;;
denpa-agent)
    # 起こして HTTPS で待ち受けるか (機材は無いので、チューナーは自動検出で空)。API は組んだ denpa
    # (クライアント証明書) にしか答えないので、鍵と合言葉を作って組むための URL をログに出すところまでを見る
    docker run -d --name agent-smoke "$image" > /dev/null
    trap 'rm -rf "$bun_dir"; docker logs agent-smoke; docker rm -f agent-smoke > /dev/null' EXIT
    wait_log agent-smoke "#pair=" 30 && exit 0
    echo "エージェントが組むための URL を出しません" >&2
    exit 1
    ;;
denpa-aio)
    # 入口 (aio-entrypoint.ts) が本体とエージェントの両方を起こすか。中身の ffmpeg などは
    # 本体のイメージそのままなので、ここでは起動だけを見る。バージョンを渡されたら、
    # release.Dockerfile で足したバージョンを本体が読めているかも見る
    want_version=${3:-}
    # エージェントが https で読む libssl は、本体の土台 (base-nossl) に無くエージェントから写したもの
    # (.github/aio.Dockerfile)。dlopen で読むので起動しただけでは分からず、ld.so に依存を解かせる
    docker run --rm "${bun[@]}" --entrypoint /usr/local/bin/bun "$image" -e '
        const x64 = process.arch === "x64";
        const lib = x64 ? "/usr/lib/x86_64-linux-gnu" : "/usr/lib/aarch64-linux-gnu";
        const ld = x64 ? "/lib64/ld-linux-x86-64.so.2" : "/lib/ld-linux-aarch64.so.1";
        for (const name of ["libssl.so.3", "libcrypto.so.3", "libzstd.so.1"]) {
            const r = Bun.spawnSync([ld, "--list", `${lib}/${name}`]);
            const out = r.stdout.toString() + r.stderr.toString();
            if (r.exitCode !== 0 || out.includes("not found")) { console.error(`使えません: ${name}\n${out}`); process.exit(1); }
        }
    '
    docker run -d --name aio-smoke -p 3000:3000 "$image" > /dev/null
    trap 'rm -rf "$bun_dir"; docker logs aio-smoke; docker rm -f aio-smoke > /dev/null' EXIT
    health=$(wait_for localhost:3000/api/health 60) || { echo "denpa が答えません" >&2; exit 1; }
    # 入口が作った合言葉で、denpa がエージェントと組めたか (エージェントのログ。docs/agent.md)
    wait_log aio-smoke "と組みました" 60 || { echo "denpa がエージェントと組めません" >&2; exit 1; }
    echo "$health"
    if [ -n "$want_version" ] && ! grep -qF "\"version\":\"$want_version\"" <<< "$health"; then
        echo "バージョンが $want_version になっていません" >&2
        exit 1
    fi
    exit 0
    ;;
*)
    echo "知らないイメージ: $name" >&2
    exit 1
    ;;
esac
