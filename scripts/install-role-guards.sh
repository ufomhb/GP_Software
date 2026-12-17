#!/bin/sh
# 安装 / 刷新两端角色守卫（v2.20.0：iMac / NAS 双活切换）
# =========================================================================
# 谁调用：
#   - src/lib/switchover.js 的「安装守卫」步骤：uploadScripts() 把 6 个脚本 tar 到
#     目标机 /tmp/gp-guards-<id>/scripts/，再用
#       sh <installer> --instance=imac|nas --role=active|standby \
#          --gp-dir=... --data-dir=... --enable-failover=0|1 \
#          --public-url=... --config-json='<json>' [--reload=0|1]
#     调用本脚本；切换流水线的 guards 步排在 promote 之后，会统一传 --reload=0：
#     此时只写文件 + enable/disable 状态，不 bootout/bootstrap、不 start/stop，
#     避免在切换刚完成时把正在跑的 cloudflared 掐掉造成 2~5 秒公网抖动。
#   - 手工：sh ~/gp/scripts/install-role-guards.sh --instance=imac
#
# 安装的东西（幂等，可反复执行）：
#   <gp>/scripts/  role-agent.mjs / tunnel-guard.sh / watchdog-guard.sh / pull-nas-snapshots.sh
#   <data>/switch/ role.json（按参数或现有值）、config.json（规范化）
#   iMac：~/Library/LaunchAgents/com.gp.tunnel.plist      → bash tunnel-guard.sh
#         ~/Library/LaunchAgents/com.gp.watchdog.plist    → bash watchdog-guard.sh
#         ~/Library/LaunchAgents/com.gp.failover.plist    → node role-agent.mjs --tick（60s）
#         ~/Library/LaunchAgents/com.gp.pull.plist        → bash pull-nas-snapshots.sh（900s）
#   NAS： /etc/systemd/system/gp-tunnel.service           → tunnel-guard.sh
#         gp-failover.service + gp-failover.timer         → role-agent.mjs --tick（60s）
#         gp-snapshot.service + gp-snapshot.timer         → role-agent.mjs --snapshot（600s）
#
# 安全约定：
#   - 只有 role=active 才加载隧道/看护任务；standby 一律 bootout / disable（备机不抢隧道）；
#   - 快照任务（iMac com.gp.pull / NAS gp-snapshot.timer）**无条件启用**：数据新鲜度
#     不只服务容错，后台改 config.json 不会再跑安装器，不能因为 failover 关着就不拍快照；
#     NAS 的 gp-snapshot.service 用 `--snapshot --if-active`，备机不拍自己那份旧库
#     （备机数据来自对方 active 侧的同步：NAS 的 bridge-backup / iMac 的 from-nas）；
#   - 不改 gp-terminal 的 enable 状态（应用由切换/容错流程自己管）；
#   - 改写 plist / unit 前先备份 *.bak-<时间戳>；NAS 上的原 unit 另存 <gp>/deploy/units/；
#   - --reload=0|1（默认 1）：
#       1 = 装完立即 bootout/bootstrap（iMac）或 enable+start / disable+stop（NAS）；
#       0 = 只写文件 + 改 enable/disable 状态，不 bootout/bootstrap、不 start/stop，
#           正在跑的 cloudflared/watchdog 不受影响，新守卫在下次自然重启时生效；
#   - 最后回读校验，成功输出一行
#       GUARDS_OK platform=... instance=... role=... tunnel=0|1 watchdog=0|1 agent=0|1 config=0|1 reload=0|1
#     失败输出 GUARDS_FAIL <原因> 且 exit 1。
#
# 本文件必须保持 POSIX sh 语法（NAS 是 BusyBox sh，没有 bash：禁用 [[ ]]、数组、local 等）。
set -u

export PATH="/usr/local/sbin:/usr/local/bin:/opt/homebrew/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"

STAMP=$(date '+%Y%m%d%H%M%S' 2>/dev/null || echo 0)

# ---------------------------------------------------------------- 参数
INSTANCE=""
ROLE=""
ENABLE_FAILOVER=""
PUBLIC_URL=""
DATA_DIR=""
CONFIG_JSON=""
GP_DIR=""
# --reload=0|1（默认 1）：1=装完立即 bootout/bootstrap / start-stop（手工安装用）；
# 0=只写文件与 enable/disable 状态，不动正在跑的进程（切换流水线 guards 步用）。
RELOAD=1

fail() {
  printf 'GUARDS_FAIL %s\n' "$1"
  exit 1
}

note() {
  printf 'guards: %s\n' "$1"
}

