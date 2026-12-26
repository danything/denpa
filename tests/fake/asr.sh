#!/usr/bin/env bash
# 偽 denpa-asr (asr/main.cpp)。音声を読み切ってから、決まった文字を本物と同じ 1 行 1 区間の JSON で出す
[ "${1:-}" = "--check" ] && exit 0
cat >/dev/null
echo '{"start":0,"end":30,"tokens":[[2,"自動で"],[2.5,"作った"],[3,"字幕です。"]]}'
