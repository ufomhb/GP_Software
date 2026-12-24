'use strict';

// 只读监控。行情、信号、拟操作、成交和估值来自同一轮服务端决策。
window.mountQuantLive = function (ui) {
  const $ = ui.$;
  const esc = ui.esc;
  const panel = $('#sec-quantLive');
  const chart = $('#qlChart');
  const search = $('#qlSearch'), filter = $('#qlFilter');
  const finite = Number.isFinite;
  const digits = (v, places = 2) => finite(v) ? v.toLocaleString('zh-CN',
    { minimumFractionDigits: places, maximumFractionDigits: places }) : '—';
  const signed = (v, places) => (v > 0 ? '+' : '') + digits(v, places);
  const pct = v => finite(v) ? signed(v, v && Math.abs(v) < .005 ? 4 : 2) + '%' : '—';
  const probability = v => finite(v) ? digits(100 * v, 1) + '%' : '—';
  const tone = v => v > 0 ? 'ql-up' : v < 0 ? 'ql-down' : '';
  const code = row => String(row.secid || '').split('.').at(-1);
  const action = row => row.planned || (['buy', 'sell'].includes(row.action) ? row.action : '');
  const stamp = at => finite(at) && at > 0 ? new Date(at + 28800000).toISOString().slice(0, 19).replace('T', ' ') : '';
  const time = at => stamp(at).slice(11) || '—';
  const empty = text => `<div class="ql-empty">${esc(text)}</div>`;
  const setMessage = (selector, text) => {
    const el = $(selector);
    el.hidden = !text;
    el.textContent = text || '';
  };
  let current, series, feed, refresh, countdown, request, nextAt, snapshotKey;
  const expanded = new Set();
  const evidence = new Set();

  function focusView(enabled) {
    $('#adminApp').classList.toggle('ql-focused', enabled);
    $('#qlFocus').textContent = enabled ? '退出专注' : '专注盯盘';
    $('#qlFocus').setAttribute('aria-pressed', enabled);
  }
  $('#qlFocus').addEventListener('click', () => {
    focusView(!$('#adminApp').classList.contains('ql-focused'));
    document.documentElement.scrollTop = 0;
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && $('#adminApp').classList.contains('ql-focused') && inspected == null) {
      focusView(false);
      $('#qlFocus').focus({ preventScroll: true });
    }
  });

  function header(d) {
    const stale = d.enabled && d.writable && d.session.open && d.now - (d.lastAt || d.changedAt) > 120000;
    const trading = d.enabled && d.writable && d.session.open;
    const halted = d.today.halted || d.risk?.haltedAt || d.incomplete;
    const noPrices = d.lastAt && d.eligible && !d.items.some(r => r.price > 0);
    const session = !d.enabled ? (d.version ? '已暂停' : '未启动') : !d.writable ? '本机不执行'
      : !d.session.open ? '休市待机' : d.error ? '扫描有异常' : stale ? '扫描延迟' : !d.lastAt ? '等待扫描'
      : noPrices ? '等待有效报价' : d.observeOnly ? '只观察' : halted ? '已停买' : '模拟运行中';
    panel.dataset.live = trading && !!d.lastAt && !stale && !d.error && !noPrices ? 'on' : 'off';
    $('#qlStatus').textContent = session;
    $('#qlMode').textContent = d.version ? ui.quantEngineName(d.rules.engine) : '量化盯盘';
    const last = d.lastAt ? stamp(d.lastAt) : '';
    const old = last && last.slice(0, 10) !== d.today.day;
    const missingCarry = d.items.filter(r=>r.origin==='carry'&&!(r.price>0));
    const outside = d.pool?.valuationOnly || [];
    $('#qlSession').textContent = [
      d.username + ' 的模拟盘', d.session.label, d.enabled && '盘中每分钟扫描',
      last && (old || !trading ? '上次扫描 ' : '最近扫描 ') + (old ? last : time(d.lastAt)),
      !d.session.open && d.session.next && '下次开盘 ' + d.session.next,
    ].filter(Boolean).join('  ·  ');
    const notes = [
      !d.enabled && (d.version ? '策略已暂停，保留最近一次运行记录。' : '在「策略设置」选择模式并确认启动后，这里会自动显示扫描结果。'),
      d.enabled && !d.writable && '当前为非活动实例，请在活动主机查看最新扫描。',
      d.enabled && d.observeOnly && '当前只观察信号，拟操作不会成交或产生收益。',
      !d.eligible && !d.pool && '请在终端的自选股票中添加沪深普通 A 股。',
      old && (d.pool?'曲线及成交保留上次记录。今日名单等待首轮扫描。':'以下判断来自最近一个有记录的交易日。'),
      stale && '超过两分钟未收到新扫描，请检查任务状态。',
      d.error, d.incomplete && '全户估值不完整或除权待核对，暂停买入。',
      d.risk?.haltedAt && '全户回撤触线，暂停买入。',
      d.today.halted && '今日自动卖出已实现亏损触线，暂停买入。旧仓的跨日损益也计入此限额。',
      d.items.some(r=>r.protectionPending) && '有持仓报价已到止损线，日线或成本待核对，尚未执行。',
      trading && last && !old && !stale && missingCarry.length>0 &&
        '落选在管中有 '+missingCarry.length+' 只上轮无有效报价，仍会继续扫描（'+missingCarry.slice(0,5).map(code).join('、')+(missingCarry.length>5?' 等':'')+'）。',
      outside.length>0 && '另有 '+outside.length+' 只沪深持仓仅参与估值，未纳入趋势版实时判断（'+outside.map(id=>id.slice(2)).join('、')+'）。',
      d.pool?.phase==='missed' && '今日盘前未发布名单，仅扫描自选和仍在管理的持仓。',
      d.pool?.phase==='ready' && d.pool.selected<d.pool.target && '名单变化后可补位股票不足，按实际去重后的数量扫描。',
    ].filter(Boolean);
    setMessage('#qlNotice', notes.join(' '));
  }

  function poolSummary(d) {
    const box=$('#qlPool'), p=d.pool;
    for(const opt of filter.options) {
      if(['selected','carry'].includes(opt.value))opt.hidden=!p;
    }
    box.hidden=!p;
    if(!p){box.replaceChildren();return;}
    const phase={ready:'已完成',running:'进行中',retry:'待重试',closed:'休市',waiting:'等待数据',captured:'等待外围收盘',missed:'未发布'};
    const market=p.market;
    const carried=d.items.filter(r=>r.origin==='carry');
    const scanned=d.lastAt&&stamp(d.lastAt).slice(0,10)===p.day;
    const headline=[
      esc(p.day)+' · 盘前选股'+esc(phase[p.phase]||''),
      '扫描范围 <b>'+digits(d.eligible,0)+'</b> 只',
      '新增 <b>'+digits(p.selected,0)+'</b> 只', '自选 A 股 <b>'+digits(p.self,0)+'</b> 只',
      p.carried && '落选在管 <b>'+digits(p.carried,0)+'</b> 只',
      p.carried && (scanned
        ? '落选仓上轮有效报价 <b>'+carried.filter(r=>r.price>0).length+'/'+digits(p.carried,0)+'</b> · 模型就绪 <b>'+carried.filter(r=>r.prediction?.ready).length+'/'+digits(p.carried,0)+'</b>'
        : '落选仓继续跟踪至清仓，不占新增名额'),
      !d.session.open && p.phase==='ready' && !d.items.some(x=>x.price>0) && '已预热 '+digits(p.warmed,0)+' 只',
      p.selected>0 && d.items.some(x=>x.price>0) && '新增股模型就绪 '+digits(d.items.filter(x=>x.origin==='selected'&&x.prediction?.ready).length,0)+' 只',
    ].filter(Boolean);
    const note=market ? [
      market.capturedAt&&time(market.capturedAt)+' 采集',time(p.at)+' 入选',esc(p.previous)+' 沪深北 '+digits(market.scanned,0)+' 只',
      '有效 '+digits(market.active,0)+' 只','涨 '+digits(market.up,0)+' / 跌 '+digits(market.down,0),
      '复核 '+digits(market.verified,0)+' / '+digits(market.checked,0)+' 只',
      '样本充足 '+digits(market.prepared,0)+' 只',
      '沪深 300 '+pct(market.indexPct),
      ...(market.external||[]).map(x=>esc(x.name)+' '+pct(x.pct)+'（'+esc(x.day.slice(5))+'）'),
      market.missing?.length && '缺报 '+esc(market.missing.join('、')),
    ] : [p.captured&&time(p.captured.at)+' 已采集沪深北 '+digits(p.captured.scanned,0)+' 只',
      '交易日 00:10 采集沪深北行情，05:30 结合外围收盘筛选，08:50 开始预热。',esc(p.message||'')];
    box.innerHTML='<div><span>'+headline.join('</span> <span>')+'</span></div><div>'+note.filter(Boolean).join(' · ')+'</div>';
  }

  function accounting(d) {
    const eq=d.equityChange, t=d.today;
    const line=(label,v,...notes)=>'<div><span>'+esc(label)+'</span> <b class="'+tone(v)+'">'+(finite(v)?signed(v)+' 元':'—')+'</b>'
      + notes.map(note=>'<small>'+esc(note)+'</small>').join('')+'</div>';
    const limit=finite(d.principal)&&finite(d.rules.lossPct)?d.principal*d.rules.lossPct/100:null;
    const dayLabel=eq?.day===t.day?'今日':(eq?.day||'今日');
    const basis=[eq?'较 '+eq.previous+' 收盘 · '+(eq.flow?'已扣入金 '+digits(eq.flow)+' 元 · ':'')+(eq.closed?'截至收盘':'截至末次扫描'):'暂无可核对的上次收盘和完整估值'];
    const last=d.curve?.points?.at(-1);
    if (eq?.day && eq.day===d.curve?.day && finite(last?.equity) && finite(eq.end)
        && stamp(last.at).slice(0,10)===eq.day && (eq.closed || eq.end===last.equity)) {
      const cents = v => Math.round(v*100);
      // 有入金时只知道总额，不能把末轮后的入金误报为收盘涨跌。
      const move=eq.closed && eq.flow===0 ? cents(eq.end)-cents(last.equity) : 0;
      if (!d.curve.missing && [eq.opening,eq.flow,eq.pnl,last.pnl].every(finite)
          && cents(eq.end)-cents(eq.opening)-cents(eq.flow)===cents(eq.pnl)) {
        const outside=cents(eq.pnl)-cents(last.pnl)-move;
        const label=eq.closed && eq.flow ? '全日未计入策略曲线的净变动' : '接管前及其他变动';
        if (outside) basis.push(label+' '+signed(outside/100)+' 元');
      }
      if (move) basis.push('末次扫描 '+time(last.at)+' 至收盘全户变动 '+signed(move/100)+' 元');
    }
    $('#qlAccounting').innerHTML=
      line('今日自动卖出已实现',t.realized,'按原买入成本，含跨日损益 · 全部模式买 '+digits(t.buys,0)+' / 卖 '+digits(t.sells,0)+' 笔')
      + (!d.observeOnly?line(dayLabel+'全户盈亏',eq?.pnl,...basis):'')
      + line('日亏损停买线',finite(limit)?-limit:null,'按当日自动卖出已实现盈亏判断 · '+(t.halted?'已触发':'未触发'));
  }

  function summary(d) {
    const adaptive = !!d.rules.engine && d.rules.engine !== 'rules';
    const rows = d.items, ready = adaptive ? d.model.ready : d.scored;
    const scanned = d.lastAt && (!d.pool || stamp(d.lastAt).slice(0,10)===d.today.day);
    // 当前名单已剔除清仓的落选股，本轮成交须使用成交当时归档的笔数。
    const scan = scanned && d.pool ? d.scans.find(x=>x.at===d.lastAt&&finite(x.buys)&&finite(x.sells)) : null;
    const buys = scan?.buys ?? rows.filter(r => action(r)==='buy').length;
    const sells = scan?.sells ?? rows.filter(r => action(r)==='sell').length;
    const skipped = scan?.skipped ?? rows.filter(r => r.action === 'skip').length;
    const held = rows.filter(r => r.held > 0).length;
    const risk = d.risk, today = d.today;
    const metric = (title, value, sub) =>
      `<div><span>${title}</span><b>${value}</b><small>${sub}</small></div>`;
    const number = n => digits(n, 0);
    const signal = d.observeOnly ? '拟' : '';
    $('#qlMetrics').innerHTML =
      metric(adaptive ? '模型就绪' : '技术评分覆盖', `${number(ready)} <i>/ ${number(d.eligible)} 只</i>`,
        adaptive ? `短期验证通过 ${number(d.model.passed)} 只` : `买入 ≥ ${number(d.rules.buyScore)} 分 · 卖出 ≤ ${number(d.rules.sellScore)} 分`)
      + metric(d.observeOnly ? '本轮拟操作' : '本轮模拟成交', scanned
        ? `<span class="ql-up">${signal}买 ${buys}</span>　<span class="ql-down">${signal}卖 ${sells}</span>` : '—',
        scanned ? `持有或观望 ${(scan?.count ?? rows.length) - skipped - buys - sells} 只 · 跳过 ${skipped} 只` : '等待本轮判断')
      + '<div id="qlCurrentMetric"></div>'
      + metric('全户可用现金 · 元', digits(d.available),
        `在管持仓 ${held} 只` + (risk && !d.observeOnly ? ' · 回撤 ' + digits(risk.current) + '%' : ''));
    accounting(d);
    poolSummary(d);
    const p = rows.find(r => r.prediction?.ready)?.prediction;
    const r = d.rules;
    const values = [
      !adaptive && `单股预算 ≤ ${number(r.budgetPct)}%`,
      adaptive && `净收益缓冲 ${number(r.edgeBps)} 基点`,
      p?.market && `沪深 300 ${pct(p.market.pct)}`,
      p?.trend && (p.trend.rising ? '指数处于上升期' : '指数未处于上升期'),
      p?.breadth && `站上 20 日线 ${number(p.breadth.above)}/${number(p.breadth.n)} 只`,
      d.model.allocation && `风控仓位上限 ${digits(d.model.allocation.cap, 1)}%`,
      `止损 ${number(r.stopLoss)}% · 止盈 ${number(r.takeProfit)}%`,
      `每日最多开仓 ${number(r.maxBuys)} 笔`,
    ];
    $('#qlAnalysis').innerHTML = values.filter(Boolean).map(s => `<span>${esc(s)}</span>`).join('');
  }

  function renderFeed(previous) {
    const d = current;
    const mode = feed || (d.operations.length ? 'operations' : 'scans');
    const scans = mode === 'scans';
    const list = d[mode], box = $('#qlFeed');
    const first = previous?.[mode]?.[0];
    const points = d.curve?.points || [];
    const canInspect = points.some(p => finite(d.observeOnly ? p.meanPct : p.pnl));
    const minutes = new Set(canInspect ? points.map(p => Math.floor(p.at / 60000)) : []);
    for (const b of $('#qlFeedMode').children) b.setAttribute('aria-pressed', b.dataset.feed === mode);
    $('#qlFeedMode [data-feed="operations"]').textContent = d.observeOnly ? '拟操作' : '模拟成交';
    const day = d.curve?.day && d.curve.day !== d.today.day ? d.curve.day + ' ' : '本日';
    $('#qlFeedNote').textContent = scans ? '本次策略最近 30 轮扫描，按时间倒序。'
      : d.observeOnly ? day + '最近 60 条拟操作，方向和数量不变时只记一次。'
      : '本次策略最近 60 笔模拟成交，价格和费用以账本为准。';
    const before = box.scrollTop;
    box.innerHTML = list.map(x => {
      const at = scans ? x.at : x.ts;
      const fresh = previous && (!first || at > (first.ts || first.at));
      const label = stamp(at).slice(0, 10) === d.today.day ? time(at) : stamp(at).slice(5);
      let title, detail, note, kind;
      if (scans) {
        kind = x.incomplete ? 'warn' : 'scan';
        title = x.incomplete ? '估值不全' : '扫描完成';
        detail = `${finite(x.modelReady) ? '模型就绪 ' + x.modelReady : '已评分 ' + x.scored} / ${x.count}`;
        note = `跳过 ${x.skipped} 只　·　${x.observation ? '拟操作' : '成交'} ${x.signals} 笔`;
        if (x.carried) note += ` · 落选在管 ${x.carried} 只，有效报价 ${x.carryQuoted}，模型就绪 ${x.carryReady}`;
      } else {
        kind = x.side === 'buy' ? 'buy' : 'sell';
        title = (d.observeOnly ? '拟' : '') + (kind === 'buy' ? '买入' : '卖出') + '　' + (x.name || code(x));
        detail = `${code(x)} · ${digits(x.shares, 0)} 股 ${d.observeOnly ? '· 扫描价' : '×'} ${digits(x.price)} 元`;
        if (!d.observeOnly) detail += ` · 费用 ${digits(x.fee)}`;
        if (finite(x.realized)) detail += ` · 已实现 ${signed(x.realized)}`;
        note = x.origin==='carry' ? '落选在管 · '+(x.note||'') : x.note;
      }
      const stampHtml = `<time>${esc(label)}</time>`;
      const locate = minutes.has(Math.floor(at / 60000))
        ? `<button type="button" class="ql-locate" data-at="${at}" title="在曲线上查看这一分钟"
            aria-label="定位到 ${esc(label)} 的${d.observeOnly ? '扫描股走势' : '策略盘中'}曲线">${stampHtml} <span>定位</span></button>`
        : stampHtml;
      return `<div class="ql-event ${fresh ? 'ql-new' : ''}" data-kind="${kind}">
        <div class="ql-line ql-spread"><b>${esc(title)}</b>${locate}</div>
        <p>${esc(detail)}</p><small>${esc(note)}</small></div>`;
    }).join('') || empty(scans ? '启动后，盘中扫描记录会显示在这里。' : d.observeOnly ? '本轮尚无拟操作。' : '本次策略还没有模拟成交。');
    box.scrollTop = before;
  }

  function decision(row) {
    if (action(row)) return [action(row), (row.planned ? '拟' : '已') + (action(row) === 'buy' ? '买入' : '卖出')];
    if (row.action === 'hold') return ['hold', row.held ? '持有' : '观望'];
    if (row.intent) return ['warn', row.intent === 'buy' ? '买入受限' : '卖出受限'];
    return ['skip', row.reason === '等待盘中扫描' ? '待扫描' : '跳过'];
  }

  function renderRows(previous) {
    const d = current, term = search.value.trim().toLowerCase();
    const adaptive = !!d.rules.engine && d.rules.engine !== 'rules';
    const multi = adaptive && d.rules.engine !== 'adaptive';
    const prior = new Map(previous?.items.map(r => [r.secid, r]));
    const rows = d.items.filter(row => {
      if (term && !(row.secid + ' ' + row.name).toLowerCase().includes(term)) return false;
      if (['watch','selected','carry'].includes(filter.value)) return (row.origin||'watch')===filter.value;
      if (filter.value === 'held') return row.held > 0;
      if (filter.value === 'action') return !!action(row);
      return filter.value === 'all' || (!action(row) && row.action === filter.value);
    });
    const priority = r => action(r) ? 0 : r.intent ? 1 : r.held ? 2 : r.action === 'skip' ? 4 : 3;
    rows.sort((a, b) => priority(a) - priority(b));
    $('#qlCount').textContent = `${rows.length} / ${d.items.length} 只`;
    const quoted = rows.filter(r => finite(r.changePct));
    const up = quoted.filter(r => r.changePct > 0).length;
    const down = quoted.filter(r => r.changePct < 0).length;
    const breadth = $('#qlBreadth');
    breadth.hidden = quoted.length === 0;
    breadth.innerHTML = `<i aria-hidden="true"><i style="flex:${up}"></i><i style="flex:${quoted.length - up - down}"></i><i style="flex:${down}"></i></i>
      <span class="ql-up">涨 ${up}</span> 平 ${quoted.length - up - down} <span class="ql-down">跌 ${down}</span>`;
    const focus = document.activeElement?.closest('.ql-row')?.dataset.id;
    const nested = document.activeElement?.closest('.quant-prediction');
    const column = adaptive ? '上涨概率' : '技术分';
    const second = multi ? '十日情景' : adaptive ? '一日预期' : '持仓浮盈亏';
    const head = `<div class="ql-columns" aria-hidden="true"><span>股票 / 代码</span><span>扫描价 / 涨跌</span>
      <span>${column}</span><span>${second}</span><span>本轮判断与依据</span></div>`;
    const cell = (value, sub, cls = '') => `<span><b class="${cls}">${esc(value)}</b><small>${esc(sub)}</small></span>`;
    const box = $('#qlRows');
    box.innerHTML = rows.length ? head + rows.map(row => {
      const p = row.prediction;
      const [kind, label] = decision(row);
      const metric = adaptive ? (p?.ready ? probability(p.up) : '—') : digits(row.score, 0);
      const strength = adaptive ? p?.up * 100 : row.score;
      const width = finite(strength) ? Math.min(100, Math.max(0, strength)) : 0;
      const value = multi ? p?.cycle?.room : adaptive ? p?.expected : row.floating;
      const sub = adaptive ? (p?.ready ? (p.quality?.passed ? '验证通过' : '未通过验证') : '未就绪')
        : row.held ? digits(row.held, 0) + ' 股' : '未持仓';
      const last = prior.get(row.secid);
      const changed = last && (decision(last)[1] !== label || last.reason !== row.reason);
      const movement = last && finite(last.price) && finite(row.price) ? row.price - last.price : 0;
      const reason = row.reason || p?.reason || '等待扫描';
      const pick=row.selection;
      const source=row.origin==='selected'?'盘前 #'+digits(pick?.rank,0):row.origin==='carry'?'落选在管':'自选';
      const basis = [
        d.pool && source,
        pick && '盘前排序分 '+digits(pick.score)+'（非上涨概率）',
        pick && '上日成交额 '+digits(pick.amountYi)+' 亿',
        pick && '上日涨跌 '+pct(pick.pct),
        pick && '上日 5 / 20 / 60 日涨跌 '+[pick.r5,pick.r20,pick.r60].map(pct).join(' / '),
        pick && '20 日波动 '+pct(pick.vol),
        `报价 ${time(row.quoteAt)}`, row.provider, `技术分 ${digits(row.score, 0)}`,
        `持仓 ${digits(row.held, 0)} 股`, row.held && `成本 ${digits(row.cost, 4)} 元`,
        row.held && `浮盈亏 ${signed(row.floating)} 元`,
        row.intent && `初步意向 ${row.intent === 'buy' ? '买入' : '卖出'}`,
        row.shares && `${row.planned ? '拟操作' : '成交'} ${digits(row.shares, 0)} 股`,
        finite(row.budgetPct) && `单股预算 ${digits(row.budgetPct)}%`,
        finite(row.cap) && `仓位上限 ${digits(row.cap)}%`,
        finite(row.costPct) && `往返成本 ${digits(row.costPct)}%`,
      ].filter(Boolean);
      const prediction = p?.ready && p.quality && p.market ? ui.quantPrediction(p, row) : '';
      return `<details class="ql-row ${changed ? 'ql-new' : ''}" data-id="${esc(row.secid)}"${expanded.has(row.secid) ? ' open' : ''}>
        <summary class="ql-columns">
          ${cell(row.name || code(row), code(row)+(d.pool?' · '+source:''))}
          ${cell(digits(row.price), pct(row.changePct), tone(row.changePct) + (movement ? ' ql-price-change' : ''))}
          <span class="ql-strength"><small>${column}</small><b>${metric}</b><i><i style="width:${width}%"></i></i></span>
          <span class="ql-secondary"><small>${second}</small><b class="${tone(value)}">${adaptive ? pct(value) : signed(value)}</b><small>${sub}</small></span>
          <span class="ql-why"><b data-kind="${kind}">${label}</b><span>${esc(reason)}</span></span>
        </summary>
        <div class="ql-detail">${basis.map(v => `<span>${esc(v)}</span>`).join('')}${prediction}</div>
      </details>`;
    }).join('') : empty(d.items.length ? '没有符合条件的股票。' : d.pool?'等待盘前名单或添加自选股票。':'自选列表为空，请先在终端添加股票。');
    for (const item of box.querySelectorAll('.ql-row')) {
      const details = item.querySelector('.quant-prediction');
      if (details && evidence.has(item.dataset.id)) details.open = true;
      if (item.dataset.id === focus) (nested && details ? details : item).querySelector('summary').focus({ preventScroll: true });
    }
  }

  $('#qlRows').addEventListener('toggle', e => {
    const item = e.target.closest('.ql-row');
    if (!item?.isConnected) return;
    const selected = item === e.target ? expanded : evidence;
    if (e.target.open) selected.add(item.dataset.id);
    else selected.delete(item.dataset.id);
  }, true);
  search.addEventListener('input', () => { if (current) renderRows(); });
  filter.addEventListener('change', () => { if (current) renderRows(); });

  // 以真实扫描时间定位，午间休市不占横轴。漏报或任务停顿时断线，单点不向两侧补值。
  let plot, inspected = null;
  function drawChart(animate = false) {
    const d = current, c = d.curve;
    const history = series === 'history', reference = series === 'meanPct';
    const points = history ? d.history : c?.points || [];
    const value = p => history ? p?.cumulative : p?.[series];
    const format = v => reference ? pct(v) : finite(v) ? signed(v) + ' 元' : '—';
    const last = points.at(-1), latest = value(last);
    const valid = points.map(value).filter(finite);
    const label = p => history ? p.day : time(p.at);
    const note = history ? '全部模式自动卖出的累计已实现盈亏，含交易费用。显示最近 250 个自动成交日。'
      : reference ? '各轮有效扫描报价相对昨收的平均涨跌幅，仅供参考。有效标的会随报价变化。'
      : '按在管仓位从本日首次扫描或策略重启到末次扫描的市价变化计算，含自动成交费用和滑点。未纳入策略的仓位、接管前的浮盈亏和末次扫描后的价格变化不计入曲线。'
        + (c?.rebased ? ' 外部调仓后重新计价。' : '') + (c?.missing ? ' 持仓缺价或除权待核对，曲线暂缺。' : '');
    for (const b of $('#qlSeries').children) {
      b.hidden = b.dataset.series === 'pnl' && d.observeOnly;
      b.setAttribute('aria-pressed', b.dataset.series === series);
    }
    const sub = history ? '全部模式' : reference ? `有效报价 ${digits(last?.quoted, 0)} 只`
      : c?.principal > 0 && finite(latest) ? '占起始本金 ' + pct(100 * latest / c.principal) : '';
    const date = history ? last?.day : c?.day;
    const heading=history?'累计已实现盈亏':reference?'扫描股平均涨跌':'策略盘中盈亏';
    const when=history?'全部模式':reference?'相对昨收':c?.since?time(c.since)+' 接管起':'等待首轮扫描';
    $('#qlCurrentMetric').innerHTML='<span>'+heading+'</span><b><span class="'+tone(latest)+'">'+format(latest)+'</span></b>'
      +'<small>'+esc([date&&date!==d.today.day?date:'',when,last&&!history?time(last.at):''].filter(Boolean).join(' · '))+'</small>';
    $('#qlValue').innerHTML = `<b class="${tone(latest)}">${format(latest)}</b><span>${esc(sub)}</span><time>${esc(date)}</time>`;
    $('#qlBasis').textContent = note;
    plot = null;
    if (!valid.length) {
      chart.removeAttribute('tabindex');
      chart.removeAttribute('role');
      for (const k of ['min', 'max', 'now', 'text']) chart.removeAttribute('aria-value' + k);
      chart.innerHTML = empty(history ? '还没有自动成交日记录。' : points.length ? '暂无可用估值，等待有效报价。'
        : !d.enabled ? '启动策略后，盘中每分钟记录一个收益点。' : '等待这次策略的首次盘中扫描。');
      return;
    }
    const width = Math.max(240, Math.floor(chart.clientWidth || 660));
    const height = Math.max(160, Math.floor(chart.clientHeight || 196));
    const top = 14, bottom = height - 26;
    const hi = Math.max(...valid), lo = Math.min(...valid);
    // 选择易读的刻度，涨跌跨零时让零线与刻度重合。
    const range = hi - lo || Math.max(reference ? .04 : 4, Math.abs(hi) * .04);
    const scale = 10 ** Math.floor(Math.log10(range / 4));
    const step = [1, 2, 2.5, 5, 10].find(k => k * scale >= range / 4) * scale;
    const lower = Math.floor((lo - range * .035) / step) * step;
    const intervals = Math.max(2, Math.ceil((hi + range * .035 - lower) / step));
    const upper = lower + intervals * step;
    const decimals = Math.min(5, Math.max(0, -Math.floor(Math.log10(step))) + (step / scale === 2.5 ? 1 : 0));
    const tick = n => step >= 1000 && Math.abs(n) >= 10000 ? digits(n / 10000, 2) + '万'
      : digits(Math.abs(n) < step / 1000 ? 0 : n, decimals) + (reference ? '%' : '');
    const left = Math.max(tick(upper).length, tick(lower).length) * 7 + 22, right = width - 16;
    const minutes = (p, i) => {
      if (history) return i;
      const minute = (Math.floor(p.at / 60000) + 480) % 1440;
      return minute >= 780 ? minute - 89 : minute;
    };
    const times = points.map(minutes);
    const span = times.at(-1) - times[0];
    const xs = times.map(t => span > 0 ? left + (t - times[0]) / span * (right - left) : (left + right) / 2);
    const y = v => top + (upper - v) * (bottom - top) / (upper - lower);
    const pos = i => `${xs[i].toFixed(2)} ${y(value(points[i])).toFixed(2)}`;
    let axes = '', strokes = '', pins = '';
    for (let j = 0; j <= intervals; j++) {
      const v = upper - j * step, line = y(v);
      axes += `<path class="${Math.abs(v) < step / 1000 ? 'ql-zero' : 'ql-gridline'}" d="M${left} ${line}H${right}"/><text x="${left - 20}" y="${line + 4}" text-anchor="end">${tick(v)}</text>`;
    }
    let prevX = -Infinity;
    const spacing = Math.max(56, (right - left) / 6);
    for (let i = 0; i < points.length; i++) {
      const p = points[i], x = xs[i], v = value(p);
      if (i === points.length - 1 || (x - prevX >= spacing && right - x >= 58)) {
        const anchor = points.length === 1 ? 'middle' : i === points.length - 1 ? 'end' : !i ? 'start' : 'middle';
        axes += `<text x="${x}" y="${height - 4}" text-anchor="${anchor}">${esc(history ? p.day.slice(5) : time(p.at).slice(0, 5))}</text>`;
        prevX = x;
      }
      if (!finite(v)) continue;
      const adjacent = j => points[j] && finite(value(points[j])) && Math.abs(times[i] - times[j]) <= 2;
      if (!adjacent(i - 1)) {
        let end = i;
        while (end + 1 < points.length && finite(value(points[end + 1])) && times[end + 1] - times[end] <= 2) end++;
        const path = 'M' + points.slice(i, end + 1).map((_, j) => pos(i + j)).join('L');
        if (i === end) strokes += `<circle cx="${x}" cy="${y(v)}" r="3" fill="currentColor"/>`;
        else strokes += `<path fill="url(#qlGradient)" d="${path}V${bottom}H${x}Z"/><path class="ql-stroke" d="${path}"/>`;
      }
      if (!history && !reference && (p.buys || p.sells)) {
        const both = p.buys && p.sells;
        const text = both ? '买卖' : p.buys ? '买' : '卖';
        pins += `<g transform="translate(${x} ${y(v)})" data-point="${i}" class="ql-pin ${both ? '' : p.buys ? 'ql-up' : 'ql-down'}">
          ${both ? '<rect x="-15" y="-10" width="30" height="20" rx="8"/>' : '<circle r="10"/>'}<text y="3.6" text-anchor="middle">${text}</text></g>`;
      } else if (i === points.length - 1) {
        pins += `<circle class="ql-halo" cx="${x}" cy="${y(v)}" r="8"/><circle class="ql-dot" cx="${x}" cy="${y(v)}" r="4"/>`;
      }
    }
    chart.innerHTML = `<svg aria-hidden="true" viewBox="0 0 ${width} ${height}">
      <defs><linearGradient id="qlGradient" x1="0" x2="0" y1="0" y2="1">
        <stop stop-color="currentColor" stop-opacity=".28"/><stop offset="1" stop-color="currentColor" stop-opacity=".015"/>
      </linearGradient></defs>${axes}<g class="${animate ? 'ql-draw' : ''}">${strokes}${pins}</g>
      <path class="ql-hair" d=""/></svg><div class="ql-tooltip" hidden></div>`;
    chart.tabIndex = 0;
    chart.setAttribute('role', 'slider');
    chart.setAttribute('aria-valuemin', 1);
    chart.setAttribute('aria-valuemax', points.length);
    chart.setAttribute('aria-label', '使用左右方向键查看曲线各点');
    plot = { points, xs, y, value, format, label, history, reference, top, bottom };
    inspect(inspected);
  }

  function inspect(index) {
    if (!plot) return;
    const { points, xs, y, value, format, label, history, reference, top, bottom } = plot;
    inspected = index == null ? null : Math.max(0, Math.min(points.length - 1, index));
    const i = inspected ?? points.length - 1;
    const p = points[i], x = xs[i];
    const detail = reference ? `有效 ${p.quoted} 只`
      : `买 ${p.buys} · 卖 ${p.sells}` + (history ? ' · 当日 ' + format(p.realized) : '');
    const text = `${label(p)}　${format(value(p))}`;
    chart.setAttribute('aria-valuenow', i + 1);
    chart.setAttribute('aria-valuetext', text + ' ' + detail);
    const tip = $('.ql-tooltip', chart);
    tip.hidden = inspected === null;
    $('.ql-hair', chart).setAttribute('d', tip.hidden ? '' : `M${x} ${top}V${bottom}`);
    if (tip.hidden) return;
    const operations = history || reference || !(p.buys || p.sells) ? [] : current.operations.filter(
      x => Math.floor(x.ts / 60000) === Math.floor(p.at / 60000));
    tip.innerHTML = `<b>${esc(text)}</b><small>${esc(detail)}</small>` + operations.slice(0, 3)
      .map(x => `<small>${x.side === 'buy' ? '买入' : '卖出'} ${esc(x.name || code(x))} · ${digits(x.shares, 0)} 股</small>`).join('');
    const w = chart.clientWidth, tw = tip.offsetWidth;
    const left = Math.max(0, Math.min(w - tw, x > w / 2 ? x - tw - 16 : x + 16));
    tip.style.left = left + 'px';
    // 小屏上提示框放不下时改到点的另一侧，避免遮住选中的买卖标记。
    const covers = left - 15 < x && x < left + tw + 15;
    tip.style.top = covers && finite(value(p)) && y(value(p)) < (top + bottom) / 2
      ? Math.max(0, chart.clientHeight - tip.offsetHeight - 2) + 'px' : '7px';
  }

  function pointAt(e) {
    if (!plot) return;
    // 全天曲线相邻点可能仅隔一两个像素，点到买卖标记时优先命中该笔所在分钟。
    const pin = e.target.closest('.ql-pin');
    if (pin) return inspect(Number(pin.dataset.point));
    const x = e.clientX - chart.getBoundingClientRect().left;
    inspect(plot.xs.reduce((best, v, i) => Math.abs(v - x) < Math.abs(plot.xs[best] - x) ? i : best, 0));
  }
  chart.addEventListener('pointerdown', pointAt);
  chart.addEventListener('pointermove', pointAt);
  chart.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') inspect(null); });
  chart.addEventListener('blur', () => inspect(null));
  chart.addEventListener('keydown', e => {
    if (!plot) return;
    const end = plot.points.length - 1, i = inspected ?? end;
    const key = { Home: 0, End: end, ArrowLeft: i - 1, ArrowRight: i + 1, Escape: null };
    if (e.key === 'Escape' && inspected !== null) e.stopPropagation();
    if (Object.hasOwn(key, e.key)) { e.preventDefault(); inspect(key[e.key]); }
  });
  if (window.ResizeObserver) {
    new ResizeObserver(() => { if (current && ui.active() && !document.hidden) drawChart(); }).observe(chart);
  }

  function reset() {
    current = snapshotKey = plot = inspected = series = feed = null;
    expanded.clear();
    evidence.clear();
    search.value = '';
    filter.value = 'all';
    panel.dataset.live = 'off';
    $('#qlBody').hidden = true;
    for (const id of ['qlMetrics', 'qlValue', 'qlChart', 'qlBasis', 'qlSession', 'qlAnalysis', 'qlRows','qlAccounting','qlPool',
      'qlCount', 'qlBreadth', 'qlFeed', 'qlFeedNote', 'qlSync', 'qlNotice', 'qlError']) $('#' + id).replaceChildren();
    chart.removeAttribute('aria-valuetext');
    $('#qlMode').textContent = '量化盯盘';
    $('#qlStatus').textContent = '正在同步';
    $('#qlFloorStatus').textContent = '';
    $('#qlFloorStatus').hidden = $('#qlNotice').hidden = $('#qlError').hidden = true;
  }

  function render(d) {
    if (!d || d.venue !== 'paper' || !d.rules || !d.session || !d.today || !d.model ||
        ![d.items, d.operations, d.scans, d.history].every(Array.isArray)) throw new Error('盯盘数据不完整');
    const changed = !current || d.username !== current.username || d.version !== current.version;
    if (changed) reset();
    const previous = current;
    current = d;
    header(d);
    // 同一分钟内多次读取只更新同步状态，保留焦点、滚动位置和图表游标。
    const key = JSON.stringify({ ...d, now: 0 });
    if (snapshotKey === key) return;
    if (changed || d.curve?.day !== previous?.curve?.day) {
      series = !d.curve && d.history.length && !d.enabled ? 'history' : d.observeOnly ? 'meanPct' : 'pnl';
      inspected = null;
    }
    $('#qlBody').hidden = false;
    const floorText = ui.quantFloorSummary?.(d) || '';
    $('#qlFloorStatus').textContent = floorText;
    $('#qlFloorStatus').hidden = !floorText;
    summary(d);
    renderFeed(previous);
    renderRows(previous);
    drawChart(changed || !previous?.curve);
    snapshotKey = key;
  }

  function suspend() {
    clearTimeout(refresh);
    clearInterval(countdown);
    request?.abort();
    request = null;
  }
  function stop() {
    suspend();
    if ($('#adminApp').classList.contains('ql-focused')) focusView(false);
    if (current || !$('#qlError').hidden) reset();
  }
  function schedule(delay) {
    nextAt = performance.now() + delay;
    const update = () => {
      $('#qlSync').textContent = Math.max(1, Math.ceil((nextAt - performance.now()) / 1000)) + ' 秒后刷新';
    };
    update();
    countdown = setInterval(update, 1000);
    refresh = setTimeout(load, delay);
  }
  async function load() {
    if (request || !ui.active() || document.hidden) return;
    suspend();
    const ctrl = request = new AbortController();
    $('#qlSync').textContent = '同步中…';
    let delay = 15000;
    try {
      const d = await ui.api('/api/admin/paper/quant/live', 12000, ctrl.signal);
      if (request !== ctrl || !ui.active() || document.hidden) return;
      render(d);
      setMessage('#qlError', '');
      delay = d.enabled && d.writable && d.session.open ? 10000 : 60000;
    } catch (err) {
      if (request !== ctrl || !ui.active() || document.hidden) return;
      if (err.status === 403) reset();
      panel.dataset.live = 'off';
      $('#qlStatus').textContent = '同步失败';
      setMessage('#qlError', (current ? '当前保留上次快照。' : '') + err.message + '，稍后自动重试。');
    } finally {
      if (request === ctrl) {
        request = null;
        if (ui.active() && !document.hidden) schedule(delay);
      }
    }
  }

  $('#qlSync').addEventListener('click', load);
  $('#qlSeries').addEventListener('click', e => {
    const key = e.target.closest('button')?.dataset.series;
    if (!key || !current || key === series) return;
    series = key;
    inspected = null;
    drawChart(true);
  });
  $('#qlFeedMode').addEventListener('click', e => {
    const key = e.target.closest('button')?.dataset.feed;
    if (!key || !current) return;
    feed = key;
    $('#qlFeed').scrollTop = 0;
    renderFeed();
  });
  $('#qlFeed').addEventListener('click', e => {
    const link = e.target.closest('.ql-locate');
    if (!link || !current?.curve) return;
    const minute = Math.floor(Number(link.dataset.at) / 60000);
    const index = current.curve.points.findIndex(p => Math.floor(p.at / 60000) === minute);
    if (index < 0) return;
    const target = current.observeOnly ? 'meanPct' : 'pnl';
    if (series !== target) {
      series = target;
      inspected = null;
      drawChart();
    }
    if (!plot) return;
    chart.focus({ preventScroll: true });
    inspect(index);
    const bounds = chart.getBoundingClientRect();
    if (bounds.top < 165 || bounds.bottom > window.innerHeight) chart.scrollIntoView?.({ block: 'center' });
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) suspend();
    else if (ui.active()) load();
  });
  window.addEventListener('pagehide', stop);
  window.addEventListener('pageshow', e => { if (e.persisted && ui.active()) load(); });
  return { load, stop };

};