# 备份文件（不改名也不删除原文件；不存在就跳过）
backup_file() {
  [ -f "$1" ] || return 0
  cp -p "$1" "$1.bak-$STAMP" 2>/dev/null || true
}

# launchd：按 label 卸载（plist 路径与 label 两种写法都试，失败忽略）
bootout_label() {
  /bin/launchctl bootout "gui/$UID_NUM" "$1" >/dev/null 2>&1 || true
  /bin/launchctl bootout "gui/$UID_NUM/$2" >/dev/null 2>&1 || true
}

# launchd：加载 plist；bootstrap 在无 Aqua 会话 / 已加载时可能失败，退回 load -w
bootstrap_plist() {
  /bin/launchctl bootstrap "gui/$UID_NUM" "$1" >/dev/null 2>&1 && return 0
  /bin/launchctl load -w "$1" >/dev/null 2>&1 && return 0
  return 1
}

# systemd：原 unit 备份到 /etc/systemd/system/*.bak-<戳> 与 <gp>/deploy/units/
backup_unit() {
  src_unit="$UNIT_DIR/$1"
  [ -f "$src_unit" ] || return 0
  cp -p "$src_unit" "$src_unit.bak-$STAMP" 2>/dev/null || true
  cp -p "$src_unit" "$GP_DIR/deploy/units/$1.bak-$STAMP" 2>/dev/null || true
}

for arg in "$@"; do
  case "$arg" in
    --instance=*) INSTANCE=${arg#*=} ;;
    --role=*) ROLE=${arg#*=} ;;
    --enable-failover=*) ENABLE_FAILOVER=${arg#*=} ;;
    --public-url=*) PUBLIC_URL=${arg#*=} ;;
    --data-dir=*) DATA_DIR=${arg#*=} ;;
    --config-json=*) CONFIG_JSON=${arg#*=} ;;
    --gp-dir=*) GP_DIR=${arg#*=} ;;
    --reload=*) RELOAD=${arg#*=} ;;
    -h|--help)
      echo "usage: sh install-role-guards.sh --instance=imac|nas [--role=active|standby] [--enable-failover=0|1] [--public-url=URL] [--data-dir=DIR] [--gp-dir=DIR] [--config-json=JSON] [--reload=0|1]"
      exit 0
      ;;
    *)
      fail "unknown-arg $arg"
      ;;
  esac
done

# ---------------------------------------------------------------- 平台 / 参数校验
UNAME=$(uname -s 2>/dev/null || echo unknown)
case "$UNAME" in
  Darwin) PLATFORM=darwin ;;
  Linux) PLATFORM=linux ;;
  *) fail "unsupported-platform $UNAME" ;;
esac

case "$INSTANCE" in
  imac|nas) ;;
  *) fail "instance-required（--instance=imac|nas）" ;;
esac

if [ -n "$ROLE" ]; then
  case "$ROLE" in
    active|standby) ;;
    *) fail "bad-role $ROLE（只能是 active|standby）" ;;
  esac
fi

if [ -n "$ENABLE_FAILOVER" ]; then
  case "$ENABLE_FAILOVER" in
    0|1) ;;
    *) fail "bad-enable-failover $ENABLE_FAILOVER（只能是 0|1）" ;;
  esac
fi

case "$RELOAD" in
  0|1) ;;
  *) fail "bad-reload $RELOAD（只能是 0|1）" ;;
esac

if [ -z "$GP_DIR" ]; then
  if [ "$PLATFORM" = "darwin" ]; then
    GP_DIR="$HOME/gp"
  else
    GP_DIR="/data/gp"
  fi
fi
[ -n "$DATA_DIR" ] || DATA_DIR="$GP_DIR/data"
[ -n "$GP_DIR" ] || fail "gp-dir-empty"

SRC_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd) || fail "source-dir"
note "platform=$PLATFORM instance=$INSTANCE gp=$GP_DIR data=$DATA_DIR src=$SRC_DIR"

# ---------------------------------------------------------------- node
NODE_BIN="${NODE_BIN:-}"
if [ -z "$NODE_BIN" ]; then
  if [ "$PLATFORM" = "darwin" ]; then
    NODE_CANDIDATE=/usr/local/node24/bin/node
  else
    NODE_CANDIDATE=/data/node24/bin/node
  fi
  if [ -x "$NODE_CANDIDATE" ]; then
    NODE_BIN="$NODE_CANDIDATE"
  else
    NODE_BIN=$(command -v node 2>/dev/null || true)
  fi
fi
[ -n "$NODE_BIN" ] || fail "node-not-found"
"$NODE_BIN" --version >/dev/null 2>&1 || fail "node-not-runnable $NODE_BIN"

