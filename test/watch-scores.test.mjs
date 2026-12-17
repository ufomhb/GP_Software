import test from 'node:test';
import assert from 'node:assert/strict';
import {createWatchScores} from '../src/services/watch-scores.js';
import {oneRound} from '../scripts/session-profile.mjs';

test('自选分批只延后慢项，超时仍占并发，不会覆盖已返回结果', async t=>{
  const collect=createWatchScores({concurrency:2,waitMs:40});
  const gate=Promise.withResolvers();
  t.after(()=>gate.resolve());
  let running=0,peak=0;
  const ids=[];
  const score=async quote=>{
    running++;
    peak=Math.max(running,peak);
    ids.push(quote);
    try {
      if (quote==='slow') await gate.promise;
      if (quote==='failed') throw new Error('offline');
      return {quote,advice:{score:69}};
    } finally { running--; }
  };
  const [first,second]=await Promise.all([collect(['slow','a','b'],score), collect(['c','failed'],score)]);
  assert.equal(first[0].scoreDeferred,true);
  assert.equal(first[1].advice.score,69);
  assert.equal(second[0].quote,'c');
  assert.equal(second[1].reason,'日线暂不可用');
  assert.equal(peak,2);
  assert.equal(running,1);
  assert.deepEqual(ids,['slow','a','b','c','failed']);
  gate.resolve();
  const [retry]=await collect(['slow'],score);
  assert.equal(retry.advice.score,69);
  assert.equal(first[0].advice,null);
  assert.equal(running,0);
});

test('排队未发出的任务超时后撤销，释放并发后只处理有效任务',async t=>{
  const collect=createWatchScores({concurrency:1,waitMs:40});
  const gate=Promise.withResolvers();
  t.after(()=>gate.resolve());
  const visits=[];
  const first=await collect([1,2,3],async i=>{visits.push(i); await gate.promise;return i;});
  assert.ok(first.every(r=>r.scoreDeferred));
  gate.resolve();
  const next=await collect([4],async i=>{visits.push(i);return i;});
  assert.deepEqual(next,[4]);
  assert.deepEqual(visits,[1,4]);
  assert.deepEqual(await collect([],()=>{}),[]);
});

test('抽测与页面一样按原顺序每批 12 个，先完成首轮，只补查慢项一次，上限 24 个',async()=>{
  const seen=[];
  const r=await oneRound(60,'cold',false,async(phase,ids)=>{
    seen.push(ids);
    return {status:200,ms:3,items:ids.map((secid,i)=>({quote:{secid},
      ...(seen.length<=6 || i===0 ? {scoreDeferred:true} : {advice:{score:50}})}))};
  });
  assert.equal(r.deferred,60);
  assert.equal(r.retried,24);
  assert.equal(r.missingReasons['日线响应超时'],38);
  assert.equal(r.scored,22);
  assert.equal(r.scoreMissing,38);
  assert.deepEqual(seen.flat().slice(60,120),seen[0]);
  assert.deepEqual(seen.flat().slice(120),seen[0].slice(0,24));
  assert.equal(seen.length,8);
});
