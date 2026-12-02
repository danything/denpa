#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Android 向けのエージェントに入れる OpenSSL を、NDK で静的ライブラリに組む (.github/workflows/android.yml)。
#
#   ANDROID_NDK_ROOT=<NDK> bash .github/openssl-android.sh <arm64 | x86_64> <入れ先>
#
# Android には OpenSSL が無い (端末の libssl は BoringSSL で、名前も中身も違う)。エージェントは `StaticOpenSslLinking` で
# 入れ先の lib/libssl.a・libcrypto.a を実行ファイルに入れる (agent/Denpa.Agent/Denpa.Agent.csproj)。入れ先は `OPENSSL_ROOT_DIR` に渡す。
#
# **3.5 系 (LTS) に留める。** .NET 11 の暗号の部品は 3.x で確かめられている。3.6 以降に上げるときは、Android の CI で TLS を確かめ直す
# (renovate.json の packageRules)。API レベルは NDK の targets と同じ 24 (.NET 11 の bionic の下限)。
#
# 要らないもの (コマンド・テスト・文書・共有ライブラリ・読み込むモジュール) は組まない。入れ先に `.done` があれば組まない。
# ---------------------------------------------------------------------------
set -euo pipefail

# renovate: datasource=github-releases depName=openssl/openssl extractVersion=^openssl-(?<version>.+)$
OPENSSL_VERSION=3.5.10
# アーカイブはリリースの署名 (.asc) で確かめる。信じるのはこのフィンガープリントの主鍵だけで、鍵の束は毎回上流
# (https://openssl-library.org/source/pubkeys.asc) から取る。署名する副鍵は 1 年ごとに替わるが、この主鍵が認めた副鍵なら通る。
# バージョンを上げるときは何も入れ替えない。主鍵が替わったら (今のものは 2031-05-26 まで)、上のページと
# openssl/openssl の doc/fingerprints.txt で新しい値を確かめて入れ替える
OPENSSL_SIGNER=B146647E45A7B33947AB226B2A2C87D161692D40

abi=$1
out=$2
case "$abi" in
  arm64 | x86_64) ;;
  *) echo "対応していない ABI: $abi" >&2; exit 1 ;;
esac
if [ -f "$out/.done" ]; then
  echo "OpenSSL ($abi) は組んであります"
  exit 0
fi
: "${ANDROID_NDK_ROOT:?ANDROID_NDK_ROOT に NDK の置き場を渡してください}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
archive="openssl-$OPENSSL_VERSION.tar.gz"
fetch() {
  curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors -o "$2" "$1"
}
release="https://github.com/openssl/openssl/releases/download/openssl-$OPENSSL_VERSION"
fetch "$release/$archive" "$work/$archive"
fetch "$release/$archive.asc" "$work/$archive.asc"
fetch https://openssl-library.org/source/pubkeys.asc "$work/pubkeys.asc"
export GNUPGHOME="$work/gnupg"
mkdir -m 700 "$GNUPGHOME"
gpg --batch --quiet --import "$work/pubkeys.asc"
# GOODSIG (期限切れでも失効でもない鍵で合っている) と、VALIDSIG の最後の欄 (署名した副鍵の主鍵) を見る
status=$(gpg --batch --status-fd 1 --verify "$work/$archive.asc" "$work/$archive" 2>/dev/null || true)
if ! grep -q '^\[GNUPG:\] GOODSIG ' <<<"$status" ||
  ! grep -Eq "^\[GNUPG:\] VALIDSIG .* $OPENSSL_SIGNER\$" <<<"$status"; then
  echo "::error::$archive の署名を確かめられません (主鍵 $OPENSSL_SIGNER)" >&2
  exit 1
fi
mkdir "$work/src"
tar -xzf "$work/$archive" -C "$work/src" --strip-components=1

mkdir -p "$out"
out=$(cd "$out" && pwd)
export PATH="$ANDROID_NDK_ROOT/toolchains/llvm/prebuilt/linux-x86_64/bin:$PATH"
cd "$work/src"
./Configure "android-$abi" -D__ANDROID_API__=24 \
  no-shared no-module no-apps no-tests no-docs \
  --prefix="$out" --libdir=lib
make -j"$(nproc)" >/dev/null
make install_sw >/dev/null
cp LICENSE.txt "$out/LICENSE.txt"
test -f "$out/lib/libssl.a"
test -f "$out/lib/libcrypto.a"
touch "$out/.done"
