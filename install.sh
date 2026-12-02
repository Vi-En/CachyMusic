#!/usr/bin/env bash
# ==============================================================================
# CachyMusic - Seamless Desktop & System Installer
# ==============================================================================
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_TARGET="$HOME/.local/bin"
DESKTOP_TARGET="$HOME/.local/share/applications"
ICON_TARGET="$HOME/.local/share/icons/hicolor/512x512/apps"

echo "========================================================"
echo "          CachyMusic Installation Setup                 "
echo "========================================================"
echo "Project Path: $APP_DIR"

# 1. Check prerequisites
echo ""
echo "[1/5] Checking prerequisites..."
if ! command -v python3 >/dev/null 2>&1; then
    echo "  [ERROR] Source installation requires Python 3. Use a complete packaged release for end-user installation."
    exit 1
fi
# Match the source launcher's private runtime resolution and PHP configuration.
python3 - "$APP_DIR" <<'PYINSTALL'
import importlib.util,sys,subprocess
from pathlib import Path
root=Path(sys.argv[1]);spec=importlib.util.spec_from_file_location('launcher',root/'bin/desktop-launcher.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
php=m.find_php()
if not php:raise SystemExit('Source installation requires PHP 8.1+ or a project-local runtime.')
subprocess.run([*m.php_command(php),'-r','if(PHP_VERSION_ID<80100)exit(1); echo "  PHP ".PHP_VERSION." ready\\n";'],env=m.clean_runtime_env(m.os.environ,php),check=True)
PYINSTALL
NODE_BIN="$(python3 - "$APP_DIR" <<'PYINSTALL'
import importlib.util,sys
from pathlib import Path
spec=importlib.util.spec_from_file_location('launcher',Path(sys.argv[1])/'bin/desktop-launcher.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);print(m.find_node() or '')
PYINSTALL
)"
if [ -z "$NODE_BIN" ] || ! "$NODE_BIN" -e 'process.exit(+process.versions.node.split(".")[0]>=22?0:1)'; then
    echo "  [ERROR] Source installation requires Node.js 22+ or a project-local runtime. Use a complete packaged release for end-user installation."
    exit 1
fi
if ! (cd "$APP_DIR" && "$NODE_BIN" -e "if(typeof require('slsk-client').SlskClient!=='function')process.exit(1)") >/dev/null 2>&1; then
    command -v npm >/dev/null 2>&1 || { echo 'npm is required for this source installation'; exit 1; }
    (cd "$APP_DIR" && PATH="$(dirname "$NODE_BIN"):$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
fi
(cd "$APP_DIR" && "$NODE_BIN" -e "if(typeof require('slsk-client').SlskClient!=='function')process.exit(1)")
echo "  ✓ Integrated Soulseek runtime ready for automatic launch"

# Detect browser
BROWSER_FOUND=""
for candidate in brave brave-browser google-chrome google-chrome-stable chromium chromium-browser firefox; do
    if command -v "$candidate" >/dev/null 2>&1; then
        BROWSER_FOUND="$candidate"
        break
    fi
done
if [ -n "$BROWSER_FOUND" ]; then
    echo "  ✓ Standalone App Runtime: $BROWSER_FOUND"
else
    echo "  ✓ Standalone App Runtime: xdg-open (system default browser)"
fi

# 2. Ensure executable permissions
echo ""
echo "[2/5] Configuring permissions..."
chmod +x "$APP_DIR/bin/cachymusic"
echo "  ✓ Made $APP_DIR/bin/cachymusic executable"

# 3. Create necessary user directories
echo ""
echo "[3/5] Setting up user application paths..."
mkdir -p "$BIN_TARGET"
mkdir -p "$DESKTOP_TARGET"
mkdir -p "$ICON_TARGET"

# Install application icon
if [ -f "$APP_DIR/resources/images/icon-512.png" ]; then
    cp "$APP_DIR/resources/images/icon-512.png" "$ICON_TARGET/cachymusic.png"
    echo "  ✓ Installed 512x512 desktop icon to $ICON_TARGET/cachymusic.png"
fi

# Symlink launcher into ~/.local/bin
ln -sf "$APP_DIR/bin/cachymusic" "$BIN_TARGET/cachymusic"
ln -sf "$APP_DIR/uninstall.sh" "$BIN_TARGET/cachymusic-uninstall"
echo "  ✓ Symlinked executable to $BIN_TARGET/cachymusic"
echo "  ✓ Symlinked uninstaller to $BIN_TARGET/cachymusic-uninstall"

# 4. Generate .desktop entry
echo ""
echo "[4/5] Generating desktop application entry..."
DESKTOP_FILE="$DESKTOP_TARGET/cachymusic.desktop"
cat <<EOF > "$DESKTOP_FILE"
[Desktop Entry]
Version=1.0
Type=Application
Name=CachyMusic
GenericName=Hi-Fi Music Player
Comment=Local-first music player
Exec="$BIN_TARGET/cachymusic"
Icon=cachymusic
Terminal=false
StartupNotify=true
StartupWMClass=cachymusic
Categories=AudioVideo;Audio;Player;Music;
Keywords=audio;music;player;soulseek;cachy;
EOF
chmod +x "$DESKTOP_FILE"
echo "  ✓ Created desktop entry at $DESKTOP_FILE"

# 5. Refresh system desktop database
echo ""
echo "[5/5] Updating desktop environment caches..."
if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$DESKTOP_TARGET" 2>/dev/null || true
    echo "  ✓ Updated desktop database"
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache "$HOME/.local/share/icons/hicolor" 2>/dev/null || true
    echo "  ✓ Updated icon cache"
fi

echo ""
echo "========================================================"
echo "          CachyMusic Successfully Installed!            "
echo "========================================================"
echo "You can now launch CachyMusic in three ways:"
echo "  1. App Launcher: Search for 'CachyMusic' in your desktop menu / rofi / dmenu"
echo "  2. Terminal:     Run 'cachymusic' from anywhere"
echo "  3. In-App PWA:   Open http://127.0.0.1:8000 and click 'INSTALL APP'"
echo ""
echo "To preview full user-data removal: ./uninstall.sh --dry-run; confirm with --yes"
echo "========================================================"
