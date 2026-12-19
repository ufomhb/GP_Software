import test from 'node:test';
import assert from 'node:assert/strict';
import X from '../src/services/stock-halt-sources.js';
import C from '../src/services/stock-halt-calendar.js';

const days=['2025-01-03','2025-01-06','2025-01-07','2025-01-08','2025-01-09'];
const [from,start,last,resume,to]=days;
const sh='1.600001',sz='0.000001';
const gap=secid=>({secid,start,last,resume,days:[start,last]});
const bars=[from,resume,to].map(d=>({d,o:10,h:11,l:9,c:10,v:500}));
const stocks=[sh,sz].map(secid=>({secid,bars}));
const input={calendar:days,stocks,records:[]};
const row={productCode:'600001',type:'LXTP',stopTime:'',controlType:'TR',startStopDate:'20250106',endStopDate:'20250107'};
const single=d=>({...row,type:'LSTP',stopTime:'WH',startStopDate:d,endStopDate:d});
const page=rows=>({sqlId:'GW_PL_JYTS_TFPXX',pageHelp:{pageNo:1,pageCount:rows.length?1:0,total:rows.length,data:rows},result:rows});
const cnrow={SECUCODE:'000001.SZ',SECURITY_CODE:'000001',EVENT_TYPE:'停牌日期',EVENT_TYPE_CODE:'023',
  NOTICE_DATE:start+' 00:00:00',LEVEL1_CONTENT:'因重要事项连续停牌，2025年01月06日  9:30-2025年01月07日  15:00停牌'};
const cnjson=xs=>Response.json({success:true,code:0,result:{count:xs.length,pages:1,data:xs}});

test('行情缺口不依赖持仓。两端须有唯一有效成交，重复、零成交、首尾不全或与原表重叠时不补查',()=>{
  assert.deepEqual(X.candidates(input),[gap(sh)]);
  assert.deepEqual(X.candidates(input,C.sz),[gap(sz)]);
  for(const calendar of [days.slice(1),[from,start,start,last,resume],days.slice(0,3),days.slice().reverse()]){
    assert.deepEqual(X.candidates({...input,calendar}),[]);
  }
  for(const bs of [[...bars,bars[0]],[...bars,bars[1]],bars.slice(1),[{...bars[0],v:0},...bars.slice(1)],
    [...bars,{...bars[0],d:start,v:0}]]){
    assert.deepEqual(X.candidates({...input,stocks:[{secid:sh,bars:bs}]}),[]);
  }
  assert.deepEqual(X.candidates({...input,records:[{secid:sh,start:last,last,resume}]}),[]);
  assert.deepEqual(X.candidates({...input,records:[{secid:sh,start:from,last:from,resume:start}]}),[]);
});

test('上交所仅接受 JSON、本页完整且两份结果一致。脚本、截断或外部代码不能混入',async()=>{
  const data=page([row]);
  assert.deepEqual(X.parse('('+JSON.stringify(data)+');'),[row]);
  assert.deepEqual(X.parse(JSON.stringify(page([]))),[]);
  for(const patch of [{pageCount:2},{total:2},{pageNo:2},{data:[]}]){
    assert.throws(()=>X.parse(JSON.stringify({...data,pageHelp:{...data.pageHelp,...patch}})));
  }
  for(const s of ['callback('+JSON.stringify(data)+')','(1+2);','[]','x'.repeat(150001),
    JSON.stringify({...data,sqlId:'other'}),JSON.stringify({...data,errorMsg:'error'})])assert.throws(()=>X.parse(s));
  await assert.rejects(X.request(gap(sz),()=>assert.fail('错误市场不能请求')));
  await assert.rejects(X.request({...gap(sh),days:[start,last,last]},()=>assert.fail('重复日期')));
});

test('沪市只核实与缺报完整对应的整段或逐日全天记录，不接受盘中、重叠、异股、越界',()=>{
  const a=single(row.startStopDate),b=single(row.endStopDate);
  const expected={secid:sh,start,last,resume,source:'sse'};
  assert.deepEqual(X.confirm(gap(sh),[row]),expected);
  assert.deepEqual(X.confirm(gap(sh),[b,a]),expected);
  for(const rows of [[],[a],[b],[row,row],[a,b,b],[{...a,stopTime:'AM'},b],[{...row,controlType:'other'}],
    [{...row,productCode:'000001'}],[{...row,stopTime:'PM'}],[{...row,endStopDate:'20250108'}]]){
    assert.equal(X.confirm(gap(sh),rows),null);
  }
});

