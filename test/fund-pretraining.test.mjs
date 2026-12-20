import test from 'node:test';
import assert from 'node:assert/strict';
import { trainPretraining, predictPretraining, bearish } from '../src/services/fund-pretraining.js';

function fixture() {
  const days = [];
  for (let i=0; days.length<130; i++) {
    const date = new Date(Date.UTC(2025,0,1+i));
    if (![0,6].includes(date.getUTCDay())) days.push(date.toISOString().slice(0,10));
  }
  const marketBars = days.map((d,i) => ({d,c:3000+i+15*Math.sin(i/4)}));
  const navByCode = new Map();
  for (const shift of [0,3]) {
    let nav = 1;
    navByCode.set('00000'+shift,new Map(days.map((d,i) => {
      const pct = [1.5,0.1,-1.7,-1.2,1.3,0.2,1.1,-2,0.4][(i+shift)%9];
      nav *= 1+pct/100;
      return [d,{nav,pct}];
    })));
  }
  return {input:{marketBars,navByCode,before:days[112],bands:{addBand:0.3,cutBand:0.3},addDip:1.2},days};
}

test('独立预训练在首个实盘决策日前封口，按交易日留出并隔离披露期，报告回调误拦', () => {
  const {input,days}=fixture();
  const {model,summary:s}=trainPretraining(input);
  assert.equal(s.ready,true);
  assert.equal(s.from,days[22]);
  assert.equal(s.to,days[108]);
  assert.equal(s.labelThrough,days[109]);
  assert.equal(s.knownBy,days[111]);
  assert.equal(s.days,87);
  assert.equal(s.rows,174);
  assert.equal(Object.values(s.counts).reduce((a,b)=>a+b),s.rows);
  assert.equal(model.samples,s.rows);
  const {holdout:h,dip}=s;
  assert.ok(h.trainKnownBy < h.from && h.to < input.before);
  assert.equal(h.days,18);
  assert.equal(h.total,36);
  assert.equal(h.accuracy,h.right/h.total);
  assert.ok(h.brier >= 0 && h.brier <= 2 && h.baselineBrier > 0);
  const actual=[];
  for(let i=days.indexOf(h.from);i<=days.indexOf(h.to);i++){
    for(const nav of input.navByCode.values()) {
      const ret=nav.get(days[i+1]).pct;
      if(nav.get(days[i-2]).pct <= -input.addDip && Math.abs(ret)>=input.bands.addBand) actual.push(ret);
    }
  }
  assert.ok(actual.length);
  assert.equal(dip.decided,actual.length);
  assert.equal(dip.right,actual.filter(x=>x>0).length);
  assert.equal(dip.filteredDecided+dip.avoided+dip.missed,dip.decided);
  assert.equal(dip.filteredRight+dip.missed,dip.right);
  assert.equal(dip.risk.threshold,.55);
  assert.equal(dip.risk.triggered,dip.decided-dip.filteredDecided);
  assert.ok(dip.risk.trainDecided>0 && dip.risk.trainDown<=dip.risk.trainDecided);
  assert.ok(dip.risk.downAuc==null || (dip.risk.downAuc>=0 && dip.risk.downAuc<=1));
  assert.ok(dip.risk.triggered<=h.triggered && h.triggered<=h.total);
  assert.ok(dip.risk.min<=dip.risk.median && dip.risk.median<=dip.risk.max);
  assert.equal(dip.risk.max>=.55,dip.risk.triggered>0);
});

test('回调留出在没有可判定波动时保留空值，不能显示为下跌概率零',()=>{
  const {input}=fixture();
  const {summary}=trainPretraining({...input,addDip:20});
  assert.equal(summary.ready,true);
  assert.equal(summary.dip.decided,0);
  assert.deepEqual(summary.dip.risk,{threshold:.55,triggered:0,neutral:0,downAuc:null,trainDown:0,trainDecided:0,min:null,max:null,
    median:null,meanRight:null,meanWrong:null});
});

