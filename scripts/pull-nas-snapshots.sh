#!/bin/sh
# iMac：定期从 NAS 拉数据库快照（v2.20.0：两端角色切换）
# =========================================================================
# 被谁调用：
#   iMac 的 LaunchAgent com.gp.pull（StartInterval 900，由 install-role-guards.sh 安装）
#   或手工：sh ~/gp/scripts/pull-nas-snapshots.sh
#
# 为什么需要它：
#   NAS 成为 active 之后，它的数据在 /data/gp/data。iMac 作为备机要能接管，
#   手里必须有「NAS 最新的一份库」；而 NAS 与 iMac 之间只有 SMB 共享（没有互信 SSH）。
#   所以由 iMac 每 15 分钟把 NAS 上的 switch/snapshots/gp-*.sqlite 拷到
#   ~/gp/backup/from-nas/（role-agent --tick 会把这里当成可选快照来源），
#   本地只保留最新 24 份（够覆盖 4 小时，切库时用最新的）。
#
# 约定：
#   - 凭据优先读取 ~/gp/.nas-cred（600），兼容 ~/.nas-cred；
#   - 已准备独立 Python 环境时，使用签名、加密的 SMB3 连接，无需挂载网络卷；
#   - NAS 不可达、权限被拒或目录为空会写入明确的失败状态，不能当作同步成功；
#   - 全程不打印密码；
#   - 日志 > 256KB 截断（只留最后 200 行）。
#
# 注意：本脚本只在 iMac（macOS，有 mount_smbfs）上跑；语法保持 POSIX sh。
set -u
umask 077

export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

GP_DIR="${GP_DIR:-$HOME/gp}"
# 已启用加密传输的主机若依赖缺失应报警，不能静默改用其他方式。
if [ -d "$GP_DIR/.sync-runtime/smb" ]; then
  if [ ! -x "$GP_DIR/.sync-runtime/smb/bin/python3" ] || [ ! -r "$GP_DIR/scripts/pull-smb.py" ]; then
    printf '%s error: SMB3 同步环境或脚本缺失\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "${PULL_LOG:-$GP_DIR/logs/pull-snapshots.log}"
    exit 1
  fi
  export GP_DIR
  exec "$GP_DIR/.sync-runtime/smb/bin/python3" -I "$GP_DIR/scripts/pull-smb.py"
fi

# 凭据文件跟 sync-nas.sh 用同一份：~/gp/.nas-cred（不是 ~/.nas-cred）
# 2026-12-05 修：原默认值指向 ~/.nas-cred，且只认 SMB_USER/SMB_PASS，
# 而实际文件里的变量是 NAS_USER/NAS_PASS/NAS_HOST/NAS_SHARE，
# 于是 com.gp.pull 每 15 分钟都只写一行「没有读到 NAS 凭据」，
# iMac 备机永远没有可用快照（NAS 挂了也接管不了）。
if [ -n "${NAS_CRED:-}" ]; then
  CRED="$NAS_CRED"
elif [ -f "$GP_DIR/.nas-cred" ]; then
  CRED="$GP_DIR/.nas-cred"
else
  CRED="$HOME/.nas-cred"
fi
MNT="${NAS_MNT:-$GP_DIR/.nas-mnt}"
DST="${NAS_SNAPSHOT_DIR:-$GP_DIR/backup/from-nas}"
LOG="${PULL_LOG:-$GP_DIR/logs/pull-snapshots.log}"
HOST="${NAS_HOST:-192.168.31.175}"
SHARE="${NAS_SHARE:-data-231627738}"
# 远端快照目录：SMB 共享里 gp/data/switch/snapshots（可用 NAS_SNAPSHOT_SRC 覆盖）
SRC="${NAS_SNAPSHOT_SRC:-$MNT/gp/data/switch/snapshots}"
KEEP=24
LOG_LIMIT=262144

mkdir -p "$DST" 2>/dev/null || true
mkdir -p "$(dirname "$LOG")" 2>/dev/null || true

log_line() {
  # 参数：一行文本（不包含密码，调用方保证）
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" >> "$LOG" 2>/dev/null || true
}

rotate_log() {
  [ -f "$LOG" ] || return 0
  size=$(wc -c < "$LOG" 2>/dev/null | tr -d ' ')
  case "$size" in
    ''|*[!0-9]*) return 0 ;;
  esac
  if [ "$size" -gt "$LOG_LIMIT" ]; then
    tail -n 200 "$LOG" > "$LOG.tmp" 2>/dev/null && mv -f "$LOG.tmp" "$LOG" 2>/dev/null || true
  fi
}

MOUNTED_BY_US=0

cleanup() {
  if [ "$MOUNTED_BY_US" = "1" ]; then
    umount "$MNT" >/dev/null 2>&1 || diskutil unmount "$MNT" >/dev/null 2>&1 || true
  fi
  rotate_log
}
# POSIX sh 的 EXIT trap：正常结束、被 kill 都会走到，保证不留下挂死的 SMB 挂载
trap cleanup EXIT

rotate_log

# 1) 凭据：先 sed 容错解析，值可能带引号或 Windows 换行
#    两种变量名都认：NAS_USER/NAS_PASS（sync-nas.sh / .nas-cred 实际格式）与 SMB_USER/SMB_PASS（旧格式）
read_var() {
  sed -n "s/^$1=//p" "$CRED" 2>/dev/null | head -1 | tr -d '\r' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}
