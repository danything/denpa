#!/bin/bash
# メニューバーのアプリ (denpa-tray) と、アプリの一覧に出す denpa.app (denpa-open) を組んで、ad-hoc で署名する。
# CI (test.yml の tray-macos) とリリース (release.yml) が同じ形で組む。install.sh は denpa.app を /Applications に置く。
#
#   bash tray/mac/bundle.sh <出す先> [バージョン]
set -euo pipefail

out=$1 version=${2:-0.0.0}
here=$(cd "$(dirname "$0")" && pwd)
swift build -c release --package-path "$here"
bin=$(swift build -c release --package-path "$here" --show-bin-path)
app="$out/denpa.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$bin/denpa-tray" "$out/denpa-tray"
cp "$bin/denpa-open" "$app/Contents/MacOS/denpa-open"

icon=$(mktemp -d)
mkdir "$icon/denpa.iconset"
for size in 16 32 128 256; do
  for scale in 1 2; do
    suffix=""
    if [ "$scale" = 2 ]; then suffix="@2x"; fi
    sips -z $((size * scale)) $((size * scale)) "$here/../../static/icon-512.png" \
      --out "$icon/denpa.iconset/icon_${size}x${size}$suffix.png" >/dev/null
  done
done
cp "$here/../../static/icon-512.png" "$icon/denpa.iconset/icon_512x512.png"
iconutil -c icns "$icon/denpa.iconset" -o "$app/Contents/Resources/denpa.icns"
rm -rf "$icon"

# LSUIElement: 開いてすぐ終わるので、Dock には出さない
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>io.github.danything.denpa-open</string>
  <key>CFBundleName</key><string>denpa</string>
  <key>CFBundleExecutable</key><string>denpa-open</string>
  <key>CFBundleIconFile</key><string>denpa</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version#v}</string>
  <key>CFBundleVersion</key><string>${version#v}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
PLIST
plutil -lint "$app/Contents/Info.plist" >/dev/null
# ad-hoc 署名 (curl で取ったものには隔離の印が付かないので、Developer ID の署名と公証は要らない。docs/install-mac.md)
codesign --force --sign - "$out/denpa-tray" "$app"
codesign --verify --strict "$app"
