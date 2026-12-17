#!/bin/bash
# iMac → NAS 异地镜像同步（v2.20.0 重写，2026-12-05）
# =========================================================================
# 由 LaunchAgent `com.gp.nas-sync` 每 15 分钟触发（StartInterval 900）。
# 作用：把 iMac 上每 10 分钟生成的 `~/gp/backup/gp-*.sqlite` 快照增量拷到
#       NAS 的 `gp/data/bridge-backup/`，作为异地一份。
#
# 为什么重写（2026-12-05）：
#   旧版固定挂载到 `~/gp/.nas-mnt` 并复用已挂载的挂载点。一旦某轮挂载挂死
#   或挂载点残留，后续每轮都会「挂载成功但目录是空的」：日志表现为
#   「同步 0 份，失败 1~2，清理 0，远端共 0 份」，同时远端 737 MB / 523 份的
#   历史文件永远清理不掉（保留 24 份的逻辑因为 count=0 从未触发）。
#
# 新行为：
#   1) 每轮挂到全新的临时挂载点（mktemp -d），退出时（trap）一定卸载 + 删目录；
#   2) 挂载后先确认共享里能看到目标目录，看不到就放弃本轮（写日志，退出 0）；
#   3) 保留策略：最近 KEEP_RECENT 份 + 最近 KEEP_DAYS 天每天 1 份，其余删掉；
#   4) NAS 不可达 / 拷贝失败 / 卸载失败都只写日志，退出码始终 0（不打扰主服务）。
set -u
export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

GP="$HOME/gp"
CRED="$GP/.nas-cred"
LOG="$GP/logs/nas-sync.log"
REMOTE_SUB="gp/data/bridge-backup"
KEEP_RECENT=24      # 最近 24 份（= 最近 4 小时的 10 分钟快照）
KEEP_DAYS=7         # 另外每天保留 1 份，覆盖最近 7 天
MIN_AGE=60          # 跳过 60 秒内刚生成的文件，避免拷到写了一半的

log() { echo "[$(date '+%F %T')] $*" >> "$LOG"; }

# 在具备独立 SMB 运行环境的机器上不挂载卷。即使切回主机也只推送本次接管后生成的快照。
if [ -d "$GP/.sync-runtime/smb" ]; then
  if [ ! -x "$GP/.sync-runtime/smb/bin/python3" ] || [ ! -r "$GP/scripts/push-smb.py" ] || [ ! -r "$GP/scripts/pull-smb.py" ]; then
    log "ERR SMB3 同步环境缺失"
    exit 1
  fi
  exec "$GP/.sync-runtime/smb/bin/python3" -I -B "$GP/scripts/push-smb.py"
fi

# 本机是备机时不推（2026-12-05 加）：备机的库是上一次切走时的旧数据，
# 但文件 mtime 是"刚刚"——推到异地镜像里会让对方接管时按 mtime 选到「新时间戳、旧内容」的快照。
# 角色文件由 role-agent 维护，切回 active 后自动恢复同步。
ROLE_FILE="$GP/data/switch/role.json"
if [ -f "$ROLE_FILE" ]; then
  ROLE_NOW=$(sed -n 's/.*"role"[[:space:]]*:[[:space:]]*"\([a-z]*\)".*/\1/p' "$ROLE_FILE" 2>/dev/null | head -1)
  if [ -n "$ROLE_NOW" ] && [ "$ROLE_NOW" != "active" ]; then
    log "本机角色是 ${ROLE_NOW}（不是 active），跳过异地同步"
    exit 0
  fi
fi

# 日志超过 256KB 截断，避免无限增长
if [ -f "$LOG" ] && [ "$(stat -f%z "$LOG" 2>/dev/null || echo 0)" -gt 262144 ]; then
  tail -200 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi

[ -f "$CRED" ] || { log "ERR 缺少凭据文件 $CRED"; exit 0; }
# shellcheck disable=SC1090
. "$CRED"

MNT=$(mktemp -d "$GP/.nas-mnt.XXXXXX" 2>/dev/null) || MNT=""
[ -n "$MNT" ] || { log "ERR 无法创建临时挂载点"; exit 0; }

cleanup() {
  /sbin/umount "$MNT" 2>/dev/null || diskutil unmount force "$MNT" >/dev/null 2>&1 || true
  rmdir "$MNT" 2>/dev/null || rm -rf "$MNT" 2>/dev/null || true
}
trap cleanup EXIT

