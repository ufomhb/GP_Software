#!/bin/bash
echo "=== http2 trial 45s ==="
timeout 45 /data/cf/cloudflared --config /data/cf/config.yml --protocol http2 --loglevel info tunnel run gp 2>&1 | grep -viE "curve preferences" | tail -40
echo "=== trial exit ==="
