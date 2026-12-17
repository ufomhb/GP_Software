'use strict';
(() => {
  // 仅由一次性验收入口注入。禁止输出账号、输入内容、完整 UA、URL 或设备标识。
  const slot = sessionStorage.getItem('qaHandset');
  if (!['iphone','android'].includes(slot)) return;
  const $ = sel=>document.querySelector(sel);
  const ua=navigator.userAgent;
  const browser=/iPhone/.test(ua)&&/Version\/.*Safari/.test(ua)&&!/CriOS|FxiOS|EdgiOS/.test(ua)
    ? 'iPhone Safari' : /Android/.test(ua)&&/Chrome\//.test(ua)&&!/EdgA|SamsungBrowser|; wv/.test(ua)
    ? 'Android Chrome' : '其他';
  const state={browser,automated:navigator.webdriver===true,checks:[],errors:0,events:{},manual:{}};
  const events=state.events;
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  const views='dashboard china global us commodities sectors funds strategy data fundwatch stockwatch paper'.split(' ');
  const names='全景 沪深 全球 美股 期货 板块 基金 持仓策略 数据中心 自选基金 自选股 模拟盘'.split(' ');
  const tasks=[
    ['watch','自选股','点搜索框，确认键盘没有挡住输入框。收起后切换排序，再恢复原顺序。','stockwatch'],
    ['detail','个股详情','点自选股名称，左右滑动切换股票，确认图和名称同步，再关闭。','stockwatch'],
    ['fund','自选基金','打开持仓和体检。横滑到明细末列，离开后返回，检查滚动位置。','fundwatch'],
    ['paper','模拟盘','在资产摘要左右滑动，检查持仓、委托、成交切换正常。请勿输入交易指令。','paper'],
    ['rotate','旋转屏幕','暂时解除竖屏锁定，在自选页横放手机再转回，检查导航与安全区。','stockwatch'],
    ['resume','恢复页面','将浏览器切到后台，再回到前台。确认页面可滚动、行情可刷新。','dashboard'],
  ];
  let checking=true,hidden=false,startTouch=null;
  const shell=document.createElement('div');
  shell.id='deviceQa';
  document.body.appendChild(shell);
  const shadow=shell.attachShadow({mode:'open'});
  shadow.innerHTML=`<style>
  :host{font:15px/1.6 system-ui;color:#edf4ff}
  *{box-sizing:border-box}
  button,select{font:inherit;color:inherit;background:#172940;border:1px solid #446687;padding:9px 14px;border-radius:10px;min-height:44px}
  button:disabled{opacity:.6}
  .main{background:#62dcff;color:#07213a;font-weight:700;border:0}
  #toggle{touch-action:none;position:fixed;right:10px;bottom:calc(80px + env(safe-area-inset-bottom));z-index:2147483646;box-shadow:0 3px 16px #06122455}
  aside{position:fixed;inset:0;z-index:2147483647;background:#071324cc;display:grid;align-items:end}
  article{width:min(100%,560px);margin:auto auto 0;max-height:90vh;max-height:90dvh;overflow:auto;background:#102037;
    border:1px solid #395675;border-radius:18px 18px 0 0;padding:18px 16px calc(18px + env(safe-area-inset-bottom));overscroll-behavior:contain}
  [hidden]{display:none!important}
  h2{font-size:20px;margin:0}p{margin:5px 0 10px;color:#c2d7ee}header,footer,section>div{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:9px}
  section{border-top:1px solid #304965;padding:10px 0}section p{font-size:14px}select{padding:7px}
  input{width:20px;height:20px;vertical-align:middle}label{display:block;margin:10px 0}
  .notice{color:#ffd380;overflow-wrap:anywhere}small{color:#aac7ee}
  </style><button id="toggle" class="main">检查中</button><aside hidden>
  <article><header><h2>手机验收</h2><button id="hide">返回页面</button></header>
  <p id="stats"></p><p id="need" class="notice"></p>
  <div id="tasks"></div>
  <label><input id="real" type="checkbox"> 我使用的是指定的真实手机，已按实际体验勾选</label>
  <footer><button id="retry">重查布局</button><button id="done" class="main">提交检查</button></footer>
  <p role="status" id="status"></p></article></aside>`;
  const ui=sel=>shadow.querySelector(sel);
  const toggle=ui('#toggle'),panel=ui('aside'),result=ui('#status');
  const expected=slot==='iphone'?'iPhone Safari':'Android Chrome';
  if (state.automated) {
    ui('h2').textContent='浏览器模拟预检';
    ui('#real').disabled=true;
    ui('#real').closest('label').textContent='本次为自动化预检，不计入真机验收。';
  }
  let manual=false;
  function display() {
    ui('#stats').textContent=expected+' · 通过 '+state.checks.filter(v=>v.ok).length+'/12 组布局 · 脚本异常 '+state.errors+' 次';
    const missing=[['touch','触屏'],['keyboard','输入框'],['portrait','竖屏'],['landscape','横屏'],['swipe','左右滑动'],
      ['modal','个股详情'],['paper','模拟盘'],['background','后台恢复']].filter(([k])=>!events[k]).map(([,name])=>name);
    const bad=state.checks.filter(v=>!v.ok).map(v=>names[views.indexOf(v.view)]);
    ui('#need').textContent=[browser!==expected?'浏览器未匹配，不能确认真机':'',missing.length?'待观察 '+missing.join('、'):'',
      bad.length?'需排查 '+bad.join('、'):''].filter(Boolean).join('。');
  }
  function jump(view) {
    $('.nav-tab[data-view="'+view+'"]')?.click();
  }
  function size() {
    if(!manual)return;
    // Safari 屏幕转向时，视口和媒体查询的更新可能不同步。排除键盘收起、输入时的伪横屏。
    if (!document.activeElement?.matches('input,textarea,[contenteditable]')) {
      if (innerWidth>540 && innerWidth>innerHeight && matchMedia('(orientation: landscape)').matches)
        events.landscape=true;
      if (innerWidth<innerHeight && matchMedia('(orientation: portrait)').matches) events.portrait=true;
    }
    display();
  }
  const resample=()=>{size();requestAnimationFrame(size);setTimeout(size,240);};
  addEventListener('resize',resample);
  addEventListener('orientationchange',resample);
  window.visualViewport?.addEventListener('resize',resample);
  addEventListener('error',e=>{if(e instanceof ErrorEvent)state.errors++;});
  addEventListener('unhandledrejection',()=>state.errors++);
  document.addEventListener('visibilitychange',()=>{
    if(!manual)return;
    if (document.hidden) hidden=true;
    else if(hidden){events.background=true;display();}
  });
  document.addEventListener('focusin',e=>{
    if(manual && e.isTrusted && e.target?.matches('input[type=search],input[type=text]'))events.keyboard=true;
  });
  document.addEventListener('touchstart',e=>{
    if(!manual || !e.isTrusted || e.target===shell || e.touches.length!==1)return;
    events.touch=true;
    startTouch=[e.touches[0].clientX,e.touches[0].clientY];
    if (e.target.closest('#view-paper')) events.paper=true;
  },{passive:true,capture:true});
  document.addEventListener('touchcancel',()=>{startTouch=null;},{passive:true,capture:true});
  document.addEventListener('touchend',e=>{
    if(manual && e.isTrusted && startTouch!==null && !e.touches.length && e.changedTouches.length) {
      const dx=Math.abs(e.changedTouches[0].clientX-startTouch[0]);
      const dy=Math.abs(e.changedTouches[0].clientY-startTouch[1]);
      if (dx>64 && dx>2.5*dy) events.swipe=true;
    }
    startTouch=null;
  },{passive:true,capture:true});
  const observer=new MutationObserver(()=>{
    if (manual && $('#overlayRoot .modal-stock'))events.modal=true;
  });
  const root=$('#overlayRoot');
  if(root)observer.observe(root,{childList:true,subtree:true});
  async function report(completed=false) {
    const response=await fetch('/__qa/report',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...state,declared:ui('#real')?.checked===true && !state.automated,completed})});
    if (!response.ok)throw new Error();
    return response.json();
  }
  function save() { report().catch(()=>{result.textContent='未能保存进度，请检查网络和有效期。';}); }
  for(const [key,name,tip,view] of tasks) {
    const row=document.createElement('section');
    row.innerHTML='<p>'+tip+'</p><div><button type="button">去'+name+'</button><select aria-label="'+name+'验收">'+
      '<option value="">待核对</option><option value="pass">通过</option><option value="fail">有问题</option></select></div>';
    row.querySelector('button').onclick=()=>{panel.hidden=true;jump(view);};
    row.querySelector('select').onchange=e=>{state.manual[key]=e.target.value;save();};
    ui('#tasks').appendChild(row);
  }
  let drag=null,dragged=false;
  toggle.addEventListener('pointerdown',e=>{
    if (checking)return;
    const r=toggle.getBoundingClientRect();
    drag={x:e.clientX,y:e.clientY,dx:e.clientX-r.left,dy:e.clientY-r.top};
    dragged=false;
    toggle.setPointerCapture(e.pointerId);
  });
  toggle.addEventListener('pointermove',e=>{
    if(!drag || (!dragged && Math.hypot(e.clientX-drag.x,e.clientY-drag.y)<6))return;
    dragged=true;
    Object.assign(toggle.style,{right:'auto',bottom:'auto',
      left:Math.max(5,Math.min(innerWidth-toggle.offsetWidth-5,e.clientX-drag.dx))+'px',
      top:Math.max(5,Math.min(innerHeight-toggle.offsetHeight-5,e.clientY-drag.dy))+'px'});
  });
  toggle.addEventListener('lostpointercapture',()=>{drag=null;});
  addEventListener('resize',()=>toggle.removeAttribute('style'));
  toggle.onclick=()=>{if(!checking && !dragged){display();panel.hidden=false;}};
  ui('#hide').onclick=()=>{panel.hidden=true;};
  ui('#done').onclick=async()=>{
    if (tasks.some(([k])=>!state.manual[k])) {result.textContent='请逐项记录通过或者有问题。';return;}
    ui('#done').disabled=true;
    try {
      const r=await report(true);
      ui('article').textContent=r.ready?'验收记录已提交，等待复核。可以关闭此页。':'已提交待核查的记录。可以关闭此页。';
      observer.disconnect();
    } catch { result.textContent='提交失败，请检查网络或重新配对。';ui('#done').disabled=false; }
  };
  async function run() {
    panel.hidden=true;checking=true;manual=false;toggle.disabled=true;
    state.checks=[];
    for(let i=0;i<views.length;i++) {
      const view=views[i];
      toggle.textContent='检查 '+(i+1)+' / 12';
      const start=performance.now();
      jump(view);
      for(let j=0;j<45 && !$('#view-'+view+'.is-active');j++)await wait(100);
      await wait(480);
      const page=$('#view-'+view+'.is-active');
      const doc=document.documentElement;
      const overflow=Math.max(0,doc.scrollWidth-doc.clientWidth);
      const readyMs=Math.round(performance.now()-start);
      const nav=$('#mobileTabs')?.getBoundingClientRect();
      const ok=!!(page?.getBoundingClientRect().width && doc.clientWidth>0 && overflow<=1 && nav?.width && nav.right<=innerWidth+1);
      state.checks.push({view,ok,width:doc.clientWidth,overflow,readyMs});
    }
    jump('stockwatch');
    checking=false;manual=true;toggle.disabled=false;toggle.textContent='验收';size();
    panel.hidden=false;
    save();
  }
  ui('#retry').onclick=run;
  (async()=>{
    for(let j=0;j<120 && !$('#view-stockwatch.is-active #watchTable tbody tr');j++)await wait(150);
    await run();
  })();
})();