# ---------------------------------------------------------------- 目录 / 复制脚本
GUARD_FILES="role-agent.mjs writer-authority.mjs standby-db.mjs recovery-check.mjs db-counts.mjs tunnel-guard.sh watchdog-guard.sh pull-nas-snapshots.sh pull-smb.py push-smb.py sync-nas.sh pull-smb-requirements.txt"
for f in $GUARD_FILES; do
  [ -f "$SRC_DIR/$f" ] || fail "missing-source $f"
done

mkdir -p "$GP_DIR/scripts" || fail "mkdir-scripts"
# 仅更新守卫也必须能验证原有的主机授权。私钥不随安装包分发。
mkdir -p "$GP_DIR/src/lib" || fail "mkdir-lib"
for f in writer-authority.js witness.js witness-host.js switch-decision.js; do
  dest="$GP_DIR/src/lib/$f"
  cat "$SRC_DIR/../src/lib/$f" > "$dest.tmp" || fail "copy-$f"
  "$NODE_BIN" --check < "$dest.tmp" || fail "syntax-$f"
  mv -f "$dest.tmp" "$dest" || fail "install-$f"
done
mkdir -p "$DATA_DIR/switch/snapshots" || fail "mkdir-snapshots"
mkdir -p "$GP_DIR/logs" || fail "mkdir-logs"
mkdir -p "$GP_DIR/backup/from-nas" || fail "mkdir-from-nas"
mkdir -p "$GP_DIR/deploy/units" 2>/dev/null || true

for f in $GUARD_FILES; do
  dest="$GP_DIR/scripts/$f"
  # 用 cat 而不是 cp：源和目标是同一个文件时 cp 会报错，cat 不会
  cat "$SRC_DIR/$f" > "$dest.tmp" 2>/dev/null || fail "copy-$f"
  chmod 755 "$dest.tmp" 2>/dev/null || true
  mv -f "$dest.tmp" "$dest" 2>/dev/null || fail "copy-$f"
done
chmod +x "$GP_DIR/scripts/tunnel-guard.sh" "$GP_DIR/scripts/watchdog-guard.sh" 2>/dev/null || true
chmod +x "$GP_DIR/scripts/pull-nas-snapshots.sh" 2>/dev/null || true

"$NODE_BIN" --check "$GP_DIR/scripts/role-agent.mjs" >/dev/null 2>&1 || fail "agent-syntax"

# ---------------------------------------------------------------- 读现有 config / role
CONFIG_FILE="$DATA_DIR/switch/config.json"
ROLE_FILE="$DATA_DIR/switch/role.json"

config_enabled() {
  # 我们写出的 config.json 是 pretty JSON，但是 switchover 推下来的也可能是紧凑 JSON，
  # 两种都能匹配：`"enabled": true` / `"enabled":true`
  if [ -f "$CONFIG_FILE" ] && grep -q '"enabled"[[:space:]]*:[[:space:]]*true' "$CONFIG_FILE" 2>/dev/null; then
    echo 1
  else
    echo 0
  fi
}

read_role_field() {
  # $1=文件 $2=字段名（只用于 role / by 两个内部字段）
  [ -f "$1" ] || return 0
  sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" 2>/dev/null | head -1
}

# ---------------------------------------------------------------- 写 config（只有显式给了参数才动）
if [ -n "$CONFIG_JSON" ] || [ -n "$ENABLE_FAILOVER" ] || [ -n "$PUBLIC_URL" ]; then
  note "写 config.json（规范化 failover/sync）"
  if [ -n "$CONFIG_JSON" ]; then
    CONFIG_OUT=$("$NODE_BIN" "$GP_DIR/scripts/role-agent.mjs" --set-config \
      "--config-json=$CONFIG_JSON" \
      "--enable-failover=$ENABLE_FAILOVER" \
      "--public-url=$PUBLIC_URL" \
      "--data-dir=$DATA_DIR" \
      "--config=$CONFIG_FILE" 2>&1) || fail "set-config-failed: $(printf '%s' "$CONFIG_OUT" | tail -n 1)"
  else
    CONFIG_OUT=$("$NODE_BIN" "$GP_DIR/scripts/role-agent.mjs" --set-config \
      "--enable-failover=$ENABLE_FAILOVER" \
      "--public-url=$PUBLIC_URL" \
      "--data-dir=$DATA_DIR" \
      "--config=$CONFIG_FILE" 2>&1) || fail "set-config-failed: $(printf '%s' "$CONFIG_OUT" | tail -n 1)"
  fi
