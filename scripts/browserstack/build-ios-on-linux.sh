#!/usr/bin/env bash
# Builds the iOS app on Linux, for tests on real devices only.
#
# The release build needs macOS and Xcode. This one needs neither, so a change
# can be tried on real iPhones (BrowserStack) from a Linux machine:
#
#   - Rust is cross-compiled for aarch64-apple-ios (rustup target add).
#   - The Swift packages (Tauri's, each plugin's, the scene delegate) are
#     compiled by the Linux Swift toolchain, from its Docker image, against an
#     iPhoneOS SDK (headers and stubs; theos/sdks on GitHub).
#   - clang and lld link the app.
#
# The result is NOT what ships: it is unsigned (BrowserStack signs what it is
# given), has no icons or launch storyboard, and has none of the entitlements,
# so it never registers for push. Everything else is the app's own code.
#
# Needs: docker, clang, lld, llvm, cargo with the aarch64-apple-ios target,
# pnpm. Output: $IOS_BUILD_DIR/forward-email.ipa
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP="$ROOT/src-tauri"
WORK="${IOS_BUILD_DIR:-$APP/target/ios-linux}"
# Everything fetched is pinned: the toolchain image by digest (swift:5.8.1-jammy),
# the SDK, SwiftRs and Swift's API notes by commit.
SWIFT_IMAGE="${IOS_SWIFT_IMAGE:-swift@sha256:78606da7da46b8a5a6a33710134e093956da1692960c22704e95c4822ecb771e}"
SDKS_COMMIT=0222fd5413cf4b9af096f37b4621afa2688572f7
SWIFT_RS_COMMIT=207e4bfe5d36fdd0cc08f28d1849ff94ac7e24b8
SWIFT_COMMIT=346fb0204cf979700ddae60da1ca978063536d9d # swift-5.8.1-RELEASE
MIN_IOS=16.0
TRIPLE="arm64-apple-ios$MIN_IOS"
mkdir -p "$WORK"/{bin,res/apinotes,cache,swift,app}

# ── The SDK, and what the Apple toolchain has that the Linux one lacks ──────
SDK="${IOS_SDK:-$WORK/sdks/iPhoneOS16.5.sdk}"
if [ ! -d "$SDK" ]; then
  git init -q "$WORK/sdks"
  git -C "$WORK/sdks" remote add origin https://github.com/theos/sdks
  git -C "$WORK/sdks" sparse-checkout init --cone
  git -C "$WORK/sdks" sparse-checkout set iPhoneOS16.5.sdk
  git -C "$WORK/sdks" fetch -q --depth 1 --filter=blob:none origin "$SDKS_COMMIT"
  git -C "$WORK/sdks" checkout -q FETCH_HEAD
fi
if [ ! -d "$WORK/swift-rs" ]; then
  git init -q "$WORK/swift-rs"
  git -C "$WORK/swift-rs" remote add origin https://github.com/Brendonovich/swift-rs
  git -C "$WORK/swift-rs" fetch -q --depth 1 origin "$SWIFT_RS_COMMIT"
  git -C "$WORK/swift-rs" checkout -q FETCH_HEAD
fi
# GitHub at times answers a CI runner with an error (too many requests from
# its address), so this is tried again, and an error that stays is printed.
for notes in Dispatch.apinotes os.apinotes; do
  [ -s "$WORK/res/apinotes/$notes" ] ||
    curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors -o "$WORK/res/apinotes/$notes" "https://raw.githubusercontent.com/swiftlang/swift/$SWIFT_COMMIT/apinotes/$notes"
done

