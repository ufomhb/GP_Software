/**
 * 前端「调用了未导入的跨模块函数」静态检查（v2.33.0 起接入 CI）
 *
 * 背景：public/js 是原生 ES module，漏 import 不会在解析期报错，
 * 只有在真正执行到那一行时才 ReferenceError。以前这些模块靠人工纪律，
 * v2.33.0 把它变成 CI 门禁。
 *
 * 规则：
 * - 只检查 public/js 下的 .js；
 * - 先把注释与模板/字符串里的噪声去掉（以前 SVG 的 fill="url(#id)" 会被误报）；
 * - 同名函数在本文件声明或已 import 就算通过；
 * - GLOBALS 是刻意挂在全局的共享符号（DOM 助手、状态单例），不算漏 import。
 *
 * 退出码：发现真实可疑调用返回 1，否则 0。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const JS_DIR = join(ROOT, 'public/js');

/** 允许不 import 直接使用的全局符号
 *  - $ / $$ / state / toast：刻意共享的 DOM 助手与状态单例
 *  - url / get / set / has：名字太泛（SVG 的 fill="url(#id)"、Map/Date 风格方法），
 *    作为跨模块信号没有意义，直接放过
 */
const GLOBALS = new Set(['$', '$$', 'state', 'toast', 'window', 'document', 'url', 'get', 'set', 'has']);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith('.js')) out.push(p);
  }
  return out;
}

/** 去掉注释与字符串字面量，避免把文案/模板里的同名片段当调用 */
function stripNoise(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')      // 块注释
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')   // 行注释（保留 http:// 这类）
    .replace(/'(?:\\.|[^'\\])*'/g, "''")    // 单引号串
    .replace(/"(?:\\.|[^"\\])*"/g, '""')    // 双引号串
    .replace(/`(?:\\.|[^`\\])*`/g, '``');   // 模板串
}

const files = walk(JS_DIR);
const info = new Map();
for (const f of files) {
  const raw = readFileSync(f, 'utf8');
  const src = stripNoise(raw);
  const declared = new Set();
  for (const m of src.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
  for (const m of src.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
  const imported = new Set();
  for (const m of raw.matchAll(/import\s+(?:([A-Za-z_$][\w$]*)\s*,?\s*)?(?:\{([^}]*)\})?\s*from/g)) {
    if (m[1]) imported.add(m[1]);
    if (m[2]) {
      for (const part of m[2].split(',')) {
        const t = part.trim();
        if (!t) continue;
        imported.add(/\sas\s/.test(t) ? t.split(/\sas\s/)[1].trim() : t);
      }
    }
  }
  info.set(resolve(f), { src, declared, imported });
}

const hits = [];
for (const [file, { src, declared, imported }] of info) {
  for (const [otherFile, other] of info) {
    if (otherFile === file) continue;
    for (const name of other.declared) {
      if (declared.has(name) || imported.has(name) || GLOBALS.has(name)) continue;
      const re = new RegExp(`(^|[^\\w$.])${name.replace(/\$/g, '\\$')}\\s*\\(`, 'm');
      if (re.test(src)) {
        hits.push({ file: relative(ROOT, file), name, other: relative(ROOT, otherFile) });
      }
    }
  }
}

if (hits.length) {
  for (const h of hits) console.log(`[CALL WITHOUT IMPORT] ${h.file}\n    -> ${h.name}() 定义在 ${h.other}`);
  console.log(`共 ${hits.length} 处可疑跨模块调用`);
  process.exit(1);
} else {
  console.log('OK: 没有发现「调用未导入的跨模块函数」');
}