fi

if [ -n "$ENABLE_FAILOVER" ]; then
  EFFECTIVE_ENABLED="$ENABLE_FAILOVER"
else
  EFFECTIVE_ENABLED=$(config_enabled)
fi
case "$EFFECTIVE_ENABLED" in
  0|1) ;;
  *) EFFECTIVE_ENABLED=0 ;;
esac

# ---------------------------------------------------------------- 定角色
# 优先级：显式 --role > 现有 role.json > 隧道当前是否在跑（bootstrap）
CURRENT_ROLE=""
CURRENT_BY=""
if [ -f "$ROLE_FILE" ]; then
  CURRENT_ROLE=$(read_role_field "$ROLE_FILE" role)
  CURRENT_BY=$(read_role_field "$ROLE_FILE" by)
fi

if [ -n "$ROLE" ]; then
  TARGET_ROLE="$ROLE"
  TARGET_BY="manual"
  TARGET_REASON="install-role-guards"
elif [ "$CURRENT_ROLE" = "active" ] || [ "$CURRENT_ROLE" = "standby" ]; then
  TARGET_ROLE="$CURRENT_ROLE"
  case "$CURRENT_BY" in
    manual|failover|bootstrap) TARGET_BY="$CURRENT_BY" ;;
    *) TARGET_BY="bootstrap" ;;
  esac
  TARGET_REASON="install-keep-role"
else
  TUNNEL_RUNNING=0
  if [ "$PLATFORM" = "darwin" ]; then
    if /bin/launchctl print "gui/$(id -u)/com.gp.tunnel" >/dev/null 2>&1; then
      TUNNEL_RUNNING=1
    fi
  else
    if [ "$(systemctl is-active gp-tunnel 2>/dev/null)" = "active" ]; then
      TUNNEL_RUNNING=1
    fi
  fi
  if [ "$TUNNEL_RUNNING" = "1" ]; then
    TARGET_ROLE="active"
    TARGET_REASON="bootstrap-tunnel-running"
  else
    TARGET_ROLE="standby"
    TARGET_REASON="bootstrap-tunnel-stopped"
  fi
  TARGET_BY="bootstrap"
fi

note "role：${CURRENT_ROLE:-none} -> $TARGET_ROLE（by=$TARGET_BY reason=$TARGET_REASON）"
ROLE_OUT=$("$NODE_BIN" "$GP_DIR/scripts/role-agent.mjs" --role \
  "--instance=$INSTANCE" \
  "--role=$TARGET_ROLE" \
  "--by=$TARGET_BY" \
  "--reason=$TARGET_REASON" \
  "--data-dir=$DATA_DIR" \
  "--role-file=$ROLE_FILE" 2>&1) || fail "write-role-failed: $(printf '%s' "$ROLE_OUT" | tail -n 1)"
case "$ROLE_OUT" in
  ROLE_OK*) ;;
  *) fail "write-role-unexpected: $(printf '%s' "$ROLE_OUT" | tail -n 1)" ;;
esac

# ---------------------------------------------------------------- iMac：launchd
UID_NUM=$(id -u 2>/dev/null || echo 501)
PLIST_DIR="$HOME/Library/LaunchAgents"

case "$PLATFORM" in
  darwin)
    mkdir -p "$PLIST_DIR" || fail "mkdir-launchagents"
    TUNNEL_PLIST="$PLIST_DIR/com.gp.tunnel.plist"
    WATCHDOG_PLIST="$PLIST_DIR/com.gp.watchdog.plist"
    FAILOVER_PLIST="$PLIST_DIR/com.gp.failover.plist"
    PULL_PLIST="$PLIST_DIR/com.gp.pull.plist"

    for p in "$TUNNEL_PLIST" "$WATCHDOG_PLIST" "$FAILOVER_PLIST" "$PULL_PLIST"; do
      backup_file "$p"
    done

    # --- com.gp.tunnel -------------------------------------------------
    cat > "$TUNNEL_PLIST.tmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.gp.tunnel</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$GP_DIR/scripts/tunnel-guard.sh</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$GP_DIR</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>$GP_DIR/logs/tunnel.log</string>
  <key>StandardErrorPath</key>
  <string>$GP_DIR/logs/tunnel.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TZ</key>
    <string>Asia/Shanghai</string>
    <key>PATH</key>
    <string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>GP_DATA_DIR</key>
    <string>$DATA_DIR</string>
    <key>GP_INSTANCE</key>
    <string>$INSTANCE</string>
  </dict>
