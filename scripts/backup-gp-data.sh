#!/bin/sh
# 寰球智投 NAS 每日数据备份（v2.20.0 修订，2026-12-05）
# =========================================================================
# 由 systemd `gp-data-backup.timer` 每天 03:30 触发（Persistent=true，错过会补跑）。
#
# 为什么改（2026-12-05）：
#   原脚本用 `tar -czf data-<日期>.tar.gz -C /data/gp data` 打包整个 data/，
#   但 data/ 里现在有两类「不该重复打包」的目录：
#     - data/bridge-backup  iMac 每 15 分钟同步过来的异地镜像（当时已 737 MB / 523 份）
#     - data/switch/snapshots  切换/容错用的 10 分钟级快照
#   7 天保留会把它们重复打包进 tar，很快吃光 /data（当时只剩 7.5 G）。
#   现在排除掉这两类目录，每日 tar 回到「真正的业务数据」量级（约 2 MB）。
#
# 保留策略（各自独立，不互相影响）：
#   - gp-YYYYMMDD.sqlite        每日库快照      保留 7 份
#   - data-YYYYMMDD.tar.gz      每日数据包      保留 7 份
#   - gp-before-*.sqlite        部署前库快照    保留 8 份（原来被 7 份的规则误清）
#
# 本文件必须保持 POSIX sh 语法（NAS 是 BusyBox sh）。
set -u

B=/data/backup/gp-data
GP=/data/gp
NODE=/data/node24/bin/node
KEEP_DAILY_DB=7
KEEP_TAR=7
KEEP_DEPLOY=8

DAY=$(date +%Y%m%d)
log() { echo "[$(date '+%F %T')] $*"; }

mkdir -p "$B" || { log "ERR 无法创建 $B"; exit 1; }

# ---------- 1. SQLite 一致性快照（服务在跑也安全） ----------
if [ -f "$GP/data/gp.sqlite" ]; then
  if "$NODE" "$GP/scripts/backup-sqlite.mjs" "$B/gp-$DAY.sqlite" >/dev/null 2>&1; then
    log "库快照完成：$B/gp-$DAY.sqlite"
  else
    log "WARN 库快照失败（继续打包其余数据）"
  fi
else
  log "WARN 没有 $GP/data/gp.sqlite（跳过库快照）"
fi

# ---------- 2. 其余数据打包 ----------
# 排除：库文件本身（避免打进不一致副本）、异地镜像、切换快照、日志
tar -czf "$B/data-$DAY.tar.gz" \
  --exclude='data/gp.sqlite*' \
  --exclude='data/bridge-backup' \
  --exclude='data/bridge-backup/*' \
  --exclude='data/switch/snapshots' \
  --exclude='data/switch/snapshots/*' \
  -C "$GP" data 2>/dev/null
if [ -f "$B/data-$DAY.tar.gz" ]; then
  SIZE=$(ls -l "$B/data-$DAY.tar.gz" 2>/dev/null | awk '{print $5}')
  log "数据包完成：$B/data-$DAY.tar.gz（${SIZE:-?} 字节）"
else
  log "WARN 数据包打包失败"
fi

# ---------- 3. 轮转（只动本目录，不碰别处的镜像/快照） ----------
prune_glob() {
  # $1 = glob 前缀（不含 .sqlite/.tar.gz 后缀），$2 = 保留份数
  PATTERN="$1"
  KEEP="$2"
  # shellcheck disable=SC2012
  ls -1t $PATTERN 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r f; do
    rm -f "$f" 2>/dev/null && log "清理旧备份：$(basename "$f")"
  done
}

prune_glob "$B/gp-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9].sqlite" "$KEEP_DAILY_DB"
prune_glob "$B/data-*.tar.gz" "$KEEP_TAR"
prune_glob "$B/gp-before-*.sqlite" "$KEEP_DEPLOY"

log "备份结束：$(ls -1 "$B"/gp-[0-9]*.sqlite 2>/dev/null | wc -l | tr -d ' ') 份库快照 / $(ls -1 "$B"/data-*.tar.gz 2>/dev/null | wc -l | tr -d ' ') 份数据包"
exit 0
