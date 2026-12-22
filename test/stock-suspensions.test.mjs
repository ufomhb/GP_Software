import test from 'node:test';
import assert from 'node:assert/strict';
import H from '../src/services/stock-suspensions.js';
import Q from '../src/services/paper-quant.js';
import BT from '../src/services/paper-backtest.js';
import R from '../src/services/paper-research.js';
import M from '../lib/quant/stock-model.js';
import L from '../src/services/paper-ledger.js';
import {sample,security,id,cfg,rules,at} from './helpers/adaptive-stock.mjs';

const days=['2025-01-03','2025-01-06','2025-01-07','2025-01-08','2025-01-09'];
const [from,start,last,resume,to]=days;
const row={SECURITY_CODE:'600001',SECUCODE:'600001.SH',SUSPEND_START_DATE:start+' 00:00:00',
  SUSPEND_EXPIRE:'连续停牌',SUSPEND_START_TIME:start+' 09:30:00',SUSPEND_END_TIME:last+' 15:00:00',
  PREDICT_RESUME_DATE:resume+' 00:00:00'};
const response=data=>Response.json({success:true,result:{data,count:data.length,pages:1}});
const options={ids:[id],from,to,check(){},transport:async()=>response([row])};

test('仅请求所选代码、起止日期和固定字段，逐批核对并拒绝截断、乱序区间与不明空结果',async()=>{
  let calls=0;
  const ids=Array.from({length:41},(_,i)=>'1.'+(600001+i));
  const result=await H.supplement({...options,ids,account:'private',transport:async(url,init)=>{
    const u=new URL(url);
    assert.equal(u.origin,'https://datacenter-web.eastmoney.com');
    assert.equal(u.searchParams.get('reportName'),'RPT_CUSTOM_SUSPEND_DATA_INTERFACE');
    assert.equal(init.redirect,'error');
    assert.doesNotMatch(url,/private/);
    assert.equal((u.searchParams.get('filter').match(/"\d{6}"/g)||[]).length,calls?1:40);
    return calls++ ? Response.json({code:9201,message:'返回数据为空',result:null}) : response([row]);
  }});
  assert.equal(calls,2);
  assert.deepEqual(result,{source:'eastmoney',from,to,records:[{secid:id,start,last,resume}]});
  for(const v of [{ids:[id,id]},{ids:['1.600001&x']},{ids:[]},{from:to,to:from},{from:'2025-02-29'}]){
    await assert.rejects(H.supplement({...options,...v}),/范围无效/);
  }
  await assert.rejects(H.request(ids,from,to),/40/);
  for(const bad of [{success:false,result:null},{success:true,result:{data:[row],pages:2,count:1}},
    {success:true,result:{data:[row],pages:1,count:2}}]){
    await assert.rejects(H.supplement({...options,transport:async()=>Response.json(bad)}),/记录不完整/);
  }
  await assert.rejects(H.supplement({...options,check:()=>{throw Error('cancel');}}),/cancel/);
  await assert.rejects(H.supplement({...options,transport:async()=>{throw Error('private');}}),/查询失败/);
});

test('仅收全天记录，半天、预计复牌越过截止日、同一证券重叠或交易所错误均不能补证',()=>{
  const read=(...a)=>H.convert(a,[id],from,to);
  for(const patch of [{SUSPEND_START_TIME:start+' 10:00:00'},{SUSPEND_END_TIME:last+' 11:30:00'},
    {PREDICT_RESUME_DATE:'2025-01-10 00:00:00'},{SUSPEND_EXPIRE:'停牌一天'},
    {SUSPEND_EXPIRE:'盘中停牌'},{SUSPEND_END_TIME:null},{PREDICT_RESUME_DATE:null}]){
    assert.deepEqual(read({...row,...patch}),[]);
  }
  assert.throws(()=>read(row,row),/重复/);
  assert.throws(()=>read(row,{...row,SUSPEND_START_DATE:last+' 00:00:00',SUSPEND_START_TIME:last+' 09:30:00'}),/重叠/);
  assert.throws(()=>read({...row,SECUCODE:'600001.SZ'}),/不匹配/);
  assert.throws(()=>read({...row,SUSPEND_START_DATE:'2025-02-30 00:00:00'}),/日期/);
  assert.equal(read({...row,SUSPEND_EXPIRE:'停牌一天',SUSPEND_END_TIME:start+' 15:00:00',
    PREDICT_RESUME_DATE:last+' 00:00:00'}).length,1);
});