# Build scripts ask xcrun where the SDK is.
cat > "$WORK/bin/xcrun" <<XCRUN
#!/bin/bash
case "\$*" in
  *--show-sdk-path*) echo "$SDK" ;;
  *--show-sdk-version* | *--show-sdk-platform-version*) echo 16.5 ;;
  *"xcodebuild -version"*) printf 'Xcode 14.3.1\nBuild version 14E300c\n' ;;
  *) while [ \$# -gt 0 ]; do case "\$1" in --sdk | -sdk | --toolchain) shift 2 ;; -*) shift ;; *) break ;; esac; done; exec "\$@" ;;
esac
XCRUN
chmod +x "$WORK/bin/xcrun"

# ── The web app and the Rust library ────────────────────────────────────────
export PATH="$WORK/bin:$PATH" SDKROOT="$SDK" IPHONEOS_DEPLOYMENT_TARGET="$MIN_IOS"
export CC_aarch64_apple_ios=clang CXX_aarch64_apple_ios=clang++ AR_aarch64_apple_ios=llvm-ar
export CFLAGS_aarch64_apple_ios="-isysroot $SDK" CXXFLAGS_aarch64_apple_ios="-isysroot $SDK"
export TAURI_ENV_PLATFORM=ios TAURI_ENV_ARCH=aarch64 TAURI_ENV_FAMILY=unix TAURI_ENV_TARGET_TRIPLE=aarch64-apple-ios
(cd "$ROOT" && pnpm build)
# Only the static library: the dynamic one would need the Swift code to link.
(cd "$APP" && cargo rustc --lib --crate-type staticlib --target aarch64-apple-ios --features tauri/custom-protocol)

# ── Swift ───────────────────────────────────────────────────────────────────
REGISTRY="$(dirname "$(cargo metadata --manifest-path "$APP/Cargo.toml" --format-version 1 --filter-platform aarch64-apple-ios | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>console.log(JSON.parse(s).packages.find((p)=>p.name==="tauri-plugin-log").manifest_path.replace(/\/Cargo.toml$/,"")))')")"
PACKAGES="SwiftRs=$WORK/swift-rs/src-swift Tauri=$APP/vendor/tauri/mobile/ios-api/Sources"
for dir in "$REGISTRY"/tauri-plugin-{log,dialog,haptics}-*/ios "$APP"/plugins/*/ios; do
  [ -f "$dir/Package.swift" ] && PACKAGES="$PACKAGES $(basename "$(dirname "$dir")" | sed -E 's/-[0-9]+\.[0-9]+\.[0-9]+$//')=$dir/Sources"
done
cat > "$WORK/swift.sh" <<SWIFT
#!/bin/bash
set -e
flags="-target $TRIPLE -sdk $SDK -resource-dir $WORK/res -module-cache-path $WORK/cache -parse-as-library -wmo -Onone"
[ -d $WORK/res/clang ] || cp -rL /usr/lib/swift/clang /usr/lib/swift/shims $WORK/res/
for package in $PACKAGES; do
  name=\${package%%=*}; module=\${name//-/_}
  swiftc \$flags -module-name \$module -emit-module -emit-module-path $WORK/swift/\$module.swiftmodule -I $WORK/swift \\
    -emit-object -o $WORK/swift/\$module.o \$(find \${package#*=} -name '*.swift' | sort)
  echo "swift: \$name"
done
swiftc \$flags -module-name app -import-objc-header $APP/ios-inject/TaoWindowCapture-Bridging.h \\
  -emit-object -o $WORK/app/scene.o $APP/ios-inject/SceneDelegate.swift
SWIFT
chmod +x "$WORK/swift.sh"
# Docker Hub at times refuses a CI runner's address ("toomanyrequests"), so
# the pull is tried three times and then from Google's mirror of Docker Hub.
# The image is named by digest, so the mirror's copy is the same image.
swift_image="$SWIFT_IMAGE"
mirror="mirror.gcr.io/$([[ "$SWIFT_IMAGE" == */* ]] && echo "$SWIFT_IMAGE" || echo "library/$SWIFT_IMAGE")"
if ! docker image inspect "$swift_image" >/dev/null 2>&1; then
  for wait in 5 20 0; do
    docker pull --quiet "$SWIFT_IMAGE" && swift_image="$SWIFT_IMAGE" && break
    docker pull --quiet "$mirror" && swift_image="$mirror" && break
    [ "$wait" = 0 ] && { echo "The Swift image could not be pulled" >&2; exit 1; }
    sleep "$wait"
  done
fi
docker run --rm -v "$WORK:$WORK" -v "$ROOT:$ROOT:ro" -v "$REGISTRY:$REGISTRY:ro" -v "$SDK:$SDK:ro" "$swift_image" "$WORK/swift.sh"