</dict>
</plist>
EOF
    mv -f "$TUNNEL_PLIST.tmp" "$TUNNEL_PLIST" 2>/dev/null || fail "write-tunnel-plist"

    # --- com.gp.watchdog ----------------------------------------------
    cat > "$WATCHDOG_PLIST.tmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.gp.watchdog</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$GP_DIR/scripts/watchdog-guard.sh</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$GP_DIR</string>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>60</integer>
  <key>StandardOutPath</key>
  <string>$GP_DIR/logs/watchdog-guard.log</string>
  <key>StandardErrorPath</key>
  <string>$GP_DIR/logs/watchdog-guard.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TZ</key>
    <string>Asia/Shanghai</string>
    <key>PATH</key>
    <string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>GP_DATA_DIR</key>
    <string>$DATA_DIR</string>
    <key>GP_INSTANCE</key>
    <string>$INSTANCE</string>
    <key>GP_WATCHDOG</key>
    <string>$GP_DIR/scripts/watchdog.sh</string>
  </dict>
</dict>
</plist>
EOF
    mv -f "$WATCHDOG_PLIST.tmp" "$WATCHDOG_PLIST" 2>/dev/null || fail "write-watchdog-plist"

    # --- com.gp.failover（容错代理，60s 一次）---------------------------
    cat > "$FAILOVER_PLIST.tmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.gp.failover</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$GP_DIR/scripts/role-agent.mjs</string>
    <string>--tick</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$GP_DIR</string>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>60</integer>
  <key>StandardOutPath</key>
  <string>$GP_DIR/logs/failover.log</string>
  <key>StandardErrorPath</key>
  <string>$GP_DIR/logs/failover.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TZ</key>
    <string>Asia/Shanghai</string>
    <key>PATH</key>
    <string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>GP_DATA_DIR</key>
    <string>$DATA_DIR</string>
    <key>GP_INSTANCE</key>
    <string>$INSTANCE</string>
  </dict>
</dict>
</plist>
EOF
    mv -f "$FAILOVER_PLIST.tmp" "$FAILOVER_PLIST" 2>/dev/null || fail "write-failover-plist"

    # --- com.gp.pull（每 15 分钟从 NAS 拉快照）-------------------------
    cat > "$PULL_PLIST.tmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.gp.pull</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$GP_DIR/scripts/pull-nas-snapshots.sh</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$GP_DIR</string>
  <key>StartInterval</key>
  <integer>900</integer>
  <key>StandardOutPath</key>
  <string>$GP_DIR/logs/pull.log</string>
  <key>StandardErrorPath</key>
  <string>$GP_DIR/logs/pull.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TZ</key>
    <string>Asia/Shanghai</string>
    <key>PATH</key>
    <string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
</dict>
</plist>
EOF
    mv -f "$PULL_PLIST.tmp" "$PULL_PLIST" 2>/dev/null || fail "write-pull-plist"

    # 隧道与看护：只有 active 才加载；standby 必须 bootout（备机不抢隧道/不起应用）
    # reload=0 时跳过所有 launchctl 动作：切换刚完成，正在跑的 cloudflared 不能被掐断，
    # 新守卫（plist 里的 ProgramArguments）在下次自然重启 / 重新登录时生效。
    if [ "$RELOAD" = "1" ]; then
      bootout_label "$TUNNEL_PLIST" com.gp.tunnel
      bootout_label "$WATCHDOG_PLIST" com.gp.watchdog
      if [ "$TARGET_ROLE" = "active" ]; then
        bootstrap_plist "$TUNNEL_PLIST" || note "隧道 plist bootstrap 未确认（无 GUI 会话时正常）"
        bootstrap_plist "$WATCHDOG_PLIST" || note "看护 plist bootstrap 未确认（无 GUI 会话时正常）"
      fi

      # 容错代理：总闸关着就不加载，别让它每 60s 白跑
      bootout_label "$FAILOVER_PLIST" com.gp.failover
      if [ "$EFFECTIVE_ENABLED" = "1" ]; then
        bootstrap_plist "$FAILOVER_PLIST" || note "容错 plist bootstrap 未确认（无 GUI 会话时正常）"
      fi

      # 快照拉取任务只在 iMac（darwin）上有意义，总是安装
      bootout_label "$PULL_PLIST" com.gp.pull
      bootstrap_plist "$PULL_PLIST" || note "拉快照 plist bootstrap 未确认（无 GUI 会话时正常）"

      sleep 1
    else
      note "reload=0：不 bootout/bootstrap launchd，新守卫等下次自然重启生效"
    fi
    ;;

  # ---------------------------------------------------------------- NAS：systemd
  linux)
    [ "$(id -u 2>/dev/null || echo 1)" = "0" ] || fail "need-root（要写 /etc/systemd/system）"
    SYSTEMCTL="/usr/bin/systemctl"
    [ -x "$SYSTEMCTL" ] || SYSTEMCTL=$(command -v systemctl 2>/dev/null || echo systemctl)
    UNIT_DIR=/etc/systemd/system

    for u in gp-tunnel.service gp-failover.service gp-failover.timer gp-snapshot.service gp-snapshot.timer; do
      backup_unit "$u"
    done

    cat > "$UNIT_DIR/gp-tunnel.service.tmp" <<EOF
