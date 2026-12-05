#!/bin/sh
# 隧道守卫（v2.20.0：两端角色切换）
# =========================================================================
# 被谁调用：
#   - iMac：LaunchAgent com.gp.tunnel 的 ProgramArguments 指向本脚本
#     （launchd 先跑 `bash tunnel-guard.sh`，本脚本决策通过后 exec cloudflared）；
#   - NAS ：systemd gp-tunnel.service 的 ExecStart 指向本脚本
#     （本脚本决策通过后 exec /data/cf/cloudflared …）。
#
# 为什么要有它：
#   原来自启任务直接 exec cloudflared。机器重启 / 自动登录后，**备机**也会把隧道
#   连上去，公网就会在两个源站之间随机跳，甚至双写数据库。守卫让「谁 active 谁才连」：
#   role-agent.mjs --decide tunnel 返回 0 才继续，否则本脚本直接 exit 0
#   （systemd/launchd 不要把「守卫拒绝」当成失败去反复重刷）。
#
# 平台差异（实测）：
#   - iMac 的 cloudflared **不能**带隧道名 `gp`：~/gp/cf/config.yml 里写的是
#     tunnel UUID + credentials-file，带名字会去解析 cert.pem 而失败；
#   - NAS 的 unit 一向是 `tunnel run gp`，保持原样。
#
# 可覆盖的环境变量：
#   NODE_BIN    node 绝对路径（默认按平台找 /usr/local/node24/bin/node、/data/node24/bin/node）
#   CLOUDFLARED cloudflared 路径
#   CONFIG      config.yml 路径
#   ARGS        完全覆盖 cloudflared 的参数（按空格拆分成多个参数）
#   GP_DATA_DIR 数据目录（role-agent 用它定位 switch/role.json）
#   GP_GUARD_CHECK=1  只做决策、打印决策 JSON，不 exec（安装器自检用）
#
# 本文件必须保持 POSIX sh 语法（NAS 是 BusyBox sh，没有 bash）。
set -u

export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

SCRIPT_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd) || SCRIPT_DIR=$(dirname "$0")
AGENT="$SCRIPT_DIR/role-agent.mjs"

# 1) 定位 node（线上固定绝对路径优先，最后才退回 PATH）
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
  # 找不到 node 或代理脚本：fail-closed —— 宁可不连隧道，也不能让备机抢连
  echo "tunnel-guard: 缺少 node（${NODE_BIN:-empty}）或 ${AGENT}，隧道保持关闭" >&2
  exit 0
fi

# 2) 问角色代理：这一刻允许连隧道吗？（stdout 是单行 JSON，便于日志排查）
if ! "$NODE_BIN" "$AGENT" --decide tunnel; then
  # 拒绝连隧道。退出 0：这是「正常的策略拒绝」，不是任务失败
  exit 0
fi

if [ "${GP_GUARD_CHECK:-0}" = "1" ]; then
  exit 0
fi

# 3) 决策通过：exec cloudflared（exec 后 launchd/systemd 才能正确跟踪进程）
OS_NAME=$(uname -s 2>/dev/null || echo unknown)
case "$OS_NAME" in
  Darwin)
    CLOUDFLARED="${CLOUDFLARED:-$HOME/gp/bin/cloudflared}"
    CONFIG="${CONFIG:-$HOME/gp/cf/config.yml}"
    if [ ! -x "$CLOUDFLARED" ]; then
      echo "tunnel-guard: cloudflared 不存在或不可执行：$CLOUDFLARED" >&2
      exit 1
    fi
    if [ -n "${ARGS:-}" ]; then
      # shellcheck disable=SC2086  # ARGS 故意按空格拆成多个参数
      exec "$CLOUDFLARED" --config "$CONFIG" $ARGS
    fi
    # 注意：iMac 不能带隧道名，config.yml 里已有 tunnel UUID
    exec "$CLOUDFLARED" --config "$CONFIG" tunnel run
    ;;
  *)
    CLOUDFLARED="${CLOUDFLARED:-/data/cf/cloudflared}"
    CONFIG="${CONFIG:-/data/cf/config.yml}"
    if [ ! -x "$CLOUDFLARED" ]; then
      echo "tunnel-guard: cloudflared 不存在或不可执行：$CLOUDFLARED" >&2
      exit 1
    fi
    if [ -n "${ARGS:-}" ]; then
      # shellcheck disable=SC2086
      exec "$CLOUDFLARED" --config "$CONFIG" $ARGS
    fi
    exec "$CLOUDFLARED" --config "$CONFIG" tunnel run gp
    ;;
esac
