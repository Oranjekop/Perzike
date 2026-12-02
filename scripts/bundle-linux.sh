#!/usr/bin/env bash
set -euo pipefail

version=$1
packages=$2
output=$3
template="$(dirname "$0")/linux-offline-installer.sh"
names=()
for suffix in amd64.deb arm64.deb loong64.deb x86_64.rpm aarch64.rpm loongarch64.rpm \
  x64.pkg.tar.zst aarch64.pkg.tar.zst loong64.pkg.tar.zst; do
  name="perzike-linux-$version-$suffix"
  if [[ ! -s "$packages/$name" ]]; then
    printf 'Missing package: %s\n' "$name" >&2
    exit 1
  fi
  names+=("$name")
done

# Native packages are already compressed. Keep the archive uncompressed so
# selecting one package does not decompress every architecture.
cat "$template" > "$output"
tar -cf - -C "$packages" -- "${names[@]}" >> "$output"
if (( $(wc -c < "$output") >= 2147483648 )); then
  printf '%s\n' 'Linux bundle exceeds the GitHub release asset size limit.' >&2
  exit 1
fi
chmod +x "$output"
