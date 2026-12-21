'use strict';

// 每个交易日仅发布一次完整名单。未成功时保留自选及仍由本策略管理的旧仓，绝不借用昨日排名。
const A=require('./paper-automation');
const L=require('./paper-ledger');
const Q=require('./paper-quant');
const S=require('./trend-selection');

const KEY='paper_trend_selection';
const CAPTURE=10, START=5*60+30, END=9*60+15, WARM=8*60+50;
const minute=at=>Math.floor(A.shanghaiClock(at).secondsOfDay/60);
const preopen=(at,holidays)=>minute(at)>=WARM && minute(at)<570 && A.isTradingDay(L.shanghaiDateKey(at),holidays);
const eligible=user=>user?.primary===true;
const applies=(user,rules)=>eligible(user)&&rules?.engine==='trend';
const watchIds=watch=>new Set(watch.filter(r=>Q.isStock(r.secid)).map(r=>r.secid));

// 持久化内容也要重新校验。行情缺页、外部指数日期穿越或损坏的排序不能直接参与模拟成交。
function validMarket(m,day) {
  if(!m || ![m.scanned,m.active,m.up,m.down,m.flat,m.eligible,m.checked,m.verified,m.prepared,
    m.markets?.sh,m.markets?.sz,m.markets?.bj].every(n=>Number.isSafeInteger(n)&&n>=0))return false;
  const {sh,sz,bj}=m.markets;
  if(!sh||!sz||!bj||sh+sz+bj!==m.scanned||m.scanned<S.MINIMUM||m.scanned>15000
    ||m.active>m.scanned||m.active<.85*m.scanned||m.up+m.down+m.flat!==m.active
    ||m.eligible>m.active||m.checked!==Math.min(m.eligible,200)||m.verified>m.checked
    ||m.verified<Math.max(S.TARGET,m.checked*.75)||m.prepared>m.verified||m.prepared<S.TARGET
    ||![m.indexPct,m.index20,m.outside,m.pressure].every(Number.isFinite)||m.pressure<0||m.pressure>1)return false;
  if(!Array.isArray(m.external)||!m.external.length||!Array.isArray(m.missing)
    ||new Set(m.external.map(x=>x?.id)).size!==m.external.length)return false;
  const missing=S.BENCHMARKS.filter(([id])=>!m.external.some(x=>x?.id===id)).map(([,name])=>name);
  return missing.length===m.missing.length&&missing.every((x,i)=>x===m.missing[i])
    &&m.external.every(x=>x&&S.BENCHMARKS.some(([id,name,region])=>x.id===id&&x.name===name&&x.region===region)
      &&typeof x.day==='string'&&/^\d{4}-\d\d-\d\d$/.test(x.day)&&x.day<day&&x.day>=A.dateAddDays(day,-6)
      &&Number.isFinite(x.pct)&&Math.abs(x.pct)<=30);
}

function valid(snapshot,day,holidays,now) {
  if(!snapshot||snapshot.day!==day||snapshot.previous!==A.prevTradingDay(day,holidays)
    ||!A.isTradingDay(day,holidays)||!Number.isSafeInteger(snapshot.at)||snapshot.at>now
    ||L.shanghaiDateKey(snapshot.at)!==day||minute(snapshot.at)<START||minute(snapshot.at)>=END
    ||!validMarket(snapshot.market,day)||!Number.isSafeInteger(snapshot.market.capturedAt)
    ||snapshot.market.capturedAt>snapshot.at||L.shanghaiDateKey(snapshot.market.capturedAt)!==day
    ||minute(snapshot.market.capturedAt)<CAPTURE
    ||!Array.isArray(snapshot.ranked)||snapshot.ranked.length<S.TARGET
    ||snapshot.ranked.length>Math.min(S.TARGET+30,snapshot.market.prepared))return false;
  return new Set(snapshot.ranked.map(r=>r?.secid)).size===snapshot.ranked.length
    && snapshot.ranked.every((r,i)=>r&&typeof r.secid==='string'&&Q.isStock(r.secid)&&typeof r.name==='string'
      &&r.name.trim()&&r.name.length<=40&&!/^(N|C)|ST|退/i.test(r.name)
      && [r.price,r.pct,r.amountYi,r.score,r.r5,r.r20,r.r60,r.vol].every(Number.isFinite)&&r.price>=2&&r.amountYi>0&&r.vol>0
      &&(!i||r.score<=snapshot.ranked[i-1].score));
}

