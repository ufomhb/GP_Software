/** Explicit setup and diagnostics. This file is never run by server startup. */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import bridge from '../lib/akshare-bridge.js';
import adapter from '../lib/akshare.js';
import engine from '../lib/engine.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const win = process.platform === 'win32';

function run(exe, args) {
  const result = spawnSync(exe, args, { cwd: root, windowsHide: true, stdio: 'inherit', timeout: 300000 });
  if (result.error || result.status !== 0) throw new Error('请确认 Python ≥ 3.11.5、venv 和 pip 可用，并检查上方输出。');
}

function setup() {
  const dir = join(root, '.venv-akshare');
  const python = join(dir, win ? 'Scripts/python.exe' : 'bin/python');
  if (process.env.GP_AKSHARE_PYTHON) throw new Error('已指定外部解释器。请在该环境中按 scripts/akshare-requirements.txt 安装。');
  if (!existsSync(python)) run(process.argv[3] || (win ? 'python' : 'python3'), ['-I', '-m', 'venv', dir]);
  run(python, ['-I', '-m', 'pip', 'install', '--require-virtualenv', '--disable-pip-version-check',
    '-r', join(root, 'scripts', 'akshare-requirements.txt')]);
}

async function check() {
  const reader = bridge.createBridge();
  if (!reader.enabled) throw new Error('未启用 AKShare。请检查 GP_AKSHARE、解释器路径及项目虚拟环境。');
  const ak = adapter.createAkshare({ bridge: reader, today: engine.shanghaiToday, finishCandles: bars => bars });
  try {
    const [{ version }] = await reader.request({ feed: 'check' });
    console.log('AKShare', version, '本地进程启动及版本检查通过。');
    if (!process.argv.includes('--live')) return;
    const checks = [
      ['个股日线', () => ak.kline('1.600519', 101, 30)],
      ['指数五分钟', () => ak.kline('1.000300', 5, 48)],
      ['已公布净值', () => ak.nav('110011')],
      ['行业资金净额', () => ak.sectorPeriod('industry', 1)],
      ['财经快讯', () => ak.news()],
    ];
    for (const [name, load] of checks) {
      const start = Date.now();
      try {
        const data = await load();
        const rows = data.candles || data.items || data;
        if (!rows.length) throw new Error('未取得有效数据');
        console.log(name, data.akshareInterface || rows[0].akshareInterface, rows.length + ' 条',
          Date.now() - start + ' ms', rows.at(-1).d || rows[0].FSRQ || rows[0].time || '');
      } catch (err) {
        console.error(name, err.message);
        process.exitCode = 1;
      }
    }
  } finally { ak.close(); }
}

try {
  if (process.argv[2] === '--setup') setup();
  await check();
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
