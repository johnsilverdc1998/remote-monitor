const header = String.raw`# Sent to sh over authenticated SSH stdin. All paths and commands are fixed.
set -eu
export LC_ALL=C
[ -r /proc/stat ] && [ -r /proc/meminfo ] && [ -r /proc/net/dev ] || exit 65
counters() {
  awk 'NR==1 {print "time", $1}' /proc/uptime
  awk '$1=="cpu" {print $1,$2,$3,$4,$5,$6,$7,$8,$9; exit}' /proc/stat
  awk -F: 'NF==2 {name=$1; gsub(/^[ \t]+|[ \t]+$/, "", name); if(name!="lo"){ sub(/^[ \t]+/,"",$2); split($2,n,/[ \t]+/); print "net",name,n[1],n[9] }}' /proc/net/dev
}
`;
const capacities = String.raw`awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/ {print $1, $2}' /proc/meminfo
df -Pk / | awk 'NR==2 {print "disk", $(NF-4), $(NF-3), $(NF-2), $(NF-1)}'
# Read kernel-escaped mount names, so spaces and tabs survive transport.
awk '{
  for (i=7; i<=NF && $i!="-"; i++) {}
  type=$(i+1); dev=$(i+2); path=$5
  if (path!="/" && (type=="squashfs" || type=="iso9660" || (dev !~ /^\/dev\// && type!="zfs"))) next
  key=(type=="btrfs" || type=="zfs") ? dev : $3
  rank=(path=="/" ? 0 : $4=="/" ? 1 : 2)
  if (!(key in mounts) || rank<ranks[key] || (rank==ranks[key] && length(path)<length(mounts[key]))) {
    mounts[key]=path; devices[key]=dev; ranks[key]=rank
  }
} END {for (key in mounts) print mounts[key],devices[key]}' /proc/self/mountinfo |
while read -r mount device; do
  numbers=$(df -Pk "$(printf '%b' "$mount")" 2>/dev/null | awk 'NR>1 {for(i=5;i<=NF;i++) if ($i ~ /^[0-9]+%$/) {print $(i-3),$(i-2),$(i-1),$i; exit}}')
  if [ -n "$numbers" ]; then printf 'volume %s %s %s\n' "$mount" "$device" "$numbers"; fi
done
echo end
`;

export const script = header + 'counters\nsleep 1\necho next\ncounters\n' + capacities;
