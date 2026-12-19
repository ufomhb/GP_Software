// 手机导航和自选交互。行情排序只改变可见行，手动调序才会改变账号的自选列表。
import { esc, cleanName, pctFmt, stockFmt, toneClass } from './util.js?v=2.44.0';
import { mountOverlay } from './overlay.js?v=2.44.0';
import { toast } from './dom.js?v=2.44.0';
const titles = {
  dashboard:'寰球智投', china:'A股行情', global:'全球市场', us:'美股', commodities:'期货金银',
  sectors:'板块资金', funds:'基金行情', data:'数据中心', strategy:'智能策略',
  fundwatch:'自选基金', stockwatch:'自选股', paper:'模拟交易',
};
const markets=[['dashboard','全景'],['china','沪深'],['sectors','板块'],['global','全球'],['us','美股'],
  ['commodities','期货'],['funds','基金'],['strategy','策略'],['data','数据']];
const rails={
  stockwatch:[['stockwatch','自选股'],['fundwatch','自选基金'],['#alertsPanel','我的预警'],['paper','模拟交易']],
  fundwatch:[['stockwatch','自选股'],['fundwatch','自选基金'],['#fundHoldTable','持仓'],['#fundWatchTable','明细'],
    ['#fundPnlCalendarPanel','日历'],['#fundPnlPanel','收益'],['#fundVsIndexPanel','对比'],['#fundHealthPanel','诊断'],
    ['#fundStrategyPanel','策略'],['#alertCenterPanel','预警']],
  funds:[['funds','基金行情'],['fundwatch','自选基金'],['sectors','板块'],['strategy','策略'],['data','数据']],
  strategy:[['strategy','市场研判'],['#battleTabs','策略详情'],['sectors','板块'],['stockwatch','自选股'],['data','数据']],
  paper:[['paper','模拟交易'],['stockwatch','自选股'],['strategy','策略'],['data','数据中心']],
};
const $=s=>document.querySelector(s);
const isMobile=()=>window.matchMedia('(max-width:780px), ((orientation:landscape) and (max-height:520px) and (max-width:1000px))').matches;

export function sortWatchRows(items,order) {
  if (!order || !['price','pct','score','mainYi'].includes(order.key)) return items;
  const pick=r=>{
    const v=order.key==='score'?r.advice?.score:r.quote?.[order.key];
    return (order.key!=='score' && r.quote?.priceMode==='missing') || !Number.isFinite(v)?null:v;
  };
  const sign=order.dir==='asc'?1:-1;
  return items.slice().sort((a,b)=>{
    const x=pick(a),y=pick(b);
    if(x==null || y==null) return Number(x==null)-Number(y==null);
    return sign*(x-y);
  });
}
export function nextOrder(order,key) {
  if (order?.key!==key) return {key,dir:'desc'};
  return order.dir==='desc'?{key,dir:'asc'}:null;
}
export function watchSortLabel(order,key,text,manual) {
  if (manual) return text;
  const dir=order?.key===key?order.dir:'';
  return '<button type="button" class="watch-rank" data-watch-rank="'+key+'" aria-label="'+text+
    (dir==='asc'?'升序，点按恢复自选顺序':dir==='desc'?'降序，点按改为升序':'，点按降序')+
    '" aria-pressed="'+Boolean(dir)+'">'+text+'<span aria-hidden="true">'+(dir==='asc'?'↑':dir?'↓':'⇅')+'</span></button>';
}

