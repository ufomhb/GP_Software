#!/bin/bash
restore() {
  if [ -f /tmp/resolv.bak ] || [ -L /tmp/resolv.bak ]; then
    rm -f /etc/resolv.conf
    cp -a /tmp/resolv.bak /etc/resolv.conf
    echo "RESOLV_RESTORED"
    ls -l /etc/resolv.conf
  fi
}
trap restore EXIT
cp -a /etc/resolv.conf /tmp/resolv.bak 2>/dev/null
rm -f /etc/resolv.conf
printf 'nameserver 223.5.5.5\nnameserver 119.29.29.29\n' > /etc/resolv.conf
echo "=== resolv now ==="; cat /etc/resolv.conf
echo "=== http2 trial with fixed dns ==="
timeout 60 /data/cf/cloudflared --config /data/cf/config.yml --protocol http2 --metrics 127.0.0.1:20299 --loglevel info tunnel run gp 2>&1 \
  | grep -viE "curve preferences" | grep -E "Registered|terminated|Retrying|ERR" | tail -20
echo "=== trial end ==="
