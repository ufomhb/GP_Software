/**
 * 版本号全量一致性（v2.33.0）
 *
 * 为什么需要：v2.32.0 起 /js 与 /css 带版本号后是一年 immutable，
 * 只要有一处 ?v= 漏改，浏览器就会一直用旧模块（入口新、子模块旧），
 * 而这种错误在开发机上很难复现。以前只有 admin-menu.test.mjs 检查 admin.html 的 3 处。
 *
 * 这里覆盖：
 * 1) package.json / server.js VERSION / core.js APP_VERSION 三处相同；
 * 2) public/ 下所有 HTML/JS/CSS 里的 ?v=<版本> 都等于 package.json；
 * 3) 静态引用的文件真实存在（避免改名后 404）；
 * 4) vendor 资源也带版本号（echarts 1MB，必须能命中 immutable）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'vendor' || name === 'icons' || name === 'screenshots') continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (['.js', '.mjs', '.css', '.html', '.webmanifest', '.json'].includes(extname(p))) out.push(p);
  }
  return out;
}

const files = walk(PUBLIC);

test('版本号：package.json / server.js / core.js 三处一致', () => {
  const server = readFileSync(join(ROOT, 'server.js'), 'utf8').match(/const VERSION = '([^']+)'/);
  const core = readFileSync(join(ROOT, 'public', 'js', 'core.js'), 'utf8').match(/const APP_VERSION = '([^']+)'/);
  assert.ok(server, 'server.js 里找不到 const VERSION');
  assert.ok(core, 'core.js 里找不到 const APP_VERSION');
  assert.equal(server[1], VERSION, 'server.js VERSION 与 package.json 不一致');
  assert.equal(core[1], VERSION, 'core.js APP_VERSION 与 package.json 不一致');
});

test('版本号：public 下所有 ?v= 都等于当前版本（发版漏改会被拦下）', () => {
  const bad = [];
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/\?v=([0-9][\w.\-]*)/g)) {
      if (m[1] !== VERSION) bad.push(`${relative(ROOT, file)} → ?v=${m[1]}`);
    }
  }
  assert.deepEqual(bad, [], `以下引用的版本号与 ${VERSION} 不一致：\n${bad.join('\n')}`);
});

test('版本号：vendor 静态资源也带版本号（否则 1 年 immutable 会锁死旧文件）', () => {
  const html = readFileSync(join(PUBLIC, 'index.html'), 'utf8');
  const refs = [...html.matchAll(/(?:src|href)="(\/vendor\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length > 0, 'index.html 里应至少引用一个 /vendor 资源');
  for (const ref of refs) {
    assert.match(ref, /\?v=/, `vendor 资源缺少版本号：${ref}`);
  }
});

test('版本号：public 里引用的本地静态文件真实存在', () => {
  const missing = [];
  for (const file of files) {
    if (!file.endsWith('.html')) continue;
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/(?:src|href)="(\/[^"?#]+\.(?:js|css|png|svg|ico|webmanifest|json))(?:\?[^"]*)?"/g)) {
      const rel = m[1].replace(/^\//, '');
      if (!existsSync(join(PUBLIC, rel))) missing.push(`${relative(ROOT, file)} → ${m[1]}`);
    }
  }
  assert.deepEqual(missing, [], `引用了不存在的静态文件：\n${missing.join('\n')}`);
});