SMB_USER=""
SMB_PASS=""
CRED_HOST=""
CRED_SHARE=""
if [ -f "$CRED" ]; then
  SMB_USER=$(read_var NAS_USER)
  [ -n "$SMB_USER" ] || SMB_USER=$(read_var SMB_USER)
  SMB_PASS=$(read_var NAS_PASS)
  [ -n "$SMB_PASS" ] || SMB_PASS=$(read_var SMB_PASS)
  CRED_HOST=$(read_var NAS_HOST)
  CRED_SHARE=$(read_var NAS_SHARE)
  [ -n "$CRED_HOST" ] || CRED_HOST="$HOST"
  [ -n "$CRED_SHARE" ] || CRED_SHARE="$SHARE"
fi
HOST="$CRED_HOST"
SHARE="$CRED_SHARE"
SRC="${NAS_SNAPSHOT_SRC:-$MNT/gp/data/switch/snapshots}"
if [ -z "$SMB_USER" ] || [ -z "$SMB_PASS" ]; then
  log_line "error: 未配置 NAS 凭据"
  exit 1
fi

# 2) 挂载 SMB（已经挂载就复用，避免重复 mount 失败）
if mount 2>/dev/null | grep -F " on $MNT (" >/dev/null 2>&1; then
  MOUNTED_BY_US=0
else
  mkdir -p "$MNT" 2>/dev/null || true
  if ! /sbin/mount_smbfs "//$SMB_USER:$SMB_PASS@$HOST/$SHARE" "$MNT" >/dev/null 2>&1; then
    # 挂载失败常见原因：NAS 离线 / 密码变了 / 共享名变了。只记一行，不重试轰炸。
    log_line "error: 挂载 NAS 共享失败，请检查网络、共享与凭据"
    exit 1
  fi
  MOUNTED_BY_US=1
fi

# 3) 拷贝本地还没有的快照（用文件名判重；远端文件名就是 UTC 时间戳，字典序=时间序）
# macOS 会在挂载成功之后单独检查发起进程读取网络卷的权限。glob 无匹配不等于没有新备份。
if ! ls -A "$SRC" >/dev/null 2>&1; then
  log_line "error: 无法读取 NAS 快照目录，请核对共享路径和 macOS 网络卷访问权限"
  exit 2
fi
if [ ! -d "$DST" ] || [ ! -w "$DST" ]; then
  log_line "error: 本机备份目录不可写"
  exit 2
fi
FOUND=0
COPIED=0
FAILED=0
for remote in "$SRC"/gp-*.sqlite; do
  [ -f "$remote" ] || continue
  name=$(basename "$remote")
  printf '%s\n' "$name" | grep -Eq '^gp-[0-9]{8}T[0-9]{6}Z\.sqlite$' || continue
  FOUND=$((FOUND + 1))
  if [ -s "$DST/$name" ] && cmp -s "$remote" "$DST/$name"; then
    continue
  fi
  if cp -p "$remote" "$DST/$name.tmp" >/dev/null 2>&1 &&
    cmp -s "$remote" "$DST/$name.tmp" &&
    [ "$(/usr/bin/sqlite3 -readonly "$DST/$name.tmp" 'PRAGMA quick_check;' 2>/dev/null)" = "ok" ]; then
    if mv -f "$DST/$name.tmp" "$DST/$name" >/dev/null 2>&1; then
      COPIED=$((COPIED + 1))
    else
      rm -f "$DST/$name.tmp" >/dev/null 2>&1 || true
      FAILED=$((FAILED + 1))
    fi
  else
    rm -f "$DST/$name.tmp" >/dev/null 2>&1 || true
    FAILED=$((FAILED + 1))
  fi
done

if [ "$FOUND" -eq 0 ]; then
  log_line "error: NAS 快照目录没有可读取的快照，保留现有备份"
  exit 2
fi
if [ "$FAILED" -gt 0 ]; then
  log_line "error: 新增 $COPIED 份，$FAILED 份复制或校验失败，保留原备份"
  exit 3
fi

# 4) 只保留最新 KEEP 份（文件名倒序；tail -n +25 即第 25 个及以后全删）
if [ "$COPIED" -gt 0 ] || [ "$FAILED" -gt 0 ]; then
  ls -1 "$DST" 2>/dev/null | grep -E '^gp-[0-9]{8}T[0-9]{6}Z\.sqlite$' | sort -r | tail -n +$((KEEP + 1)) | while IFS= read -r old; do
    [ -n "$old" ] && rm -f "$DST/$old" >/dev/null 2>&1
  done
fi

# 5) 卸载（复用的挂载不动它）
if [ "$MOUNTED_BY_US" = "1" ]; then
  umount "$MNT" >/dev/null 2>&1 || diskutil unmount "$MNT" >/dev/null 2>&1 || true
  MOUNTED_BY_US=0
fi

LATEST=$(ls -1t "$DST"/gp-*.sqlite 2>/dev/null | head -1)
MTIME=$(stat -f %m "$LATEST" 2>/dev/null || echo 0)
AGE=$(( $(date +%s) - MTIME ))
if [ "$AGE" -lt -60 ] || [ "$AGE" -gt 1800 ]; then
  log_line "warn: 最新快照时间异常或已超过 30 分钟，滞后 ${AGE} 秒"
  exit 4
fi
log_line "ok: 远端 $FOUND 份，新增 $COPIED 份，最新滞后 ${AGE} 秒"
exit 0
