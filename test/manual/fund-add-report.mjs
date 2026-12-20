// 只读重建后的匿名化输入，绝不请求网络、写入应用或发消息。
// 真实账户数据和研究种子放在发布目录以外，版本库只保留聚合的对照结果。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync,writeFileSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import S from '../../src/services/fund-add-signal.js';
import { addEvidence } from '../../src/services/fund-paper-review.js';
import { trainPretraining,predictPretraining,bearish } from '../../src/services/fund-pretraining.js';
import { auc,ece } from '../../lib/quant/model.js';

const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const avg=a=>a.length?a.reduce((s,v)=>s+v,0)/a.length:null;
const datesOf=rows=>[...new Set(rows.map(r=>r.day))].sort();
const within=(a,from,to)=>a.filter(r=>r.day>=from && r.day<=to);
const decided=a=>a.filter(r=>r.decided);
const dips=a=>decided(a).filter(r=>r.dip);
const strength=i=>{
  const s=i.signals;
  if (!s) return 0;
  const group=new Set([s.multi,s.breadth,s.trend].filter(Boolean));
  if (group.size>1) return 0;
  const votes=[s.rules,s.adaptive,...group].filter(Boolean);
  return votes.length>=2 && new Set(votes).size===1?votes[0]:0;
};
function overlap(fund) {
  let weight=0,net=0,count=0;
  for (const i of fund.items) {
    const side=strength(i);
    if (side) {weight+=i.weight;net+=side*i.weight;count++;}
  }
  return count>=4 && weight>=15-1e-9 && 2*weight>=fund.total-1e-9 && Math.abs(net)>=.3*weight-1e-9?Math.sign(net):0;
}

export function compare(rows,fn) {
  const evidence=addEvidence(datesOf(rows).map(date=>({date,eligible:rows.filter(r=>r.day===date).length,
    items:rows.filter(r=>r.day===date).map(r=>({action:'add',right:r.right,covered:!!fn(r),conflict:fn(r)===-1}))})));
  const {base,filtered,days,coveredDays,conflictDays,avoided,missed,passed,reason,dayGain}=evidence;
  return {days,right:base.right,total:base.decided,covered:rows.filter(r=>!!fn(r)).length,coveredDays,
    triggered:avoided+missed,conflictDays,avoided,missed,filteredRight:filtered.right,kept:filtered.decided,
    hit:base.hitRate,filteredHit:filtered.hitRate,dayGain,passed,reason};
}

// 整日留一法。移除信号最集中的某一天后仍须保有可判定建议，才可计算增益。
function sensitivity(rows,fn) {
  const changes=datesOf(rows).map(day=>{
    const kept=rows.filter(r=>r.day!==day),after=kept.filter(r=>fn(r)!==-1);
    return after.length ? avg(after.map(r=>+r.right))-avg(kept.map(r=>+r.right)) : null;
  }).filter(Number.isFinite);
  return {days:changes.length,min:changes.length?Math.min(...changes):null,max:changes.length?Math.max(...changes):null,
    noImprovement:changes.filter(x=>x<=0).length};
}

export function rollingNav(actions,nav,market,bands,addDip) {
  const rows=[];
  for (const date of datesOf(actions)) {
    const bars=market.filter(b=>b.d<date).slice(-360);
    assert.equal(bars.length,360);
    const through=bars.at(-2).d;
    const navByCode=new Map([...nav].map(([code,series])=>[code,new Map([...series].filter(([d])=>d<=through))]));
    const {model}=trainPretraining({navByCode,marketBars:bars,before:date,bands,addDip});
    assert.ok(model && model.knownBy<date);
    for (const r of actions.filter(a=>a.day===date)) {
      const p=predictPretraining({model,date,code:r.code,bars:[...navByCode.get(r.code).values()],marketBars:[...bars,{d:date}]});
      rows.push({...r,p});
    }
  }
  const side=r=>!r.p ? 0 : bearish(r.p) ? -1 : 1;
  const down=rows.filter(r=>r.p).map(r=>r.p[2]);
  return {...compare(rows,side),maxDown:down.length?Math.max(...down):null,sensitivity:sensitivity(rows,side)};
}

function metrics(rows,key) {
  const sample=rows.filter(r=>r.pred);
  const losses=sample.map(r=>r.pred[key].reduce((s,v,i)=>s+(v-Number(i===r.cls))**2,0));
  const down=sample.map(r=>r.pred[key][2]);
  const labels=sample.map(r=>Number(r.cls===2));
  return {n:sample.length,days:datesOf(sample).length,brier:avg(losses),
    downAuc:auc(down,labels),downEce:ece(down,labels,5).ece};
}

