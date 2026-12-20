// 本地只读原始快照，输出到新的私有研究目录。没有应用、数据库或外部网络依赖。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { replayDay } from './fund-add-study.mjs';
import A from '../../src/services/paper-automation.js';
import M from '../../lib/quant/stock-model.js';

const [raw,out] = process.argv.slice(2);
assert.ok(raw && out, '请指定原始数据目录和新建的离线输出目录');
const file=name=>join(raw,name+'.json');
const read=name=>JSON.parse(readFileSync(file(name),'utf8'));
const emit=(name,obj)=>writeFileSync(join(out,name+'.json'),JSON.stringify(obj),{flag:'wx',mode:0o600});
const {from,to,laterEnd,slotTime}=read('scope');
const reports=read('reports'), actions=read('backfill');
const relevant=actions.filter(r=>r.adds.some(i=>i.held));
const names=new Set(relevant.flatMap(r=>r.adds.filter(i=>i.held).map(i=>i.code)));
const subset=Object.fromEntries(Object.entries(reports).filter(([code])=>names.has(code)));
const ids=[M.INDEX,...read('ids')];
const daily=new Map(ids.map(id=>[id,read('price-'+id)]));
const corporate=read('events').valid;
const days=daily.get(M.INDEX).map(b=>b.d);
const calendar=new Set(days);
assert(days.every((d,i)=>!i||days[i-1]<d));
const holidays=[];
for (let d=days[0];d<days.at(-1);d=A.dateAddDays(d,1)) {
  if (!calendar.has(d) && A.isTradingDay(d,[])) holidays.push(d);
}
assert.equal(slotTime,'14:45');
mkdirSync(out,{mode:0o700});
for (const name of ['scope','backfill','index-nav','price-1.000001','price-'+M.INDEX,...Object.keys(reports).map(c=>'nav-'+c)]) {
  emit(name,read(name));
}
for (const interval of [15,30]) {
  const half=interval===30;
  const source=half?'halfh-':'mins-';
  const intraday=new Map(ids.filter(id=>existsSync(file(source+id))).map(id=>[id,read(source+id)]));
  const periods=half?['14:30']:[slotTime,'14:30'];
  const start=half?'2025-12-15':'2026-06-23';
  const group=days.filter(d=>d>=start && d<=laterEnd);
  for (const [i,day] of group.entries()) {
    const previous=days[days.indexOf(day)-1];
    const args={day,previous,interval,periods,daily,intraday,reports,corporate,holidays};
    emit('complete'+interval+'-'+day,replayDay(args));
    if (!half && day>=from && day<=to) emit('variant-'+day,replayDay({...args,excludeOnly:true}));
    if (half && relevant.some(r=>r.date===day)) emit('sub-'+day,replayDay({...args,reports:subset}));
    if (i%25===0 || i===group.length-1) console.log(interval,day,i+1,group.length);
  }
}
