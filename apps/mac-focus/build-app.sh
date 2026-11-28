#!/bin/bash
# Baut "Study Focus.app" ohne Xcode (nur die Command Line Tools) und signiert sie ad hoc, das reicht für den eigenen Mac.
# Aufruf:  ./build-app.sh            baut nach build/Study Focus.app
#          ./build-app.sh install    kopiert danach nach ~/Applications und startet sie
set -euo pipefail
cd "$(dirname "$0")"

swift build -c release
BIN="$(swift build -c release --show-bin-path)/StudyFocus"
APP="build/Study Focus.app"

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/StudyFocus"
cp Info.plist "$APP/Contents/Info.plist"
codesign --force --sign - --identifier de.study.focus "$APP"
echo "Gebaut: $APP"

if [ "${1:-}" = "install" ]; then
  mkdir -p "$HOME/Applications"
  pkill -x StudyFocus 2>/dev/null || true
  rm -rf "$HOME/Applications/Study Focus.app"
  cp -R "$APP" "$HOME/Applications/"
  open "$HOME/Applications/Study Focus.app"
  echo "Installiert und gestartet: ~/Applications/Study Focus.app"
fi
