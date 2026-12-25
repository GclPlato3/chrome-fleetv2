#!/usr/bin/env bash
set -euo pipefail

# Builds ~/Applications/Chrome Fleet Router.app using macOS built-in osacompile.
# Supports BOTH clicking the Dock icon (picker) and clicking external http/https links
# (delivered via Apple Events `on open location` -> routed to MRU Chrome Fleet profile).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROUTER_PY="$SCRIPT_DIR/chrome-router.py"
APP_DIR="${CHROME_FLEET_APP_DIR:-$HOME/Applications/Chrome Fleet Router.app}"
PYTHON_BIN="$(command -v python3 || true)"

if [[ -z "$PYTHON_BIN" ]]; then
  echo "Error: python3 is required on macOS." >&2
  exit 1
fi

if [[ ! -f "$ROUTER_PY" ]]; then
  echo "Error: router script not found at $ROUTER_PY" >&2
  exit 1
fi

mkdir -p "$(dirname "$APP_DIR")"
rm -rf "$APP_DIR"

TMP_APPLESCRIPT="$(mktemp /tmp/chrome_fleet_router.XXXXXX.applescript)"
trap 'rm -f "$TMP_APPLESCRIPT"' EXIT

cat > "$TMP_APPLESCRIPT" <<EOF
on run
    do shell script (quoted form of "$PYTHON_BIN") & " " & (quoted form of "$ROUTER_PY") & " --picker >/dev/null 2>&1 &"
end run

on open location theURL
    do shell script (quoted form of "$PYTHON_BIN") & " " & (quoted form of "$ROUTER_PY") & " " & (quoted form of theURL) & " >/dev/null 2>&1 &"
end open location
EOF

osacompile -o "$APP_DIR" "$TMP_APPLESCRIPT"

PLIST="$APP_DIR/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleIdentifier string io.chromefleet.router" "$PLIST" 2>/dev/null \
  || /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier io.chromefleet.router" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :CFBundleName string Chrome Fleet Router" "$PLIST" 2>/dev/null \
  || /usr/libexec/PlistBuddy -c "Set :CFBundleName Chrome Fleet Router" "$PLIST"
/usr/libexec/PlistBuddy -c "Delete :CFBundleURLTypes" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes array" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0 dict" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLName string Web Site URL" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes array" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string http" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:1 string https" "$PLIST"

# Register with Launch Services so it appears in System Settings -> Desktop & Dock -> Default web browser
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [[ -x "$LSREGISTER" ]]; then
  "$LSREGISTER" -f "$APP_DIR" >/dev/null 2>&1 || true
fi

# Optionally copy Google Chrome's icon for a native feel
CHROME_ICNS="/Applications/Google Chrome.app/Contents/Resources/app.icns"
if [[ -f "$CHROME_ICNS" ]]; then
  cp "$CHROME_ICNS" "$APP_DIR/Contents/Resources/applet.icns" || true
fi

echo "Installed: $APP_DIR"
echo "Next steps:"
echo "  1. Run: node scripts/chrome_cdp.mjs init   (if you haven't created ~/.config/chrome-fleet/accounts.json yet)"
echo "  2. Launch '$APP_DIR' to open the profile picker."
echo "  3. (Optional) System Settings -> Desktop & Dock -> Default web browser -> Chrome Fleet Router."
