#!/bin/sh
set -eu

case "$(uname -m)" in
  x86_64) deb_arch=amd64; rpm_arch=x86_64; pacman_arch=x64 ;;
  aarch64) deb_arch=arm64; rpm_arch=aarch64; pacman_arch=aarch64 ;;
  loongarch64) deb_arch=loong64; rpm_arch=loongarch64; pacman_arch=loong64 ;;
  *) printf '%s\n' 'Unsupported CPU architecture.' >&2; exit 1 ;;
esac

if command -v apt-get >/dev/null && command -v dpkg >/dev/null; then
  suffix="-$deb_arch.deb"
  set -- apt-get install
elif command -v pacman >/dev/null; then
  suffix="-$pacman_arch.pkg.tar.zst"
  set -- pacman -U
elif command -v dnf >/dev/null; then
  suffix="-$rpm_arch.rpm"
  set -- dnf install
elif command -v zypper >/dev/null; then
  suffix="-$rpm_arch.rpm"
  set -- zypper install
else
  printf '%s\n' 'No supported package manager found (APT, Pacman, DNF, Zypper).' >&2
  exit 1
fi

if [ "$(id -u)" -ne 0 ]; then
  set -- sudo "$@"
fi

line=$(LC_ALL=C awk '/^__PERZIKE_PAYLOAD__$/ { print NR + 1; exit }' "$0")
workdir=$(mktemp -d)
trap 'rm -rf -- "$workdir"' EXIT
trap 'exit 1' HUP INT TERM
chmod 755 "$workdir"
package="$workdir/perzike$suffix"

# Ignore SIGPIPE from tail if tar stops after the archive end marker.
tail -n "+$line" "$0" | tar -xOf - --wildcards -- "perzike-linux-*$suffix" > "$package"
test -s "$package"
"$@" "$package"
exit 0
__PERZIKE_PAYLOAD__