# ---------- 1. 挂载（25 秒超时，绝不复用旧挂载） ----------
# 整段 stderr 关掉：mount_smbfs 自己的输出已经写进日志，这里只挡 bash 的
# 「Terminated: 15 ( sleep 25; kill … )」这类作业控制噪音，避免污染 launchd 的 err 日志。
{
  ( /sbin/mount_smbfs "//${NAS_USER}:${NAS_PASS}@${NAS_HOST}/${NAS_SHARE}" "$MNT" 2>>"$LOG" ) &
  mpid=$!
  ( sleep 25; kill -9 "$mpid" 2>/dev/null ) &
  wpid=$!
  wait "$mpid"; rc=$?
  kill "$wpid" 2>/dev/null
  wait "$wpid" 2>/dev/null
} 2>/dev/null
if [ "$rc" -ne 0 ] || ! mount | grep -q " on $MNT "; then
  log "NAS 不可达（mount rc=$rc），本轮跳过"
  exit 0
fi

DEST="$MNT/$REMOTE_SUB"
if [ ! -d "$DEST" ]; then
  log "ERR 挂载后看不到共享目录 ${NAS_SHARE}/${REMOTE_SUB}，本轮跳过（共享路径可能变了）"
  exit 0
fi
before=$(ls -1 "$DEST"/gp-*.sqlite 2>/dev/null | wc -l | tr -d ' ')

# ---------- 2. 增量复制（远端没有的才拷） ----------
now=$(date +%s)
copied=0
failed=0
for f in "$GP"/backup/gp-*.sqlite; do
  [ -e "$f" ] || continue
  b=$(basename "$f")
  mt=$(stat -f%m "$f" 2>/dev/null || echo 0)
  [ $(( now - mt )) -lt "$MIN_AGE" ] && continue
  [ -f "$DEST/$b" ] && continue
  if cp -p "$f" "$DEST/$b" 2>>"$LOG"; then
    copied=$((copied + 1))
  else
    failed=$((failed + 1))
  fi
done

# ---------- 3. 保留策略：最近 KEEP_RECENT 份 + 每天 1 份（最近 KEEP_DAYS 天） ----------
# 临时文件必须放本地（$GP）：SMB 共享根目录不可写（2026-12-05 实测 Permission denied）
KEEP_LIST="$GP/.nas-keep.$$"
LIST="$GP/.nas-list.$$"
: > "$KEEP_LIST"
: > "$LIST"
trap 'cleanup; rm -f "$KEEP_LIST" "$LIST" 2>/dev/null' EXIT
# 远端清单按时间倒序（文件名里就是 UTC 时间戳），新的在前
ls -1t "$DEST"/gp-*.sqlite 2>/dev/null > "$LIST"
awk -v recent="$KEEP_RECENT" -v days="$KEEP_DAYS" '
  {
    path = $0;
    base = path; sub(/.*\//, "", base);
    day = substr(base, 4, 8);          # gp-YYYYMMDDHHMMSS.sqlite → YYYYMMDD
    keep = 0;
    if (NR <= recent) keep = 1;
    if (!(day in seen) && seenCount < days) { keep = 1; seen[day] = 1; seenCount++ }
    if (keep) print path;
  }' "$LIST" > "$KEEP_LIST"

pruned=0
while read -r f; do
  [ -n "$f" ] || continue
  if ! grep -Fxq "$f" "$KEEP_LIST" 2>/dev/null; then
    if rm -f "$f" 2>/dev/null; then pruned=$((pruned + 1)); fi
  fi
done < "$LIST"
rm -f "$KEEP_LIST" "$LIST" 2>/dev/null

after=$(ls -1 "$DEST"/gp-*.sqlite 2>/dev/null | wc -l | tr -d ' ')
used=$(du -sh "$DEST" 2>/dev/null | awk '{print $1}')

# ---------- 4. 收尾（trap 会卸载；这里先主动卸一次，保证 du 之后不再读写） ----------
cleanup
trap - EXIT

if [ "$copied" -gt 0 ] || [ "$failed" -gt 0 ] || [ "$pruned" -gt 0 ]; then
  log "同步 $copied 份，失败 $failed，清理 $pruned 份，远端 ${before:-0} → ${after:-0} 份（${used:-?}）"
else
  # 没有变化时不刷日志，但每周留一条心跳（周日 00:xx）
  case "$(date '+%u%H')" in
    700) log "无变化：远端 ${after:-0} 份（${used:-?}）" ;;
  esac
fi

exit 0
