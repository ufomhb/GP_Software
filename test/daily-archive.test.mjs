/**
 * 每日快照归档单测（v2.24.0）
 * 用临时目录 + 注入时钟，验证：收盘前不写、收盘后写一次、幂等、保留上限、原子写。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { createDailyArchive } = require(join(ROOT, 'src/services/daily-archive.js'));

function makeDir() {
  return mkdtempSync(join(tmpdir(), 'gp-archive-'));
}

function makeArchive(dir, { keepDays = 30, snapshot = { ok: 1 } } = {}) {
  return createDailyArchive({
    dir,
    keepDays,
    todayKey: () => '2026-12-05',
    minutesOfDay: () => 15 * 60 + 10,
    collect: async () => snapshot,
  });
}

test('归档：收盘前不写文件，收盘后写一次并幂等', async () => {
  const dir = makeDir();
  try {
    const ar = makeArchive(dir);
    const early = await ar.tick({ minutes: 14 * 60 });
    assert.equal(early.skipped, 'before-close');
    assert.deepEqual(ar.list(), []);

    const first = await ar.tick({ minutes: 15 * 60 + 10 });
    assert.equal(first.ok, true);
    assert.equal(first.date, '2026-12-05');
    assert.deepEqual(ar.list(), ['2026-12-05']);

    const payload = JSON.parse(readFileSync(join(dir, '2026-12-05.json'), 'utf8'));
    assert.equal(payload.date, '2026-12-05');
    assert.deepEqual(payload.snapshot, { ok: 1 });
    assert.ok(payload.archivedAt > 0);

    // 第二次：文件已存在 → 跳过，不重复写
    const again = await ar.tick({ minutes: 15 * 60 + 20 });
    assert.equal(again.skipped, 'exists');
    assert.equal(ar.list().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('归档：采集失败不抛错，也不留坏文件', async () => {
  const dir = makeDir();
  try {
    const ar = createDailyArchive({
      dir,
      todayKey: () => '2026-12-06',
      minutesOfDay: () => 16 * 60,
      collect: async () => { throw new Error('上游挂了'); },
    });
    const res = await ar.tick({ minutes: 16 * 60 });
    assert.equal(res.ok, false);
    assert.match(res.error, /上游挂了/);
    assert.deepEqual(ar.list(), []);
    assert.deepEqual(readdirSync(dir), [], '不应留下临时文件');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('归档：只保留最近 keepDays 份', async () => {
  const dir = makeDir();
  try {
    const ar = makeArchive(dir, { keepDays: 2 });
    for (const d of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']) {
      writeFileSync(join(dir, `${d}.json`), '{"date":"' + d + '"}', 'utf8');
    }
    const res = await ar.archiveNow({ date: '2026-12-05' });
    assert.equal(res.ok, true);
    assert.equal(res.pruned, 3, '5 份里应删掉 3 份');
    assert.deepEqual(ar.list(), ['2026-11-04', '2026-12-05']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('归档：状态里能读出份数与最近一份', async () => {
  const dir = makeDir();
  try {
    const ar = makeArchive(dir);
    assert.equal(ar.status().count, 0);
    await ar.archiveNow({ date: '2026-12-05' });
    const st = ar.status();
    assert.equal(st.count, 1);
    assert.equal(st.latest.date, '2026-12-05');
    assert.ok(st.latest.bytes > 0);
    assert.equal(st.keepDays, 30);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('归档：非法日期直接报错，不写文件', async () => {
  const dir = makeDir();
  try {
    const ar = makeArchive(dir);
    await assert.rejects(() => ar.archiveNow({ date: '2026/12/05' }), /YYYY-MM-DD/);
    assert.deepEqual(ar.list(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
