// 新时间段。两份报告分别于 2017-08-25 与 2017-08-28 发布，均在首个交易信号之前。
// 广发沪深 300 ETF 半年报第 38 页前 40 只，南方中证 500 ETF 半年报第 35 页完整 34 只。
// 按原有顺序固定，保留日后合并、退市及停牌的股票。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';
import {segment} from './stock-comparison-early.mjs';
import {digest} from './stock-comparison-data.mjs';
import Actions from '../../src/services/stock-actions.js';
import M from '../../lib/quant/stock-model.js';

export const publications = [
  'https://static.cninfo.com.cn/finalpage/2017-08-25/1203882578.PDF#page=38',
  'https://static.cninfo.com.cn/finalpage/2017-08-28/1203913316.PDF#page=35',
];
const groups = [
  `
    601318_中国平安 600036_招商银行 600519_贵州茅台 601166_兴业银行 000651_格力电器
    600016_民生银行 000333_美的集团 601328_交通银行 601668_中国建筑 600000_浦发银行
    600030_中信证券 601288_农业银行 600887_伊利股份 000002_万科A 600837_海通证券
    002415_海康威视 601169_北京银行 601398_工商银行 600104_上汽集团 601601_中国太保
    000858_五粮液 600900_长江电力 000725_京东方A 601766_中国中车 601211_国泰君安
    600276_恒瑞医药 000001_平安银行 601988_中国银行 600050_中国联通 600048_保利地产
    600518_康美药业 601818_光大银行 601390_中国中铁 600028_中国石化 601989_中国重工
    600015_华夏银行 601688_华泰证券 600019_宝钢股份 000063_中兴通讯 002450_康得新
  `,
  `
    300136_信维通信 002460_赣锋锂业 600487_亨通光电 000656_金科股份 002572_索菲亚
    600201_生物股份 601012_隆基股份 300156_神雾环保 002271_东方雨虹 600176_中国巨石
    600643_爱建集团 600219_南山铝业 603799_华友钴业 600525_长园集团 002405_四维图新
    600079_人福医药 600315_上海家化 000661_长春高新 000050_深天马A 600642_申能股份
    000998_隆平高科 002092_中泰化学 002340_格林美 000066_长城电脑 300115_长盈精密
    300266_兴源环境 600584_长电科技 300296_利亚德 000997_新大陆 002050_三花智控
    601168_西部矿业 600516_方大炭素 600291_西水股份 600879_航天电子
  `
].map(s=>s.trim().split(/\s+/).map(item=>{
  const [code,name]=item.split('_');
  return {secid:(code.startsWith('6')?'1.':'0.')+code,name,ratio:.1};
}));
export const names = g => groups[g-10];
assert.deepEqual(groups.map(a=>a.length),[40,34]);
assert.equal(new Set(groups.flat().map(x=>x.secid)).size,74);
export const end='2020-10-15';
const ranges=[['2016-06-01','2018-10-31'],['2018-11-01',end]];
const path = new URL('../../.probe/stock-rolling-early-20261219.json.gz',import.meta.url);
export const readEarly = ()=>JSON.parse(gunzipSync(readFileSync(path),{maxOutputLength:24*1024*1024}));

async function fetchActive() {
  const ids=groups.flat().map(x=>x.secid);
  const queue=[M.INDEX,...ids], data=new Map();
  async function next() {
    while (queue.length) {
      const id=queue.shift(), symbol=(id.startsWith('1.')?'sh':'sz')+id.slice(2);
      const bars=[];
      for(const [from,last] of ranges) {
        await pause(600);
        const part=await segment(symbol,from,last);
        assert.ok(part.length<640, '行情达到单页上限，需核对完整性');
        bars.push(...part);
      }
      bars.forEach((b,i)=>{ b.pct=i ? 100*(b.c/bars[i-1].c-1) : null; });
      data.set(id,bars);
    }
  }
  await Promise.all([next(),next()]);
  const market=data.get(M.INDEX);
  assert.ok(market.length>=990 && market.at(-1).d===end);
  assert.ok(market.at(-751).d>'2017-08-28');
  const rows=[];
  for (const a of groups) rows.push(...await Actions.request(a.map(s=>s.secid),market[0].d,end));
  const events=Actions.convert(rows,ids,market[0].d,end);
  const stocks=groups.flat().map(item=>({...item,source:'tencent',bars:data.get(item.secid)}));
  mkdirSync(new URL('.',path),{recursive:true});
  writeFileSync(path,gzipSync(JSON.stringify({market,stocks,events})),{flag:'wx'});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log('2017 名单指纹',digest(groups));
  if(process.argv[2]==='--fetch') await fetchActive();
}