[Unit]
Description=GP Cloudflare Tunnel (role guard)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
# 注意：用 /bin/sh 显式解释执行，不依赖脚本的 +x 位。
# 2026-12-05 踩过：代码部署的 tar 从 Windows 打包，所有文件都是 666，
# 每次部署都会把安装器 chmod 出来的 +x 覆盖掉，于是 systemd 直接执行脚本时报
# status=203/EXEC，隧道起不来。用解释器启动从根上避免这类回归。
ExecStart=/bin/sh $GP_DIR/scripts/tunnel-guard.sh
Restart=on-failure
RestartSec=5
Environment=GP_DATA_DIR=$DATA_DIR
Environment=GP_INSTANCE=$INSTANCE
Environment=CLOUDFLARED=/data/cf/cloudflared
Environment=CONFIG=/data/cf/config.yml
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

[Install]
WantedBy=multi-user.target
EOF
    mv -f "$UNIT_DIR/gp-tunnel.service.tmp" "$UNIT_DIR/gp-tunnel.service" 2>/dev/null || fail "write-gp-tunnel-unit"

    cat > "$UNIT_DIR/gp-failover.service.tmp" <<EOF
[Unit]
Description=GP role-agent failover tick (every 60s)

[Service]
Type=oneshot
ExecStart=$NODE_BIN $GP_DIR/scripts/role-agent.mjs --tick
Environment=GP_DATA_DIR=$DATA_DIR
Environment=GP_INSTANCE=$INSTANCE
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
EOF
    mv -f "$UNIT_DIR/gp-failover.service.tmp" "$UNIT_DIR/gp-failover.service" 2>/dev/null || fail "write-gp-failover-service"

    cat > "$UNIT_DIR/gp-failover.timer.tmp" <<EOF
[Unit]
Description=Run GP role-agent every 60 seconds

[Timer]
OnBootSec=90
OnUnitActiveSec=60
Persistent=false
Unit=gp-failover.service

[Install]
WantedBy=timers.target
EOF
    mv -f "$UNIT_DIR/gp-failover.timer.tmp" "$UNIT_DIR/gp-failover.timer" 2>/dev/null || fail "write-gp-failover-timer"

    cat > "$UNIT_DIR/gp-snapshot.service.tmp" <<EOF
[Unit]
Description=GP database snapshot (VACUUM INTO)

[Service]
Type=oneshot
# --if-active：只有本侧 active 才拍自己的库。备机的库是旧数据，mtime 新内容旧，
# 拍出来会被容错当成「最新快照」选走；备机的数据来自对方 active 侧同步（bridge-backup）。
ExecStart=$NODE_BIN $GP_DIR/scripts/role-agent.mjs --snapshot --if-active
Environment=GP_DATA_DIR=$DATA_DIR
Environment=GP_INSTANCE=$INSTANCE
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
EOF
    mv -f "$UNIT_DIR/gp-snapshot.service.tmp" "$UNIT_DIR/gp-snapshot.service" 2>/dev/null || fail "write-gp-snapshot-service"

    cat > "$UNIT_DIR/gp-snapshot.timer.tmp" <<EOF
[Unit]
Description=Run GP database snapshot every 10 minutes

[Timer]
OnBootSec=180
OnUnitActiveSec=600
Persistent=false
Unit=gp-snapshot.service

