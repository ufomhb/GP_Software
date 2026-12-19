import test from 'node:test';
import assert from 'node:assert/strict';
import Actions from '../src/services/stock-actions.js';
import R from '../src/services/paper-research.js';
import Q from '../src/services/paper-quant.js';
import M from '../lib/quant/stock-model.js';
import L from '../src/services/paper-ledger.js';
import {id,security,sample,at,cfg,rules} from './helpers/adaptive-stock.mjs';

const from = '2025-01-01', to = '2025-12-31';
const row = { REPORT_DATE:'2024-12-31 00:00:00',SECURITY_CODE:id.slice(2),BONUS_IT_RATIO:null,BONUS_RATIO:null,IT_RATIO:null,
  PRETAX_BONUS_RMB:2.8,EQUITY_RECORD_DATE:'2025-05-29 00:00:00',EX_DIVIDEND_DATE:'2025-05-30 00:00:00',
  ASSIGN_PROGRESS:'实施分配',NOTICE_DATE:'2025-05-22 00:00:00' };
const raw = data => ({success:true,result:{data,count:data.length,pages:1}});
const response = body => async () => Response.json(body);
const options = { ids:[id],from,to,registered:[],check:()=>{},transport:response(raw([row])) };

test('只按股票代码与日期查询已实施分派，代码分批且不传账户、持仓、自定义 URL 或下单信息',async()=>{
  const ids = Array.from({length:41},(_,i)=>'1.' + (600001+i));
  let calls = 0;
  const transport = async (url,init) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.origin,'https://datacenter-web.eastmoney.com');
    assert.equal(init.redirect,'error');
    assert.equal(init.body,undefined);
    assert.ok(init.signal instanceof AbortSignal);
    const filter = endpoint.searchParams.get('filter');
    assert.ok(!url.includes('private') && !filter.includes('private'));
    assert.equal((filter.match(/"\d+"/g)||[]).length,calls===0?40:1);
    assert.ok(filter.includes(from)&&filter.includes(to));
    return calls++ ? Response.json({success:false,result:null,code:9201,message:'返回数据为空'}) : Response.json(raw([row]));
  };
  const r = await Actions.supplement({...options,ids,transport,username:'private',holdings:'private',url:'https://private'});
  assert.equal(calls,2);
  assert.equal(r.events.length,1);
  assert.equal(r.events[0].cashPerShare,.28);
  assert.deepEqual(r.detail.added,[{secid:id,exDate:'2025-05-30',recordDate:'2025-05-29',cashPerShare:.28,shareRatio:0}]);
  await assert.rejects(Actions.supplement({...options,ids,transport:response(raw([row])),check:(()=>{let c=0;return()=>{ if(c++)throw Error('已取消'); };})()}),/取消/);
  for (const patch of [{from:'2025-02-30'}, {ids:['1.000300']}, {ids:['0.000001"']}, {to:'2025-12-31)'}]) {
    await assert.rejects(Actions.supplement({...options,...patch,transport}),/范围/);
  }
  assert.equal(calls,2);
});

test('同日不同年度的现金合并，登记优先去重，金额、日期冲突与不完整数据停止回放',async()=>{
  const source = [row,{ ...row,REPORT_DATE:'2023-12-31',PRETAX_BONUS_RMB:1.125 }];
  const r = await Actions.supplement({...options,transport:response(raw(source))});
  assert.equal(r.events.length,1);
  assert.equal(r.events[0].cashPerShare,.3925);
  const entry = {...r.events[0],recordDate:''};
  const merged = await Actions.supplement({...options,registered:[entry],transport:response(raw(source))});
  assert.equal(entry.recordDate,'');
  assert.equal(merged.events[0].recordDate,'2025-05-29');
  assert.equal(merged.detail.added.length,0);
  assert.equal(merged.detail.overlap,1);
  const bonus = Actions.convert([{...row,BONUS_IT_RATIO:2.4,IT_RATIO:1.2,BONUS_RATIO:1.2}], [id],from,to);
  assert.equal(bonus[0].shareRatio,2.4);
  for (const registered of [[entry],[entry,entry],[{...entry,cashPerShare:.28,recordDate:'2025-05-28'}]]) {
    await assert.rejects(Actions.supplement({...options,registered}),/冲突|核对/);
  }
  for (const patch of [{ASSIGN_PROGRESS:'预案'},{SECURITY_CODE:'000123'},{EX_DIVIDEND_DATE:from},{NOTICE_DATE:to},
    {PRETAX_BONUS_RMB:'0.1'},{PRETAX_BONUS_RMB:-2},{BONUS_IT_RATIO:3,BONUS_RATIO:1},{REPORT_DATE:null}]) {
    await assert.rejects(Actions.supplement({...options,transport:response(raw([{...row,...patch}]))}),/公开分红/);
  }
  for (const body of [raw([row,row]),{success:true,result:{count:2,data:[row],pages:2}},{success:false,result:null}]) {
    await assert.rejects(Actions.supplement({...options,transport:response(body)}),/公开分红/);
  }
  await assert.rejects(Actions.supplement({...options,transport:async()=>{throw Error('private')}}),/请求失败/);
});