# ── The app: Tauri's own main, the window capture, and the link ────────────
# Nothing is stripped and only the frameworks the Xcode project links are
# named, as in Xcode's debug build: a crate that needs a symbol iOS does not
# have (system-configuration did) fails here too, not only on a Mac.
cd "$WORK/app"
printf 'extern "C" void start_app();\nint main(int argc, char *argv[]) { start_app(); return 0; }\n' > main.mm
clang++ -target "$TRIPLE" -isysroot "$SDK" -fobjc-arc -c main.mm -o main.o
clang -target "$TRIPLE" -isysroot "$SDK" -fobjc-arc -fmodules -c "$APP/ios-inject/TaoWindowCapture.m" -o capture.o
BUNDLE="Payload/Forward Email.app"
rm -rf Payload && mkdir -p "$BUNDLE"
clang++ -target "$TRIPLE" -isysroot "$SDK" -fuse-ld=lld -fobjc-arc main.o capture.o scene.o "$WORK"/swift/*.o \
  "$APP/target/aarch64-apple-ios/debug/libforwardemail_desktop_lib.a" \
  -L"$SDK/usr/lib/swift" -Wl,-rpath,/usr/lib/swift -lobjc -liconv -lz \
  -framework UIKit -framework Foundation -framework WebKit -framework Security -framework CoreGraphics \
  -framework QuartzCore -framework Metal -framework MetalKit -framework CoreFoundation \
  -o "$BUNDLE/forwardemail"

# ── The bundle: the app's own iOS plist, with what Xcode would have added ──
VERSION="$(node -p "require('$APP/tauri.conf.json').version")"
node - "$APP/Info.ios.plist" "$BUNDLE/Info.plist" "$VERSION" <<'PLIST'
const fs = require('fs');
const [from, to, version] = process.argv.slice(2);
const own = fs.readFileSync(from, 'utf8');
const added = `
  <key>CFBundleExecutable</key><string>forwardemail</string>
  <key>CFBundleIdentifier</key><string>net.forwardemail.mail</string>
  <key>CFBundleName</key><string>Forward Email</string>
  <key>CFBundleDisplayName</key><string>Forward Email</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleSupportedPlatforms</key><array><string>iPhoneOS</string></array>
  <key>MinimumOSVersion</key><string>16.0</string>
  <key>LSRequiresIPhoneOS</key><true/>
  <key>UIDeviceFamily</key><array><integer>1</integer><integer>2</integer></array>
  <key>UIRequiredDeviceCapabilities</key><array><string>arm64</string><string>metal</string></array>
  <key>UILaunchScreen</key><dict/>
  <key>UISupportedInterfaceOrientations</key><array><string>UIInterfaceOrientationPortrait</string><string>UIInterfaceOrientationLandscapeLeft</string><string>UIInterfaceOrientationLandscapeRight</string></array>
  <key>NSCameraUsageDescription</key><string>Forward Email uses the camera to scan setup codes and to take photos to attach.</string>
  <key>UIApplicationSceneManifest</key><dict>
    <key>UIApplicationSupportsMultipleScenes</key><false/>
    <key>UISceneConfigurations</key><dict><key>UIWindowSceneSessionRoleApplication</key><array><dict>
      <key>UISceneConfigurationName</key><string>Default Configuration</string>
      <key>UISceneDelegateClassName</key><string>TaoSceneDelegate</string>
    </dict></array></dict>
  </dict>
  <key>DTPlatformName</key><string>iphoneos</string>
  <key>DTSDKName</key><string>iphoneos16.5</string>
`;
const at = own.indexOf('<dict>') + '<dict>'.length;
fs.writeFileSync(to, own.slice(0, at) + added + own.slice(at));
PLIST
cp "$APP/PrivacyInfo.xcprivacy" "$BUNDLE/"
printf 'APPL????' > "$BUNDLE/PkgInfo"
rm -f "$WORK/forward-email.ipa"
zip -qr "$WORK/forward-email.ipa" Payload
echo "Built $WORK/forward-email.ipa"
