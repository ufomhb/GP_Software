#!/usr/bin/env node
/**
 * iMac 宿主机状态采集（v2.18.0）
 * ---------------------------------------------------------
 * 线上后台跑在 iMac 的 Docker 容器里，容器内看不到宿主机 launchd / Docker / 备份目录。
 * 这个脚本由 LaunchAgent com.gp.status 每 60 秒在宿主机跑一次，把状态写到
 * ~/gp/data/host-status.json；容器挂载了 ~/gp/data，server.js 直接读文件即可。
 *
 * 约定：
 *   - 只读：不重启、不删除任何东西；
 *   - 单项失败不影响整体：取不到的字段留空，note 里写原因；
 *   - 原子写：先写 .tmp 再 rename，容器读不到半截 JSON；
 *   - 输出结构与 server.js 的 imacSystemStatus() 对齐。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const GP_DIR = process.env.GP_DIR || path.join(os.homedir(), 'gp');
const DATA_DIR = path.join(GP_DIR, 'data');
const OUT = process.env.GP_HOST_STATUS_FILE || path.join(DATA_DIR, 'host-status.json');
const DOCKER_CANDIDATES = ['/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/usr/bin/docker'];
const NODE_PATH = '/usr/local/node24/bin/node';

function sh(file, args, timeout = 8000) {
  try {
    return String(execFileSync(file, args, {
      timeout,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...process.env,
        PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      },
    }) || '').trim();
  } catch {
    return '';
  }
}

function dockerBin() {
  for (const p of DOCKER_CANDIDATES) {
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* 继续找 */ }
  }
  return 'docker';
}

function launchctlRows(out) {
  const rows = {};
  for (const line of String(out || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const label = parts[parts.length - 1];
    if (!/^com\.gp\./.test(label)) continue;
    rows[label] = parts[0] === '-' ? 'loaded' : `running(${parts[0]})`;
  }
  return rows;
}

function primaryIp() {
  try {
    const nets = os.networkInterfaces();
    for (const name of ['en0', 'en1', 'bridge0']) {
      for (const it of nets[name] || []) {
        if (it && it.family === 'IPv4' && !it.internal) return it.address;
      }
    }
    for (const list of Object.values(nets)) {
      for (const it of list || []) {
        if (it && it.family === 'IPv4' && !it.internal) return it.address;
      }
    }
  } catch { /* 忽略 */ }
  return '';
}

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(GP_DIR, 'package.json'), 'utf8'));
    return String(pkg.version || '');
  } catch {
    return '';
  }
}

function deployedAt() {
  try {
    return fs.statSync(path.join(GP_DIR, 'server.js')).mtime.toISOString();
  } catch {
    return null;
  }
}

function recentBackups(limit = 7) {
  try {
    const dir = path.join(GP_DIR, 'backup');
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && /^gp-\d+\.sqlite$/.test(d.name))
      .map((d) => {
        let mtime = 0;
        try { mtime = fs.statSync(path.join(dir, d.name)).mtimeMs; } catch { /* 忽略 */ }
        return { name: d.name, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name))
      .slice(0, limit)
      .map((x) => x.name);
  } catch {
    return [];
  }
}

/** 统计存储（v2.22.0：后台「系统状态 · 统计存储」跟着线上侧走，不再显示开发机的文件） */
function statsInfo() {
  const dbBytes = fileSize(path.join(DATA_DIR, 'gp.sqlite'));
  const statsJsonBytes = fileSize(path.join(DATA_DIR, 'stats.json'));
  return {
    mode: dbBytes > 0 ? 'sqlite' : statsJsonBytes > 0 ? 'json' : '',
    fileBytes: dbBytes || statsJsonBytes,
    dbBytes,
    statsJsonBytes,
    days: null, // 天数只有跑着的进程知道；这里留空，前端显示 —
  };
}

function fileSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

function main() {
  const startedAt = Date.now();
  const notes = [];
  const docker = dockerBin();
  const containerLine = sh(docker, ['ps', '--filter', 'name=^gp-terminal$', '--format', '{{.Status}}|{{.Image}}'], 10000);
  let containerStatus = '';
  let containerImage = '';
  if (containerLine) {
    const [st, img] = containerLine.split('|');
    containerStatus = String(st || '').trim();
    containerImage = String(img || '').trim();
  } else {
    notes.push('docker ps 没有返回 gp-terminal（Docker Desktop 可能未就绪）');
  }

  const launch = launchctlRows(sh('/bin/launchctl', ['list'], 8000));
  const tunnel = Object.keys(launch).find((k) => /tunnel/.test(k)) || '';
  const timers = {};
  // v2.22.0：把容错代理也列出来（后台「定时任务」要能看出容错在不在跑）
  for (const key of ['com.gp.watchdog', 'com.gp.backup', 'com.gp.nas-sync', 'com.gp.failover', 'com.gp.status']) {
    timers[key] = launch[key] ? 'active' : 'inactive';
  }
  if (!launch[tunnel] && tunnel) timers[tunnel] = 'active';

  const disk = sh('/bin/df', ['-h', os.homedir()], 8000).split(/\r?\n/).filter(Boolean).pop() || '';
  const ip = primaryIp();
  const host = ip || '192.168.31.59';

  const services = {
    'gp-terminal（Docker 容器）': /^Up\b/i.test(containerStatus) ? 'active' : (containerStatus ? 'stopped' : 'unknown'),
    'cloudflared 隧道（launchd）': tunnel ? 'active' : 'inactive',
  };
  const serviceDetail = {
    'gp-terminal（Docker 容器）': [containerStatus, containerImage].filter(Boolean).join(' · '),
    'cloudflared 隧道（launchd）': tunnel ? `${tunnel} ${launch[tunnel] || ''}`.trim() : '',
  };

  const data = {
    source: 'imac',
    schema: 1,
    host,
    hostLabel: `iMac（${host}）`,
    reachable: true,
    platform: `darwin（${os.release()}）`,
    hostname: os.hostname(),
    version: readVersion(),
    deployedAt: deployedAt(),
    uptimeSeconds: Math.round(os.uptime()),
    loadavg: os.loadavg().map((x) => Math.round(x * 100) / 100),
    services,
    serviceDetail,
    timers,
    disk,
    backups: recentBackups(7),
    stats: statsInfo(),
    container: { status: containerStatus, image: containerImage },
    writer: { script: 'scripts/host-status.mjs', node: NODE_PATH, pid: process.pid, tookMs: 0 },
    checkedAt: Date.now(),
    note: notes.join('；'),
  };
  data.writer.tookMs = Date.now() - startedAt;

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${OUT}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, OUT);
  process.stdout.write(`host-status ${host} v${data.version || '?'} ${data.checkedAt}\n`);
}

try {
  main();
} catch (err) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'host-status.error.log'), `${new Date().toISOString()} ${err && err.stack ? err.stack : err}\n`, { flag: 'a' });
  } catch { /* 忽略 */ }
  process.stderr.write(`${err && err.message ? err.message : err}\n`);
  process.exitCode = 1;
}