function createTrendPool({owner,portfolio,accountOf,read,write,clock=Date.now,writable,holidaysOf,corporateOf=()=>[],limitRatio,
  countOf,pageOf,historyFor,collect=S.collect,universe=S.universe}) {
  let running=false, cache, failure, lastAttempt=0, verified, staged, captureAttempt=0;
  function state(user,day,holidays,at) {
    if(cache?.user!==user.id || cache.day!==day){
      const stored=read(user.id);
      cache={user:user.id,day,record:stored?.day===day?stored:null};
      if(verified?.day!==day||verified.user!==user.id)verified=null;
    }
    return valid(cache.record,day,holidays,at)?cache.record:null;
  }
  function history(id,day) {return verified?.day===day ? verified.rows.get(id) : null;}
  function info(user,day= L.shanghaiDateKey(clock())) {
    if(!eligible(user))return null;
    const at=clock(),off=holidaysOf(),value=state(user,day,off,at);
    const captured=staged?.day===day&&staged.previous===A.prevTradingDay(day,off);
    const phase=value?'ready':!A.isTradingDay(day,off)?'closed':running?'running':minute(at)<START?(captured?'captured':'waiting')
      :minute(at)>=END?'missed':failure?.day===day?'retry':'waiting';
    return {day,phase,at:value?.at||null,previous:value?.previous||A.prevTradingDay(day,off),
      target:S.TARGET,market:value?.market||null,ranked:value?.ranked||[],
      ...(captured?{captured:{at:staged.at,scanned:staged.scanned,active:staged.active}}:{}),
      message:!value&&failure?.day===day?failure.message:''};
  }
  async function tick() {
    if(running||!writable())return;
    const at=clock(),day=L.shanghaiDateKey(at),off=holidaysOf();
    if(!A.isTradingDay(day,off)||minute(at)<CAPTURE||minute(at)>=END)return;
    const user=owner();
    if(!eligible(user))return;
    const previous=A.prevTradingDay(day,off);
    if(state(user,day,off,at))return {detail:day+' 名单已备妥'};
    if(staged?.day!==day||staged.previous!==previous)staged=null;
    // 凌晨先核对全市场分页和涨跌分布。当天美股收盘后再做排名，期间不发布任何初选名单。
    if(minute(at)<START) {
      if(staged)return {detail:previous+' 已核对 '+staged.scanned+' 只，等待外围收盘'};
      if(captureAttempt&&at-captureAttempt<15*60000)return {detail:'等待补取全市场行情'};
      running=true;
      captureAttempt=at;
      try {
        const guard=()=>{
          const now=clock();
          if(!writable()||L.shanghaiDateKey(now)!==day||minute(now)<CAPTURE||minute(now)>=START)throw new Error('采集时段或主机变化');
        };
        const data=await universe({countOf,pageOf,check:guard});
        guard();
        staged={day,previous,at:clock(),...data};
        failure=null;
        return {detail:previous+' 已核对 '+data.scanned+' 只，等待外围收盘'};
      }catch(e){
        failure={day,message:String(e.message||'数据不完整').slice(0,100)};
        return {error:failure.message,detail:'全市场数据待补取'};
      }finally{running=false;}
    }
    if(lastAttempt&&at-lastAttempt<5*60000)return {detail:'等待下次重试'};
    running=true;
    lastAttempt=at;
    function check() {
      const now=clock();
      if(!writable()||L.shanghaiDateKey(now)!==day||minute(now)<START||minute(now)>=END)throw new Error('主机或盘前时段已变化，放弃本轮');
    }
    try{
      // 所有持仓均让出新增名额，仍在本轮的入选仓由 scope 单独合并。
      const account=accountOf(user),excluded=watchIds(portfolio(user).watchlist||[]);
      for(const [id,pos] of Object.entries(account.positions||{}))if(pos.shares>0)excluded.add(id);
      const result=await collect({day,previous,holidays:off,excluded,countOf,pageOf,historyFor,check,
        corporate:corporateOf(),limitRatio,staged});
      check();
      const current=owner(),now=clock(),holidays=holidaysOf();
      if(!eligible(current)||current.id!==user.id)throw new Error('主账号已变化');
      const old=read(user.id);
      if(valid(old,day,holidays,now)){cache={day,user:user.id,record:old};return {detail:'当日名单已存在'};}
      const skip=watchIds(portfolio(current).watchlist||[]);
      for(const [id,pos] of Object.entries(accountOf(current).positions||{}))if(pos.shares>0)skip.add(id);
      const ranked=result.ranked.filter(r=>!skip.has(r.secid));
      const snapshot={day,previous,at:now,market:{...result.market,capturedAt:staged?.at||at},ranked};
      if(!valid(snapshot,day,holidays,now))throw new Error('候选不足或交易日历已变更');
      // 独立保存当时可见的盘前名单，后续回测不可将现在的自选或排名倒灌至历史。
      const archive=(Array.isArray(old?.archive)?old.archive:[]).filter(x=>x?.day<day).slice(-249);
      archive.push({day,previous,at:now,ids:ranked.slice(0,S.TARGET).map(x=>x.secid)});
      check();
      write(user.id,{...snapshot,archive});
      cache={day,user:user.id,record:snapshot};
      verified={user:user.id,day,rows:result.verified};
      staged=null;
      failure=null;
      return {detail:'已扫描 '+snapshot.market.scanned+' 只 · 盘前入选 '+S.TARGET+' 只'};
    }catch(e){
      staged=null; // 下次从全市场重新拉取，避免重复使用无法核对的早期快照。
      failure={day,message:String(e.message||'数据不完整').slice(0,100)};
      return {error:failure.message,detail:'未发布新名单，保留自选与在管仓位'};
    }finally{running=false;}
  }
  return {tick,info,history};
}

