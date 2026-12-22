'use strict';

// 回测独立轮询，退出页面或切换账号时丢弃旧响应。所有动态文本在进入表格前转义。
window.mountPaperResearch = function (ui) {
  const $ = ui.$;
  const url = '/api/admin/paper/quant/backtest';
  let timer, seq = 0, report = null, pending = false, previous = '';
  let available = null, pair = false, running = false;
  const intraday = () => $('#quantPeriod').value === '5m';
  const pct = x => {
    if (x == null || !Number.isFinite(Number(x))) return '—';
    const v=Number(x);
    return v.toFixed(v && Math.abs(v)<0.005 ? 4 : 2)+'%';
  };
  const difference = x => Number.isFinite(x) ? (x > 0 ? '+' : '') + x.toFixed(x && Math.abs(x)<0.01 ? 4 : 2) + ' 个百分点' : '—';
  const fields = () => [...$('#quantRules').elements].filter(f=>f.name!=='minExposurePct'||ui.quantEngine()==='trend');
  const engineName = ui.quantEngineName;
  const multi = () => ['multi','breadth','trend'].includes(ui.quantEngine());
  const trend = r => r.rules.engine === 'trend';
  const enhanced = r => r.rules.engine === 'breadth';
  const priorKey = r => trend(r) ? 'breadth' : enhanced(r) ? 'multi' : 'adaptive';
  const priorName = r => engineName(priorKey(r));
  const models = r => [[r.rules.engine,'strategy'],[priorKey(r),'previous'],...(r.original ? [['multi','original']] : []),['rules','control']];
  const canPin = () => multi() && !intraday();
  const cutoff = () => canPin() ? $('#quantAsOf').value : '';
  const supplement = () => multi() && $('#quantPublicActions').checked;
  const canTrial = () => canPin() && ui.quantEngine()==='trend';
  const tryBudgets = () => canTrial() && $('#quantTrial').checked;
  const verifyHalts = () => canPin() && $('#quantPublicSuspensions').checked;
  const impact = () => multi() && $('#quantWithImpact').checked;
  const label = r => '买入 ≥ ' + r.buyScore + ' · 卖出 ≤ ' + r.sellScore + ' · 止盈 ' + r.takeProfit + '%';
  const status = msg => { $('#quantLabStatus').textContent = msg; };
  function stop() {
    seq++;
    clearTimeout(timer);
    pending = false;
    running = false;
  }
  function clear() {
    stop();
    report = null;
    available=null;
    $('#quantMode').value='current';
    $('#quantPeriod').value='120';
    $('#quantAsOf').value='';
    $('#quantPublicActions').checked=false;
    $('#quantTrial').checked=false;
    $('#quantTrialReport').hidden=true;
    $('#quantTrialReport div').replaceChildren();
    $('#quantPublicSuspensions').checked=false;
    $('#quantWithImpact').checked=false;
    $('#quantCostReport').hidden=true;
    $('#quantCostReport div').replaceChildren();
    $('#quantActionReport').hidden=true;
    $('#quantActionReport p').replaceChildren();
    $('#quantActionReport div').replaceChildren();
    pair = false;
    $('#quantHistoryHint').textContent='';
    $('#quantChanges').hidden=true;
    $('#quantChanges div').replaceChildren();
    $('#quantArchive').innerHTML='<option value="">最近任务</option>';
    $('#quantCancel').hidden=true;
    previous = '';
    $('#quantReport').hidden = true;
    $('#quantModelResult').hidden = true;
    $('#quantStress').hidden = true;
    $('#quantStress div').replaceChildren();
    $('#quantImpactNote').hidden = true;
    $('#quantBlocked').textContent = '';
    $('#quantDraftNotice').hidden = true;
    $('#quantReview').hidden = true;
    $('#quantReview').textContent = '';
    $('#quantPreview div').replaceChildren();
    $('#quantEntryCheck div').replaceChildren();
    $('#quantEntryCheck').hidden = true;
    $('#quantBudgetCheck div').replaceChildren();
    $('#quantBudgetCheck').hidden = true;
    $('#quantAttribution').hidden = true;
    $('#quantAttribution div').replaceChildren();
    $('#quantFunnel').replaceChildren();
    $('#quantAttributionNote').replaceChildren();
    $('#quantCursor').removeAttribute('aria-valuetext');
    for (const key of ['Metrics', 'Readout', 'Compare', 'Coverage', 'Windows', 'Tuning', 'Fills', 'Chart', 'ModelSummary', 'ModelScores']) $('#quant' + key).replaceChildren();
    status('');
    buttons(true);
  }
  function draft() {
    const notice = $('#quantDraftNotice');
    if (!report) { notice.hidden = true; return; }
    const inputs = [...fields(), ...(ui.quantAdaptive() ? $('#quantModelInputs').elements : [])];
    const period = intraday() ? 10 : Number($('#quantPeriod').value);
    const mismatch = !!report.interval !== intraday() || (report.coverage?.requested ?? report.days) !== period
      || (report.coverage?.mode || 'current') !== $('#quantMode').value
      || (report.rules.engine || 'rules') !== ui.quantEngine()
      || (report.asOf || '') !== cutoff()
      || !!report.budgetTrials !== tryBudgets()
      || !!report.suspensions !== verifyHalts()
      || !!report.actions !== supplement()
      || !!report.withImpact !== impact()
      || inputs.some(f => f.valueAsNumber !== report.rules[f.name]);
    notice.hidden = !mismatch;
  }
  function buttons(busy) {
    busy = busy || running;
    draft();
    const d = ui.data();
    const historical = $('#quantMode').value === 'history';
    const blocked = busy || !d?.writable || (historical ? !available?.first : !d?.eligible);
    $('#quantMode').disabled = busy;
    $('#quantDateSetting').hidden = !canPin();
    $('#quantAsOf').disabled = busy || !canPin();
    $('#quantLatest').disabled = busy || !cutoff();
    $('#quantActionSetting').hidden = !multi();
    $('#quantTrialSetting').hidden = !canTrial();
    $('#quantTrial').disabled = busy || !canTrial();
    $('#quantSuspensionSetting').hidden = !canPin();
    $('#quantPublicSuspensions').disabled = busy || !canPin();
    $('#quantPublicActions').disabled = $('#quantWithImpact').disabled = busy || !multi();
    $('#quantDailyNote').hidden = intraday();
    $('#quantFiveNote').hidden = !intraday();
    $('#quantHistoryHint').textContent = (historical
      ? '只按此前收盘时已保存的名单回放。首次留档前的日期不参与。'
      : '使用今天的自选回放过去，存在选股偏差。')
      + (available?.first ? ' 首份记录适用于 ' + available.first + ' 起的交易日，共 ' + available.count + ' 个名单版本。'
        : ' 暂无可用的历史名单。');
    $('#quantRun').disabled = blocked;
    $('#quantOptimize').disabled = blocked;
    $('#quantPeriod').disabled = busy;
    $('#quantUse').hidden = busy || ui.quantAdaptive() || !report?.tuning?.accepted || !d || d.enabled || !d.writable || report.changed || report.applied;
  }

  function readPoint() {
    if (!report) return;
    const i = Number($('#quantCursor').value);
    const p = report.curve[i];
    if (!p) return;
    const x = i * 1000 / Math.max(1, report.curve.length - 1);
    $('#quantLine')?.setAttribute('transform', 'translate(' + x + ',0)');
    const labels = [p.day, engineName(report.rules.engine) + ' ' + pct(p.pct),
      p.previous != null && priorName(report) + ' ' + pct(p.previous), p.original != null && '原多周期 ' + pct(p.original), p.control != null && '技术评分 ' + pct(p.control),
      !pair && '等额 ' + pct(p.equal), !pair && p.index != null && '沪深 300 ' + pct(p.index),
      '方案收盘回撤 ' + pct(p.drawdown), p.estimated && '持仓缺价，沿用最近估值',
      p.members != null && '自选 ' + p.members + ' 只'].filter(Boolean);
    $('#quantReadout').innerHTML = labels.map(s => '<span>' + ui.esc(s) + '</span>').join('');
    $('#quantCursor').setAttribute('aria-valuetext', labels.join('，'));
  }

  function chart(curve) {
    const colors = { pct: '#53cdff', equal: '#f5c451', index: '#b8a4ff', control: '#32d7ae', previous:'#ff9990', original:'#f897cd' };
    const keys = Object.keys(colors).filter(k => curve[0][k] != null && !(pair && ['index','equal'].includes(k)));
    $('#quantPair').hidden = !report.control;
    $('#quantPair').setAttribute('aria-pressed', String(pair));
    $('#quantPair').textContent = pair ? '显示全部基准' : report.original ? '只看四种策略' : report.previous ? '只看三种策略' : '只看两种策略';
    $('#quantIndexLegend').hidden = !report.index || pair;
    $('#quantEqualLegend').hidden = pair;
    const values = curve.flatMap(p => keys.map(k => p[k]));
    const scale = Math.max(...values.map(Math.abs));
    const step = scale && scale < 0.1 ? 0.01 : scale && scale < 1 ? 0.1 : 1;
    const bound = v => Number((step * Math.max(1, Math.ceil(v / step))).toFixed(2));
    const top = bound(Math.max(...values, scale * .15));
    const bottom = -bound(Math.max(-Math.min(...values), scale * .15));
    const y = v => 2 + (top - v) * 96 / (top - bottom);
    const grid = [top, 0, bottom].map(v => '<path d="M0 ' + y(v) + 'H1000" stroke="var(--line-strong)"/>').join('');
    const labels = [top, 0, bottom].map(v => '<span style="top:' + y(v) + '%">' + v + '%</span>').join('');
    const paths = keys.map((k, j) => {
      const points = curve.map((p, i) => (i * 1000 / Math.max(1,curve.length - 1)).toFixed(1) + ',' + y(p[k]).toFixed(2)).join(' ');
      return '<polyline fill="none" stroke-width="' + (j ? 1.7 : 2.6) + '" stroke="' + colors[k]
        + '" points="' + points + '"/>';
    }).reverse().join('');
    // 刻度用独立文字，不随折线视口压缩。图线与滑块共用同一水平区间。
    $('#quantChart').innerHTML = '<div class="quant-plot">' + labels
      + '<svg viewBox="0 0 1000 100" preserveAspectRatio="none" role="img" aria-label="按交易日比较累计收益率，拖动下方滑块查看每日数据">'
      + grid + paths + '<path id="quantLine" d="M0 0V100" stroke="currentColor" stroke-dasharray="4 4"/></svg></div>'
      + '<div class="quant-axis"><span>' + ui.esc(curve[0].day) + '</span><span>' + ui.esc(curve.at(-1).day) + '</span></div>';
    $('#quantCursor').max = curve.length - 1;
    if (!pair && $('#quantPair').hidden) $('#quantCursor').value = curve.length - 1;
    readPoint();
  }

  function review(r) {
    const el = $('#quantReview');
    el.textContent = '';
    el.hidden = !r.model;
    if (!r.model) return;
    const s = r.strategy, m = r.model;
    const basis = r.previous ? 'all' : 'passed';
    const sample = r.previous ? '全部' : '通过验证的';
    const pair = m.comparison?.[basis];
    const estimate = m.uncertainty?.[basis];
    const common = m.panel?.commonModel;
    const scenarios = [...(r.stress || []), ...(r.liquidity ? [r.liquidity] : [])];
    const issues = [
      !s.sells ? '没有已平仓交易' : s.pct <= 0 && '本期扣费收益未转正',
      !r.validation?.passed && '三段滚动对比未通过或样本不足',
      (r.gaps || r.omitted.length || r.staleEnd || r.coverage?.missing || s.missingDays || r.control.missingDays || r.previous?.missingDays || r.original?.missingDays
        || r.interval?.marketGaps || r.interval?.available < r.interval?.expected) && '行情、估值或名单有缺口',
      scenarios.some(x => x.strategy.pct <= 0 || !x.strategy.sells) && '增加滑点后有亏损、持平或未平仓的情景',
      r.previous && s.pct <= r.control.pct && '扣费收益未超过技术评分',
      r.previous && s.pct > r.control.pct && scenarios.some(x => x.strategy.pct <= x.control.pct)
        && '增加交易成本后，部分情景不再跑赢技术评分',
      r.previous && s.mdd > r.control.mdd && '最大回撤高于技术评分',
      r.original && s.pct <= r.original.pct && '扣费收益未超过原多周期',
      r.original && s.mdd > r.original.mdd && '最大回撤高于原多周期',
      r.previous && s.mdd > r.previous.mdd && '最大回撤高于' + priorName(r),
      r.previous && s.pct <= r.previous.pct && '扣费收益未超过' + priorName(r),
      m.panel && !m.panel.commonModel.n && '三方共同样本不足',
      common?.n && common.hitUp + common.hitOther <= Math.max(common.up,common.n-common.up)
        && '方向命中率未超过始终猜占比更高的方向',
      m.panel?.commonModel.n && m.panel.commonModel.accuracy <= m.panel.commonPrevious.accuracy && '三方共同样本中，方向命中率未超过' + priorName(r),
      m.panelIntervals?.previous.delta > 0 && Number.isFinite(m.panelIntervals.previous.low)
        && m.panelIntervals.previous.low <= 0 && '相比' + priorName(r) + '，命中率改善尚不确定',
      pair?.n && pair.modelHits <= pair.ruleHits && sample + '共同样本中，模型方向命中率未超过技术评分',
      estimate && (!Number.isFinite(estimate.low) ? '共同判断的日期不足，无法估计命中率差的区间'
        : estimate.delta > 0 && estimate.low <= 0 && sample + '共同样本命中率差区间包含零'),
      m.passed.n && m.passed.brier >= m.passed.baseBrier && '通过验证的预测仍未降低概率误差',
    ].filter(Boolean);
    el.classList.toggle('caution', !!issues.length);
    el.textContent = issues.length ? '建议继续观察。' + issues.join('。') + '。'
      : '回测只反映该区间，仍需用盘中留存的预测继续核对。';
  }

  function renderModel(r) {
    review(r);
    const m = r.model;
    const stress = $('#quantStress');
    stress.hidden = !r.stress?.length;
    stress.open = false;
    $('#quantImpactNote').hidden = !r.liquidity;
    $('#quantStress div').replaceChildren();
    const reasons = r.strategy.blockedBy || [];
    $('#quantBlocked').textContent = reasons.length ? '原滑点下未成交的信号按原因统计，'
      + reasons.map(b => b.reason + ' ' + b.count + ' 次').join('，') + '。' : '原滑点下未出现被拦截的交易意向。';
    if (!stress.hidden) {
      const rows = [{ extra: 0, strategy: r.strategy, control: r.control, previous:r.previous, original:r.original }, ...r.stress];
      if (r.liquidity) rows.push(r.liquidity);
      const plan = trend(r) ? '趋势版' : enhanced(r) ? '增强版' : r.previous ? '多周期' : '自适应';
      const prior = trend(r) ? '增强版' : enhanced(r) ? '原多周期' : '自适应';
      $('#quantStress div').innerHTML = ui.quantTable(
        ['单边基础滑点', plan + '收益', plan + '回撤', '买 / 卖', ...(r.previous ? [prior+'收益',prior+'回撤'] : []),
          ...(r.original ? ['原多周期收益','原多周期回撤'] : []), '技术评分收益', '技术评分回撤'],
        rows.map(x => [(Number(r.fees.slippageBps || 0) + x.extra) + ' 基点' + (x === r.liquidity ? ' · 含冲击及限量' : ''), pct(x.strategy.pct),
          pct(x.strategy.mdd), nPair(x.strategy.buys, x.strategy.sells),
          ...(r.previous ? [pct(x.previous?.pct),pct(x.previous?.mdd)] : []),
          ...(r.original ? [pct(x.original?.pct),pct(x.original?.mdd)] : []), pct(x.control.pct), pct(x.control.mdd)]));
    }
    const check = $('#quantEntryCheck');
    check.hidden = !r.entries;
    check.open = false;
    $('#quantEntryCheck div').innerHTML = !r.entries ? '' : ui.quantTable(
      ['决策方式','买入后','可核对','上涨比例','平均涨跌','未到期','缺价或除权'],
      models(r).flatMap(([name,k]) =>
        r.entries[k].map(v => [engineName(name), Number(v.horizon) + ' 日', Number(v.n), pct(100 * v.up / v.n),
          pct(v.avgPct), Number(v.pending), Number(v.missing)])));
    $('#quantModelResult').hidden = !m;
    $('#quantModelScores').replaceChildren();
    $('#quantPreview div').replaceChildren();
    $('#quantPreview').open = false;
    $('#quantModelSummary').textContent = '';
    if (!m) return;
    const preview = m.preview || [];
    $('#quantPreview').hidden = !preview.length;
    $('#quantModelSummary').textContent = [
      trend(r) ? '区分上升期与其他行情，四种策略使用相同成本、名单和回放区间'
        : enhanced(r) ? '谨慎档过滤短期上涨概率低于 47.5% 的信号，通过检验后才微调排序'
        : r.previous && '短期预测仅在验证通过后微调排序，买卖主要依据中期信号和账户风控',
      (r.interval ? '每股每天只核对第一条有效预测。' : '') + '预测' + m.target + '的方向与涨跌幅',
      '已预测 ' + m.ready + ' 股日，事前验证通过 ' + m.qualified + ' 股日',
      '未就绪 ' + m.unavailable + ' 股日，待核对 ' + m.pending + ' 股日，无法核对 ' + m.excluded + ' 股日',
      !m.all.n && '未取得可核对结果，请检查样本、指数覆盖与历史长度',
      m.all.n && m.all.brier >= m.all.baseBrier && '全样本概率误差未优于频率基准',
      m.all.n && m.all.accuracy <= m.all.baseline && '方向命中率未超过频率基准',
      m.qualified && !m.passed.n && '通过验证的预测尚无可核对结果',
    ].filter(Boolean).join('。');
    $('#quantModelScores').innerHTML = ui.quantAccuracyTable(m);
    $('#quantPreview div').innerHTML = ui.quantTable(['信号日', '股票', '模型结果与依据'], preview.map(row => [
      ui.esc(row.day), ui.esc(row.name || row.secid) + '<small>' + ui.esc(row.secid) + '</small>',
      ui.quantPrediction(row.prediction),
    ]));
  }

  function diagnostics(r) {
    const actions = r.actions;
    $('#quantActionReport').hidden = !actions;
    $('#quantActionReport').open = false;
    $('#quantActionReport p').textContent = !actions ? '' : '东方财富 · ' + actions.from + ' 至 ' + actions.to
      + '（含预热期）。已有登记 ' + actions.registered + ' 笔，匹配去重 ' + actions.overlap + ' 笔，补充 ' + actions.added.length
      + ' 笔。分红取税前金额，送转按每 10 股计算。仅用于这次回放，数据源可能遗漏或修订。';
    $('#quantActionReport div').innerHTML = !actions ? '' : ui.quantTable(['代码','登记日','除权日','每股现金（元）','每 10 股送转'],
      actions.added.map(x => [ui.esc(x.secid),ui.esc(x.recordDate),ui.esc(x.exDate),
        Number(x.cashPerShare).toFixed(4),Number(x.shareRatio)]),'本次未补充额外分派');
    const box = $('#quantAttribution');
    box.open = false;
    const f = r.priorFunnel, a = r.attribution;
    box.hidden = !f;
    $('#quantFunnel').textContent = !f ? '' : '自适应量化共给出 ' + f.ready + ' 次日线预测。通过短期验证 ' + f.validated
      + ' 次，排除指数急跌后 ' + f.calm + ' 次，其中看涨 ' + f.up + ' 次。预期涨幅超过缓冲的有 ' + f.edge + ' 次，分布在 '
      + f.days + ' 个信号日。再考虑持仓、成本和交易限制后，实际买入 ' + r.previous.buys + ' 笔。';
    $('#quantAttribution div').innerHTML = !a ? '' : ui.quantTable(
      ['决策方式','平均仓位贡献','仓位时机','个股与执行','扣除费税','合计收益率'],
      models(r).map(([name,k]) => {
        const x = a[k];
        return [engineName(name),...['exposure','timing','stockAndExecution','fees'].map(field =>
          (x[field] > 0 ? '+' : '') + Number(x[field]).toFixed(2)),pct(x.net)];
      }));
    $('#quantAttributionNote').textContent = !f ? '' : !a ? '区间涉及登记的公司行动，省略收益拆分。'
      : '前四项以初始本金的百分点表示。按沪深 300 隔夜和日内涨跌估算平均持仓贡献，实际仓位随时间变化的影响列为仓位时机。个股与执行是剩余项，包含滑点、个股相对指数的涨跌及估值差异。拆分仅作解释，不能据此确定因果。'
        + ([r.strategy,r.previous,r.control].some(v => v.missingDays) ? '持仓缺价的日期使用最近估值，拆分可能偏差。' : '');
  }

  function suspensionReview(box,r) {
    const check=r.validation, summary=check.review;
    if (!r.suspensions || !summary) return;
    const label=(name,v)=>name+' '+v.wins+'/3 段胜出，整组'+(v.passed?'通过':'未通过')+(v.all?'，三段全胜':'');
    const info=document.createElement('p');
    info.className='quant-scope';
    info.textContent='停牌复核 · '+[label('本方案',summary),
      check.previous?.review && label(priorName(r),check.previous.review),
      check.original?.review && label('原多周期',check.original.review)].filter(Boolean).join('。')+'。';
    const note=document.createElement('p');
    note.className='admin-note';
    const {exchange,calendar}=r.suspensions;
    note.textContent='公开停复牌记录 '+r.suspensions.from+' 至 '+r.suspensions.to+'，共 '+r.suspensions.records.length
      +' 段全天停牌。东方财富汇总可能漏掉同一证券较早的记录。'
      +(calendar?'深市个股日历复核 '+calendar.checked+'/'+calendar.gaps+' 段，补证 '+calendar.added+' 段。':'')
      +(calendar?.unavailable?'深市日历未能完整读取，其余缺口保留未核实状态。':'')
      +(exchange?'上交所复核 '+exchange.checked+'/'+exchange.gaps+' 段，补证 '+exchange.added+' 段。':'')
      +(exchange?.unavailable?'上交所数据未能完整读取，其余缺口保留未核实状态。':'')
      +'只在窗内核对停牌起止、复牌成交和持仓连续性。按最近价估值，另将同时停牌仓位在收盘时折价 '
      +summary.haircut+'% 测算压力回撤。候选压力回撤须低于停买线，且不高于技术评分原回撤才计胜。复牌跳空计入实际回放，复核不重做交易。';
    box.append(info,note);
    const details=document.createElement('details');
    details.className='quant-notes';
    const caption=document.createElement('summary');
    caption.textContent='逐窗口核对持仓缺价、复牌跳空和压力回撤';
    const table=document.createElement('div');
    table.className='admin-table-wrap';
    const lines=[];
    const add=(title,view)=>{
      for (const [name,k] of models(r)) {
        const data=view[k==='strategy' && view.candidate ? 'candidate':k==='control' && view.baseline ? 'baseline':k];
        const v=data?.review;
        if (!v) continue;
        const events=v.details.map(e=>{
          const record=r.suspensions.records.find(x=>x.secid===e.secid&&x.start===e.first&&x.last===e.last&&x.resume===e.resume);
          const origin=record?.source==='sse'?'上交所':record?.source==='eastmoney-calendar'?'东方财富个股日历':'东方财富停复牌表';
          return ui.esc(e.secid.slice(2)+' · '+e.first+' 至 '+e.last+'，'+Number(e.days)+' 日，'
            +(e.verified?'复牌 '+e.resume+'，开盘跳空 '+pct(e.jump)+'（'+origin+'）':e.reason));
        });
        if (v.conflicts.length) events.push(ui.esc('冲突代码 '+v.conflicts.join('、')));
        lines.push([title,engineName(name),Number(data.missingDays)+' 日',v.complete ? '完整' : '未核实',
          pct(v.maxWeight),pct(data.mdd),pct(v.stressMdd),events.join('<br>')||'—']);
      }
    };
    add('全区间',r);
    check.windows.forEach((w,i)=>add('窗口 '+(i+1),w));
    table.innerHTML=ui.quantTable(['区间','方案','缺价','资料','停牌最高权重','原回撤','压力回撤','事件或原因'],lines);
    details.append(caption,table);
    box.append(details);
  }

  function renderTrials(r) {
    const panel=$('#quantTrialReport'), table=$('#quantTrialReport div');
    panel.hidden=!r.budgetTrials;
    panel.open=false;
    table.replaceChildren();
    if(!r.budgetTrials)return;
    const stats=v=>pct(v.pct)+'<small>回撤 '+pct(v.mdd)+(v.haltedAt?' · 回撤停买':'')
      +(v.missingDays?' · 缺价 '+Number(v.missingDays)+' 日':'')+'</small>';
    const label=v=>Number(v.wins)+'/3 胜，'+(v.passed?'通过':'未通过')
      +(v.completed<3?'（'+Number(v.completed)+'/3 资料充分）':'');
    const checks=v=>!v?'不足三窗':'严格 '+label(v)+(v.review?'<small>复核 '+label(v.review)+'</small>':'')
      +'<small>三窗平均超额 '+difference(v.meanExcess)+'</small>';
    const rows=[{settings:r.rules,results:{trend:r.strategy,breadth:r.previous,multi:r.original,control:r.control},
      fixed:r.validation.windows.length===3?r.validation:null},...Object.values(r.budgetTrials)];
    table.innerHTML=ui.quantTable(['每日笔数 / 单股预算','波动预算 / 组合上限','趋势版','增强版','原多周期','技术评分','固定对照','同档对照'],
      rows.map(({settings:s,results:x,fixed,matched},i)=>[
        (i?'':'表单 · ')+Number(s.maxBuys)+' 笔 / '+Number(s.budgetPct)+'%',
        Number(s.riskBps)+' 基点 / '+Number(s.exposurePct)+'%',
        stats(x.trend),stats(x.breadth),stats(x.multi),stats(x.control),checks(fixed),i?checks(matched):'同固定对照'
      ]));
  }

  function render(result) {
    const r = result.report;
    const s = r.strategy;
    const key = [ui.data().username, result.runId, result.at, result.changed, result.applied].join('/');
    $('#quantReport').hidden = false;
    if (previous === key) return;
    previous = key;
    report = { ...r, changed: result.changed, applied: result.applied };
    pair = false;
    $('#quantCursor').max = r.curve.length - 1;
    $('#quantCursor').value = r.curve.length - 1;
    $('#quantControlLegend').hidden = !r.control;
    $('#quantPreviousLegend').hidden = !r.previous;
    $('#quantPreviousLegend').textContent = priorName(r);
    $('#quantOriginalLegend').hidden = !r.original;
    $('#quantPlanLegend').textContent = engineName(r.rules.engine);
    renderModel(r);
    const metrics = [
      ['扣费收益率', pct(s.pct)], ['最大回撤', pct(s.mdd)],
      r.control ? ['收益差 · 对技术评分', difference(r.excessControl)] : ['收益差 · 对沪深 300', difference(r.excessIndex)],
      r.previous ? [trend(r) ? '收益差 · 对增强版' : enhanced(r) ? '收益差 · 对原多周期' : '收益差 · 对自适应', difference(r.excessPrevious)] : ['收益差 · 对等额持有', difference(r.excess)],
    ];
    $('#quantMetrics').innerHTML = metrics.map(([name, value]) => '<div class="admin-stat"><span>' + name + '</span><b>' + value + '</b></div>').join('');
    chart(r.curve);
    $('#quantCompare').innerHTML = ui.quantTable(['比较对象', '收益率', '最大回撤', '日均仓位', '买 / 卖', '费用（元）', '卖出胜率'], [
      ...[[s, engineName(r.rules.engine)], ...(r.previous ? [[r.previous, priorName(r)]] : []),
        ...(r.original ? [[r.original,'原多周期']] : []), ...(r.control ? [[r.control, '技术评分']] : []), [r.equal, '自选等额持有']].map(([v, name]) =>
        [name, pct(v.pct), pct(v.mdd), pct(v.averageExposurePct)
          + (v.investedDays != null ? '<small>持仓 ' + Number(v.investedDays) + ' 日</small>' : ''),
          nPair(v.buys, v.sells), ui.quantMoney(v.fees), pct(v.winPct)]),
      ['沪深 300 价格指数', pct(r.index?.pct), pct(r.index?.mdd), '—', '—', '—', '—'],
      ['现金', '0.00%', '0.00%', '0.00%', '—', '—', '—'],
    ]);
    const costs = $('#quantCostReport');
    costs.hidden = !s.costs;
    costs.open = false;
    const accounts = [[s,engineName(r.rules.engine)],[r.previous,priorName(r)],[r.original,'原多周期'],[r.control,'技术评分'],[r.equal,'自选等额持有']];
    $('#quantCostReport div').innerHTML = !s.costs ? '' : ui.quantTable(
      ['策略','到账现金（元）','送转股数','费税（元）','基础滑点（元）','成交冲击（元）','持仓缺价日'],
      accounts.filter(([v])=>v?.costs).map(([v,name])=>[name,ui.quantMoney(v.costs.cashDividend),
        Number(v.costs.bonusShares),ui.quantMoney(v.fees),ui.quantMoney(v.costs.slippage),ui.quantMoney(v.costs.impact),
        Number(v.missingDays) + (v.missingQuotes?.length ? '<small>'+v.missingQuotes.map(g=>
          ui.esc(g.secid.slice(2)+' · '+g.first+' 起 '+g.days+' 天')).join('<br>')+'</small>' : '')]));
    diagnostics(r);
    renderTrials(r);
    const budget = $('#quantBudgetCheck');
    budget.hidden = !r.reduced;
    budget.open = false;
    $('#quantBudgetCheck div').innerHTML = !r.reduced ? '' : ui.quantTable(
      [engineName(r.rules.engine),'单股波动预算','总仓位上限','日均仓位','扣费收益率','最大回撤','买 / 卖','估值缺价'],
      [['报告参数', r.rules, s],['降低预算', r.reduced, r.reduced]].map(([name, rules, v]) =>
        [name, Number(rules.riskBps) + ' 基点', pct(rules.exposurePct), pct(v.averageExposurePct), pct(v.pct), pct(v.mdd),
          nPair(v.buys, v.sells), Number(v.missingDays) + ' 日']));
    $('#quantCoverage').textContent = [
      r.asOf && '固定截止交易日 ' + r.asOf,
      r.previous && (r.actions ? '含公开分红送转 ' + r.actions.added.length + ' 笔补充记录，按税前金额估算'
        : '只计已登记分红送转，未自动补充公开记录'),
      r.coverage?.mode === 'history' ? '历史自选覆盖 '+r.coverage.covered+'/'+r.coverage.requested+' 日，缺少早期快照 '+r.coverage.missing+' 日，空名单 '+r.coverage.emptyDays+' 日' : '固定使用当前自选，可能有选股偏差',
      r.interval && '每 5 分钟计算一次，下一根 5 分钟线收盘成交。可用信号时点 ' + r.interval.available + '/' + r.interval.expected
        + '，指数缺失 ' + r.interval.marketGaps + ' 个时点，未用日线补盘中缺口',
      r.model && '模型 ' + r.model.version + '，净收益缓冲 ' + r.rules.edgeBps + ' 基点，单股波动预算 ' + r.rules.riskBps + ' 基点',
      r.execution && (r.execution.slippageScale ? '按委托金额计入成交冲击' : '未加规模冲击')
        + (r.execution.volumeCap ? '，单笔上限按已知成交额的 '+Number(r.execution.volumeCapPct)+'% 折算' : '，未按成交额限量'),
      r.control && s.averageExposurePct != null && '日均仓位按每天收盘持仓市值占总资产的比例计算，含空仓日。低仓位也会降低组合波动',
      (r.model ? '技术评分对照 ' : '报告参数 ') + label(r.rules) + '，止损 ' + r.rules.stopLoss + '%，预算 ' + r.rules.budgetPct + '%，每日 ' + r.rules.maxBuys + ' 笔，日亏 / 回撤 ' + r.rules.lossPct + '% / ' + r.rules.drawdownPct + '%',
      '总仓位上限 '+(r.rules.exposurePct??100)+'%，单行业上限 '+(r.rules.industryPct??100)+'%',
      trend(r) && (r.rules.minExposurePct > 0
        ? '最低仓位 '+r.rules.minExposurePct+'%，主动补仓 '+(r.fills||[]).filter(f=>f.topUp).length+' 笔，含弱市补仓'
        : r.rules.minExposurePct===0 ? '最低仓位已关闭' : '历史报告未设置最低仓位'),
      '本金 ' + ui.quantMoney(r.principal) + ' 元，盈亏 ' + ui.quantMoney(s.profit) + ' 元，双边成交额 / 本金 ' + pct(s.turnoverPct),
      r.fees && '佣金万分之 ' + Number((r.fees.rate * 10000).toFixed(3)) + '，最低 ' + ui.quantMoney(r.fees.min)
        + ' 元，卖出税率 ' + pct(r.fees.taxRate * 100) + '，过户费率 ' + pct((r.fees.transferRate || 0) * 100)
        + '，单边基础滑点 ' + Number(r.fees.slippageBps || 0) + ' 基点',
      '样本 ' + r.included + '/' + r.universe + '，缺数 ' + r.gaps + ' 股日，未成交信号 ' + s.blocked + ' 次',
      s.haltedAt && '回撤停买 ' + ui.fmtDateTime(s.haltedAt),
      !r.index && '指数缺报，使用样本交易日并集，指数对比留空',
      r.staleEnd && '最新完整交易日缺失，结束日已提前',
      (s.missingDays || r.equal?.missingDays || r.previous?.missingDays || r.original?.missingDays || r.control?.missingDays)
        ? '持仓缺价，沿用最近可得估值。方案 '+(s.missingDays||0)+' 天，等额基准 '+(r.equal?.missingDays||0)+' 天'
          + (r.previous ? '，'+priorName(r)+' '+(r.previous.missingDays||0)+' 天' : '')
          + (r.original ? '，原多周期 '+(r.original.missingDays||0)+' 天' : '')
          + (r.control ? '，技术评分 '+(r.control.missingDays||0)+' 天' : '') : '',
      result.changed && '自选、本金、交易规则或最新交易日已改变，请重新回测',
      ...r.omitted.map(i => (i.name || i.secid) + ' ' + i.reason),
    ].filter(Boolean).join('。');
    $('#quantFills').innerHTML = ui.quantTable(['信号日', '成交日', '股票', '方向', '数量', '价格', '费用', '实现盈亏', '依据'], [...r.fills].reverse().map(t => [
      ui.esc(t.signalDay + (t.signalTime ? ' ' + t.signalTime : '')), ui.esc(t.day + (t.fillTime ? ' ' + t.fillTime : '')),
      ui.esc(t.name) + '<small>' + ui.esc(t.secid.slice(2)) + '</small>', t.side === 'buy' ? '买入' : '卖出', Number(t.shares), ui.quantMoney(t.price),
      ui.quantMoney(t.fee), ui.quantPnl(t.realized), ui.esc(t.reason)
        + (t.prediction ? ui.quantPrediction(t.prediction, t) : ' · ' + Number(t.score) + ' 分'),
    ]), '该区间没有模拟成交');
    const changes = r.coverage?.changes || [];
    $('#quantChanges').hidden = !changes.length;
    $('#quantChanges div').innerHTML = changes.length ? ui.quantTable(['信号日','首个成交日','来源快照','只数','纳入','移出'],changes.map(c=>[
      ui.esc(c.signal),ui.esc(c.day),ui.esc(ui.fmtDateTime(c.savedAt)),Number(c.count),ui.esc(c.added.join('、') || '—'),ui.esc(c.removed.join('、') || '—')
    ])) : '';
    const check = r.validation;
    const windowBox = $('#quantWindows');
    windowBox.replaceChildren();
    if (check) {
      const info = document.createElement('p');
      info.className='quant-scope';
      const against = check.adaptive ? '技术评分' : check.search ? '原参数' : '期初等额持有';
      const earlier = (name,v) => v ? name+' '+v.wins+'/3 段达标，整组'+(v.passed?'通过':'未通过')
        +'，平均超额 '+difference(v.meanExcess)+'。'+(v.issues?.length?v.issues.join('，')+'。':'') : '';
      info.textContent = !check.windows.length ? check.reason : (check.review?'严格滚动验证 · ':'滚动验证 · ')+check.wins+'/'+check.windows.length+' 段达标，相对'+against
        +'平均超额 '+difference(check.meanExcess)+'。'
        +(check.search && check.support != null ? '同一候选胜出 '+check.support+' 段。' : '')
        +(check.passed ? '整组通过。' : '整组未通过。')
        +(check.adaptive ? (check.wins===3 ? '三段全胜。' : '未达到三段全胜。') : '')
        +(check.issues?.length ? check.issues.join('，')+'。' : check.reason || '')
        +earlier(trend(r)?'增强版':'原多周期',check.previous)
        +earlier('原多周期',check.original);
      windowBox.append(info);
      if (check.windows.length) {
        const table=document.createElement('div');
        table.className='admin-table-wrap';
        if (check.adaptive) {
          const note = document.createElement('p');
          note.className='admin-note';
          note.textContent='各窗口独立空仓起步。三段均需至少 10 日、双方卖出至少 2 笔且持仓估值完整。收益超过技术评分且最大回撤不高于对照才算胜出。至少胜出两段、平均超额为正且策略全程未触发回撤停买才通过。';
          windowBox.append(note);
        }
        const reason = issues => issues?.length ? '<small class="quant-roll-reason">'+ui.esc(issues.join('，'))+'</small>' : '';
        const prior = !!check.previous;
        const metric = side => pct(side.pct)+'<small>回撤 '+pct(side.mdd)+' · 卖出 '+Number(side.sells)+'</small>';
        table.innerHTML=ui.quantTable(['检验区间',check.search?'训练截至 / 候选参数':'回放参数',check.search?'候选':'方案',
          ...(prior?[trend(r)?'增强版':'原多周期']:[]),...(check.original?['原多周期']:[]),against,'沪深 300','超额',
          check.review?'严格结果与原因':'结果与原因',...(check.review?['停牌复核']:[])],
          check.windows.map(w=>[ui.esc(w.from+' 至 '+w.to),
            check.adaptive ? '逐日更新' : (check.search?ui.esc(w.trainTo)+'<br>':'')+ui.esc(label(w.selected)),metric(w.candidate),
            ...(prior?[metric(w.previous)+'<small>'+(w.previousPassed?'达标':'未达标')+'</small>'+reason(w.previousIssues)]:[]),
            ...(check.original?[metric(w.original)+'<small>'+(w.originalPassed?'达标':'未达标')+'</small>'+reason(w.originalIssues)]:[]),
            metric(check.search || check.adaptive ? w.baseline : w.hold),pct(w.index),difference(w.excess),
            (!w.adequate?'样本或估值不足':w.passed?'达标':'未达标')+reason(w.issues),
            ...(check.review?[(w.review.passed?'达标':'未达标')+reason(w.review.issues)
              +(w.previousReview?'<small>'+(trend(r)?'增强版':'原多周期')+(w.previousReview.passed?'达标':'未达标')+'</small>':'')
              +(w.originalReview?'<small>原多周期'+(w.originalReview.passed?'达标':'未达标')+'</small>':'')]:[])]));
        windowBox.append(table);
        suspensionReview(windowBox,r);
      }
    }
    const opt = r.tuning;
    const panel = $('#quantTuning');
    panel.replaceChildren();
    if (opt && !opt.train) panel.textContent = '未选参。'+opt.reasons.join('。');
    if (opt?.train) {
      const summary = document.createElement('p');
      summary.className = 'quant-scope';
      summary.textContent = '搜索 ' + opt.grid + ' 组，按训练期收益率减最大回撤排序。候选 ' + label(opt.selected);
      const table = document.createElement('div');
      table.className = 'admin-table-wrap';
      table.innerHTML = ui.quantTable(['阶段', '交易区间', '收益率', '最大回撤', '卖出笔数'],
        [['原参数 · 训练', opt.train], ['候选 · 训练', opt.best], ['原参数 · 验证', opt.validation], ['候选 · 验证', opt.tested]]
          .map(([title, v]) => [title, ui.esc(v.from + ' 至 ' + v.to), pct(v.pct), pct(v.mdd), Number(v.sells)]));
      const note = document.createElement('p');
      note.className = 'quant-scope';
      note.textContent = result.applied ? '已由每周任务应用。' : result.changed ? '报告已过期，请重新回测。' : !opt.accepted ? '保留原参数。' + opt.reasons.join('。')
        : '候选通过验证，尚未应用。请暂停后填入表单并核对，再启动模拟交易。';
      panel.append(summary, table, note);
    }
  }
  function nPair(a, b) { return Number(a) + ' / ' + Number(b); }

  async function load(body) {
    if (!ui.active() || !ui.data() || pending) return;
    const generation = ++seq;
    clearTimeout(timer);
    pending = true;
    buttons(true);
    try {
      const archive=$('#quantArchive');
      if (body) archive.value='';
      const selected=archive.value;
      const res = body ? await ui.apiPost(url, body) : await ui.api(url+(selected?'?run='+encodeURIComponent(selected):''));
      if (seq !== generation || !ui.active()) return;
      available = res.available || available;
      running = ['queued', 'loading', 'computing'].includes(res.phase);
      $('#quantCancel').hidden = !['queued','loading'].includes(res.phase) || !!res.cancelled;
      archive.disabled=false;
      if (running) {
        archive.disabled=true;
        $('#quantReport').hidden = true;
        status(res.loadingSuspensions ? '核对公开停复牌…' : res.loadingActions ? '核对公开分红送转…' : res.phase === 'loading' ? (res.intraday ? '加载日线和 5 分钟线 ' : '加载日线 ') + res.done + '/' + res.total
          : res.phase === 'queued' ? '任务已排队' : '正在计算收益、回撤与对照结果…');
        timer = setTimeout(() => load(), 1800);
        return;
      }
      if (res.phase === 'done' || res.history?.length) {
        archive.innerHTML='<option value="">最近任务</option>'+(res.history || []).map(h=>
          '<option value="'+ui.esc(h.id)+'">'+ui.esc(ui.fmtDateTime(h.at)+' · '+engineName(h.engine)+' · '+(h.mode==='history'?'历史':'当前')
            +' · '+h.days+' 日'+(h.intraday?'分时':'')+(h.publicActions?' · 补充分红':'')+(h.withImpact?' · 含冲击':'')+(h.publicSuspensions?' · 复核停牌':'')+(h.budgetTrials?' · 预算试算':'')+' · '+pct(h.pct))+'</option>').join('');
        if (selected) archive.value=selected;
      }
      if (res.phase === 'done') {
        render(res);
        status((selected ? '归档报告' : res.scheduled ? '每周优化' : '最近回测') + ' · ' + engineName(res.report.rules.engine)
          + ' · ' + res.report.strategy.from + ' 至 ' + res.report.strategy.to
          + ' · ' + res.report.days + ' 个交易日' + (res.report.interval ? ' · 5 分钟回放' : ' · 日线')
          + (res.report.budgetTrials ? ' · 含预算试算' : '')
          + (res.report.suspensions ? ' · 含停复牌复核' : '')
          + (res.report.actions ? ' · 补充公开分派 ' + res.report.actions.added.length + ' 笔' : '')
          + ' · 生成于 ' + ui.fmtDateTime(res.at));
      } else {
        previous=''; report=null; $('#quantReport').hidden=true;
        if (!res.history?.length) archive.innerHTML='<option value="">最近任务</option>';
        status(res.error || '选择周期后运行，结果仅保存到本管理员账号。');
      }
      buttons(false);
    } catch (err) {
      if (seq === generation) {
        running = false;
        $('#quantArchive').disabled = false;
        $('#quantReport').hidden = true;
        status('无法获取回测结果。' + err.message);
        buttons(false);
      }
    } finally { if (seq === generation) pending = false; }
  }

  function submit(optimize) {
    const current = ui.quantReadRules();
    if (!current || (optimize && ui.quantAdaptive())) return;
    if (current.buyScore <= current.sellScore) return status('卖出分数必须低于买入分数。');
    const mode = $('#quantMode').value;
    const period = intraday() ? { days: 10, interval: '5m' } : { days: Number($('#quantPeriod').value) };
    if (canPin() && !$('#quantAsOf').reportValidity()) return;
    load({ rules: current, ...period, optimize, ...(mode === 'history' ? { mode } : {}), ...(cutoff() ? { asOf:cutoff() } : {}),
      ...(tryBudgets() ? {budgetTrials:true} : {}), ...(verifyHalts() ? {publicSuspensions:true} : {}),
      ...(supplement() ? { publicActions:true } : {}), ...(impact() ? { withImpact:true } : {}) });
  }
  $('#quantPeriod').onchange = $('#quantMode').onchange = () => buttons(pending);
  $('#quantAsOf').oninput = $('#quantAsOf').onchange = () => buttons(pending);
  $('#quantTrial').onchange = $('#quantPublicSuspensions').onchange = $('#quantPublicActions').onchange = $('#quantWithImpact').onchange = draft;
  $('#quantLatest').onclick = () => { $('#quantAsOf').value = ''; buttons(pending); };
  $('#quantRules').addEventListener('input', draft);
  $('#quantModelInputs').addEventListener('input', draft);
  $('#quantPair').onclick = () => {
    if (!report?.control) return;
    pair = !pair;
    chart(report.curve);
  };
  $('#quantArchive').onchange = () => { stop(); load(); };
  $('#quantCancel').onclick = async () => {
    $('#quantCancel').hidden=true;
    try { await ui.apiPost('/api/admin/paper/quant/cancel',{}); status('已请求取消，等待已发出的取数结束。'); }
    catch (err) { status(err.message); }
  };
  $('#quantRun').addEventListener('click', () => submit(false));
  $('#quantOptimize').addEventListener('click', () => submit(true));
  $('#quantCursor').addEventListener('input', readPoint);
  $('#quantUse').addEventListener('click', () => {
    if (ui.quantAdaptive() || ui.data()?.enabled || !report?.tuning?.accepted || report.changed || report.applied) return;
    if (fields().some(f => f.valueAsNumber !== report.rules[f.name])) {
      return status('当前表单参数与回测所用参数不同，请先重新回测并优化。');
    }
    for (const field of fields()) {
      if (['buyScore', 'sellScore', 'takeProfit'].includes(field.name)) field.value = report.tuning.selected[field.name];
    }
    ui.quantBudget();
    draft();
    fields()[0].focus();
    ui.toast('已填入买卖分数和止盈幅度，尚未启动。');
  });
  return { clear, load, stop, refreshButtons: () => buttons(pending) };
};
