// 单独复算原九组与近期新增九组。只改变结算成本，绝不据此改模型、调阈值或更换名单。
// 另以成交前中间价、实付费用和末日持仓逐股核对 G5 在 2025 年的第二窗。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {verifyArchive} from './stock-trend-archive.mjs';
import {verifySnapshots} from './stock-trend-snapshots.mjs';
import {digest} from './stock-comparison-data.mjs';
import {sum,mean} from './stock-trend-paired.mjs';
import {input,tradingHistory,plan,arms,pack} from './stock-trend-input.mjs';
import BT from '../../src/services/paper-backtest.js';
import L from '../../src/services/paper-ledger.js';

const file=new URL('../../docs/verification/stock-trend-window-costs-20261219.json',import.meta.url);
const settings={base:[5,0,1],transfer:[5,.00001,1],ten:[10,0,1],fifteen:[15,0,1],combined:[10,.00001,.8]};
const map=(keys,fn)=>Object.fromEntries(keys.map(k=>[k,fn(k)]));
const models=fn=>map(arms.slice(1),fn);
const modes=fn=>map(Object.keys(settings),fn);
const money=L.round2;
const cents=v=>Math.round(v*100);
const profit=x=>money(x.gross+x.dividends-x.slippage-x.impact-x.fees+x.rounding);
const fields=['gross','dividends','slippage','impact','fees','rounding','net'];
const totals=items=>map(fields,k=>sum(items,x=>cents(x[k]))/100);

// 这一个窗口没有送股或停牌。每笔先按实际现金余额结算，再拆分到各证券。金额单位为元。
function breakdown(d,k,expected){
  const [start,end]=plan.rolling[1],fees=d.cfg.fees;
  const r=BT.simulate(d,plan.arms[k],start,end,{details:true});
  assert.equal(r.missingDays,0);
  assert.equal(r.costs.bonusShares,0);
  assert.equal(r.pct,expected.pct);
  assert.equal(digest(r.fills.map(f=>[f.day,f.signalDay,f.secid,f.side,f.price,f.shares,f.fee,f.slippage,f.impact])),expected.fillHash);
  const records=new Map(),register=new Map(),securities=new Map(d.series.map(s=>[s.secid,s]));
  let cash=d.principal;
  const item=secid=>{
    if(!records.has(secid))records.set(secid,{secid,shares:0,buys:0,sells:0,heldDays:0,gross:0,dividends:0,slippage:0,impact:0,fees:0,rounding:0});
    return records.get(secid);
  };
  for(const [i,{day,equity}]of r.curve.entries()){
    for(const e of d.events)if(day===e.exDate&&register.get(e.id)){
      const v=item(e.secid),amount=money(register.get(e.id)*e.cashPerShare);
      v.dividends=money(v.dividends+amount);
      cash=money(cash+amount);
    }
    for(const f of r.fills)if(f.day===day){
      const v=item(f.secid),buy=f.side==='buy',sign=buy?-1:1;
      if(buy){assert.equal(v.shares,0);v.buys++;}
      else{assert.equal(v.shares,f.shares);v.sells++;}
      const amount=f.price*f.shares,comm=Math.max(fees.min,fees.rate*amount);
      const charge=comm+amount*fees.transferRate+(buy?0:fees.taxRate*amount);
      const next=money(cash+(buy?-(amount+comm+fees.transferRate*amount):amount-comm-fees.taxRate*amount-fees.transferRate*amount));
      const gross=sign*f.mid*f.shares;
      assert.equal(f.fee,money(charge));
      assert.equal(cents(gross-sign*amount),cents(f.slippage+f.impact));
      v.gross=money(v.gross+gross);
      v.shares-=sign*f.shares;
      v.slippage=money(v.slippage+f.slippage);v.impact=money(v.impact+f.impact);
      v.fees=money(v.fees+f.fee);
      v.rounding=money(v.rounding+next-cash-sign*amount+f.fee);
      cash=next;
    }
    for(const e of d.events)if(day===e.recordDate)register.set(e.id,records.get(e.secid)?.shares||0);
    let nav=cash;
    for(const v of records.values())if(v.shares){
      v.heldDays++;
      const value=v.shares*securities.get(v.secid).samples[start+i].bar.c;
      nav+=value;
      if(i===end-start-1)v.gross=money(v.gross+value);
    }
    assert.equal(money(nav),equity,'逐日核账 '+k+' '+day);
  }
  const positions=[...records.values()].map(x=>({...x,net:profit(x)})).sort((x,y)=>x.secid.localeCompare(y.secid));
  const all=totals(positions);
  assert.equal(all.net,r.profit);
  assert.equal(all.fees,r.fees);
  assert.equal(all.dividends,r.costs.cashDividend);
  for(const name of ['slippage','impact'])assert.equal(all[name],r.costs[name]);
  return {positions,totals:all};
}

