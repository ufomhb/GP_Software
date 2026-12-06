import fs from 'node:fs';
const p = 'public/js/app.js';
let s = fs.readFileSync(p, 'utf8');
const start = s.indexOf('const paperScroll = { pin: null, depth: 0, userAt: 0, bound: false };');
const endMarker = 'function paperScrollPinEnd() {\n  paperScroll.depth = Math.max(0, paperScroll.depth - 1);\n  if (paperScroll.depth === 0) paperScrollApplyPin();\n}\n';
const end = s.indexOf(endMarker);
if (start < 0 || end < 0) { console.error('markers not found', start, end); process.exit(1); }
const replacement = `function paperScrollPinBegin() {
  return beginPageScrollPin();
}

function paperScrollPinEnd() {
  endPageScrollPin();
}
`;
s = s.slice(0, start) + replacement + s.slice(end + endMarker.length);
fs.writeFileSync(p, s, 'utf8');
console.log('replaced, new length', s.length);
