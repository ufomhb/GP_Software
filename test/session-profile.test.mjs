import test from 'node:test';
import assert from 'node:assert/strict';
import { oneRound, summarizeQuotes, timings } from '../scripts/session-profile.mjs';

test('盘中抽测只统计当日同一时段的有效报价，缺时刻、旧价、未来时间分开报告',()=>{
  const now=Date.parse('2026-12-18T10:01:00+08:00');
  const valid={quoteDate:'2026-12-18',price:10,priceMode:'live',quoteAt:now-1500,quoteSource:'test'};
  const result=summarizeQuotes([valid,{...valid,quoteAt:now+1},{...valid,quoteAt:null},
    {...valid,quoteAt:now-90001},{...valid,quoteDate:'2026-12-17'},{...valid,stale:true}],now);
  assert.equal(result.executable,1);
  assert.equal(result.live,6);
  assert.equal(result.future,1);
  assert.equal(result.undated,1);
  assert.equal(result.stale,1);
  assert.equal(result.ageMs.n,4);
  assert.equal(result.ageMs.p95,90001);
  assert.equal(summarizeQuotes([valid],Date.parse('2026-12-18T12:15:00+08:00')).executable,0);
  assert.deepEqual(timings([]),{n:0,p50:null,p95:null,max:null});
});

test('盘中抽测复现 200 只首批和 12 只串行评分，失败后继续，缺报不计成完整覆盖',async()=>{
  const counts=[];
  let running=0;
  const result=await oneRound(200,'cold',false,async(phase,ids)=>{
    counts.push([phase,ids.length]);
    assert.equal(++running,1);
    await Promise.resolve();
    running--;
    if (counts.length===2) return {ms:20000,status:'TimeoutError',items:[]};
    return {status:200,ms:10,items:ids.slice(0,phase==='quotes'?199:12).map(secid=>({quote:{secid},advice:{score:0},scoreSource:'fixture',scoreThrough:'2026-12-16'}))};
  });
  assert.deepEqual(counts[0],['quotes',200]);
  assert.equal(counts.length,18);
  assert.deepEqual(counts.at(-1),['scores',7]);
  assert.equal(result.missing,1);
  assert.equal(result.scoreMissing,13);
  assert.equal(result.scored,187);
  assert.deepEqual(result.scoreSources,{fixture:187});
  assert.deepEqual(result.scoreDates,{'2026-12-16':187});
  assert.ok(result.firstScoresMs >= 0 && result.firstScoresMs <= result.totalMs);
  assert.equal(result.batchMs.max,20000);
  assert.deepEqual(result.errors,[{batch:1,status:'TimeoutError'}]);
});