const compact=r=>[r.pct,r.mdd,r.sells,r.missingDays,!!r.haltedAt,r.review.complete,r.review.stressMdd];
const count=(rows,fn)=>rows.filter(fn).length;
function simulate(d,setting){
  const [slippageBps,transferRate,dividend]=settings[setting];
  const data={...d,cfg:{trading:d.cfg.trading,fees:{...d.cfg.fees,slippageBps,transferRate}},
    events:dividend===1?d.events:d.events.map(e=>({...e,cashPerShare:e.cashPerShare*dividend}))};
  assert.equal(data.cfg.trading.slippageScale,true);
  const checks=models(k=>BT.rolling(data,plan.arms[k],false));
  const windows=checks.trend.windows.map(({baseline,from,to,days},i)=>({
    from,to,days,control:compact(baseline),...models(k=>{
      const w=checks[k].windows[i];
      assert.deepEqual(compact(w.baseline),compact(baseline));
      return {values:compact(w.candidate),excess:w.excess,win:w.passed,review:w.review.passed};
    })
  }));
  const checksByModel=models(k=>{
    const {completed,wins,meanExcess,passed,review}=checks[k];
    return {completed,wins,passed,meanExcess,review:{completed:review.completed,wins:review.wins,passed:review.passed}};
  });
  return {windows,checks:checksByModel};
}

