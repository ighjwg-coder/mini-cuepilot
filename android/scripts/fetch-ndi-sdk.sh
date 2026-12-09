#!/usr/bin/env bash
# NDI SDK for Android 를 공식 다운로드에서 받아 android/ndi-sdk/ 에 필요한 파일만 풀어 둔다.
#   - 저장소에는 NDI 라이브러리(.so)를 올리지 않는다 (빌드할 때만 받음)
#   - NDI SDK 라이선스(NDI SDK License Agreement)는 저장소 관리자가 읽고 동의함
#   - 약관상 최신 SDK 를 써야 하므로 매번 최신판을 받는다
# 결과: android/ndi-sdk/{include,lib/<abi>/libndi.so,licenses,Version.txt}
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
out="$here/ndi-sdk"
url="${NDI_SDK_URL:-https://downloads.ndi.tv/SDK/NDI_SDK_Android/Install_NDI_SDK_v6_Android.tar.gz}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "[ndi] 받는 중: $url"
curl -fsSL --retry 3 -o "$tmp/sdk.tar.gz" "$url"
tar xzf "$tmp/sdk.tar.gz" -C "$tmp"
installer="$(find "$tmp" -maxdepth 1 -name 'Install_NDI_SDK_*_Android.sh' | head -1)"
[ -n "$installer" ] || { echo "[ndi] 설치 파일이 없습니다"; exit 1; }

# 설치 스크립트는 약관을 보여 준 뒤 __NDI_ARCHIVE_BEGIN__ 뒤의 tar.gz 를 푼다 → 스크립트를 실행하지 않고 그 부분만 푼다
line="$(awk '/^__NDI_ARCHIVE_BEGIN__/ { print NR + 1; exit 0; }' "$installer")"
mkdir -p "$tmp/x"
tail -n +"$line" "$installer" | tar xz -C "$tmp/x"
sdk="$(find "$tmp/x" -maxdepth 1 -type d -name 'NDI SDK for Android' | head -1)"
[ -n "$sdk" ] || { echo "[ndi] 'NDI SDK for Android' 폴더가 없습니다"; exit 1; }

rm -rf "$out"
mkdir -p "$out/lib"
cp -r "$sdk/include" "$out/include"
cp -r "$sdk/licenses" "$out/licenses"
cp "$sdk/Version.txt" "$out/Version.txt"
for abi in arm64-v8a armeabi-v7a; do
  mkdir -p "$out/lib/$abi"
  cp "$sdk/lib/$abi/libndi.so" "$out/lib/$abi/libndi.so"
done
echo "[ndi] 완료: $(cat "$out/Version.txt")"