function audit({n=1,end=5,events=[],skip=false,dirty=false,repeat=false,empty=false,changed=false,conflict=false,shift=false}={}){
  const names=[id,'1.600002'].slice(0,n);
  const reported=new Map(),securities=new Map(),prices=new Map(),records=[];
  for(const secid of names){
    records.push({secid,start,last,resume:shift?to:resume});
    const samples=days.map((d,i)=>{
      const c=i>=3?8:10;
      return (i===1||i===2)?{}:{bar:{d,c,o:c,h:c,l:c,v:i===3&&empty?0:50000}};
    });
    securities.set(secid,{samples});
    reported.set(secid,new Map([[from,1],[resume,repeat?2:1],[to,1],...(dirty?[[last,1]]:[])]));
    prices.set(secid,{price:10});
  }
  const a=H.ledger({dates:days,suspensions:{records:skip?[]:records},principal:10000,reported,events},0,end);
  if(conflict)a.trade(id,start);
  for(let i=0;i<end;i++){
    const pos=Object.fromEntries(names.map(secid=>[secid,{shares:i===2&&changed?200:100}]));
    a.mark(i,pos,securities,prices,10000,1);
  }
  return a.result(securities,1,2);
}

test('核实整段停牌与真实复牌成交，两股同时停牌按合计敞口折价，跨窗仍缺价',()=>{
  const valid=audit({n:2});
  assert.ok(valid.complete);
  assert.equal(valid.verified,2);
  assert.equal(valid.maxWeight,20);
  assert.equal(valid.stressMdd,4);
  assert.equal(valid.details[0].jump,-20);
  for(const q of [{end:3},{shift:true},{skip:true},{dirty:true},{changed:true},{conflict:true},{empty:true},{repeat:true},
    {events:[{secid:id,exDate:last}]},{events:[{secid:id,exDate:resume}]}]){
    const a=audit(q);
    assert.equal(a.complete,false,JSON.stringify(q));
    assert.equal(a.unverified,1);
    assert.ok(a.details[0].reason);
    assert.equal(a.details[0].jump,undefined);
  }
});

test('对照缺价不放宽候选回撤，压力触线、交易不足或任一段未核实都影响整组结论',()=>{
  const a={sells:2,mdd:1,pct:2,review:audit({n:2})}, b={sells:2,mdd:3,pct:1,review:audit({n:2})};
  const v=H.compare(a,b,41,10);
  assert.ok(v.confirmed);
  assert.equal(v.passed,false);
  assert.match(v.issues.join('，'),/折价/);
  const win={...a,review:audit()};
  const windows=Array.from({length:3},()=>({candidate:win,baseline:b,days:41,excess:1}));
  assert.ok(H.summary(windows,10).all);
  assert.equal(H.summary(windows,2).passed,false);
  for(const patch of [{haltedAt:1},{sells:1},{review:audit({dirty:true})}]){
    const [x,...more]=windows;
    assert.equal(H.summary([{...x,candidate:{...win,...patch}},...more],10).passed,false);
  }
  assert.equal(H.summary([{...windows[0],candidate:{...win,pct:-2},excess:-3},...windows.slice(1)],10).passed,false);
  assert.equal(H.compare(win,{...b,review:audit({skip:true})},41,10).adequate,false);
  assert.equal(H.compare(win,b,9,10).adequate,false);
});

