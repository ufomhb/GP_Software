#!/bin/sh
# 看护（watchdog）守卫（v2.20.0：两端角色切换）
# =========================================================================
# 被谁调用：
#   iMac 的 LaunchAgent com.gp.watchdog（StartInterval 60）指向本脚本，
#   本脚本决策通过后再 exec 原看护脚本 ~/gp/scripts/watchdog.sh。
#
# 为什么要有它：
#   原 watchdog 会「确保 Docker Desktop 在跑 → 容器在跑 → /api/health 有响应」，
#   但备机不应该跑应用（避免双写、避免抢隧道）。守卫先问 role-agent：
#   只有 role=active 才允许看护任务启动应用；standby / unknown 一律安静退出 0。
#
# 可覆盖的环境变量：
#   GP_WATCHDOG  原看护脚本路径（默认 $HOME/gp/scripts/watchdog.sh）
#   NODE_BIN     node 绝对路径
#   GP_DATA_DIR  数据目录（role-agent 用它定位 switch/role.json）
#   GP_GUARD_CHECK=1  只做决策、不 exec（自检用）
#
# 本文件必须保持 POSIX sh 语法（BusyBox sh 兼容），虽然 NAS 侧目前不装看护任务，
# 但脚本会被一起拷到 NAS，语法必须过。
set -u

export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

SCRIPT_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd) || SCRIPT_DIR=$(dirname "$0")
AGENT="$SCRIPT_DIR/role-agent.mjs"
WATCHDOG="${GP_WATCHDOG:-$HOME/gp/scripts/watchdog.sh}"

NODE_BIN="${NODE_BIN:-}"
if [ -z "$NODE_BIN" ]; then
  for candidate in /usr/local/node24/bin/node /data/node24/bin/node; do
    if [ -x "$candidate" ]; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi
if [ -z "$NODE_BIN" ]; then
  NODE_BIN=$(command -v node 2>/dev/null || true)
fi

if [ -z "$NODE_BIN" ] || [ ! -f "$AGENT" ]; then
  echo "watchdog-guard: 缺少 node（${NODE_BIN:-empty}）或 ${AGENT}，不启动看护" >&2
  exit 0
fi

# 只有 active 侧才允许看护应用（standby 保持冷备）
if ! "$NODE_BIN" "$AGENT" --decide watchdog; then
  exit 0
fi

if [ "${GP_GUARD_CHECK:-0}" = "1" ]; then
  exit 0
fi

if [ ! -f "$WATCHDOG" ]; then
  echo "watchdog-guard: 看护脚本不存在：$WATCHDOG" >&2
  exit 0
fi

if [ -x "$WATCHDOG" ]; then
  exec "$WATCHDOG"
fi
exec /bin/sh "$WATCHDOG"
