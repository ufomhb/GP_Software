#!/bin/sh
# NAS 主机上离线构建同机观察容器。永不删除或覆盖已有实例，主机接入需分别预检。
# sh scripts/install-nas-witness.sh install|rehearse <nas.writer.json> <imac.writer.json> <NAS IPv4> <iMac IPv4> <nas.crt> <imac.crt>
set -eu
umask 077
export PATH=/data/docker:/usr/bin:/bin
NODE=/data/node24/bin/node
D=/data/docker/docker
ROOT=$(CDPATH= cd "$(dirname "$0")/.." && pwd)
[ "$#" = 7 ] && [ "$(id -u)" = 0 ] && [ "$(uname -m)" = aarch64 ] || { echo "需使用 NAS 宿主机和七个参数" >&2; exit 1; }
case "$1" in
  install) BASE=/data/.gp-witness; NAME=gp-witness; PORT=19443; RESTART=unless-stopped
    cmp "$2" /data/.gp-writer/state/writer.json >/dev/null || exit 1 ;;
  rehearse) BASE=/data/.gp-witness-rehearsal; NAME=gp-witness-rehearsal; PORT=19444; RESTART=no
    if cmp "$2" /data/.gp-writer/state/writer.json >/dev/null 2>&1; then echo '演练请使用隔离身份' >&2; exit 1; fi ;;
  *) exit 1 ;;