test('停牌日无成交且继续记录缺价，核对不会改写交易、回撤、严格判定或复牌跳空',()=>{
  const x=sample(420);
  x.rules={...rules,engine:'trend'};
  const i=x.index.length-x.days;
  const [day,back]=[x.index[i+2].d,x.index[i+3].d];
  x.stocks[0].bars=x.stocks[0].bars.filter(b=>b.d!==day);
  const suspensions={records:[{secid:id,start:day,last:day,resume:back}]};
  const before=BT.run(x),after=BT.run({...x,suspensions});
  assert.deepEqual(after.fills,before.fills);
  assert.deepEqual(after.curve,before.curve);
  assert.equal(after.validation.passed,before.validation.passed);
  assert.equal(after.validation.wins,before.validation.wins);
  assert.equal(after.equal.review.verified,1);
  assert.equal(after.equal.missingDays,1);
  assert.equal(after.equal.review.details[0].resume,back);
  for(const k of ['strategy','original','previous','control','equal']){
    const {review,...raw}=after[k];
    assert.deepEqual(raw,before[k]);
    assert.ok(review.stressMdd>=raw.mdd);
  }
  const dd=BT.prepare({...x,suspensions});
  const a=BT.simulate(dd,x.rules,0,4,{hold:true,details:true});
  assert.ok(a.curve[2].estimated&&!a.curve[3].estimated);
  assert.equal(a.fills.some(f=>f.day===day),false);
  assert.equal(BT.simulate(dd,x.rules,0,3,{hold:true}).review.complete,false);
});

test('仅手动日线查询，按截止日封存，失败不中途采信，报告与账户隔离',async()=>{
  const x=sample(780),u={id:'a',role:'admin'},account=L.normalizeAccount(null);
  let last,calls=0,fail=false;
  const before=structuredClone({account,cfg});
  const svc=R.createResearch({users:()=>[u],isAdmin:()=>true,portfolio:()=>({watchlist:[security]}),
    accountOf:()=>account,save:()=>assert.fail('不能写入账户'),lock:async fn=>fn(),config:()=>cfg,holidaysOf:()=>[],
    corporateOf:()=>[],limitRatio:()=>.1,writable:()=>true,clock:()=>at(x.end,'16:00'),
    historyFor:async k=>({source:'sina',candles:k===M.INDEX?x.index:x.stocks[0].bars}),
    loadReport:()=>last,saveReport:(_,r)=>{last=r;},verifyHalts:async args=>{
      calls++;assert.deepEqual(args.ids,[id]);assert.equal(args.to,'2025-12-01');
      if(fail)throw Error('复核失败');
      return H.supplement({...args,transport:async()=>response([row])});
    }});
  const cmd={rules:{...rules,engine:'trend'},days:250,asOf:'2025-12-01',optimize:false};
  for(const patch of [{budgetTrials:1},{budgetTrials:true,rules},{budgetTrials:true,days:10,asOf:undefined,interval:'5m'},
    {publicSuspensions:1},{suspensions:[row]},{publicSuspensions:true,rules},
    {rules:Q.DEFAULTS,publicSuspensions:true},{publicSuspensions:true,days:10,asOf:undefined,interval:'5m'}]){
    assert.throws(()=>svc.start(u,{...cmd,...patch}),e=>e.status===400);
  }
  svc.start(u,cmd);await svc.idle();
  assert.equal(calls,0);
  assert.equal(svc.status(u).report.suspensions,undefined);
  const on={...cmd,publicSuspensions:true,withImpact:true,budgetTrials:true};
  svc.start(u,on);await svc.idle();
  const result=svc.status(u);
  assert.equal(result.phase,'done',result.error);
  assert.equal(calls,1);
  assert.equal(result.history[0].publicSuspensions,true);
  assert.equal(result.history[0].budgetTrials,true);
  assert.equal(result.report.budgetTrials.capped.settings.riskBps,8);
  assert.ok(result.report.budgetTrials.capped.fixed.review);
  assert.deepEqual(result.report.rules,{...cmd.rules,minExposurePct:20});
  assert.equal(Object.hasOwn(cmd.rules,'minExposurePct'),false);
  assert.equal(result.report.suspensions.records.length,1);
  assert.equal(result.report.validation.review.haircut,20);
  assert.equal(result.report.execution.slippageScale,true);
  fail=true;
  svc.start(u,on);await svc.idle();
  assert.equal(svc.status(u).phase,'failed');
  assert.equal(svc.status(u,result.runId).report.suspensions.records.length,1);
  assert.deepEqual({account,cfg},before);
});