[Install]
WantedBy=timers.target
EOF
    mv -f "$UNIT_DIR/gp-snapshot.timer.tmp" "$UNIT_DIR/gp-snapshot.timer" 2>/dev/null || fail "write-gp-snapshot-timer"

    "$SYSTEMCTL" daemon-reload >/dev/null 2>&1 || true

    # 角色决定隧道是否开机自启（enable/disable 只改 wants 链接，不影响正在跑的进程）。
    # reload=1 才 start/stop：reload=0 时切换刚完成，不能把正在跑的 cloudflared 掐掉。
    if [ "$TARGET_ROLE" = "active" ]; then
      "$SYSTEMCTL" enable gp-tunnel >/dev/null 2>&1 || true
      if [ "$RELOAD" = "1" ]; then
        "$SYSTEMCTL" start gp-tunnel >/dev/null 2>&1 || true
      fi
    else
      "$SYSTEMCTL" disable gp-tunnel >/dev/null 2>&1 || true
      if [ "$RELOAD" = "1" ]; then
        "$SYSTEMCTL" stop gp-tunnel >/dev/null 2>&1 || true
      fi
    fi

    # 快照任务无条件启用：数据新鲜度不只服务容错 —— 用户可能「先装守卫（failover 关）」
    # 之后再在后台把容错切到 auto，而那时后台只写 config.json、不会再跑安装器；
    # 如果这里跟 --enable-failover 绑定，接管时手上就没有最新快照，容错等于白开。
    "$SYSTEMCTL" enable gp-snapshot.timer >/dev/null 2>&1 || true
    if [ "$RELOAD" = "1" ]; then
      "$SYSTEMCTL" start gp-snapshot.timer >/dev/null 2>&1 || true
    fi

    # 容错代理：按 --enable-failover 决定 enable/disable（reload=1 才 start/stop）
    if [ "$EFFECTIVE_ENABLED" = "1" ]; then
      "$SYSTEMCTL" enable gp-failover.timer >/dev/null 2>&1 || true
      if [ "$RELOAD" = "1" ]; then
        "$SYSTEMCTL" start gp-failover.timer >/dev/null 2>&1 || true
      fi
    else
      "$SYSTEMCTL" disable gp-failover.timer >/dev/null 2>&1 || true
      if [ "$RELOAD" = "1" ]; then
        "$SYSTEMCTL" stop gp-failover.timer >/dev/null 2>&1 || true
      fi
    fi
    if [ "$RELOAD" = "0" ]; then
      note "reload=0：不 start/stop systemd 单元，新守卫等下次自然重启生效"
    fi
    # 注意：不要动 gp-terminal 的 enable 状态（应用由切换/容错流程自己启停）
    ;;
esac

# ---------------------------------------------------------------- 回读校验
AGENT_OK=0
if [ -f "$GP_DIR/scripts/role-agent.mjs" ] && "$NODE_BIN" --check "$GP_DIR/scripts/role-agent.mjs" >/dev/null 2>&1; then
  AGENT_OK=1
fi
[ "$AGENT_OK" = "1" ] || fail "agent-verify-failed"

CONFIG_OK=0
if [ -f "$CONFIG_FILE" ]; then
  if "$NODE_BIN" -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$CONFIG_FILE" >/dev/null 2>&1; then
    CONFIG_OK=1
  fi
fi

ROLE_NOW=$(read_role_field "$ROLE_FILE" role)
[ "$ROLE_NOW" = "$TARGET_ROLE" ] || fail "role-verify-failed（文件里是 ${ROLE_NOW:-none}，期望 $TARGET_ROLE）"

TUNNEL_OK=0
WATCHDOG_OK=0

