#!/usr/bin/env bash
# Provision enough Linux memory for a compiler build.
# --free-disk first deletes large preinstalled runner software, only when swap is needed. Use it on disposable CI runners only.
set -euo pipefail
free_disk=
case "$*" in
  '') ;;
  --free-disk) free_disk=1;;
  *) echo "usage: $0 [--free-disk]" >&2; exit 2;;
esac
minimum_kb=$((20 * 1024 * 1024))
memory_kb() { awk '/^(MemTotal|SwapTotal):/ { n += $2 } END { print n + 0 }' /proc/meminfo; }

if (( $(memory_kb) >= minimum_kb )); then free -h; exit 0; fi

if [[ -n $free_disk ]]; then
  df -h / /mnt 2>/dev/null || true
  # Best-effort cleanup only; provisioning itself remains strict.
  sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /usr/local/.ghcup /opt/hostedtoolcache/CodeQL \
    /usr/share/swift /usr/local/share/powershell /usr/local/share/chromium /opt/microsoft /opt/google \
    /usr/lib/jvm /usr/local/julia* /opt/az /usr/local/aws-cli 2>/dev/null || true
  sudo docker image prune -af >/dev/null 2>&1 || true
fi

best= free_kb=0
for dir in / /mnt; do
  kb=$(df -Pk "$dir" 2>/dev/null | awk 'NR == 2 { print $4 }') || continue
  if [[ -n $kb ]] && (( kb > free_kb )); then best=$dir free_kb=$kb; fi
done
size_gib=$(( free_kb / 1048576 - 8 ))
(( size_gib > 24 )) && size_gib=24
if (( size_gib < 2 )); then echo '::error::too little disk for compiler swap'; exit 1; fi

# Use the selected filesystem and a private mktemp path, rather than a predictable shared swap filename.
file=$(sudo mktemp "${best%/}/blood-swap.XXXXXXXX")
retry_with_dd() {
  echo '::warning::fallocate swap failed; retrying with a fully allocated file'
  sudo dd if=/dev/zero of="$file" bs=1M count=$(( size_gib * 1024 )) status=none || return
  sudo chmod 600 "$file" || return
  sudo mkswap "$file" >/dev/null || return
  sudo swapon "$file"
}
enable_swap() {
  sudo fallocate -l "${size_gib}G" "$file" &&
    sudo chmod 600 "$file" &&
    sudo mkswap "$file" >/dev/null &&
    sudo swapon "$file"
}
if ! enable_swap; then
  retry_with_dd
fi
free -h
have_kb=$(memory_kb)
if (( have_kb < minimum_kb )); then
  echo "::error::memory and swap together are $((have_kb / 1024 / 1024)) GiB, below the 20 GiB required for this build"
  exit 1
fi
