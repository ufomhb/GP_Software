// 继续按同一份 2023 中报的原排序取 129–278 名，剔除既往名单后取前 120 只。
// https://static.cninfo.com.cn/finalpage/2023-08-31/1217730977.PDF#page=42
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gzipSync,gunzipSync} from 'node:zlib';
import Actions from '../../src/services/stock-actions.js';
import {previouslyUsed,collect,digest} from './stock-comparison-data.mjs';
import {groups as firstGroups,list as first} from './stock-rolling-pool.mjs';
import {names} from './stock-rolling-early.mjs';

const codes = `
  688082 600390 300418 000898 600667 688378 301029 002299 688120 002936 600623 601611 002203 002465 603199
  000048 002500 600528 603355 600597 601231 001914 688556 002532 603927 600873 601958 002034 000830 300682
  600867 600499 300856 688208 600153 301043 605266 603737 601966 300615 002925 002468 300442 000750 300951
  600673 000988 603589 002028 000778 688019 002690 000883 300529 603267 688248 601666 601866 002010 600271
  000031 600369 000987 000932 600486 600782 300474 601598 600415 003011 600663 002459 603368 603658 603866
  002444 600507 605259 300236 300839 600418 002966 300861 601162 002572 002223 600126 601568 600161 600096
  600062 300058 300741 600681 000999 000937 600308 603277 600160 002603 601699 002274 600261 002439 002884
  600879 002267 002275 600741 000738 000563 603758 600348 600027 603360 600039 600970 600643 002538 600416
  002543 603726 000030 000887 603115 603303 600997 601126 000636 600064 603706 600057 688057 000090 603386
  000895 603700 002658 002416 603587 002683 600845 002368 002991 300842 300017 002475 688234 600143 300115
`.trim().split(/\s+/);
const vintage = JSON.parse(readFileSync(new URL('../../docs/verification/stock-vintage-20261219.json',import.meta.url)));
const previous = new Set([...vintage.ids, ...firstGroups.flatMap(first), ...[10,11].flatMap(names).map(s=>s.secid)]);
const ids = codes.map(c=>(c.startsWith('6')?'1.':'0.')+c).filter(id=>!previouslyUsed(id)&&!previous.has(id)).slice(0,120);
assert.equal(new Set(codes).size,150);
assert.equal(new Set(ids).size,120);
export const groups = [12,13,14];
export const list = g => ids.filter((_,i)=>i%3===g-12);
const cache = new URL('../../.probe/stock-rolling-second-20261219.json.gz',import.meta.url);
export const readSecond = () => JSON.parse(gunzipSync(readFileSync(cache),{maxOutputLength:32*1024*1024}));

async function fetchSecond() {
  const data = await collect(groups,{asOf:vintage.end,list});
  assert.equal(data.market.bars.at(-1).d,vintage.end);
  const first = data.market.bars[0].d;
  const rows = [];
  for(const g of groups) rows.push(...await Actions.request(list(g),first,vintage.end));
  const events=Actions.convert(rows,ids,first,vintage.end);
  assert.deepEqual(data.stocks.map(s=>s.secid),groups.flatMap(list));
  mkdirSync(new URL('.',cache),{recursive:true});
  writeFileSync(cache,gzipSync(JSON.stringify({data,events})),{flag:'wx'});
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2]==='--fetch') await fetchSecond();
  console.log(ids.length,'只股票，第二批名单指纹',digest(ids));
}
