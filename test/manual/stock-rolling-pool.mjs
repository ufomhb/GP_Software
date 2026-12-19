// 事先固定 120 只未参与前两版股票研究的股票。数据源为 2023-08-31 披露的
// 南方中证 500 增强策略交易型开放式指数证券投资基金中期报告 7.3.1 节。
// https://static.cninfo.com.cn/finalpage/2023-08-31/1217730977.PDF#page=39
// 按披露顺序过滤前次研究名单，依次轮流分到 6、7、8 组，不补位，不按行情删股。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gzipSync,gunzipSync} from 'node:zlib';
import Actions from '../../src/services/stock-actions.js';
import {previouslyUsed,collect,digest} from './stock-comparison-data.mjs';

const codes = `
  300308 300146 002422 600582 000783 603156 600066 603228 600398 600998 000997 000623 600820 600598 002128 600642
  600885 688188 600516 002867 600131 300866 600580 000513 688516 688301 600637 600377 601098 300003 002249 002244
  002563 603816 002384 603338 600060 000423 601928 300888 000739 688819 000060 603233 600566 002025 603444 002056
  688009 002595 600985 002745 000156 600901 300487 002600 000630 600535 300136 600517 688390 603688 600380 600329
  601158 002273 000012 000027 600170 600563 688777 000967 600699 600167 002409 000709 600487 300037 600177 688029
  600282 002081 002508 002738 601108 600511 601000 601717 300009 000869 002152 000878 002531 600967 688551 002138
  603218 601298 000729 002568 600988 002507 600755 600373 000039 000400 600655 603868 000559 600325 002372 603596
  002266 601139 603712 603568 000598 600968 688006 688536 600546 601869 600801 002032 600350 300088 002065 300127
`.trim().split(/\s+/);
const vintage = JSON.parse(readFileSync(new URL('../../docs/verification/stock-vintage-20261219.json',import.meta.url)));
const ids = codes.map(c=>(c.startsWith('6')?'1.':'0.')+c)
  .filter(id=>!previouslyUsed(id) && !vintage.ids.includes(id));
assert.equal(new Set(codes).size,128);
assert.equal(ids.length,120);
export const groups = [6,7,8];
export const list = g => ids.filter((_,i)=>i%3===g-6);
const cache = new URL('../../.probe/stock-rolling-pool-20261219.json.gz',import.meta.url);
export const readPool = () => JSON.parse(gunzipSync(readFileSync(cache),{maxOutputLength:32*1024*1024}));

async function fetchPool() {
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
  if (process.argv[2]==='--fetch') await fetchPool();
  console.log(ids.length,'只新股票，名单指纹',digest(ids));
}
