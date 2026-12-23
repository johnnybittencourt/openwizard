#!/bin/sh
# Installs a downloaded Mac update: unpacks the zip next to the app, waits for the running app to exit, swaps the two
# folders and (optionally) reopens it. Run by desktop/mac-updater.cjs and by the release workflow's update check.
#   sh mac-update.sh <path/OpenWizard.app> <update.zip> <pid of the running app> <1 = reopen>
# The current app is only moved once the new one is unpacked and the old process is gone; a failed swap puts it back.
target="$1"; archive="$2"; waitpid="$3"; relaunch="$4"
say() { echo "mac-update: $*"; }
finish() {
  [ -n "$work" ] && rm -rf "$work"
  [ "$relaunch" = "1" ] && /usr/bin/open "$target"
  exit "$1"
}
work=""
say "$(date) installing $archive into $target"

# Our own scratch folder on the same disk as the app, so every move below is a rename. Nothing else is ever removed.
work="$(/usr/bin/mktemp -d "$(dirname "$target")/.openwizard-update.XXXXXX")" || { work=""; say "no scratch folder beside the app"; finish 1; }
mkdir "$work/unpacked" && /usr/bin/ditto -x -k "$archive" "$work/unpacked" || { say "the zip did not unpack"; finish 1; }
fresh=""
for candidate in "$work"/unpacked/*.app; do
  [ -d "$candidate/Contents/MacOS" ] && { fresh="$candidate"; break; }
done
[ -n "$fresh" ] || { say "no app inside the zip"; finish 1; }

tries=0
while kill -0 "$waitpid" 2>/dev/null; do
  tries=$((tries + 1))
  [ "$tries" -gt 200 ] && { say "the app is still running, nothing changed"; relaunch=0; finish 1; }
  sleep 0.3
done

mv "$target" "$work/previous" || { say "could not move the current app aside, nothing changed"; finish 1; }
if mv "$fresh" "$target"; then
  /usr/bin/xattr -dr com.apple.quarantine "$target" 2>/dev/null
  say "installed"
  finish 0
fi
if mv "$work/previous" "$target"; then
  say "could not put the new app in place, kept the current one"
  finish 1
fi
# Neither app is in place: keep the old one where it is rather than delete it.
say "could not restore the current app, it is at $work/previous"
work=""
finish 1