// 首轮未卖出时，重新载入账本会省去空的 realized 项。
const roundOf=(account,id)=>account.realized?.[id]?.rounds??1;

// 主标记能跨越流水截断。它丢失时只认本轮盘前入选的趋势版成交，
// 不以曾经入选、持有或普通手工买入作为接管依据。
function managed(account) {
  const positions=account.positions||{};
  const held=id=>positions[id]?.shares>0&&Q.isStock(id);
  const owned=Object.fromEntries(Object.entries(account.adminAuto?.poolOwned||{}).filter(([id,round])=>
    held(id)&&Number.isSafeInteger(round)&&round>0&&roundOf(account,id)===round));
  if(!Object.keys(positions).some(id=>held(id)&&!owned[id]))return owned;
  // 同分时执行器沿用输入顺序。标记缺一部分也须按原建仓顺序合并，不能倒序追加。
  const byFill={};
  let restored=false;
  for(const t of account.trades||[]){
    const id=t.secid;
    if(t.side!=='buy'||!held(id))continue;
    const s=t.signal,entry=s?.selection,round=roundOf(account,id);
    // 旧成交没有轮次，只有首轮可无歧义地对应。后续轮次必须明确匹配。
    if(t.source!=='quant'||s?.origin!=='selected'||s.rules?.engine!=='trend'||!(t.shares>0)
      ||!Number.isSafeInteger(round)||round<1
      ||!Number.isSafeInteger(entry?.rank)||entry.rank<1||entry.rank>S.TARGET
      ||(entry.round===undefined?1:entry.round)!==round||t.clientOrderId!=='quant-'+entry.day+'-'+id
      ||t.orderId!=='oq-'+entry.day+'-'+id||!(t.ts>0)||L.shanghaiDateKey(t.ts)!==entry.day)continue;
    byFill[id]=round;
    if(!owned[id])restored=true;
  }
  if(!restored)return owned;
  // 原建仓成交早于流水保留范围的旧仓仍由主标记管理，顺序在可见流水之前。
  for(const id of Object.keys(byFill))delete owned[id];
  return {...owned,...byFill};
}
function recordFills(account,rows,trades) {
  const owned=managed(account);
  const pool=new Set(rows.filter(r=>r.origin==='selected').map(r=>r.secid));
  for(const t of trades){
    if(t.side==='buy' && pool.has(t.secid) && account.positions?.[t.secid]?.shares>0) {
      const round=roundOf(account,t.secid);
      if(Number.isSafeInteger(round)&&round>0)owned[t.secid]=round;
    }
  }
  return owned;
}

// 仅在原执行器完成本轮判断后补充可追溯信息。无权改变买卖方向、价格、数量和风控。
function annotate(result,watch,before,day) {
  const sources=new Map(watch.map(r=>[r.secid,r]));
  const fills=new Map(result.trades.map(t=>[t.secid,t]));
  for(const row of result.rows){
    const item=sources.get(row.secid);
    if(!item?.origin)continue;
    row.origin=item.origin;
    if(item.selection)row.selection=item.selection;
    row.reason=row.reason.replaceAll('自选股','扫描股');
    const pos=before.positions[row.secid];
    if(row.score==null&&row.price>0&&pos?.shares>0&&pos.cost>0&&row.reason.startsWith('日线')
      &&(row.price/pos.cost-1)*100<=-before.adminAuto.rules.stopLoss) {
      row.protectionPending=true;
      row.reason='报价已到止损线，等待日线与成本核对 · '+row.reason;
    }
    const fill=fills.get(row.secid);
    if(fill?.signal){
      fill.signal.origin=row.origin;
      if(row.selection)fill.signal.selection={day,rank:row.selection.rank,score:row.selection.score,
        ...(fill.side==='buy'?{round:roundOf(result.account,row.secid)}:{})};
      fill.note=fill.note.replaceAll('自选股','扫描股');
    }
  }
}

function scope(watch,account,info) {
  const byId=new Map();
  for(const r of watch)if(!byId.has(r.secid))byId.set(r.secid,{secid:r.secid,name:r.name,origin:'watch'});
  const own=managed(account),self=watchIds(watch).size;
  const {ranked,...summary}=info;
  const top=[];
  for(const r of ranked){
    if(top.length===S.TARGET)break;
    // 当日入选后买到的股票仍占原名额。隔夜仓如与排名重叠，优先用候补补齐新增名额。
    const pos=account.positions?.[r.secid];
    if(byId.has(r.secid)||(pos?.shares>0&&(!own[r.secid]||(info.day&&pos.lockedDate!==info.day))))continue;
    top.push({...r,rank:top.length+1});
  }
  for(const row of top)byId.set(row.secid,{secid:row.secid,name:row.name,origin:'selected',selection:row});
  let carried=0;
  for(const id of Object.keys(own)){
    if(byId.has(id))continue;
    byId.set(id,{secid:id,name:account.positions[id].name||id.slice(2),origin:'carry'});
    carried++;
  }
  return {watch:[...byId.values()],pool:{...summary,selected:top.length,self,carried}};
}

module.exports={KEY,CAPTURE,START,END,preopen,applies,valid,createTrendPool,scope,recordFills,annotate};
