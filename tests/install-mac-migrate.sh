#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# **前のバージョン (Mac で本体を Docker で動かしていた) から移る** install.sh を、偽の docker で流す。
# CI (test.yml の server-macos) が、Mac のランナーで流す (ランナーに Docker は無い)。
#
#   DENPA_AGENT_TARBALL=… DENPA_SERVER_TARBALL=… bash tests/install-mac-migrate.sh <DB のあるフォルダ>
#
# 渡したフォルダを Docker のボリューム denpa_denpa-data の中身として、偽の docker が tar にして渡す。
# 前のバージョンが置いたもの (~/denpa/compose.yml・compose.override.yml、ユーザーの下のエージェントの置き場) も作っておく。
# 確かめること: コンテナを止めてからボリュームを読み、DB を本体の置き場へ写し、compose.yml を外し、
# 古いエージェントの置き場を消す。compose.override.yml とボリュームには触らない。
# DB を写す途中で止まったら欠けた DB を残さず、流し直すと写し直す。--agent-only で流し直すと本体を外し、DB は残す
# ---------------------------------------------------------------------------
set -euo pipefail

volume=$(cd "$1" && pwd)
fake=$(mktemp -d)
log="$fake/docker.log"
# 偽の docker。install.sh は sudo -u <その人> で呼ぶので、環境変数ではなく中に書いて渡す
cat > "$fake/docker" <<EOF
#!/bin/bash
echo "docker \$*" >> '$log'
case "\$1" in
  info) exit 0 ;;
  compose) [ "\$2" = down ] && exit 0 ;;
  run)
    # docker run --rm -v denpa_denpa-data:/d -v <一時フォルダ>:/o alpine tar -C /d -cf /o/data.tar .
    out=
    for arg in "\$@"; do case "\$arg" in *:/o) out=\${arg%:/o} ;; esac; done
    [ -n "\$out" ] || exit 1
    # 1 回目は、denpa.db の中身の途中で切れた tar を渡す (中身が WAL にあると denpa.db は 4096 バイトしか無いので、それより短く)
    if [ -f '$fake/truncate' ]; then tar -C '$volume' -cf - ./denpa.db | head -c 2048 > "\$out/data.tar"; exit 0; fi
    tar -C '$volume' -cf "\$out/data.tar" . && exit 0 ;;
esac
exit 1
EOF
chmod 755 "$fake/docker"

mkdir -p "$HOME/denpa" "$HOME/Library/Application Support/denpa-agent/bin" "$HOME/Library/Caches/denpa-agent"
printf '%s\n' '# install.sh が置いた (版 v2.0.0。手を入れず、足すものは compose.override.yml に)' 'name: denpa' > "$HOME/denpa/compose.yml"
printf 'name: denpa\n' > "$HOME/denpa/.compose.yml.orig"
printf 'services: {}\n' > "$HOME/denpa/compose.override.yml"

data="/Library/Application Support/denpa/data"
# DB を写す途中で止まった
touch "$fake/truncate"
if sudo -E env PATH="$fake:$PATH" bash install.sh --no-open; then exit 1; fi
sudo test ! -e "$data/denpa.db"
test -f "$HOME/denpa/compose.yml"

rm "$fake/truncate"
: > "$log"
sudo -E env PATH="$fake:$PATH" bash install.sh --no-open

cat "$log"
grep -qx 'docker compose down' "$log"
grep -q '^docker run --rm -v denpa_denpa-data:/d ' "$log"
# コンテナを止めてから読む
[ "$(grep -n 'compose down' "$log" | cut -d: -f1)" -lt "$(grep -n '^docker run' "$log" | cut -d: -f1)" ]
sudo test -f "$data/denpa.db"
sudo test ! -e "$data/.move"
test "$(sudo stat -f %Su "$data/denpa.db")" = root
test ! -e "$HOME/denpa/compose.yml"
test ! -e "$HOME/denpa/.compose.yml.orig"
test -f "$HOME/denpa/compose.override.yml"
test ! -e "$HOME/Library/Application Support/denpa-agent"
test ! -e "$HOME/Library/Caches/denpa-agent"
# ボリュームは消さない
if grep -q 'volume rm' "$log"; then exit 1; fi

# 写したあとは、流し直しても docker を呼ばない
: > "$log"
sudo -E env PATH="$fake:$PATH" bash install.sh --no-open
test ! -s "$log"

# エージェントだけにすると本体を外す (plist が残ると、Mac を起動し直したときに本体がまた動く)。DB は残し、入れ直せば続きから使う
plist=/Library/LaunchDaemons/io.github.danything.denpa.plist
test -f "$plist"
sudo -E env PATH="$fake:$PATH" bash install.sh --agent-only
test ! -e "$plist"
test ! -e "/Library/Application Support/denpa/server"
sudo test -f "$data/denpa.db"
sudo -E env PATH="$fake:$PATH" bash install.sh --no-open
test -f "$plist"
echo "migrate from Docker: ok"