test('隔离日和正式样本的价格变化不会污染预训练，延迟披露、无正式收益和缺交易日须剔除', () => {
  const {input,days}=fixture();
  const before=JSON.stringify([...input.navByCode.values()].map(v=>[...v]));
  const base=trainPretraining(input);
  assert.equal(JSON.stringify([...input.navByCode.values()].map(v=>[...v])),before);
  for(let i=110;i<days.length;i++){
    input.marketBars[i].c*=5;
    for(const nav of input.navByCode.values())nav.set(days[i],{nav:8,pct:-9});
  }
  assert.deepEqual(trainPretraining(input),base);
  const one=input.navByCode.get('000000');
  one.get(days[109]).knownDate=input.before;
  one.get(days[108]).pct=null;
  one.delete(days[107]);
  assert.equal(trainPretraining(input).summary.rows,base.summary.rows-3);
});

test('预测只读 D-2 及以前公开信息。盘中估值和后补净值不影响概率，缺口不跨日填补', () => {
  const {input,days}=fixture();
  const model=JSON.parse(JSON.stringify(trainPretraining(input).model));
  const code='000000', date=days[113];
  const bars=[...input.navByCode.get(code)].map(([d,{nav,pct}])=>({d,c:nav,pct}));
  const marketBars=input.marketBars.slice(0,114);
  const run=opts=>predictPretraining({model,code,bars,marketBars,date,...opts});
  const p=run();
  assert.equal(p.length,3);
  assert.ok(Math.abs(p[0]+p[1]+p[2]-1)<1e-10);
  for(const item of [...bars,...marketBars]) if(item.d>days[111]){
    item.c=99; item.pct=15; item.est=true;
  }
  assert.deepEqual(run(),p);
  const visible=[...bars.slice(0,112),{d:date,c:1,pct:-3,est:true}];
  assert.deepEqual(run({bars:visible}),p);
  assert.deepEqual(run({bars:visible.slice().reverse()}),p);
  assert.equal(run({date:days[109]}),null);
  assert.equal(run({code:'000001'}),null);
  assert.equal(run({bars:visible.slice(0,-2)}),null);
  assert.equal(run({marketBars:marketBars.slice(0,-1)}),null);
  assert.equal(run({marketBars:marketBars.slice(-12)}),null);
  assert.equal(run({model:{...model,version:'wrong'}}),null);
  assert.equal(run({model:{...model,b:[NaN,0,1]}}),null);
  assert.equal(run({marketBars:marketBars.filter(b=>b.d!==days[105])}),null);
  for(const update of [{est:true},{pct:null},{knownDate:date},{verified:false},{reported:false}]){
    const copy=structuredClone(visible);
    Object.assign(copy[111],update);
    assert.equal(run({bars:copy}),null);
  }
  bars[111].pct=6;
  assert.notDeepEqual(run(),p);
});

test('指数缺交易日时不得跨过已知净值日修改标签或缩短披露隔离期',()=>{
  const {input,days}=fixture();
  input.marketBars=input.marketBars.filter(b=>b.d!==days[109]);
  const {summary}=trainPretraining(input);
  assert.equal(summary.to,days[105]);
  assert.equal(summary.labelThrough,days[106]);
  assert.equal(summary.knownBy,days[108]);
  assert.equal(summary.rows,168);
});

test('资料不足、无三类标签、异常概率时不能作加仓风控，概率阈值固定', () => {
  const {input,days}=fixture();
  assert.equal(trainPretraining().model,null);
  assert.equal(trainPretraining({...input,before:days[34]}).summary.ready,false);
  for(const nav of input.navByCode.values()) for(const v of nav.values())v.pct=0;
  const result=trainPretraining(input);
  assert.equal(result.model,null);
  assert.equal(result.summary.ready,false);
  assert.ok(result.summary.reason);
  for(const p of [null,[],[0,0,NaN],[0.5,0.1,0.6],[-1,1,1],[0.41,0.05,0.54]])assert.equal(bearish(p),false);
  assert.equal(bearish([0.4,0.05,0.55]),true);
});