function summarize(rows){
  return modes(key=>models(k=>{
    const values=rows.map(r=>r.runs[key].checks[k]);
    const both=fn=>({wins:sum(values,v=>fn(v).wins),passed:count(values,v=>fn(v).passed),
      all:count(values,v=>fn(v).passed&&fn(v).wins===3)});
    return {strict:both(v=>v),review:both(v=>v.review),meanExcess:mean(values,v=>v.meanExcess)};
  }));
}
function build(archive){
  verifySnapshots();
  const rows={},out={};
  for(const cohort of ['nine','fresh']){
    const group=[];
    for(const g of archive.cohorts[cohort].groups){
      const {meta,rows:original}=archive.data[g];
      const raw=tradingHistory(g);
      assert.equal(digest(raw),meta.hash);
      raw.records.push(...meta.sse,...meta.sz);
      for(const r of original){
        const d=BT.prepare(input(raw,g,r.w));
        if(g===5&&r.w===1)out.g5=pack(k=>breakdown(d,k,r.windows[1][k]));
        const runs=modes(key=>simulate(d,key));
        group.push({g,w:r.w,runs});
        for(const [i,v]of runs.base.windows.entries()){
          assert.equal(v.from,r.windows[i].from);
          assert.deepEqual(v.control,compact(r.windows[i].control));
          for(const k of arms.slice(1))assert.deepEqual(v[k].values,compact(r.windows[i][k]));
        }
        console.log('已重放 G'+g,r.to);
      }
    }
    rows[cohort]={rows:group,summary:summarize(group)};
  }
  return {base:digest(archive),settings,fields:['pct','mdd','sells','missingDays','halted','complete','stressMdd'],...out,...rows};
}
export function verifyWindowsCosts(archive=verifyArchive(),x=JSON.parse(readFileSync(file))){
  assert.equal(x.base,digest(archive));
  assert.deepEqual(x.settings,settings);
  for(const k of arms){
    const q=x.g5[k],w=archive.data[5].rows[1].windows[1][k];
    assert.deepEqual(totals(q.positions),q.totals);
    assert.equal(L.round4(100*q.totals.net/plan.principal),w.pct);
    for(const line of q.positions)assert.equal(profit(line),line.net);
    assert.equal(q.totals.dividends,w.costs.cashDividend);
    assert.equal(q.totals.fees,w.fees);
  }
  assert.deepEqual(x.g5.breadth,x.g5.trend);
  for(const c of ['nine','fresh']){
    const s=x[c];
    assert.deepEqual(s.summary,summarize(s.rows));
    assert.deepEqual(s.rows.map(r=>[r.g,r.w]),archive.cohorts[c].groups.flatMap(g=>[0,1,2].map(w=>[g,w])));
    for(const r of s.rows)for(const key of Object.keys(settings)){
      const run=r.runs[key];
      const z=archive.data[r.g].rows[r.w];
      assert.deepEqual(run.windows.map(w=>[w.from,w.to,w.days]),z.windows.map(w=>[w.from,w.to,w.days]));
      for(const k of arms.slice(1)){
        const v=run.checks[k];
        if(key==='base'){
          for(const field of ['wins','passed','completed','meanExcess'])assert.equal(v[field],z.validation[k][field]);
          for(const field of ['wins','passed','completed'])assert.equal(v.review[field],z.validation[k].review[field]);
          for(const [i,win]of run.windows.entries()){
            assert.deepEqual(win.control,compact(z.windows[i].control));
            assert.deepEqual(win[k].values,compact(z.windows[i][k]));
          }
        }
        let confirmed=0,reviewed=0,win=0,wins=0,halt=false,stress=false;
        const excess=[];
        for(const w of run.windows){
          const [a,b,sells,missing,blocked,complete,risk]=w[k].values,B=w.control;
          assert.equal(w[k].excess,L.round4(a-B[0]));
          const sold=sells>=2&&B[2]>=2&&w.days>=10;
          const sufficient=sold&&!missing&&!B[3],proof=sold&&complete&&B[5];
          const better=a>B[0]&&b<=B[1]&&!blocked;
          const hot=risk>=plan.arms[k].drawdownPct;
          halt||=blocked;stress||=hot;
          assert.equal(w[k].win,sufficient&&better);
          assert.equal(w[k].review,proof&&better&&risk<=B[1]&&!hot);
          confirmed+=Number(sufficient);reviewed+=Number(proof);
          win+=Number(w[k].win);wins+=Number(w[k].review);
          excess.push(w[k].excess);
        }
        const diff=mean(excess);
        assert.equal(v.meanExcess,diff);
        assert.equal(v.completed,confirmed);
        assert.equal(v.wins,win);
        assert.equal(v.passed,confirmed===3&&win>=2&&diff>0&&!halt);
        assert.deepEqual(v.review,{completed:reviewed,wins,passed:reviewed===3&&wins>=2&&diff>0&&!halt&&!stress});
      }
    }
  }
  return x;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const flag=process.argv[2],main=verifyArchive();
  assert.ok([undefined,'--record','--archive'].includes(flag));
  if(flag!=='--archive'){
    const v=verifyWindowsCosts(main,JSON.parse(JSON.stringify(build(main))));
    if(flag==='--record')writeFileSync(file,JSON.stringify(v)+'\n',{flag:'wx'});
    assert.equal(digest(v),digest(verifyWindowsCosts(main)));
  }
  console.log('滚动成本及持仓复核通过',digest(verifyWindowsCosts(main)));
}
