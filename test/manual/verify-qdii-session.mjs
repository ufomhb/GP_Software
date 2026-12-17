#!/usr/bin/env node
// 一次执行一次采集，不创建定时任务。仅用公开示例和临时 SQLite。
// 首轮不带参数，之后传上轮返回的 runId。最后一轮追加 --finish 清理跨轮临时状态。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {startApp,bootstrapAdmin} from '../helpers/app.mjs';
import {dayKey,clock} from '../../lib/quant/qdii.js';

const codes=['050025','270042','000071','001668','000041','000043'];
const root=fs.realpathSync(os.tmpdir());
const name='gp-qdii-public-';
const resume=process.argv.slice(2).find(s=>!s.startsWith('--'));
if(resume && !/^[a-zA-Z0-9]{6}$/.test(resume)) throw new Error('预期上次返回的六位 runId');
const folder=resume?path.join(root,name+resume):fs.mkdtempSync(path.join(root,name));
assert.ok(!fs.lstatSync(folder).isSymbolicLink() && fs.realpathSync(folder)===folder);
const stateFile=path.join(folder,'public.json');
if (resume) assert.ok(fs.lstatSync(stateFile).isFile());
const previous=resume?JSON.parse(fs.readFileSync(stateFile,'utf8')):null;
if (previous) assert.ok(Object.keys(previous.funds).every(c=>codes.includes(c)));
const app=await startApp({mode:'sqlite',env:{GP_IMAC_DISABLE:'1',GP_SWITCH_DISABLE:'1',GP_PAPER_INDUSTRY_DISABLE:'1',
  GP_INSTANCE:'',GP_ROLE_FILE:'',GP_HOST_STATUS_FILE:'',GP_WRITER_HOME:'',GP_WRITER_DIR:'',GP_REQUIRE_WRITER:'',GP_REQUIRE_WITNESS:''},
  beforeStart:({dataDir})=>{
    if(!previous) return;
    const db=new DatabaseSync(path.join(dataDir,'gp.sqlite'));
    try {
      db.prepare('INSERT INTO strategy_meta(id,payload,updated_at) VALUES(1,?,?)').run(
        JSON.stringify({qdii:previous}),previous.at);
    } finally {db.close();}
  }});
try {
  assert.match(app.base,/^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(fs.realpathSync(path.dirname(app.work)),root);
  const admin=await bootstrapAdmin(app);
  const result=await admin.post('/api/portfolio',{funds:codes.map(code=>({code,name:'演示'+code,type:'open'})),
    holdings:Object.fromEntries(codes.map(code=>[code,{shares:100,cost:1}]))});
  assert.equal(result.status,200);
  assert.ok(!result.body?.conflict);
  const start=Date.now();
  const response=await admin.post('/api/admin/strategy/qdii/train',{confirm:true});
  assert.equal(response.status,200);
  const durationMs=Date.now()-start;
  const state=response.body.qdii;
  assert.ok(response.body.ok && state.analyticalOnly && !state.funds && !state.changed);
  const db=new DatabaseSync(path.join(app.dataDir,'gp.sqlite'),{readOnly:true});
  let saved;
  try {saved=JSON.parse(db.prepare('SELECT payload FROM strategy_meta WHERE id=1').get().payload).qdii;}
  finally {db.close();}
  assert.equal(saved.at,state.at);
  assert.ok(Object.keys(saved.funds).every(c=>codes.includes(c)));
  const today=dayKey(saved.at);
  const signature=({code,kind,date,at,base,trainedThrough,through,expected,errorBand,bands,probs,prior,qualified,version})=>
    createHash('sha256').update(JSON.stringify([code,kind,date,at,base,trainedThrough,through,expected,errorBand,bands,probs,prior,qualified,version])).digest('hex');
  const counts={existing:0,new:0,open:0,settled:0,excluded:0};
  const rows=state.items.map(item=>{
    const code=item.code;
    const ledger=saved.funds[code]?.ledger || [];
    const old=previous?.funds[code]?.ledger || [];
    for(const entry of old) {
      assert.ok(ledger.some(e=>signature(e)===signature(entry)),'已留存的预测发生变化');
      counts.existing++;
    }
    counts.new+=ledger.length-old.length;
    assert.equal(new Set(ledger.map(v=>v.date+'/'+v.kind)).size,ledger.length);
    const records=ledger.map(e=>{
      assert.ok(e.at>=clock(e.date) && e.at<clock(e.date,'14:55') && e.through<e.date);
      assert.ok(e.trainedThrough<e.date && e.at<=saved.at);
      if(e.kind==='pendingNav') assert.equal(e.target,e.through);
      else assert.ok(e.base===e.date && (!e.target || e.target>e.date));
      if(e.status==='settled') assert.ok(e.firstSeen>e.at && e.closedAt>=e.firstSeen);
      counts[e.status]++;
      return {date:e.date,at:e.at,kind:e.kind,through:e.through,target:e.target,status:e.status,qualified:e.qualified,
        firstSeen:e.firstSeen,matched:e.status==='settled'?e.label===e.probs.indexOf(Math.max(...e.probs)):undefined,
        skip:e.reason,signature:signature(e)};
    });
    for(const r of [item.pendingNav,item.nextNav]) if(r?.current) {
      assert.ok(r.history.passed && r.current.date===today && r.current.qualified);
      assert.ok(ledger.some(e=>signature(e)===signature(r.current)));
    }
    return {code,market:item.group,navDate:item.navDate,session:item.session,reason:item.reason,
      pending:item.pendingNav?.note,next:item.nextNav?.note,records};
  });
  const finish=process.argv.includes('--finish');
  if(!finish) {
    const tmp=path.join(folder,'next.json');
    fs.writeFileSync(tmp,JSON.stringify(saved),{mode:0o600,flag:'wx'});
    fs.renameSync(tmp,stateFile);
  } else {
    if (resume) fs.unlinkSync(stateFile);
    fs.rmdirSync(folder);
  }
  console.log(JSON.stringify({runId:finish?null:path.basename(folder).slice(-6),version:state.version,
    at:saved.at,isolated:true,publicExamples:true,durationMs,partial:state.partial,missing:state.missing,counts,rows}));
} finally {await app.stop();}