// 只绑定明确的非交易区域。画图、表格横向滚动、系统边缘手势与多点触控均保留原行为。
function swipe(node,go) {
  if (!node) return;
  let start;
  node.addEventListener('touchstart',event=>{
    const p=event.touches[0];
    start=isMobile() && event.touches.length===1 && p.clientX>26 && p.clientX<innerWidth-26
      && !event.target.closest('input,select,button,a,canvas,.chart,.table-scroll,.seg,[contenteditable]')
      ? [p.clientX,p.clientY,performance.now()] : null;
  },{passive:true});
  node.addEventListener('touchmove',e=>{if(e.touches.length!==1)start=null;},{passive:true});
  node.addEventListener('touchcancel',()=>{start=null;},{passive:true});
  node.addEventListener('touchend',e=>{
    const p=e.changedTouches[0], a=start;
    start=null;
    if (!a || !p || e.touches.length || performance.now()-a[2]>700) return;
    const dx=p.clientX-a[0],dy=p.clientY-a[1];
    if (Math.abs(dx)>64 && Math.abs(dx)>2.5*Math.abs(dy)) go(dx<0?1:-1);
  },{passive:true});
}
export function stockStepper(stock) {
  const list=stock?.browse||[], index=list.indexOf(stock?.secid);
  if (index<0 || list.length<2) return '';
  return '<div class="stock-stepper" aria-label="连续看股">'+
    '<button type="button" aria-label="上一只" data-step="-1" '+(index?'':'disabled')+'>‹ 上一只</button>'+
    '<span>'+(index+1)+' / '+list.length+'</span>'+
    '<button type="button" aria-label="下一只" data-step="1" '+(index===list.length-1?'disabled':'')+'>下一只 ›</button></div>';
}
// 侧栏取本次打开详情时的可见顺序。价格来自自选快照，切换时才请求相应股票的完整行情。
export function bindStockStepper(overlay,stock,openNextStock,quotesForList) {
  const stepper=overlay.querySelector('.stock-stepper');
  const bench=overlay.querySelector('#stockWorkbench');
  const shelf=bench?.querySelector('.stock-shelf');
  const toggle=bench?.querySelector('[data-stock-list]');
  function go(delta) {
    const i=stock.browse.indexOf(stock.pendingSecid || stock.secid);
    const next=stock.browse[i+delta];
    if (i>=0 && next && overlay.isConnected) openNextStock(next);
  }
  if (stepper) {
    stepper.title='方向键 ↑ ↓ 切换股票';
    stepper.addEventListener('click',e=>{
      const btn=e.target.closest('[data-step]');
      if(btn && !btn.disabled) go(Number(btn.dataset.step));
    });
    swipe(overlay.querySelector('.modal-price-row'),go);
    swipe(stepper,go);
  }
  if (stepper && shelf && toggle) {
    const prefs = stock.listPrefs ??= {};
    const layout = () => !window.matchMedia('(min-width:740px)').matches || bench.clientWidth < 675 ? 'narrow'
      : bench.closest('.plot-dialog') ? 'expanded' : 'split';
    let expandedPrice = null;
    function sync() {
      const price = bench.closest('.plot-dialog')?.querySelector('.expanded-price');
      if (price && price !== expandedPrice) swipe(price,go);
      expandedPrice = price;
      const mode = layout();
      const landscape = window.matchMedia('(orientation:landscape) and (max-height:520px) and (max-width:1000px)').matches;
      const open = landscape && (prefs[mode] ?? mode==='split');
      bench.classList.toggle('list-overlay',mode==='narrow');
      bench.classList.toggle('list-open',open);
      toggle.setAttribute('aria-expanded',String(open));
      toggle.textContent = open ? '收起' : '列表';
      toggle.setAttribute('aria-label',open ? '收起股票列表' : '打开股票列表');
      if (!open) return;
      if (!shelf.childElementCount) {
        const quotes=quotesForList();
        shelf.innerHTML=stock.browse.map(secid=>{
          const q=quotes.get(secid) || {code:secid.split('.').at(-1)};
          const priced=q.priceMode!=='missing';
          const name=cleanName(q.name) || q.code;
          return `<button type="button" data-shelf-id="${esc(secid)}" ${secid===stock.secid?'aria-current="true"':''}>
            <b>${esc(name)}</b><small>${esc(q.code)}</small>
            <strong class="${toneClass(priced?q.pct:null)}">${priced?pctFmt(q.pct):'--'}</strong>
            <span>${priced?stockFmt(q.price):'缺报'}</span></button>`;
        }).join('');
      }
      requestAnimationFrame(()=>{
        if (!shelf.isConnected || !shelf.clientHeight) return;
        const current=shelf.querySelector('[aria-current]');
        if (current) shelf.scrollTop=current.offsetTop-(shelf.clientHeight-current.offsetHeight)/2;
      });
    }
    toggle.onclick=()=>{ prefs[layout()]=!bench.classList.contains('list-open'); sync(); };
    shelf.onclick=e=>{
      const row=e.target.closest('[data-shelf-id]');
      if (!row) return;
      if (layout()==='narrow') { prefs.narrow=false; sync(); }
      openNextStock(row.dataset.shelfId);
    };
    bench.addEventListener('stocklayout',sync);
    sync();
  }
  if(stock?.alert) {
    stock.alert=false;
    requestAnimationFrame(()=>overlay.querySelector('.alert-form')?.scrollIntoView({block:'center'}));
  }
}
function reveal(link) {
  const parent=link?.parentElement;
  if(!parent || parent.scrollWidth<=parent.clientWidth+1)return;
  const p=parent.getBoundingClientRect(), b=link.getBoundingClientRect();
  if(b.left<p.left || b.right>p.right) parent.scrollLeft+=b.left-p.left+(b.width-p.width)/2;
}

