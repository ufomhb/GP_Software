'use strict';

// 每日预热在独立线程进行。只传市场数据，不传账户或持仓。
// 缓存中不保留盘中 K 线，预测时再用这一轮的快照补齐最后一根。
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const Model = require('../../lib/quant/stock-model');
const Multi = require('../../lib/quant/stock-multi');
const Breadth = require('../../lib/quant/stock-breadth');
const Trend = require('../../lib/quant/stock-trend');
const A = require('./paper-automation');

function completed(history, day, holidays) {
  if (!history || history.stale || !Array.isArray(history.candles)) return [];
  const bars = [];
  for (const row of history.candles) {
    const d = String(row?.d || '').slice(0, 10);
    if (d >= day || !A.isTradingDay(d, holidays)) continue;
    if (bars.length && d <= bars.at(-1).d) return [];
    bars.push({ d, o: row.o, h: row.h, l: row.l, c: row.c, v: row.v });
  }
  return bars;
}

function train({ stocks, market, day, holidays, corporate }) {
  const off = new Set(holidays);
  const index = completed(market, day, off);
  const previous = A.prevTradingDay(day, off);
  const models = new Map();
  if (index.at(-1)?.d !== previous) return models;
  for (const { secid, history, limit, multi, enhanced } of stocks) {
    const bars = completed(history, day, off);
    if (bars.at(-1)?.d !== previous) continue;
    const events = corporate.filter(e => e.secid === secid && e.exDate <= day);
    const exDates = events.map(e => e.exDate);
    const input = { bars, index, exDates, limit, live:true };
    const context = Model.walk(input);
    if (multi || enhanced) context.multi = Multi.walk({ ...input,events });
    if (enhanced) {
      const { inputs, outcomes } = Breadth.history({ ...input,events });
      context.breadth = { inputs, outcomes, days:index.slice(-Breadth.WARMUP).map(b => b.d) };
      const changed = Trend.history({inputs,outcomes},bars,index);
      context.breadth.trend = { inputs:changed.inputs, outcomes };
    }
    models.set(secid, context);
  }
  return models;
}

if (!isMainThread && workerData?.stockTraining) parentPort.postMessage(train(workerData.stockTraining));

function compute(input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { stockTraining: input } });
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error('模型预热超时'));
    }, 10000);
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('模型预热进程提前退出'));
    });
  });
}

module.exports = { compute, train, completed };
