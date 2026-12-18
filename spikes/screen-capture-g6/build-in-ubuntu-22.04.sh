#!/usr/bin/env bash
# Builds the spike on Ubuntu 22.04 (GStreamer 1.20, PipeWire 0.3.48), the way the
# shipped packages are built, and produces out/screen-capture-g6 (bare binary)
# and out/screen-capture-g6.AppImage (linuxdeploy + the gstreamer plugin).
# Needs docker. Reruns reuse the cargo and tool caches in out/.cache.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$HERE/out/.cache"
docker run --rm -v "$HERE":/spike -w /spike ubuntu:22.04 bash -euxc '
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  build-essential pkg-config curl ca-certificates wget file patchelf desktop-file-utils \
  libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev gstreamer1.0-plugins-base \
  gstreamer1.0-plugins-good gstreamer1.0-pipewire libpipewire-0.3-dev libfuse2
C=/spike/out/.cache
export CARGO_HOME=$C/cargo RUSTUP_HOME=$C/rustup CARGO_TARGET_DIR=$C/target
[ -x $CARGO_HOME/bin/cargo ] || curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
export PATH=$CARGO_HOME/bin:$PATH
cargo build --release
cp $CARGO_TARGET_DIR/release/screen-capture-g6 /spike/out/screen-capture-g6

cd $C
[ -f linuxdeploy-x86_64.AppImage ] || wget -q https://github.com/linuxdeploy/linuxdeploy/releases/download/continuous/linuxdeploy-x86_64.AppImage
[ -f linuxdeploy-plugin-gstreamer.sh ] || wget -q -O linuxdeploy-plugin-gstreamer.sh https://raw.githubusercontent.com/linuxdeploy/linuxdeploy-plugin-gstreamer/master/linuxdeploy-plugin-gstreamer.sh
chmod +x linuxdeploy-x86_64.AppImage linuxdeploy-plugin-gstreamer.sh
export PATH=$C:$PATH

rm -rf AppDir; mkdir -p AppDir/usr/bin
cat > screen-capture-g6.desktop <<D
[Desktop Entry]
Type=Application
Name=screen-capture-g6
Exec=screen-capture-g6
Icon=screen-capture-g6
Categories=Utility;
D
cp /spike/icon-64.png screen-capture-g6.png
export DEPLOY_GSTREAMER_EXTRA_PLUGINS=""
export APPIMAGE_EXTRACT_AND_RUN=1
export NO_STRIP=1
export ARCH=x86_64
export LINUXDEPLOY_OUTPUT_VERSION=spike
./linuxdeploy-x86_64.AppImage --appimage-extract-and-run --appdir AppDir \
  -e /spike/out/screen-capture-g6 -d screen-capture-g6.desktop -i screen-capture-g6.png \
  --plugin gstreamer --output appimage
mv screen-capture-g6-*.AppImage /spike/out/screen-capture-g6.AppImage
echo "== AppDir check =="
test -f AppDir/usr/lib/gstreamer-1.0/libgstpipewire.so
ls AppDir/usr/lib | grep -E "pipewire|spa" || echo "(no libpipewire/spa in AppDir/usr/lib: PipeWire client library and its modules come from the host)"
find AppDir -name "apprun-hooks" -o -name "*gstreamer*hook*" | head
H=$(ls AppDir/apprun-hooks/*gstreamer* | head -1); test -n "$H"
grep -E "GST_PLUGIN_SYSTEM_PATH_1_0|GST_PLUGIN_SCANNER|GST_PLUGIN_PATH" "$H"
grep -q GST_PLUGIN_SYSTEM_PATH_1_0 "$H"; grep -q GST_PLUGIN_SCANNER "$H"
dpkg -l | grep -E "libgstreamer1.0-0|libpipewire-0.3-0|gstreamer1.0-pipewire" | awk "{print \$2, \$3}" > /spike/out/versions.txt
chown -R '"$(id -u):$(id -g)"' /spike/out
'
ls -la "$HERE/out"
