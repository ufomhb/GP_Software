#!/bin/sh
# 安装 / 更新 iMac 宿主机状态采集任务（v2.18.0）
# 由「部署到 iMac」在解压代码后调用，也可以手工执行：
#   sh ~/gp/scripts/install-host-status.sh
set -u

GP_DIR="${GP_DIR:-$HOME/gp}"
NODE_BIN="${NODE_BIN:-/usr/local/node24/bin/node}"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi
SCRIPT="$GP_DIR/scripts/host-status.mjs"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST="$PLIST_DIR/com.gp.status.plist"
LOG_DIR="$GP_DIR/logs"

if [ ! -x "$NODE_BIN" ] || [ ! -f "$SCRIPT" ]; then
  echo "HOST_STATUS_SKIP missing node or $SCRIPT"
  exit 0
fi

mkdir -p "$PLIST_DIR" "$LOG_DIR" "$GP_DIR/data" || exit 0

cat > "$PLIST.tmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.gp.status</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$SCRIPT</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$GP_DIR</string>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>60</integer>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/host-status.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/host-status.err.log</string>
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
mv -f "$PLIST.tmp" "$PLIST"

UID_NUM="$(id -u)"
DOMAIN="gui/$UID_NUM"
# 先卸掉旧任务（不存在会失败，忽略），再按当前 macOS 推荐方式 bootstrap；
# 老系统 / 无 Aqua 会话时回退到 load -w。
launchctl bootout "$DOMAIN" "$PLIST" >/dev/null 2>&1 || true
launchctl bootout "$DOMAIN/com.gp.status" >/dev/null 2>&1 || true
launchctl bootstrap "$DOMAIN" "$PLIST" >/dev/null 2>&1 || launchctl load -w "$PLIST" >/dev/null 2>&1 || true
launchctl kickstart -k "$DOMAIN/com.gp.status" >/dev/null 2>&1 || true

# 立即跑一次，部署完后台马上能读到状态文件
"$NODE_BIN" "$SCRIPT" >/dev/null 2>&1 || true

if launchctl print "$DOMAIN/com.gp.status" >/dev/null 2>&1 || launchctl list 2>/dev/null | grep -q 'com\.gp\.status'; then
  echo "HOST_STATUS_INSTALLED $PLIST"
else
  echo "HOST_STATUS_INSTALLED_UNVERIFIED $PLIST（launchctl 未确认，可能无 GUI 会话）"
fi