function panel(a) {
  const rows=dips(a);
  const raw=k=>rows.filter(r=>r.f.engines[k]).length;
  const adaptive=rows.map(r=>r.f.items.filter(i=>i.signals?.adaptive).length);
  return {rows:a.length,days:datesOf(a).length,adaptiveMax:Math.max(...adaptive),
    anyAdaptive:adaptive.filter(Boolean).length,neutral:a.filter(r=>r.dip&&!r.decided).length,
    engines:Object.fromEntries(S.ENGINES.map(k=>[k,{qualified:raw(k),...compare(rows,r=>r.f.engines[k]?.side)}])),
    paper:compare(rows,r=>r.f.side),cross:compare(rows,r=>overlap(r.f)),
    confirm:compare(rows,r=>r.f.side===overlap(r.f)?r.f.side:0)};
}

function paired(a) {
  return {paper:compare(a,r=>r.f.side),market:compare(a,r=>r.pred?.base?(r.pred.base[2]>=.55?-1:1):0),
    model:compare(a,r=>r.pred?(r.pred.risk?-1:1):0),
    joint:compare(a,r=>r.f.side===-1&&S.supportsAdd(r.pred)?0:r.f.side)};
}
function assess(a) {
  return {error:Object.fromEntries(['full','base','prior'].map(k=>[k,metrics(a,k)])),
    sameDay:paired(decided(a).filter(r=>r.pred)),original:paired(dips(a))};
}
function snapshots(read,dates,nav,codes,bands,rules,kind,time,filter) {
  const rows=[];
  for(const [i,day] of dates.entries()) {
    if (!filter(day)) continue;
    const snap=read(kind+'-'+day).find(r=>r.time===time);
    assert.equal(snap.day,day);
    assert.equal(snap.market,true);
    assert.equal(new Set(snap.funds.map(f=>f.code)).size,snap.funds.length);
    for (const code of codes) {
      const f=snap.funds.find(f=>f.code===code);
      assert.ok(f && f.published<day && f.period<f.published);
      const series=nav.get(code),ret=series.get(dates[i+1])?.pct,prev=series.get(dates[i-2])?.pct;
      assert.ok(Number.isFinite(ret) && Number.isFinite(prev));
      rows.push({day,code,ret,known:dates[i+3],next:dates[i+1],dip:prev<=-rules.addDip,decided:Math.abs(ret)>=bands.addBand,
        cls:ret>=bands.addBand?0:ret<=-bands.cutBand?2:1,right:ret>=bands.addBand,basket:f.basket,f});
    }
  }
  return rows;
}

// 所有阈值均来自当时配置。按日保留原回测名单，不用价格重建重写当时的加仓动作。
function attach(a,records) {
  const ids=new Map(a.map(r=>[r.day+'/'+r.code,r]));
  const matched=[];
  for (const d of records) for (const i of d.adds) {
    if (!i.held || !['right','wrong'].includes(i.verdict)) continue;
    const r=ids.get(d.date+'/'+i.code);
    assert.ok(r && r.next===i.evalDate && Math.abs(r.ret-i.evalPct)<.011);
    assert.equal(r.right,i.verdict==='right');
    matched.push(r);
  }
  return matched;
}

