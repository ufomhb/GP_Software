'use strict';

// 在同一批已披露的重仓股上复用模拟盘方向核对口径。股票的开盘到开盘预测
// 只作为基金的候选信号，能否影响建议还要用基金自身的次日净值检验。
const Q = require('./paper-quant');
const { shanghaiDateKey } = require('./paper-ledger');
const { prevTradingDay } = require('./paper-automation');
const { referenceUp } = require('./stock-evidence');
const Strategy = require('./stock-strategy');
const Panel = require('./stock-breadth-panel');
const Model = require('../../lib/quant/stock-model');
const Breadth = require('../../lib/quant/stock-breadth');

function direction(p, engine, day) {
  if (!p?.ready || p.version !== Strategy.version({ engine }) || p.day !== day
      || p.quality?.passed !== true || !(p.through < day && p.quality.through < day)
      || !Number.isFinite(p.up) || p.up < 0 || p.up > 1) return 0;
  return Math.sign(p.up - .5);
}

// Map 中缺席表示无法核对报价或评分。0 表示该引擎未通过验证或没有方向。
function stockSignals({ ids, quotes, histories, models, now, holidays = [], corporate = [] } = {}) {
  if (!Array.isArray(ids) || !(quotes instanceof Map) || !(histories instanceof Map)
      || !Number.isFinite(now) || !Q.session(now, holidays).open) return new Map();
  const day = shanghaiDateKey(now);
  const previous = prevTradingDay(day, holidays);
  const ex = new Set(corporate.filter(e => e?.exDate === day).map(e => e.secid));
  const checked = new Map();
  for (const id of new Set([Model.INDEX,...ids])) {
    const quote = quotes.get(id);
    if (!ex.has(id) && !Q.quoteIssue(quote,now,holidays,id)) checked.set(id,quote);
  }
  return scoreSnapshot({ ids, quotes:checked, histories, models, day, previous });
}

// 纯计算。实盘入口在上面完成时效、除权和报价核对。离线研究只传已截断的分时柱，
// 无需伪造实时标记或绕过生产入口的校验，研究结果也没有写入推送记录的入口。
function scoreSnapshot({ ids, quotes, histories, models, day, previous }) {
  const result = new Map();
  const market = quotes.get(Model.INDEX);
  // 缺报和除权的股票仍计入广度分母，不能只对剩下的股票计算覆盖率。
  const rows = Array.from(new Set(ids.filter(Q.isStock)), secid => ({ secid }));
  for (const row of rows) {
    const { secid } = row;
    const quote = quotes.get(secid);
    if (!quote) continue;
    try {
      const history = histories.get(secid);
      const score = Q.scoreOf(quote, history, day, previous);
      if (!Number.isFinite(score)) continue;
      const up = referenceUp(score, Q.DEFAULTS);
      const signals = { rules: up == null ? 0 : up ? 1 : -1, adaptive: 0, multi: 0, breadth: 0, trend: 0 };
      result.set(secid, signals);
      const context = models?.get(secid);
      if (!market || !context) continue;
      const args = { quote, market, day, previous, source: history.source };
      signals.adaptive = direction(Strategy.live({ ...args, context }), 'adaptive', day);
      const multi = Strategy.live({ ...args, context: context.multi });
      signals.multi = direction(multi, 'multi', day);
      // 增强版、趋势版各自检验自己的方向，即使原多周期未通过也要保留有效特征。
      if (multi.ready) Panel.stage(row, multi, context.multi, null, quote, market, day, history.source, true);
    } catch { /* 单只日线或模型异常，保留已核对的信号 */ }
  }
  const n = rows.filter(r => r.input).length;
  if (n < Breadth.MIN_STOCKS || n < rows.length / 2) return result;
  for (const engine of ['breadth', 'trend']) {
    // Panel.live 会删除暂存特征，两个版本分别使用同一快照的浅拷贝。
    const points = rows.map(row => ({ ...row }));
    try {
      Panel.live(points, models, day, previous, engine === 'trend');
      for (const { secid, prediction } of points) {
        if (prediction?.breadth?.sufficient) result.get(secid)[engine] = direction(prediction, engine, day);
      }
    } catch { /* 广度历史异常时保留其他引擎的方向 */ }
  }
  return result;
}

module.exports = { stockSignals, scoreSnapshot };
