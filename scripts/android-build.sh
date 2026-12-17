#!/usr/bin/env bash
# Build Android APK/AAB with proper environment setup.

set -euo pipefail

# ── Android SDK/NDK environment ────────────────────────────────────────────
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export JAVA_HOME="${JAVA_HOME:-$(/usr/libexec/java_home -v 17 2>/dev/null || echo '')}"

if [ -z "${ANDROID_NDK_HOME:-}" ] && [ -d "$ANDROID_HOME/ndk" ]; then
  NDK_VERSION=$(ls -1 "$ANDROID_HOME/ndk" | sort -V | tail -1)
  if [ -n "$NDK_VERSION" ]; then
    export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/$NDK_VERSION"
  fi
fi

# ── Preflight checks ──────────────────────────────────────────────────────
MISSING=""
[ ! -d "$ANDROID_HOME" ] && MISSING="$MISSING\n  - Android SDK not found at $ANDROID_HOME"
[ -z "$JAVA_HOME" ] && MISSING="$MISSING\n  - JDK 17 not found"
[ -z "${ANDROID_NDK_HOME:-}" ] && MISSING="$MISSING\n  - Android NDK not found"

if [ -n "$MISSING" ]; then
  echo "❌ Missing prerequisites:$MISSING"
  exit 1
fi

ANDROID_PUSH_PROVIDER="${ANDROID_PUSH_PROVIDER:-unified-push}"
case "$ANDROID_PUSH_PROVIDER" in
  unified-push)
    export VITE_ANDROID_PUSH_PROVIDER="unified-push"
    CARGO_FEATURES=""
    ;;
  fcm)
    export VITE_ANDROID_PUSH_PROVIDER="fcm"
    CARGO_FEATURES="fcm"
    ;;
  both)
    export VITE_ANDROID_PUSH_PROVIDER="auto"
    CARGO_FEATURES="fcm"
    ;;
  *)
    echo "Invalid ANDROID_PUSH_PROVIDER: $ANDROID_PUSH_PROVIDER (expected unified-push, fcm, or both)" >&2
    exit 1
    ;;
esac
export ANDROID_PUSH_PROVIDER

# Release builds leave out WebView debugging unless WEB_INSPECTOR=true
# (scripts/web-inspector-args.cjs). Debug builds always include it.
INSPECTOR_FEATURE="$(node scripts/web-inspector-args.cjs --names)"
if [ -n "$INSPECTOR_FEATURE" ]; then
  CARGO_FEATURES="${CARGO_FEATURES:+$CARGO_FEATURES,}$INSPECTOR_FEATURE"
fi

FEATURE_ARGS=()
if [ -n "$CARGO_FEATURES" ]; then
  FEATURE_ARGS=(--features "$CARGO_FEATURES")
fi

FCM_CAPABILITY="src-tauri/capabilities/android-fcm.generated.json"
trap 'rm -f "$FCM_CAPABILITY"' EXIT

echo "📦 Android Build"
echo "   SDK:   $ANDROID_HOME"
echo "   NDK:   $ANDROID_NDK_HOME"
echo "   Push:  $ANDROID_PUSH_PROVIDER"
if [ -n "$INSPECTOR_FEATURE" ]; then
  echo "   Web inspector: on"
else
  echo "   Web inspector: debug builds only (set WEB_INSPECTOR=true for release builds)"
fi
echo ""

# ── Configure generated-project integrations ──────────────────────────────
# These scripts modify src-tauri/gen/android/ after `tauri android init`
# regenerates it. They are idempotent and safe to re-run.
node scripts/configure-android-push.cjs
node scripts/configure-mobile-camera.cjs
node scripts/configure-android-mail-app.cjs
node scripts/configure-mobile-display-name.cjs
node scripts/inject-android-signing.cjs
node scripts/inject-android-native-symbols.cjs
node scripts/inject-android-mainactivity.cjs

# macOS ships bash 3.2, where `set -u` treats an empty array expansion as an
# unbound variable; that was only fixed in bash 4.4. FEATURE_ARGS is empty for
# the default unified-push profile, so expand it through the ${arr[@]+...}
# guard rather than directly.
npx tauri android build ${FEATURE_ARGS[@]+"${FEATURE_ARGS[@]}"} "$@"