test('仅主动选择多周期回测才补充分派，结果进入本人的报告，失败不静默回退或写入模拟账户',async()=>{
  const history=sample(780), u={id:'u',role:'admin'};
  const account=L.normalizeAccount(null);
  const registered = [], source = structuredClone(account);
  let last, calls = 0, fail = false;
  const service = R.createResearch({ users:()=>[u],isAdmin:()=>true,portfolio:()=>({watchlist:[security]}),
    accountOf:()=>account,save:()=>assert.fail('不能写入账户'),lock:async fn=>fn(),config:()=>cfg,holidaysOf:()=>[],
    corporateOf:()=>registered,limitRatio:()=>.1,writable:()=>true,clock:()=>at(history.end,'16:00'),
    historyFor:async key=>({source:'sina',candles:key===M.INDEX?history.index:history.stocks[0].bars}),
    loadReport:()=>last,saveReport:(_id,r)=>{last=r;},
    supplement:async o=>{
      calls++;
      assert.deepEqual(o.ids,[id]);
      assert.equal(o.to,'2025-12-01');
      assert.ok(o.from<row.EQUITY_RECORD_DATE);
      if(fail)throw Error('分派异常');
      return Actions.supplement({...o,transport:options.transport});
    }});
  const cmd = {rules:{...rules,engine:'multi'},days:250,asOf:'2025-12-01',optimize:false};
  for(const patch of [{publicActions:1},{publicActions:true,rules},{rawEventPrices:true},{events:[row]},
    {withImpact:1},{withImpact:true,rules},{withImpact:true,rules:Q.DEFAULTS}]) {
    assert.throws(()=>service.start(u,{...cmd,...patch}),e=>e.status===400);
  }
  service.start(u,cmd);
  await service.idle();
  assert.equal(calls,0);
  assert.equal(service.status(u).report.actions,undefined);
  service.start(u,{...cmd,publicActions:true});
  await service.idle();
  const accepted=service.status(u);
  assert.equal(accepted.phase,'done',accepted.error);
  assert.equal(accepted.report.actions.added[0].cashPerShare,.28);
  assert.equal(accepted.report.attribution,null);
  assert.equal(accepted.history[0].publicActions,true);
  assert.equal(accepted.changed,false);
  assert.equal(calls,1);
  fail=true;
  service.start(u,{...cmd,publicActions:true});
  await service.idle();
  assert.equal(service.status(u).phase,'failed');
  assert.equal(calls,2);
  assert.equal(service.status(u,accepted.runId).report.actions.added.length,1);
  fail=false;
  const before=structuredClone(cfg);
  const enhanced={...cmd,rules:{...rules,engine:'breadth'},withImpact:true};
  service.start(u,enhanced);
  await service.idle();
  const offline=service.status(u);
  assert.equal(offline.phase,'done',offline.error);
  assert.equal(calls,2);
  assert.equal(offline.report.actions,undefined);
  assert.equal(offline.report.withImpact,true);
  assert.equal(offline.report.fees.slippageBps,5);
  assert.equal(offline.report.rules.engine,'breadth');
  assert.deepEqual(offline.report.execution,{slippageScale:true,volumeCap:true,volumeCapPct:1});
  service.start(u,{...enhanced,publicActions:true});
  await service.idle();
  const both=service.status(u);
  assert.equal(both.phase,'done',both.error);
  assert.equal(calls,3);
  assert.equal(both.report.actions.added.length,1);
  assert.equal(both.history[0].withImpact,true);
  assert.equal(both.history[0].publicActions,true);
  assert.equal(both.changed,false);
  assert.deepEqual(cfg,before);
  assert.ok(both.report.previous.costs&&both.report.control.costs&&both.report.strategy.costs);
  assert.deepEqual(registered,[]);
  assert.deepEqual(account,source);
});