esac
[ ! -e "$BASE" ] && [ ! -L "$BASE" ] || { echo "目标目录已存在，请先核对登记" >&2; exit 1; }
"$D" version --format '{{.Server.Version}}' >/dev/null
if "$D" container inspect "$NAME" >/dev/null 2>&1; then echo '同名容器已存在' >&2; exit 1; fi
GATE=$("$D" network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
"$NODE" --no-warnings - "$ROOT" "$2" "$3" "$4" "$5" "$GATE" <<'NODE'
const [root,nas,imac,ip,peer,gateway]=process.argv.slice(2);
const fs=require('node:fs');
const w=require(root+'/src/lib/witness');
if (!process.version.startsWith('v24.') || new Set([ip,peer,gateway]).size!==3 || ![ip,peer,gateway].every(w.privateIPv4)) throw Error('Node 或内网地址错误');
const host=require(root+'/src/lib/witness-store').verifyPair(fs.readFileSync(nas,'utf8'),fs.readFileSync(imac,'utf8'));
if(host.witness) throw Error('已有绑定，禁止重复初始化');
NODE
# 不上传应用目录给构建器。只取本机验证过的 Node 和它当前链接的最小运行库。
BUILD=$(mktemp -d /data/gp-witness-build.XXXXXXXX)
clean() {
  "$NODE" -e 'const f=process.argv[1];if(/^\/data\/gp-witness-build\.[A-Za-z0-9]{8}$/.test(f)&&require("node:fs").realpathSync(f)===f)require("node:fs").rmSync(f,{recursive:true})' "$BUILD"
}
trap clean EXIT
mkdir -p "$BUILD/root/lib" "$BUILD/root/usr/lib" "$BUILD/root/scripts" "$BUILD/root/src/lib"
cp "$NODE" "$BUILD/root/node"
for f in /lib/ld-linux-aarch64.so.1 /usr/lib/libdl.so.2 /usr/lib/libstdc++.so.6 /usr/lib/libm.so.6 /usr/lib/libgcc_s.so.1 /usr/lib/libpthread.so.0 /usr/lib/libc.so.6; do
  cp -L "$f" "$BUILD/root$f"
done
cp "$ROOT/scripts/witness.mjs" "$BUILD/root/scripts/"
for f in writer-authority witness witness-store; do cp "$ROOT/src/lib/$f.js" "$BUILD/root/src/lib/"; done
chmod -R a+rX "$BUILD/root"
chmod 755 "$BUILD/root/node" "$BUILD/root/lib/ld-linux-aarch64.so.1"
cat > "$BUILD/Dockerfile" <<'DOCKER'
FROM scratch
COPY root/ /
ENV LD_LIBRARY_PATH=/usr/lib
USER 17431:17431
HEALTHCHECK --interval=60s --timeout=6s --start-period=10s --retries=2 CMD ["/node","--no-warnings","/scripts/witness.mjs","health","/state"]
ENTRYPOINT ["/node","--no-warnings","--max-old-space-size=48","/scripts/witness.mjs","serve","/state","0.0.0.0","/tls/service.crt","/tls/service.key"]
DOCKER
"$D" build --network=none --pull=false --iidfile "$BUILD/iid" "$BUILD" > "$BUILD/build.log" || { tail -10 "$BUILD/build.log"; exit 1; }
IMAGE=$(cat "$BUILD/iid")
"$D" run --rm --read-only --network=none --cap-drop=ALL --security-opt=no-new-privileges --entrypoint /node "$IMAGE" --no-warnings -e 'require("node:sqlite"); require("/src/lib/witness-store"); console.log(process.version)'
mkdir -m 700 "$BASE"
mkdir -m 700 "$BASE/tls"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 730 -subj '/CN=gp-witness' \
  -addext "subjectAltName=IP:$4" -addext 'basicConstraints=critical,CA:FALSE' -addext 'keyUsage=critical,digitalSignature' \
  -addext 'extendedKeyUsage=serverAuth' -out "$BASE/tls/service.crt" -keyout "$BASE/tls/service.key"
cp "$6" "$BASE/tls/nas.crt"
cp "$7" "$BASE/tls/imac.crt"
"$NODE" --no-warnings --input-type=module - "$BASE" "$ROOT" <<'NODE'
const [base,root]=process.argv.slice(2);
const {prepareClient}=await import(root+'/scripts/witness-client.mjs');
prepareClient(base+'/tls/health','health');
NODE
"$NODE" --no-warnings "$ROOT/scripts/witness.mjs" init-nas "$BASE/state" "$2" "$3" "https://$4:$PORT" "$BASE/tls/service.crt" > "$BUILD/pin"
PIN=$("$NODE" -p "JSON.parse(require('node:fs').readFileSync(process.argv[1])).pin" "$BUILD/pin")
cp "$BASE/state/policy.json" "$BASE/policy.json"
chmod 600 "$BASE/policy.json"
chown -R 17431:17431 "$BASE/state" "$BASE/tls"
ID=$("$D" create --name "$NAME" --restart="$RESTART" --label "io.gp.witness.shadow=$PIN" \
  --read-only --network bridge -p "$4:$PORT:$PORT/tcp" --cap-drop=ALL --security-opt=no-new-privileges \
  --pids-limit 48 --memory 192m --memory-swap 192m --cpus 0.5 --log-driver json-file --log-opt max-size=1m --log-opt max-file=2 \
  -v "$BASE/state:/state:rw" -v "$BASE/tls:/tls:ro" "$IMAGE" "$4" "$5" "$GATE")
printf '{"pin":"%s","id":"%s","image":"%s"}\n' "$PIN" "$ID" "$IMAGE" > "$BASE/control.json"
"$D" start "$ID" >/dev/null
# running 的时刻可能早于 Node 监听。等待服务的签名应答，失败保留现场。
"$NODE" --no-warnings --input-type=module - "$BASE" "$ROOT" <<'NODE'
import {execFileSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import fs from 'node:fs';
const ctl=JSON.parse(fs.readFileSync(process.argv[2]+'/control.json'));
for (let i=0;i<6;i++) {
  await wait(250+i*120);
  try {
    execFileSync('/data/docker/docker',['exec',ctl.id,'/node','--no-warnings','/scripts/witness.mjs','health','/state'],
      {stdio:'ignore',timeout:7000});
    process.exit(0);
  } catch {}
}
throw Error('未确认容器启动，请核对镜像、网络与证书');
NODE
echo "NAS 观察容器已启动。两台主机尚需分别执行预检和接入。"