case "$PLATFORM" in
  darwin)
    if [ -f "$TUNNEL_PLIST" ] && grep -q 'tunnel-guard' "$TUNNEL_PLIST" 2>/dev/null; then
      if [ "$RELOAD" = "0" ]; then
        # reload=0：此刻刻意不动 launchd，只校验文件已写入；进程状态留给下次自然重启
        TUNNEL_OK=1
      elif [ "$TARGET_ROLE" = "active" ]; then
        # 光看 launchctl print 不够：guard 可能在决策后 exit 0（拒绝）而 job 仍处于 loaded。
        # 真正的要求是「cloudflared 进程在跑」，跟 switchover 的 startTunnel 判定口径一致。
        i=0
        while [ "$i" -lt 10 ]; do
          if /usr/bin/pgrep -f 'cloudflared.*config.yml' >/dev/null 2>&1; then
            TUNNEL_OK=1
            break
          fi
          sleep 2
          i=$((i + 1))
        done
      else
        # 备机：既不能有 guard 加载，也不能有 cloudflared 进程
        if ! /bin/launchctl print "gui/$UID_NUM/com.gp.tunnel" >/dev/null 2>&1 \
          && ! /usr/bin/pgrep -f 'cloudflared.*config.yml' >/dev/null 2>&1; then
          TUNNEL_OK=1
        fi
      fi
    fi
    if [ -f "$WATCHDOG_PLIST" ] && grep -q 'watchdog-guard' "$WATCHDOG_PLIST" 2>/dev/null; then
      if [ "$RELOAD" = "0" ]; then
        WATCHDOG_OK=1
      elif [ "$TARGET_ROLE" = "active" ]; then
        if /bin/launchctl print "gui/$UID_NUM/com.gp.watchdog" >/dev/null 2>&1; then
          WATCHDOG_OK=1
        fi
      else
        if ! /bin/launchctl print "gui/$UID_NUM/com.gp.watchdog" >/dev/null 2>&1; then
          WATCHDOG_OK=1
        fi
      fi
    fi
    if [ "$EFFECTIVE_ENABLED" = "1" ]; then
      if [ "$RELOAD" = "1" ]; then
        /bin/launchctl print "gui/$UID_NUM/com.gp.failover" >/dev/null 2>&1 || fail "failover-plist-not-loaded"
      else
        [ -f "$FAILOVER_PLIST" ] || fail "failover-plist-missing"
      fi
    fi
    # 快照拉取任务无条件加载（数据新鲜度不只服务容错）
    if [ "$RELOAD" = "1" ]; then
      /bin/launchctl print "gui/$UID_NUM/com.gp.pull" >/dev/null 2>&1 || fail "pull-plist-not-loaded"
    else
      [ -f "$PULL_PLIST" ] || fail "pull-plist-missing"
    fi
    ;;
  linux)
    if [ -f "$UNIT_DIR/gp-tunnel.service" ] && grep -q 'tunnel-guard' "$UNIT_DIR/gp-tunnel.service" 2>/dev/null; then
      if [ "$RELOAD" = "0" ]; then
        # reload=0：只校验 enable/disable 状态与 role 匹配（进程不重启，可能还在跑旧 guard）
        TUNNEL_ENABLED_STATE=$("$SYSTEMCTL" is-enabled gp-tunnel 2>/dev/null)
        case "$TARGET_ROLE" in
          active)
            case "$TUNNEL_ENABLED_STATE" in
              enabled|enabled-runtime) TUNNEL_OK=1 ;;
            esac
            ;;
          *)
            case "$TUNNEL_ENABLED_STATE" in
              enabled|enabled-runtime) TUNNEL_OK=0 ;;
              *) TUNNEL_OK=1 ;;
            esac
            ;;
        esac
      elif [ "$TARGET_ROLE" = "active" ]; then
        # guard 要探测公网（最多 5s）再 exec cloudflared；systemd 在进程一启动就报 active，
        # 所以连续两次确认 active，避免把「正在决策、随后 exit 0 拒绝」误判成成功。
        sleep 2
        i=0
        while [ "$i" -lt 8 ]; do
          if [ "$("$SYSTEMCTL" is-active gp-tunnel 2>/dev/null)" = "active" ]; then
            sleep 2
            if [ "$("$SYSTEMCTL" is-active gp-tunnel 2>/dev/null)" = "active" ]; then
              TUNNEL_OK=1
              break
            fi
          fi
          sleep 2
          i=$((i + 1))
        done
      else
        if [ "$("$SYSTEMCTL" is-active gp-tunnel 2>/dev/null)" != "active" ]; then
          TUNNEL_OK=1
        fi
      fi
    fi
    # NAS 没有独立看护任务：看护守卫脚本就位即算安装成功（switchover 的 GUARDW 就是这么判的）
    if [ -f "$GP_DIR/scripts/watchdog-guard.sh" ]; then
      WATCHDOG_OK=1
    fi
    # 快照定时器无条件启用（见分支里「数据新鲜度不只服务容错」的说明）
    case "$("$SYSTEMCTL" is-enabled gp-snapshot.timer 2>/dev/null)" in
      enabled|enabled-runtime) ;;
      *) fail "snapshot-timer-not-enabled" ;;
    esac
    if [ "$EFFECTIVE_ENABLED" = "1" ]; then
      case "$("$SYSTEMCTL" is-enabled gp-failover.timer 2>/dev/null)" in
        enabled|enabled-runtime) ;;
        *) fail "failover-timer-not-enabled" ;;
      esac
    fi
    ;;
esac

[ "$TUNNEL_OK" = "1" ] || fail "tunnel-verify-failed（role=$TARGET_ROLE 时隧道状态不符合预期）"
[ "$WATCHDOG_OK" = "1" ] || fail "watchdog-verify-failed"

printf 'GUARDS_OK platform=%s instance=%s role=%s tunnel=%s watchdog=%s agent=%s config=%s reload=%s\n' \
  "$PLATFORM" "$INSTANCE" "$TARGET_ROLE" "$TUNNEL_OK" "$WATCHDOG_OK" "$AGENT_OK" "$CONFIG_OK" "$RELOAD"
exit 0