export function mobileShell(ctx) {
  const {state,phone,navigate,saveSettings,renderWatchTable:refreshList,openStock,closeOverlay:dismiss,
    openPaperBuyFromWatch,removeWatch,exportAll}=ctx;
  const header=$('.topbar'),rail=$('#marketRail'),scope=$('#watchScope');
  const positions=new Map();
  let current,visible=[],restore,restoreFrame;
  function endSearch() {
    if (!header.classList.contains('is-searching')) return;
    header.classList.remove('is-searching');
    $('#mobileFind').setAttribute('aria-expanded','false');
    $('#searchInput').blur();
    state.searchItems=[];
    state.searchIndex=-1;
    $('#searchInput').value='';
    ctx.dismissSearch();
  }
  function search() {
    header.classList.add('is-searching');
    $('#mobileFind').setAttribute('aria-expanded','true');
    $('#searchInput').focus();
  }
  $('#mobileFind').addEventListener('click',search);
  $('#mobileFindClose').addEventListener('click',()=>{endSearch();$('#mobileFind').focus();});
  document.addEventListener('keydown',e=>{ if(e.key==='Escape') endSearch(); });
  document.addEventListener('click',e=>{if(!header.contains(e.target) && !e.target.closest('#watchPlus')) endSearch();});
  phone?.addEventListener?.('change',endSearch);
  function leave(to) {
    if (to!==state.view) positions.set(state.view,Math.max(0,window.scrollY));
    restore=to!==state.view ? positions.get(to)||0 : 0;
    window.scrollTo({top:0,left:0,behavior:'instant'});
  }
  function sync(view) {
    if (current===view) return;
    endSearch();
    current=view;
    $('#mobileHeading').textContent=titles[view]||'寰球智投';
    rail.replaceChildren();
    rail.dispatchEvent(new Event('viewchange'));
    for (const [target,label] of (rails[view]||markets)) {
      const button=document.createElement('button');
      button.type='button';
      button.dataset.to=target;
      button.textContent=label;
      if (view===target) button.setAttribute('aria-current','page');
      rail.append(button);
    }
    rail.scrollLeft=0;
    requestAnimationFrame(()=>reveal(rail.querySelector('[aria-current]')));
    cancelAnimationFrame(restoreFrame);
    if (phone?.matches && restore) {
      const target=restore;
      const showAt=()=>window.scrollTo({top:target,left:0,behavior:'instant'});
      // 再次进入已缓存的长页面时，在刷新持仓的滚动锁记录位置前就完成还原。
      showAt();
      restoreFrame=requestAnimationFrame(()=>{if(current===view && !window.scrollY)showAt();});
    }
    restore=0;
  }
  rail.addEventListener('click',e=>{
    const btn=e.target.closest('[data-to]');
    if (!btn) return;
    const target=btn.dataset.to;
    if(target.startsWith('#')) {
      const start=$(target);
      if(!start?.getClientRects().length) {toast('当前暂无该栏目数据','info');return;}
      (start.closest('.panel')||start).scrollIntoView({block:'start'});
      reveal(btn);
    } else if (state.view===target) window.scrollTo(0,0);
    else navigate(target);
  });
  document.addEventListener('click',event=>{
    const button=event.target.closest('.seg button,.fund-subnav button,.battle-tabs button,.paper-pages button,.fund-portfolio-tabs button');
    if (button && phone?.matches) requestAnimationFrame(()=>reveal(button));
  });
  for(const id of ['globalRegionSeg','dataTabSeg','fundSubnav','battleTabs','paperPages','sectorPageSeg','cnIndexSeg','comSeg']) {
    const panes=id==='paperPages'?$('#view-paper'):$('#'+id)?.closest('.view');
    if (!panes) continue;
    swipe(panes,step=>{
      const group=id==='paperPages'?$('.paper-pages'):$('#'+id);
      if (!group || !group.getClientRects().length || $('.overlay') || Math.abs(group.getBoundingClientRect().top)>innerHeight) return;
      const buttons=Array.from(group.querySelectorAll('button:not([disabled]):not([data-goto])')).filter(b=>b.getClientRects().length);
      const idx=buttons.findIndex(b=>b.classList.contains('is-active') || b.getAttribute('aria-pressed')==='true' || b.getAttribute('aria-selected')==='true');
      if (idx>=0 && buttons[idx+step]) buttons[idx+step].click();
    });
  }

  // 分组保存在当前账号的设备设置里；分组的增删不触发模拟盘、不改变自动管理范围。
  // 只在内容确实超过屏宽时固定首列。只跟踪当前页，避免实时行情每行变动都触发布局。
  const tables=new Set();
  function edges(box) {
    const table=box.querySelector('table');
    const first=table?.querySelector('tbody td:first-child:not([colspan])');
    const overflow=box.clientWidth>0 && box.scrollWidth-box.clientWidth>4;
    box.classList.toggle('is-pannable',!!(overflow && first && first.offsetWidth<box.clientWidth*0.55));
    box.classList.toggle('has-right',overflow && box.scrollLeft+box.clientWidth<box.scrollWidth-5);
  }
  if (typeof ResizeObserver==='function') {
    let frame=0;
    const observer=new ResizeObserver(entries=>{
      for(const {target} of entries) {
        // 竖屏滚动后，右侧要为返回顶部留出空间，当前栏目仍应完整可见。
        if (target===rail) { reveal(rail.querySelector('[aria-current]')); continue; }
        const box=target.closest('.table-scroll');
        if(box && tables.has(box)) edges(box);
      }
    });
    observer.observe(rail);
    function scan() {
      frame=0;
      const found=new Set(phone?.matches?document.querySelectorAll('.view.is-active:not(#view-paper) .table-scroll'):[]);
      for (const box of tables) if(!found.has(box)) {
        observer.unobserve(box);
        const table=box.querySelector('table');
        if(table) observer.unobserve(table);
        tables.delete(box);
      }
      for (const box of found) {
        if(!tables.has(box)) {
          tables.add(box); observer.observe(box);
          const table=box.querySelector('table');
          if(table)observer.observe(table);
        }
        edges(box);
      }
    }
    function changed(){ if (!frame)frame=requestAnimationFrame(scan); }
    const changes=new MutationObserver(records=>{
      if(phone?.matches && records.some(r=>r.target.closest?.('.view.is-active')))changed();
    });
    for(const view of document.querySelectorAll('.view')) changes.observe(view,{subtree:true,childList:true});
    rail.addEventListener('click',changed);
    document.addEventListener('scroll',e=>{if(tables.has(e.target))edges(e.target);},{capture:true,passive:true});
    window.addEventListener('resize',changed,{passive:true});
    rail.addEventListener('viewchange',changed);
    changed();
  }
  const groups=()=>Array.isArray(state.settings.watchGroups)
    ? state.settings.watchGroups.filter(g=>g && /^group-[\w-]+$/.test(g.id) && typeof g.name==='string' && Array.isArray(g.ids)):[];
  function fillGroups(selected=scope.value) {
    scope.querySelector('optgroup')?.remove();
    const all=groups();
    if (all.length) {
      const extras=document.createElement('optgroup');
      extras.label='我的分组';
      for(const g of all) extras.append(new Option(g.name,g.id));
      scope.insertBefore(extras,scope.options[1]||null);
    }
    scope.value=selected.startsWith('group-')&&!all.some(g=>g.id===selected)?'all':selected;
  }
  const member=(id,stock)=>groups().find(g=>g.id===id)?.ids.includes(stock)===true;
  function resetFilter(group='all') {
    $('#watchQuery').value='';
    state.watchOrder=null;
    state.watchSortMode=false;
    scope.value=group;
    $('#view-stockwatch').classList.remove('is-filtering');
    $('#watchFind').setAttribute('aria-expanded','false');
    refreshList();
  }
  function groupEditor(id='',secid='') {
    const all=groups(), existing=all.find(g=>g.id===id);
    const selected=new Set([...(existing?.ids||[]),secid]);
    const menu='<div class="modal modal-md shell-sheet-modal phone-group-editor">'+
      '<div class="modal-head"><div class="modal-title"><h2>自选分组</h2></div><button type="button" class="modal-close" data-close aria-label="取消">×</button></div>'+
      '<div class="phone-group-fields"><select aria-label="选择或新建分组" id="groupChoice"><option value="">＋ 新建分组</option>'+
      all.map(g=>'<option value="'+esc(g.id)+'" '+(existing===g?'selected':'')+'>'+esc(g.name)+'</option>').join('')+'</select>'+
      '<input id="groupName" aria-label="分组名称" maxlength="20" placeholder="填写分组名称" value="'+esc(existing?.name||'')+'"></div>'+
      '<div class="phone-group-legend">仅在本机当前账号显示，不改变自动交易的自选范围</div>'+
      '<input type="search" id="groupLookup" placeholder="按股票名或代码查找" aria-label="筛选分组成员">'+
      '<div class="phone-members">'+state.watchlist.map(w=>'<label><input type="checkbox" data-id="'+esc(w.secid)+'" '+(selected.has(w.secid)?'checked':'')+'><strong>'+esc(w.name)+'</strong><span>'+esc(w.code)+'</span></label>').join('')+'</div>'+
      '<div class="modal-actions"><button class="btn" id="groupDelete" '+(existing?'':'hidden')+'>删除分组</button><button type="button" class="btn primary" id="groupSave">保存分组</button></div></div>';
    const root=mountOverlay(menu);
    $('#groupChoice').onchange=e=>groupEditor(e.target.value,secid);
    $('#groupLookup').oninput=e=>{
      const value=e.target.value.toLowerCase().trim();
      root.querySelectorAll('.phone-members label').forEach(l=>{l.hidden=!l.textContent.toLowerCase().includes(value);});
    };
    function commit(next,choice){
      state.settings.watchGroups=next;
      saveSettings();
      fillGroups(choice);
      dismiss();
      resetFilter(choice);
    }
    $('#groupDelete').onclick=()=>{
      if (!existing || !window.confirm('只删除分组“'+existing.name+'”？组内股票仍保留在全部自选。')) return;
      commit(all.filter(g=>g.id!==id),'all');
    };
    $('#groupSave').onclick=()=>{
      const name=$('#groupName').value.trim();
      if (!name || all.some(g=>g.id!==id && g.name===name)) {
        $('#groupName').focus();
        toast(name?'已有同名分组':'请填写分组名称','warn');return;
      }
      const ids=Array.from(root.querySelectorAll('.phone-members input:checked'),el=>el.dataset.id);
      const group={name,ids,id:existing?.id || 'group-'+Date.now().toString(36)};
      commit(existing?all.map(g=>g.id===id?group:g):all.concat(group),group.id);
    };
  }
  function actions(secid) {
    const item=state.watchlist.find(w=>w.secid===secid);
    if (!item) return;
    const menu=[['chart','走势与评分'],['alert','设置预警'],['add','加入分组'],['buy','模拟买入'],['export','导出自选与预警'],['remove','移出自选']];
    const root=mountOverlay('<div class="modal modal-md shell-sheet-modal phone-security-menu">'+
      '<div class="modal-head"><div class="modal-title"><h2>'+esc(item.name)+'</h2><span class="code">'+esc(item.code)+'</span></div>'+
      '<button type="button" class="modal-close" data-close aria-label="关闭操作菜单">×</button></div>'+
      '<div class="phone-action-grid">'+menu.map(([id,name])=>'<button type="button" data-pick="'+id+'">'+name+'</button>').join('')+'</div></div>');
    root.addEventListener('click',e=>{
      const btn=e.target.closest('[data-pick]');
      if(!btn)return;
      e.stopPropagation();
      dismiss();
      const key=btn.dataset.pick;
      if (key==='buy') openPaperBuyFromWatch(secid);
      if (key==='chart' || key==='alert') openStock(secid,item.code,item.name,{alert:key==='alert'});
      if (key==='add') groupEditor(scope.value,secid);
      if (key==='export') exportAll();
      if (key==='remove' && window.confirm('将“'+item.name+'”移出自选？自动策略将停止管理此股，已有仓位仍保留。')) removeWatch(secid);
    });
  }
  function watchStatus(rows) {
    visible=rows.map(r=>r.quote.secid);
    const editing=!!state.watchSortMode;
    $('#watchArrange').textContent=editing?'完成':'调序';
    $('#view-stockwatch').classList.toggle('is-arranging',editing);
    scope.disabled=editing;
    $('#desktopWatchGroups').disabled=editing;
    for(const key of ['#watchGroupBtn','#watchFind','#watchPlus','#watchQuery']) $(key).disabled=editing;
  }
  function browse(secid) {
    const ids=state.view==='stockwatch'?visible:state.watchlist.map(w=>w.secid);
    return ids.includes(secid)?ids.slice():[];
  }
  function forget(secid) {
    const all=groups();
    if (!all.some(g=>g.ids.includes(secid))) return;
    state.settings.watchGroups=all.map(g=>({...g,ids:g.ids.filter(s=>s!==secid)}));
    saveSettings();
  }
  fillGroups();
  $('#watchGroupBtn').addEventListener('click',()=>groupEditor(scope.value));
  $('#desktopWatchGroups').addEventListener('click',()=>groupEditor(scope.value));
  $('#watchFind').addEventListener('click',e=>{
    const show=$('#view-stockwatch').classList.toggle('is-filtering');
    e.currentTarget.setAttribute('aria-expanded',String(show));
    if(show)$('#watchQuery').focus();
    else { $('#watchQuery').value='';refreshList(); }
  });
  $('#watchPlus').addEventListener('click',()=>{search();$('#searchInput').select();});
  $('#watchArrange').addEventListener('click',()=>$('#watchSortBtn').click());
  $('#watchTable').addEventListener('click',e=>{
    if (e.target.closest('[data-watch-reset]')) return resetFilter();
    const sort=e.target.closest('[data-watch-rank]');
    if (!sort || state.watchSortMode) return;
    state.watchOrder=nextOrder(state.watchOrder,sort.dataset.watchRank);
    refreshList();
    const table=$('#watchTable .table-scroll');
    if (table) table.scrollTop=0;
    $('#watchTable [data-watch-rank="'+sort.dataset.watchRank+'"]')?.focus({preventScroll:true});
  });
  return {sync,leave,watchStatus,actions,browse,member,search,endSearch,forget,resetFilter};
}
