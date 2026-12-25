#!/usr/bin/env bash
# Starts Seed Hosting from the extracted Linux folder (packaged as seedhost-launch.sh).
set -euo pipefail
dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
apparmor_dir="${SEEDHOST_APPARMOR_DIR:-/etc/apparmor.d}"
restricted="$(cat "${SEEDHOST_USERNS_SETTING:-/proc/sys/kernel/apparmor_restrict_unprivileged_userns}" 2>/dev/null || echo 0)"

# Ubuntu 23.10 and newer let an app use the browser sandbox only when a profile like this names it.
profile() {
  cat <<EOF
abi <abi/4.0>,
include <tunables/global>

profile seedhost "$dir/SeedHost" flags=(unconfined) {
  userns,
}
EOF
}

if [ "${1:-}" = "--allow-sandbox" ]; then
  if [ "$(id -u)" != 0 ]; then
    echo "Run this with sudo: sudo '$dir/seedhost-launch.sh' --allow-sandbox" >&2
    exit 1
  fi
  if [ "$restricted" = 1 ]; then
    profile > "$apparmor_dir/seedhost"
    apparmor_parser -r "$apparmor_dir/seedhost"
  else
    chown root:root "$dir/chrome-sandbox"
    chmod 4755 "$dir/chrome-sandbox"
  fi
  echo "Done. Open Seed Hosting as usual, without sudo."
  exit 0
fi

# Electron does not detect every Linux Secret Service (e.g. under Hyprland); SeedHost refuses plaintext keys.
run=("$dir/SeedHost" --password-store=gnome-libsecret "$@")
if [ "$restricted" != 1 ] && { ! command -v unshare >/dev/null || unshare --user --map-root-user true 2>/dev/null; }; then
  exec "${run[@]}"
fi

# This system may block the sandbox. The app then aborts at once, with no window to say why.
code=0
SECONDS=0
"${run[@]}" || code=$?
if [ "$SECONDS" -lt 15 ] && { [ "$code" = 133 ] || [ "$code" = 134 ]; }; then
  message="This Linux system blocks Seed Hosting’s security sandbox, so it can’t open. To allow it, run this once in a terminal, then open Seed Hosting again:

sudo '$dir/seedhost-launch.sh' --allow-sandbox"
  echo "$message" >&2
  if command -v zenity >/dev/null; then zenity --error --no-markup --width=560 --title="Seed Hosting" --text="$message" 2>/dev/null || true
  elif command -v kdialog >/dev/null; then kdialog --title "Seed Hosting" --error "$message" 2>/dev/null || true
  elif command -v xmessage >/dev/null; then xmessage "$message" 2>/dev/null || true
  elif command -v notify-send >/dev/null; then notify-send "Seed Hosting" "$message" 2>/dev/null || true
  fi
fi
exit "$code"
