#!/bin/bash
echo "TRIAL_START $(date +%T)"
timeout 60 /data/cf/cloudflared --config /data/cf/config.yml --protocol http2 --metrics 127.0.0.1:20299 --loglevel info tunnel run gp 2>&1 \
  | grep -viE "curve preferences|^$" | grep -E "Registered|Connection terminated|Retrying|ERR|Registered tunnel" | tail -25
echo "TRIAL_END $(date +%T)"
