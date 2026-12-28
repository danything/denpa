#!/usr/bin/env python3
"""VMAF / VMAF NEG / SSIM / CAMBI を計測し、x264 基準と比較・判定する独立スクリプト。

denpa PR #3998 の評価指標 (VMAF・VMAF NEG の平均と下位 1%、SSIM 平均、CAMBI 平均、
およびファイルサイズ比) を libvmaf 入りの ffmpeg で 1 回の実行にまとめて計測し、
基準エンコード出力 (x264 crf 23) と評価対象 (NVENC など) を比較して合否を判定する。

外部ライブラリには依存せず、Python 3 標準ライブラリと libvmaf 対応の ffmpeg / ffprobe のみで動く。

使い方:
  # 1. 3 本の動画を渡して一括で計測・判定する (キャッシュ再利用にも対応)
  python3 scripts/eval-vmaf.py compare \\
    --ref ref.mkv --base x264.mkv --target nvenc.mkv \\
    --cache-dir .vmaf-cache --markdown

  # 2. 2 本の動画 (エンコード済み + リファレンス) を単体計測して JSON へ保存する
  python3 scripts/eval-vmaf.py measure \\
    --ref ref.mkv --dist x264.mkv -o cache/x264.json

  # 3. 保存済みの計測 JSON 同士で判定する
  python3 scripts/eval-vmaf.py judge \\
    --base cache/x264.json --target cache/nvenc.json --markdown
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timezone
from fractions import Fraction
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1

DEFAULT_VMAF_MEAN_MIN_DIFF = -1.0
DEFAULT_VMAF_P1_MIN_DIFF = -2.0
DEFAULT_VMAF_NEG_MEAN_MIN_DIFF = -1.0
DEFAULT_VMAF_NEG_P1_MIN_DIFF = -2.0
DEFAULT_SSIM_WARN_DIFF = -0.005
DEFAULT_CAMBI_WARN_DIFF = 0.5
DEFAULT_MAX_SIZE_RATIO = 1.0


class EvalError(RuntimeError):
    """実行時の設定・検証・外部コマンド失敗を表すエラー。"""


@dataclass(frozen=True)
class Thresholds:
    vmaf_mean_min_diff: float = DEFAULT_VMAF_MEAN_MIN_DIFF
    vmaf_p1_min_diff: float = DEFAULT_VMAF_P1_MIN_DIFF
    vmaf_neg_mean_min_diff: float = DEFAULT_VMAF_NEG_MEAN_MIN_DIFF
    vmaf_neg_p1_min_diff: float = DEFAULT_VMAF_NEG_P1_MIN_DIFF
    ssim_warn_diff: float = DEFAULT_SSIM_WARN_DIFF
    cambi_warn_diff: float = DEFAULT_CAMBI_WARN_DIFF
    max_size_ratio: float = DEFAULT_MAX_SIZE_RATIO


def escape_filter_value(value: str) -> str:
    """ffmpeg のフィルタオプション値として安全な形式へエスケープする。"""
    escaped = value.replace("\\", "\\\\")
    for ch in (":", "'", ",", ";", "[", "]"):
        escaped = escaped.replace(ch, f"\\{ch}")
    return escaped


def parse_fraction(raw: str | None) -> float | None:
    """'30000/1001' のような分数文字列を float へ変換する。"""
    if not raw or raw in ("0/0", "N/A"):
        return None
    try:
        val = float(Fraction(raw))
    except (ValueError, ZeroDivisionError):
        return None
    return val if math.isfinite(val) and val > 0 else None


def parse_int(raw: Any) -> int | None:
    if raw is None or raw == "N/A":
        return None
    try:
        return int(raw)
    except (TypeError, ValueError):
        return None


def parse_float(raw: Any) -> float | None:
    if raw is None or raw == "N/A":
        return None
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    return val if math.isfinite(val) else None


def percentile_linear(values: list[float], q: float) -> float:
    """線形補間 (R-7 法、NumPy percentile 相当) で q パーセンタイルを求める。"""
    if not values:
        raise EvalError("パーセンタイルを計算する対象フレームが空です。")
    if not (0.0 <= q <= 100.0):
        raise ValueError(f"パーセンタイル q は 0〜100 の範囲で指定してください: {q}")
    ordered = sorted(values)
    n = len(ordered)
    if n == 1:
        return float(ordered[0])
    pos = (q / 100.0) * (n - 1)
    lo = math.floor(pos)
    hi = math.ceil(pos)
    if lo == hi:
        return float(ordered[lo])
    frac = pos - lo
    return ordered[lo] * (1.0 - frac) + ordered[hi] * frac


def arithmetic_mean(values: list[float]) -> float:
    if not values:
        raise EvalError("平均を計算する対象フレームが空です。")
    return math.fsum(values) / len(values)


def resolve_tool(name: str, env_var: str, override: str | None) -> str:
    candidate = override or os.environ.get(env_var) or name
    found = shutil.which(candidate)
    if found:
        return found
    if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
        return candidate
    raise EvalError(
        f"{name} が見つかりません: {candidate!r}\n"
        f"環境変数 {env_var} または --{name} で libvmaf 対応のバイナリを指定してください。\n"
        "Nix 環境では次の形式で実行できます:\n"
        "  nix-shell -p ffmpeg-full --run 'python3 scripts/eval-vmaf.py ...'"
    )


def ensure_libvmaf(ffmpeg_bin: str) -> None:
    """指定された ffmpeg が libvmaf フィルタを持つか確認する。"""
    proc = subprocess.run(
        [ffmpeg_bin, "-hide_banner", "-v", "error", "-h", "filter=libvmaf"],
        capture_output=True,
        text=True,
        check=False,
    )
    combined = f"{proc.stdout}\n{proc.stderr}"
    if proc.returncode != 0 or "Unknown filter 'libvmaf'" in combined or "Filter libvmaf" not in combined:
        raise EvalError(
            f"指定された ffmpeg に libvmaf フィルタがありません: {ffmpeg_bin}\n"
            "libvmaf 有効な ffmpeg を --ffmpeg または環境変数 FFMPEG で指定してください。\n"
            "Nix 環境では次の形式で実行できます:\n"
            "  nix-shell -p ffmpeg-full --run 'python3 scripts/eval-vmaf.py ...'"
        )


def probe_video(ffprobe_bin: str, path: Path) -> dict[str, Any]:
    """ffprobe で映像ストリームの解像度・フレーム数・ファイルサイズを取得する。"""
    if not path.is_file():
        raise EvalError(f"動画ファイルが見つかりません: {path}")
    file_size = path.stat().st_size
    if file_size == 0:
        raise EvalError(f"動画ファイルが空です: {path}")

    proc = subprocess.run(
        [
            ffprobe_bin,
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-count_packets",
            "-show_entries",
            "stream=codec_name,width,height,pix_fmt,sample_aspect_ratio,avg_frame_rate,r_frame_rate,nb_frames,nb_read_packets",
            "-show_entries",
            "format=size,duration,bit_rate",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise EvalError(f"ffprobe に失敗しました ({path}): {proc.stderr.strip()}")

    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise EvalError(f"ffprobe の出力を JSON として解釈できませんでした ({path}): {exc}") from exc

    streams = data.get("streams") or []
    if not streams:
        raise EvalError(f"映像ストリームが見つかりません: {path}")

    s = streams[0]
    fmt = data.get("format") or {}
    width = parse_int(s.get("width"))
    height = parse_int(s.get("height"))
    if width is None or height is None or width <= 0 or height <= 0:
        raise EvalError(f"解像度を取得できませんでした: {path}")

    fps = parse_fraction(s.get("avg_frame_rate")) or parse_fraction(s.get("r_frame_rate"))
    nb_frames = parse_int(s.get("nb_frames"))
    nb_read_packets = parse_int(s.get("nb_read_packets"))
    frame_count = nb_frames if nb_frames is not None and nb_frames > 0 else nb_read_packets

    return {
        "path": str(path.resolve()),
        "name": path.name,
        "file_size": file_size,
        "codec_name": s.get("codec_name"),
        "width": width,
        "height": height,
        "pix_fmt": s.get("pix_fmt"),
        "sample_aspect_ratio": s.get("sample_aspect_ratio"),
        "fps": fps,
        "duration": parse_float(fmt.get("duration")),
        "bit_rate": parse_float(fmt.get("bit_rate")),
        "nb_frames": nb_frames,
        "nb_read_packets": nb_read_packets,
        "frame_count": frame_count,
    }


def file_fingerprint(path: Path) -> dict[str, Any]:
    if not path.is_file():
        raise EvalError(f"ファイルが見つかりません: {path}")
    st = path.stat()
    return {
        "realpath": str(path.resolve()),
        "size": st.st_size,
        "mtime_ns": st.st_mtime_ns,
    }


def build_fingerprint(dist_path: Path, ref_path: Path, ref_vf: str | None) -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "dist": file_fingerprint(dist_path),
        "ref": file_fingerprint(ref_path),
        "ref_vf": ref_vf or "",
    }


def default_cache_path(cache_dir: Path, dist_path: Path, ref_path: Path, ref_vf: str | None) -> Path:
    key_obj = {
        "schema_version": SCHEMA_VERSION,
        "dist": str(dist_path.resolve()),
        "ref": str(ref_path.resolve()),
        "ref_vf": ref_vf or "",
    }
    digest = hashlib.sha256(json.dumps(key_obj, sort_keys=True).encode("utf-8")).hexdigest()[:12]
    safe_stem = "".join(ch if ch.isalnum() or ch in ("-", "_", ".") else "_" for ch in dist_path.stem)
    return cache_dir / f"{safe_stem}-{digest}.json"


def summarize_metric(
    frame_entries: list[tuple[int, float]],
    fps: float | None,
    *,
    higher_is_better: bool,
    include_p1: bool,
    pooled_mean: float | None = None,
) -> dict[str, Any]:
    values = [v for _, v in frame_entries]
    mean_val = arithmetic_mean(values)
    min_frame, min_val = min(frame_entries, key=lambda x: x[1])
    max_frame, max_val = max(frame_entries, key=lambda x: x[1])
    worst_frame, worst_val = (min_frame, min_val) if higher_is_better else (max_frame, max_val)

    summary: dict[str, Any] = {
        "mean": mean_val,
        "min": min_val,
        "max": max_val,
        "worst_frame": {
            "frame": worst_frame,
            "time_sec": (worst_frame / fps) if fps else None,
            "score": worst_val,
        },
    }
    if include_p1:
        summary["p1"] = percentile_linear(values, 1.0)
        ordered = sorted(frame_entries, key=lambda x: x[1], reverse=not higher_is_better)
        summary["worst_5_frames"] = [
            {
                "frame": f_idx,
                "time_sec": (f_idx / fps) if fps else None,
                "score": score,
            }
            for f_idx, score in ordered[:5]
        ]
    if pooled_mean is not None:
        summary["libvmaf_pooled_mean"] = pooled_mean
    return summary


def run_measure(
    *,
    ffmpeg_bin: str,
    ffprobe_bin: str,
    dist_path: Path,
    ref_path: Path,
    ref_vf: str | None = None,
    label: str | None = None,
    threads: int | None = None,
    allow_frame_mismatch: bool = False,
    save_raw_vmaf: Path | None = None,
) -> dict[str, Any]:
    """dist と ref の 2 本を libvmaf で 1 回計測し、構造化結果を返す。"""
    dist_info = probe_video(ffprobe_bin, dist_path)
    ref_info = probe_video(ffprobe_bin, ref_path)

    warnings: list[str] = []

    if not ref_vf:
        if (dist_info["width"], dist_info["height"]) != (ref_info["width"], ref_info["height"]):
            raise EvalError(
                f"解像度が一致しません: dist={dist_info['width']}x{dist_info['height']} "
                f"({dist_path.name}), ref={ref_info['width']}x{ref_info['height']} ({ref_path.name})\n"
                "フィルタを通したリファレンス映像を渡すか、--ref-vf で前処理を指定してください。"
            )
        dist_frames = dist_info["frame_count"]
        ref_frames = ref_info["frame_count"]
        if dist_frames is not None and ref_frames is not None and dist_frames != ref_frames:
            msg = (
                f"フレーム数が一致しません: dist={dist_frames} ({dist_path.name}), "
                f"ref={ref_frames} ({ref_path.name})"
            )
            if not allow_frame_mismatch:
                raise EvalError(f"{msg}\n一致していない状態で続行する場合は --allow-frame-mismatch を指定してください。")
            warnings.append(msg)

    n_threads = threads if threads is not None and threads > 0 else max(1, os.cpu_count() or 1)

    with tempfile.TemporaryDirectory(prefix="eval-vmaf-") as tmpdir:
        raw_json_path = Path(tmpdir) / "vmaf.json"
        escaped_log_path = escape_filter_value(str(raw_json_path))

        # 入力順は libvmaf の仕様に従い、第 1 入力がエンコード済み映像 (dist)、第 2 入力がリファレンス (ref)。
        # コンテナ間の timebase 差で framesync がずれないよう、両入力に settb=1/1,setpts=N を適用する。
        dist_chain = "format=yuv420p,setsar=1,settb=1/1,setpts=N"
        ref_parts = []
        if ref_vf:
            ref_parts.append(ref_vf)
        ref_parts.extend(["format=yuv420p", "setsar=1", "settb=1/1", "setpts=N"])
        ref_chain = ",".join(ref_parts)

        libvmaf_opts = (
            "model='version=vmaf_v0.6.1\\:name=vmaf|version=vmaf_v0.6.1neg\\:name=vmaf_neg'"
            ":feature='name=float_ssim|name=cambi'"
            ":log_fmt=json"
            f":log_path={escaped_log_path}"
            f":n_threads={n_threads}"
            ":eof_action=endall"
            ":shortest=1"
        )
        filter_complex = f"[0:v:0]{dist_chain}[dist];[1:v:0]{ref_chain}[ref];[dist][ref]libvmaf={libvmaf_opts}"

        cmd = [
            ffmpeg_bin,
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-i",
            str(dist_path),
            "-i",
            str(ref_path),
            "-lavfi",
            filter_complex,
            "-f",
            "null",
            "-",
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            raise EvalError(
                f"ffmpeg の libvmaf 計測に失敗しました (終了コード {proc.returncode}):\n"
                f"{proc.stderr.strip()}"
            )
        if not raw_json_path.is_file():
            raise EvalError("libvmaf のログ JSON が生成されませんでした。")

        if save_raw_vmaf is not None:
            save_raw_vmaf.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(raw_json_path, save_raw_vmaf)

        try:
            raw = json.loads(raw_json_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise EvalError(f"libvmaf ログ JSON の読み込みに失敗しました: {exc}") from exc

    frames = raw.get("frames")
    if not isinstance(frames, list) or not frames:
        raise EvalError("libvmaf ログ JSON にフレームごとの計測値が含まれていません。")

    evaluated_frames = len(frames)
    if not ref_vf:
        expected_frames = dist_info["frame_count"]
        if expected_frames is not None and evaluated_frames != expected_frames:
            msg = f"評価フレーム数 ({evaluated_frames}) が入力のフレーム数 ({expected_frames}) と一致しません。"
            if not allow_frame_mismatch:
                raise EvalError(f"{msg}\n続行する場合は --allow-frame-mismatch を指定してください。")
            warnings.append(msg)

    required_keys = ("vmaf", "vmaf_neg", "float_ssim", "cambi")
    series: dict[str, list[tuple[int, float]]] = {k: [] for k in required_keys}
    for idx, frame in enumerate(frames):
        frame_num = parse_int(frame.get("frameNum"))
        if frame_num is None:
            frame_num = idx
        metrics = frame.get("metrics") or {}
        for key in required_keys:
            val = parse_float(metrics.get(key))
            if val is None:
                raise EvalError(
                    f"フレーム {frame_num} に指標 '{key}' の有効な数値がありません。"
                    f"取得キー: {sorted(metrics.keys())}"
                )
            series[key].append((frame_num, val))

    pooled = raw.get("pooled_metrics") or {}
    fps = dist_info["fps"] or ref_info["fps"]

    def pooled_mean_of(key: str) -> float | None:
        entry = pooled.get(key)
        return parse_float(entry.get("mean")) if isinstance(entry, dict) else None

    result: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "measured_at": datetime.now(timezone.utc).isoformat(),
        "label": label or dist_path.stem,
        "libvmaf_version": raw.get("version"),
        "source_fingerprint": build_fingerprint(dist_path, ref_path, ref_vf),
        "dist": dist_info,
        "ref": ref_info,
        "ref_vf": ref_vf or "",
        "frames_evaluated": evaluated_frames,
        "warnings": warnings,
        "metrics": {
            "vmaf": summarize_metric(
                series["vmaf"],
                fps,
                higher_is_better=True,
                include_p1=True,
                pooled_mean=pooled_mean_of("vmaf"),
            ),
            "vmaf_neg": summarize_metric(
                series["vmaf_neg"],
                fps,
                higher_is_better=True,
                include_p1=True,
                pooled_mean=pooled_mean_of("vmaf_neg"),
            ),
            "float_ssim": summarize_metric(
                series["float_ssim"],
                fps,
                higher_is_better=True,
                include_p1=False,
                pooled_mean=pooled_mean_of("float_ssim"),
            ),
            "cambi": summarize_metric(
                series["cambi"],
                fps,
                higher_is_better=False,
                include_p1=False,
                pooled_mean=pooled_mean_of("cambi"),
            ),
        },
    }
    return result


def write_json_atomic(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    try:
        tmp_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp_path, path)
    finally:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)


def load_measure_json(path: Path) -> dict[str, Any]:
    if not path.is_file():
        raise EvalError(f"計測 JSON が見つかりません: {path}")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise EvalError(f"計測 JSON を読み込めませんでした ({path}): {exc}") from exc

    if not isinstance(data, dict) or data.get("schema_version") != SCHEMA_VERSION:
        raise EvalError(f"未対応の計測 JSON 形式です ({path})。schema_version={data.get('schema_version')!r}")

    metrics = data.get("metrics")
    if not isinstance(metrics, dict):
        raise EvalError(f"計測 JSON に metrics がありません: {path}")
    for key in ("vmaf", "vmaf_neg", "float_ssim", "cambi"):
        if key not in metrics:
            raise EvalError(f"計測 JSON に指標 '{key}' がありません: {path}")
    return data


def load_or_measure(
    *,
    video_path: Path | None,
    json_path: Path | None,
    cache_path: Path | None,
    cache_dir: Path | None,
    ref_path: Path | None,
    ref_vf: str | None,
    label: str | None,
    ffmpeg_bin: str | None,
    ffprobe_bin: str | None,
    threads: int | None,
    allow_frame_mismatch: bool,
    save_raw_vmaf: Path | None = None,
    role_name: str,
) -> tuple[dict[str, Any], str]:
    """既存 JSON・キャッシュ・新規計測のいずれかから計測結果を返す。"""
    if json_path is not None:
        data = load_measure_json(json_path)
        if label:
            data = dict(data, label=label)
        return data, f"json:{json_path}"

    if video_path is None:
        raise EvalError(f"{role_name} には動画または JSON を指定してください。")
    if ref_path is None:
        raise EvalError(f"{role_name} を計測するには --ref が必要です。")

    effective_cache = cache_path
    if effective_cache is None and cache_dir is not None:
        effective_cache = default_cache_path(cache_dir, video_path, ref_path, ref_vf)

    expected_fp = build_fingerprint(video_path, ref_path, ref_vf)

    if effective_cache is not None and effective_cache.is_file() and save_raw_vmaf is None:
        try:
            cached = load_measure_json(effective_cache)
            if cached.get("source_fingerprint") == expected_fp:
                print(f"[cache hit] {role_name}: {effective_cache}", file=sys.stderr)
                if label:
                    cached = dict(cached, label=label)
                return cached, f"cache:{effective_cache}"
            print(f"[cache stale] {role_name}: 入力が更新されたため再測定します ({effective_cache})", file=sys.stderr)
        except EvalError:
            print(f"[cache invalid] {role_name}: キャッシュが読めないため再測定します ({effective_cache})", file=sys.stderr)

    assert ffmpeg_bin is not None and ffprobe_bin is not None
    print(f"[measure] {role_name}: {video_path.name} vs {ref_path.name}", file=sys.stderr)
    measured = run_measure(
        ffmpeg_bin=ffmpeg_bin,
        ffprobe_bin=ffprobe_bin,
        dist_path=video_path,
        ref_path=ref_path,
        ref_vf=ref_vf,
        label=label,
        threads=threads,
        allow_frame_mismatch=allow_frame_mismatch,
        save_raw_vmaf=save_raw_vmaf,
    )
    if effective_cache is not None:
        write_json_atomic(effective_cache, measured)
        print(f"[cache saved] {role_name}: {effective_cache}", file=sys.stderr)
    return measured, "measured"


def evaluate_comparison(
    base: dict[str, Any],
    target: dict[str, Any],
    thresholds: Thresholds,
    *,
    base_label: str | None = None,
    target_label: str | None = None,
) -> dict[str, Any]:
    """base (x264) と target (NVENC 等) の計測結果を比較して合否を判定する。"""
    bm = base["metrics"]
    tm = target["metrics"]

    b_vmaf_mean = float(bm["vmaf"]["mean"])
    t_vmaf_mean = float(tm["vmaf"]["mean"])
    d_vmaf_mean = t_vmaf_mean - b_vmaf_mean

    b_vmaf_p1 = float(bm["vmaf"]["p1"])
    t_vmaf_p1 = float(tm["vmaf"]["p1"])
    d_vmaf_p1 = t_vmaf_p1 - b_vmaf_p1

    b_neg_mean = float(bm["vmaf_neg"]["mean"])
    t_neg_mean = float(tm["vmaf_neg"]["mean"])
    d_neg_mean = t_neg_mean - b_neg_mean

    b_neg_p1 = float(bm["vmaf_neg"]["p1"])
    t_neg_p1 = float(tm["vmaf_neg"]["p1"])
    d_neg_p1 = t_neg_p1 - b_neg_p1

    b_ssim = float(bm["float_ssim"]["mean"])
    t_ssim = float(tm["float_ssim"]["mean"])
    d_ssim = t_ssim - b_ssim

    b_cambi = float(bm["cambi"]["mean"])
    t_cambi = float(tm["cambi"]["mean"])
    d_cambi = t_cambi - b_cambi

    b_size = int(base["dist"]["file_size"])
    t_size = int(target["dist"]["file_size"])
    size_ratio = (t_size / b_size) if b_size > 0 else None

    checks = [
        {
            "id": "vmaf_mean",
            "name": "VMAF 平均",
            "kind": "hard",
            "base": b_vmaf_mean,
            "target": t_vmaf_mean,
            "diff": d_vmaf_mean,
            "threshold": f">= {thresholds.vmaf_mean_min_diff:+.2f}",
            "status": "PASS" if d_vmaf_mean >= thresholds.vmaf_mean_min_diff else "FAIL",
        },
        {
            "id": "vmaf_p1",
            "name": "VMAF 下位 1%",
            "kind": "hard",
            "base": b_vmaf_p1,
            "target": t_vmaf_p1,
            "diff": d_vmaf_p1,
            "threshold": f">= {thresholds.vmaf_p1_min_diff:+.2f}",
            "status": "PASS" if d_vmaf_p1 >= thresholds.vmaf_p1_min_diff else "FAIL",
        },
        {
            "id": "vmaf_neg_mean",
            "name": "VMAF NEG 平均",
            "kind": "hard",
            "base": b_neg_mean,
            "target": t_neg_mean,
            "diff": d_neg_mean,
            "threshold": f">= {thresholds.vmaf_neg_mean_min_diff:+.2f}",
            "status": "PASS" if d_neg_mean >= thresholds.vmaf_neg_mean_min_diff else "FAIL",
        },
        {
            "id": "vmaf_neg_p1",
            "name": "VMAF NEG 下位 1%",
            "kind": "hard",
            "base": b_neg_p1,
            "target": t_neg_p1,
            "diff": d_neg_p1,
            "threshold": f">= {thresholds.vmaf_neg_p1_min_diff:+.2f}",
            "status": "PASS" if d_neg_p1 >= thresholds.vmaf_neg_p1_min_diff else "FAIL",
        },
        {
            "id": "ssim_mean",
            "name": "SSIM 平均",
            "kind": "soft",
            "base": b_ssim,
            "target": t_ssim,
            "diff": d_ssim,
            "threshold": f">= {thresholds.ssim_warn_diff:+.4f} (WARN 目安)",
            "status": "OK" if d_ssim >= thresholds.ssim_warn_diff else "WARN",
        },
        {
            "id": "cambi_mean",
            "name": "CAMBI 平均",
            "kind": "soft",
            "base": b_cambi,
            "target": t_cambi,
            "diff": d_cambi,
            "threshold": f"<= {thresholds.cambi_warn_diff:+.2f} (WARN 目安・低いほど良好)",
            "status": "OK" if d_cambi <= thresholds.cambi_warn_diff else "WARN",
        },
        {
            "id": "size_ratio",
            "name": "ファイルサイズ",
            "kind": "soft",
            "base": b_size,
            "target": t_size,
            "ratio": size_ratio,
            "threshold": f"<= {thresholds.max_size_ratio:.2f} 倍 (WARN 目安)",
            "status": "OK" if (size_ratio is not None and size_ratio <= thresholds.max_size_ratio) else "WARN",
        },
    ]

    consistency_warnings: list[str] = []
    if base.get("frames_evaluated") != target.get("frames_evaluated"):
        consistency_warnings.append(
            f"評価フレーム数が一致しません: base={base.get('frames_evaluated')}, target={target.get('frames_evaluated')}"
        )
    b_res = (base["dist"].get("width"), base["dist"].get("height"))
    t_res = (target["dist"].get("width"), target["dist"].get("height"))
    if b_res != t_res:
        consistency_warnings.append(f"解像度が一致しません: base={b_res[0]}x{b_res[1]}, target={t_res[0]}x{t_res[1]}")
    b_ref = base.get("ref", {}).get("path")
    t_ref = target.get("ref", {}).get("path")
    if b_ref and t_ref and b_ref != t_ref:
        consistency_warnings.append(f"リファレンス映像のパスが異なります: base={b_ref}, target={t_ref}")
    if (base.get("ref_vf") or "") != (target.get("ref_vf") or ""):
        consistency_warnings.append(
            f"リファレンス前処理フィルタが異なります: base={base.get('ref_vf')!r}, target={target.get('ref_vf')!r}"
        )

    failures = [c for c in checks if c["status"] == "FAIL"]
    warns = [c for c in checks if c["status"] == "WARN"]

    if failures:
        verdict = "FAIL"
    elif warns or consistency_warnings:
        verdict = "WARN"
    else:
        verdict = "PASS"

    return {
        "schema_version": SCHEMA_VERSION,
        "verdict": verdict,
        "base_label": base_label or base.get("label") or base["dist"]["name"],
        "target_label": target_label or target.get("label") or target["dist"]["name"],
        "frames_evaluated": {
            "base": base.get("frames_evaluated"),
            "target": target.get("frames_evaluated"),
        },
        "resolution": f"{t_res[0]}x{t_res[1]}",
        "thresholds": {
            "vmaf_mean_min_diff": thresholds.vmaf_mean_min_diff,
            "vmaf_p1_min_diff": thresholds.vmaf_p1_min_diff,
            "vmaf_neg_mean_min_diff": thresholds.vmaf_neg_mean_min_diff,
            "vmaf_neg_p1_min_diff": thresholds.vmaf_neg_p1_min_diff,
            "ssim_warn_diff": thresholds.ssim_warn_diff,
            "cambi_warn_diff": thresholds.cambi_warn_diff,
            "max_size_ratio": thresholds.max_size_ratio,
        },
        "checks": checks,
        "consistency_warnings": consistency_warnings,
        "worst_frames": {
            "base": {
                "vmaf": bm["vmaf"]["worst_frame"],
                "vmaf_neg": bm["vmaf_neg"]["worst_frame"],
                "cambi": bm["cambi"]["worst_frame"],
            },
            "target": {
                "vmaf": tm["vmaf"]["worst_frame"],
                "vmaf_neg": tm["vmaf_neg"]["worst_frame"],
                "cambi": tm["cambi"]["worst_frame"],
            },
        },
    }


def display_width(text: str) -> int:
    return sum(2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1 for ch in text)


def pad_left(text: str, width: int) -> str:
    return " " * max(0, width - display_width(text)) + text


def pad_right(text: str, width: int) -> str:
    return text + " " * max(0, width - display_width(text))


def escape_md_cell(text: str) -> str:
    return text.replace("|", "\\|").replace("\n", " ")


def fmt_mib(size_bytes: int) -> str:
    return f"{size_bytes / (1024 * 1024):.2f} MiB"


def fmt_worst(entry: dict[str, Any], precision: int = 2) -> str:
    frame = entry["frame"]
    score = entry["score"]
    t = entry.get("time_sec")
    if t is not None:
        return f"frame {frame} ({t:.2f}s): {score:.{precision}f}"
    return f"frame {frame}: {score:.{precision}f}"


def format_measure_text(result: dict[str, Any]) -> str:
    m = result["metrics"]
    d = result["dist"]
    lines = [
        f"対象: {result['label']} ({d['name']})",
        f"リファレンス: {result['ref']['name']}" + (f" (ref-vf: {result['ref_vf']})" if result.get("ref_vf") else ""),
        f"解像度: {d['width']}x{d['height']} / 評価フレーム数: {result['frames_evaluated']} / サイズ: {fmt_mib(d['file_size'])}",
        "",
        f"  {pad_right('VMAF 平均', 18)}: {m['vmaf']['mean']:.4f}",
        f"  {pad_right('VMAF 下位 1%', 18)}: {m['vmaf']['p1']:.4f}  (最悪 {fmt_worst(m['vmaf']['worst_frame'])})",
        f"  {pad_right('VMAF NEG 平均', 18)}: {m['vmaf_neg']['mean']:.4f}",
        f"  {pad_right('VMAF NEG 下位 1%', 18)}: {m['vmaf_neg']['p1']:.4f}  (最悪 {fmt_worst(m['vmaf_neg']['worst_frame'])})",
        f"  {pad_right('SSIM 平均', 18)}: {m['float_ssim']['mean']:.6f}",
        f"  {pad_right('CAMBI 平均', 18)}: {m['cambi']['mean']:.4f}  (最大 {fmt_worst(m['cambi']['worst_frame'])})",
    ]
    for w in result.get("warnings") or []:
        lines.append(f"  [WARN] {w}")
    return "\n".join(lines)


def format_check_values(check: dict[str, Any]) -> tuple[str, str, str]:
    cid = check["id"]
    if cid in ("vmaf_mean", "vmaf_p1", "vmaf_neg_mean", "vmaf_neg_p1"):
        return f"{check['base']:.2f}", f"{check['target']:.2f}", f"{check['diff']:+.2f}"
    if cid == "ssim_mean":
        return f"{check['base']:.4f}", f"{check['target']:.4f}", f"{check['diff']:+.4f}"
    if cid == "cambi_mean":
        return f"{check['base']:.2f}", f"{check['target']:.2f}", f"{check['diff']:+.2f}"
    if cid == "size_ratio":
        ratio = check.get("ratio")
        ratio_str = f"{ratio:.2f} 倍" if ratio is not None else "N/A"
        return fmt_mib(check["base"]), fmt_mib(check["target"]), ratio_str
    return str(check["base"]), str(check["target"]), ""


def format_judgment_text(report: dict[str, Any]) -> str:
    lines = [
        f"判定: {report['verdict']}",
        f"基準 (base)  : {report['base_label']}",
        f"対象 (target): {report['target_label']}",
        f"解像度: {report['resolution']} / 評価フレーム数: base={report['frames_evaluated']['base']}, target={report['frames_evaluated']['target']}",
        "",
        f"{pad_right('指標', 18)} {pad_left('base', 12)} {pad_left('target', 12)} {pad_left('差分 / 比', 12)}  {pad_right('判定', 4)}  基準",
        "-" * 88,
    ]
    for c in report["checks"]:
        b_str, t_str, d_str = format_check_values(c)
        lines.append(
            f"{pad_right(c['name'], 18)} {pad_left(b_str, 12)} {pad_left(t_str, 12)} "
            f"{pad_left(d_str, 12)}  {pad_right(c['status'], 4)}  {c['threshold']}"
        )

    tw = report["worst_frames"]["target"]
    lines.extend(
        [
            "",
            "目視確認の目安 (target の最悪フレーム):",
            f"  VMAF 最小     : {fmt_worst(tw['vmaf'])}",
            f"  VMAF NEG 最小 : {fmt_worst(tw['vmaf_neg'])}",
            f"  CAMBI 最大    : {fmt_worst(tw['cambi'])}",
        ]
    )

    if report["consistency_warnings"]:
        lines.append("")
        lines.append("整合性の警告:")
        for w in report["consistency_warnings"]:
            lines.append(f"  - {w}")

    return "\n".join(lines)


def format_judgment_markdown(report: dict[str, Any]) -> str:
    b_label = escape_md_cell(report["base_label"])
    t_label = escape_md_cell(report["target_label"])
    lines = [
        f"判定: **{report['verdict']}** (`{t_label}` vs `{b_label}`、{report['resolution']}、{report['frames_evaluated']['target']} コマ)",
        "",
        f"| 指標 | {b_label} | {t_label} | 差分 / 比 | 判定 |",
        "| --- | ---: | ---: | ---: | :---: |",
    ]
    for c in report["checks"]:
        b_str, t_str, d_str = format_check_values(c)
        lines.append(f"| {c['name']} | {b_str} | {t_str} | {d_str} | {c['status']} |")

    if report["consistency_warnings"]:
        lines.append("")
        for w in report["consistency_warnings"]:
            lines.append(f"- 警告: {w}")

    return "\n".join(lines)


def format_judgment_markdown_row(report: dict[str, Any]) -> str:
    """docs/encode.md や比較一覧に追記しやすい 1 行 Markdown 表を返す。"""
    by_id = {c["id"]: c for c in report["checks"]}
    ratio = by_id["size_ratio"].get("ratio")
    ratio_str = f"{ratio:.2f} 倍" if ratio is not None else "N/A"
    header = (
        "| 対象 | VMAF 平均 (差) | VMAF 下位 1% (差) | VMAF NEG 平均 (差) | "
        "VMAF NEG 下位 1% (差) | SSIM 平均 (差) | CAMBI 平均 (差) | x264 比 | 判定 |"
    )
    sep = "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |"
    row = (
        f"| {escape_md_cell(report['target_label'])} "
        f"| {by_id['vmaf_mean']['target']:.2f} ({by_id['vmaf_mean']['diff']:+.2f}) "
        f"| {by_id['vmaf_p1']['target']:.2f} ({by_id['vmaf_p1']['diff']:+.2f}) "
        f"| {by_id['vmaf_neg_mean']['target']:.2f} ({by_id['vmaf_neg_mean']['diff']:+.2f}) "
        f"| {by_id['vmaf_neg_p1']['target']:.2f} ({by_id['vmaf_neg_p1']['diff']:+.2f}) "
        f"| {by_id['ssim_mean']['target']:.4f} ({by_id['ssim_mean']['diff']:+.4f}) "
        f"| {by_id['cambi_mean']['target']:.2f} ({by_id['cambi_mean']['diff']:+.2f}) "
        f"| {ratio_str} "
        f"| {report['verdict']} |"
    )
    return "\n".join([header, sep, row])


def add_tool_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--ffmpeg", default=None, help="ffmpeg のパス (未指定時は環境変数 FFMPEG または PATH の ffmpeg)")
    parser.add_argument("--ffprobe", default=None, help="ffprobe のパス (未指定時は環境変数 FFPROBE または PATH の ffprobe)")
    parser.add_argument("--threads", type=int, default=None, help="libvmaf のスレッド数 (既定: CPU コア数)")
    parser.add_argument(
        "--ref-vf",
        default=None,
        help="リファレンス側に追加適用する ffmpeg 映像フィルタ (未指定時は --ref をそのまま比較)",
    )
    parser.add_argument(
        "--allow-frame-mismatch",
        action="store_true",
        help="フレーム数が一致しない場合でもエラーにせず短い側に合わせて続行する",
    )


def add_judge_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--base-label", default=None, help="基準側 (base) の表示名")
    parser.add_argument("--target-label", default=None, help="評価対象 (target) の表示名")
    parser.add_argument(
        "--vmaf-mean-min-diff",
        type=float,
        default=DEFAULT_VMAF_MEAN_MIN_DIFF,
        help=f"VMAF 平均の許容下限差分 (既定: {DEFAULT_VMAF_MEAN_MIN_DIFF})",
    )
    parser.add_argument(
        "--vmaf-p1-min-diff",
        type=float,
        default=DEFAULT_VMAF_P1_MIN_DIFF,
        help=f"VMAF 下位 1%% の許容下限差分 (既定: {DEFAULT_VMAF_P1_MIN_DIFF})",
    )
    parser.add_argument(
        "--vmaf-neg-mean-min-diff",
        type=float,
        default=DEFAULT_VMAF_NEG_MEAN_MIN_DIFF,
        help=f"VMAF NEG 平均の許容下限差分 (既定: {DEFAULT_VMAF_NEG_MEAN_MIN_DIFF})",
    )
    parser.add_argument(
        "--vmaf-neg-p1-min-diff",
        type=float,
        default=DEFAULT_VMAF_NEG_P1_MIN_DIFF,
        help=f"VMAF NEG 下位 1%% の許容下限差分 (既定: {DEFAULT_VMAF_NEG_P1_MIN_DIFF})",
    )
    parser.add_argument(
        "--ssim-warn-diff",
        type=float,
        default=DEFAULT_SSIM_WARN_DIFF,
        help=f"SSIM 平均を WARN とする下限差分 (既定: {DEFAULT_SSIM_WARN_DIFF})",
    )
    parser.add_argument(
        "--cambi-warn-diff",
        type=float,
        default=DEFAULT_CAMBI_WARN_DIFF,
        help=f"CAMBI 平均を WARN とする上限増加量 (既定: {DEFAULT_CAMBI_WARN_DIFF})",
    )
    parser.add_argument(
        "--max-size-ratio",
        type=float,
        default=DEFAULT_MAX_SIZE_RATIO,
        help=f"x264 比ファイルサイズを WARN とする上限倍率 (既定: {DEFAULT_MAX_SIZE_RATIO})",
    )
    parser.add_argument(
        "--strict-warn",
        action="store_true",
        help="WARN 判定の場合も終了コード 1 を返す",
    )
    out_group = parser.add_mutually_exclusive_group()
    out_group.add_argument("--markdown", action="store_true", help="比較表を Markdown 形式で出力する")
    out_group.add_argument("--markdown-row", action="store_true", help="1 行サマリ表を Markdown 形式で出力する")
    out_group.add_argument("--json", action="store_true", help="判定結果を JSON 形式で出力する")


def build_thresholds(args: argparse.Namespace) -> Thresholds:
    return Thresholds(
        vmaf_mean_min_diff=args.vmaf_mean_min_diff,
        vmaf_p1_min_diff=args.vmaf_p1_min_diff,
        vmaf_neg_mean_min_diff=args.vmaf_neg_mean_min_diff,
        vmaf_neg_p1_min_diff=args.vmaf_neg_p1_min_diff,
        ssim_warn_diff=args.ssim_warn_diff,
        cambi_warn_diff=args.cambi_warn_diff,
        max_size_ratio=args.max_size_ratio,
    )


def emit_judgment(report: dict[str, Any], args: argparse.Namespace) -> int:
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    elif args.markdown:
        print(format_judgment_markdown(report))
    elif args.markdown_row:
        print(format_judgment_markdown_row(report))
    else:
        print(format_judgment_text(report))

    if report["verdict"] == "FAIL":
        return 1
    if report["verdict"] == "WARN" and args.strict_warn:
        return 1
    return 0


def cmd_measure(args: argparse.Namespace) -> int:
    ffmpeg_bin = resolve_tool("ffmpeg", "FFMPEG", args.ffmpeg)
    ffprobe_bin = resolve_tool("ffprobe", "FFPROBE", args.ffprobe)
    ensure_libvmaf(ffmpeg_bin)

    result = run_measure(
        ffmpeg_bin=ffmpeg_bin,
        ffprobe_bin=ffprobe_bin,
        dist_path=Path(args.dist),
        ref_path=Path(args.ref),
        ref_vf=args.ref_vf,
        label=args.label,
        threads=args.threads,
        allow_frame_mismatch=args.allow_frame_mismatch,
        save_raw_vmaf=Path(args.save_raw_vmaf) if args.save_raw_vmaf else None,
    )
    if args.output:
        out_path = Path(args.output)
        write_json_atomic(out_path, result)
        print(f"保存しました: {out_path}", file=sys.stderr)

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(format_measure_text(result))
    return 0


def cmd_judge(args: argparse.Namespace) -> int:
    base = load_measure_json(Path(args.base))
    target = load_measure_json(Path(args.target))
    report = evaluate_comparison(
        base,
        target,
        build_thresholds(args),
        base_label=args.base_label,
        target_label=args.target_label,
    )
    return emit_judgment(report, args)


def cmd_compare(args: argparse.Namespace) -> int:
    need_ffmpeg = False
    base_video = Path(args.base) if args.base else None
    base_json = Path(args.base_json) if args.base_json else None
    target_video = Path(args.target) if args.target else None
    target_json = Path(args.target_json) if args.target_json else None
    ref_path = Path(args.ref) if args.ref else None
    cache_dir = Path(args.cache_dir) if args.cache_dir else None
    base_cache = Path(args.base_cache) if args.base_cache else None
    target_cache = Path(args.target_cache) if args.target_cache else None

    # 計測が本当に必要な場合のみ ffmpeg / libvmaf を検証する (両方キャッシュヒットなら不要)。
    def will_measure(video: Path | None, js: Path | None, cpath: Path | None) -> bool:
        if js is not None:
            return False
        if video is None:
            return True
        if ref_path is None:
            return True
        eff = cpath or (default_cache_path(cache_dir, video, ref_path, args.ref_vf) if cache_dir else None)
        if eff is not None and eff.is_file():
            try:
                cached = load_measure_json(eff)
                if cached.get("source_fingerprint") == build_fingerprint(video, ref_path, args.ref_vf):
                    return False
            except EvalError:
                return True
        return True

    need_ffmpeg = will_measure(base_video, base_json, base_cache) or will_measure(
        target_video, target_json, target_cache
    )

    ffmpeg_bin: str | None = None
    ffprobe_bin: str | None = None
    if need_ffmpeg:
        if ref_path is None:
            raise EvalError("動画を計測するには --ref を指定してください。")
        ffmpeg_bin = resolve_tool("ffmpeg", "FFMPEG", args.ffmpeg)
        ffprobe_bin = resolve_tool("ffprobe", "FFPROBE", args.ffprobe)
        ensure_libvmaf(ffmpeg_bin)

    base_res, _ = load_or_measure(
        video_path=base_video,
        json_path=base_json,
        cache_path=base_cache,
        cache_dir=cache_dir,
        ref_path=ref_path,
        ref_vf=args.ref_vf,
        label=args.base_label,
        ffmpeg_bin=ffmpeg_bin,
        ffprobe_bin=ffprobe_bin,
        threads=args.threads,
        allow_frame_mismatch=args.allow_frame_mismatch,
        role_name="base",
    )
    target_res, _ = load_or_measure(
        video_path=target_video,
        json_path=target_json,
        cache_path=target_cache,
        cache_dir=cache_dir,
        ref_path=ref_path,
        ref_vf=args.ref_vf,
        label=args.target_label,
        ffmpeg_bin=ffmpeg_bin,
        ffprobe_bin=ffprobe_bin,
        threads=args.threads,
        allow_frame_mismatch=args.allow_frame_mismatch,
        role_name="target",
    )

    report = evaluate_comparison(
        base_res,
        target_res,
        build_thresholds(args),
        base_label=args.base_label,
        target_label=args.target_label,
    )
    return emit_judgment(report, args)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="VMAF / VMAF NEG / SSIM / CAMBI を計測し、x264 基準と比較・判定する。",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    # measure
    p_measure = sub.add_parser(
        "measure",
        help="エンコード済み動画とリファレンス動画の 2 本を計測し、結果を保存する",
    )
    p_measure.add_argument("--ref", required=True, help="リファレンス動画 (フィルタを通しただけの映像)")
    p_measure.add_argument("--dist", required=True, help="計測対象のエンコード済み動画")
    p_measure.add_argument("--label", default=None, help="結果に付ける表示名 (既定: ファイル名)")
    p_measure.add_argument("-o", "--output", default=None, help="計測キャッシュ JSON の出力先パス")
    p_measure.add_argument("--save-raw-vmaf", default=None, help="libvmaf が出力した全フレーム JSON の保存先パス")
    p_measure.add_argument("--json", action="store_true", help="計測結果を JSON 形式で標準出力へ出力する")
    add_tool_args(p_measure)
    p_measure.set_defaults(func=cmd_measure)

    # judge
    p_judge = sub.add_parser(
        "judge",
        help="保存済みの計測 JSON 同士 (base と target) を比較して合否を判定する",
    )
    p_judge.add_argument("--base", required=True, help="基準側 (x264 crf 23) の計測 JSON")
    p_judge.add_argument("--target", required=True, help="評価対象 (NVENC など) の計測 JSON")
    add_judge_args(p_judge)
    p_judge.set_defaults(func=cmd_judge)

    # compare
    p_compare = sub.add_parser(
        "compare",
        help="リファレンス・基準動画・評価対象動画から計測と合否判定を一括実行する (キャッシュ再利用対応)",
    )
    p_compare.add_argument("--ref", default=None, help="リファレンス動画 (計測が必要な場合は必須)")
    base_group = p_compare.add_mutually_exclusive_group(required=True)
    base_group.add_argument("--base", default=None, help="基準側 (x264 crf 23) の動画ファイル")
    base_group.add_argument("--base-json", default=None, help="基準側の計測済み JSON (再計測を省略)")
    target_group = p_compare.add_mutually_exclusive_group(required=True)
    target_group.add_argument("--target", default=None, help="評価対象 (NVENC など) の動画ファイル")
    target_group.add_argument("--target-json", default=None, help="評価対象の計測済み JSON (再計測を省略)")
    p_compare.add_argument("--base-cache", default=None, help="基準側のキャッシュ JSON パス (一致すれば再利用、無ければ保存)")
    p_compare.add_argument("--target-cache", default=None, help="評価対象のキャッシュ JSON パス (一致すれば再利用、無ければ保存)")
    p_compare.add_argument("--cache-dir", default=None, help="計測キャッシュを自動保存・再利用するディレクトリ")
    add_tool_args(p_compare)
    add_judge_args(p_compare)
    p_compare.set_defaults(func=cmd_compare)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except EvalError as exc:
        print(f"エラー: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("中断しました。", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