test('深市日历交叉核对交易所、代码、披露日期和完整时段，排除半日、未复牌、歧义及重复',async()=>{
  const parse=rows=>C.confirm([gap(sz)],rows,from,to);
  assert.deepEqual(parse([cnrow]),[{secid:sz,start,last,resume,source:'eastmoney-calendar'}]);
  for(const patch of [{SECURITY_CODE:'600001'},{SECUCODE:'000001.SH'},{NOTICE_DATE:'2025-02-30 00:00:00'},
    {EVENT_TYPE_CODE:'019'},{EVENT_TYPE:'公告'},{LEVEL1_CONTENT:null}])assert.throws(()=>parse([{...cnrow,...patch}]));
  for(const text of ['停牌半天',...['15:00','9:30','连续停牌','06日','07日'].map((t,i)=>
    cnrow.LEVEL1_CONTENT.replace(t,['11:30','10:30','停牌一天','07日','08日'][i]))]){
    assert.deepEqual(parse([{...cnrow,LEVEL1_CONTENT:text}]),[]);
    assert.deepEqual(parse([cnrow,{...cnrow,LEVEL1_CONTENT:text}]),[]);
  }
  const day=cnrow.LEVEL1_CONTENT.replace('连续停牌','停牌一天').replace('07日','06日');
  assert.equal(C.confirm([{...gap(sz),last:start,resume:last}],[{...cnrow,LEVEL1_CONTENT:day}],from,to).length,1);
  assert.deepEqual(parse([cnrow,cnrow]),[]);
  assert.throws(()=>C.confirm([gap(sz)],[cnrow],from,last));
  await assert.rejects(C.request([sh],from,to,()=>assert.fail('市场错误')));
  await assert.rejects(C.request([sz],from,to,()=>Response.json({success:true,code:0,result:{pages:2,data:[],count:1}})));
  const groups=C.batches(Array.from({length:43},(_,i)=>gap('0.000'+String(i).padStart(3,'0'))));
  assert.deepEqual(groups.map(x=>x.ids.length),[40,3]);
});

const base={...input,ids:[sh,sz],from,to,check(){},private:'private-canary'};
test('补查只发公开股票代码和日期，主表、深市日历和上交所使用固定目标，跳过未选代码',async()=>{
  const urls=[];
  const record=(url,opt)=>{
    const u=new URL(url);
    urls.push(u);
    assert.equal(opt.redirect,'error');
    assert.ok(opt.signal);
    assert.doesNotMatch(url+JSON.stringify(opt),/private-canary|999999/);
    return u;
  };
  const r=await X.supplement({...base,stocks:[...stocks,{secid:'1.999999',bars}],
    transport:async(url,opt)=>{
      const u=record(url,opt);
      assert.equal(u.host,'datacenter-web.eastmoney.com');
      if(u.searchParams.get('reportName')==='RPT_STOCKCALENDAR'){
        assert.match(u.searchParams.get('filter'),/000001/);
        assert.doesNotMatch(u.searchParams.get('filter'),/600001/);
        return cnjson([cnrow]);
      }
      return cnjson([]);
    },exchange:async(url,opt)=>{
      const u=record(url,opt);
      assert.equal(u.host,'query.sse.com.cn');
      assert.equal(u.searchParams.get('productCode'),'600001');
      assert.equal(u.searchParams.get('startStopDate'),'20250106');
      assert.equal(u.searchParams.get('endStopDate'),'20250107');
      return new Response('('+JSON.stringify(page([row]))+')');
    }});
  assert.equal(urls.length,3);
  assert.equal(r.records.length,2);
  assert.equal(r.calendar.added,1);
  assert.equal(r.exchange.added,1);
});

test('补查中断保持主结果与未核实标志，取消从主表和两个补查阶段向上传播',async()=>{
  const bad=()=>{throw Error('unavailable');};
  const x=await X.supplement({...base,transport:url=>url.includes('STOCKCALENDAR')?bad():cnjson([]),exchange:bad});
  assert.ok(x.calendar.unavailable&&x.exchange.unavailable);
  assert.equal(x.records.length,0);
  const yes=url=>cnjson(url.includes('STOCKCALENDAR')?[cnrow]:[]);
  const y=await X.supplement({...base,transport:yes,exchange:bad});
  assert.equal(y.records[0].secid,sz);
  assert.equal(y.exchange.added,0);
  for(const where of ['PRIMARY','STOCKCALENDAR','sse.com.cn']){
    let cancelled=false;
    const trip=url=>{
      if(where==='PRIMARY'||url.includes(where))cancelled=true;
      return yes(url);
    };
    await assert.rejects(X.supplement({...base,transport:trip,exchange:trip,
      check(){if(cancelled)throw Error('取消任务');}}),/取消任务/);
    assert.ok(cancelled);
  }
});