export function replayStudy(folder) {
  const read=name=>JSON.parse(readFileSync(join(folder,name+'.json'),'utf8'));
  const {holdings,rules,bands,delayed,before,slotTime,from,to,laterEnd,actual}=read('scope');
  const codes=holdings.filter(f=>!delayed.includes(f.code)).map(f=>f.code);
  const dates=read('price-1.000300').map(b=>b.d);
  const nav=new Map(codes.map(code=>[code,new Map(read('nav-'+code).map(b=>[b.d,b]))]));
  const input={navByCode:nav,marketBars:read('index-nav'),before,bands,addDip:rules.addDip};
  const legacy=trainPretraining(input).summary;
  assert.equal(legacy.holdout.from,from);
  assert.equal(legacy.holdout.to,to);
  const study=(source,time,start,end)=>snapshots(read,dates,nav,codes,bands,rules,source,time,d=>d>=start&&d<=end);
  const half=study('complete30','14:30','2025-12-15',laterEnd);
  const same=study('complete15',slotTime,'2026-06-23',laterEnd);
  const initial=within(same,from,to);
  const original=panel(initial);
  assert.equal(original.paper.total,legacy.dip.decided);
  assert.equal(original.paper.right,legacy.dip.right);
  const earlier=panel(study('complete15','14:30',from,to));
  const after=panel(same.filter(r=>r.day>to));
  const prior=panel(same.filter(r=>r.day<from));
  const noRebase=panel(study('variant',slotTime,from,to));
  const raw=read('backfill'),actions=attach(half,raw);
  const active=[...new Set(actions.map(r=>r.code))];
  const subset=snapshots(read,dates,nav,active,bands,rules,'sub','14:30',d=>actions.some(r=>r.day===d));
  const select=r=>S.isPullback(r.basket,rules.addDip);
  const fit=(rows,date,onlyDips)=>S.fitBasket(onlyDips ? rows.filter(select) : rows,date,bands);
  const predict=(rows,model,onlyDips)=>rows.map(r=>({...r,pred:!onlyDips||select(r)?S.predictBasket(model,r.basket,r.day,r.code):null}));
  const tests={};
  for(const focused of [false,true]) {
    const model=fit(half,from,focused);
    assert.ok(model.known<from);
    // 对实际越过门槛的样本做一次去周期特征的对照。只用于解释，不重新选择参数或按个股披露。
    const triggered=[];
    const rolling=datesOf(actions).flatMap(d=>{
      const daily=fit(half,d,focused);
      const entries=predict(actions.filter(r=>r.day===d),daily,focused);
      for (const r of entries) if (r.pred?.risk) {
        const x=r.basket.x.slice();
        x[7]=null;
        const omitted=S.predictBasket(daily,{...r.basket,x},d,r.code);
        triggered.push({right:r.right,engines:S.ENGINES.map(k=>r.f.engines[k]?.side||0),
          consensus:r.f.side,market:r.pred.base[2],withoutCycle:omitted.full[2],full:r.pred.full[2]});
      }
      return entries;
    });
    // 旧午后记录约 14:35 保存，只允许用此前的 14:30 柱。
    const saved=attach(half,actual);
    const checked=datesOf(saved).flatMap(d=>predict(saved.filter(r=>r.day===d),fit(half,d,focused),focused));
    tests[focused?'pullbacks':'all']={days:model.days,rows:model.full.samples,known:model.known,
      earlier:assess(predict(within(half,from,to),model,focused)),
      holdout:assess(predict(initial,model,focused)),later:assess(predict(same.filter(r=>r.day>to),model,focused)),
      historicalAdds:paired(rolling),afternoonProxy:paired(checked),
      historicalSensitivity:sensitivity(rolling,r=>r.pred?.risk?-1:0),triggered};
  }
  // 历史种子与这两项探索分开：训练和重建同一时刻，不用正式样本开始后的标签。
  const sameTime=same.filter(r=>r.known<before && select(r));
  const days=datesOf(sameTime),split=days[Math.floor(days.length*.8)];
  const validation=assess(predict(sameTime.filter(r=>r.day>=split),fit(sameTime,split,true),true));
  const {individual,...model}=fit(sameTime,before,true);
  assert.ok(S.validModel(model,before));
  const seed={scope:S.scope(holdings,slotTime,rules,bands),model};
  const subsequent=assess(predict(same.filter(r=>r.day>=before),model,true));
  const replay={days:raw.length,all:raw.flatMap(r=>r.adds).length,current:raw.flatMap(r=>r.adds.filter(i=>i.held)).length,
    active:active.length,decided:actions.length,daysWithAdds:datesOf(actions).length,
    twoDaysEarlier:actions.filter(x=>x.dip).length,sameDay:actions.filter(select).length,
    holdout:within(actions,from,to).length,holdoutDips:dips(within(actions,from,to)).length,
    nav:rollingNav(actions,nav,read('price-1.000001'),bands,rules.addDip),
    engines:Object.fromEntries(S.ENGINES.map(k=>[k,compare(actions,r=>r.f.engines[k]?.side)])),
    subset:compare(attach(subset,raw),r=>r.f.side)};
  original.paper.sensitivity=sensitivity(dips(initial),r=>r.f.side);
  return {seed,report:{version:S.VERSION,from,to,laterEnd,slotTime,before,legacy,original,earlier,prior,after,
    noRebase,replay,tests,seed:{days:model.days,samples:model.full.samples,through:model.through,known:model.known,
      split,validation,subsequent},fingerprint:digest([half,same])}};
}
if (process.argv[1] && fileURLToPath(import.meta.url)===resolve(process.argv[1])) {
  const [folder,outfile,privateSeed]=process.argv.slice(2);
  assert.ok(folder && outfile);
  const {seed,report}=replayStudy(folder);
  writeFileSync(outfile,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  if (privateSeed) writeFileSync(privateSeed,JSON.stringify(seed)+'\n',{flag:'wx',mode:0o600});
  console.log(report.fingerprint, report.replay.decided,report.seed.samples);
}
