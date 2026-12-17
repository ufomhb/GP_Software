'use strict';

// 观察窗口只发只读挑战。离开、切换账号、后台挂起都会废弃未返回的请求。
window.mountWitness = function (ui) {
  const $=ui.$;
  const url='/api/admin/switch/witness';
  const body=$('#witnessView'), refresh=$('#witnessRefresh'), stamp=$('#witnessStamp');
  if (!body || !refresh) return null;
  const names={start:'启动',stop:'停止',restart:'重启'};
  const phases={created:'已创建',running:'运行中',exited:'已停止',restarting:'重启中',paused:'已暂停',dead:'异常'};
  const labels={healthy:'通过',starting:'启动检查中',unhealthy:'未通过'};
  const node=k=>k==='nas'?'NAS':k==='imac'?'iMac':'—';
  let timer, countdown, seq=0, current=null, pending=false;
  const field=(label,value,kind='')=>`<div class="admin-kv"><span>${ui.esc(label)}</span><b class="${kind}">${ui.esc(value)}</b></div>`;
  const badge=(text,kind='admin')=>`<span class="admin-badge ${kind}">${ui.esc(text)}</span>`;
  const stat=(label,text,sub)=>`<div><span>${ui.esc(label)}</span><b>${ui.esc(text)}</b><small>${ui.esc(sub)}</small></div>`;
  const time=t=>t?ui.dateTime(t):'—';
  const ageOf=t=>t?ui.age(Math.max(0,(current.at-t)/1000)):'未收到';
  const clock=t=>t?new Date(t).toLocaleTimeString('zh-CN',{hour12:false,timeZone:'Asia/Hong_Kong'}):'—';

  function machines(c) {
    return ['nas','imac'].map(id=>{
      const a=c.agents?.[id] || {};
      const aligned=a.online && a.aligned;
      const offset=Number.isFinite(a.offset)?(a.offset/1000).toFixed(2)+' 秒':'—';
      const health=!c.reachable?'无法查询':!a.at?'待上报':!a.online?'心跳超时':!aligned?'身份不符':'在线';
      const role=a.role==='active'?'主机':a.role==='standby'?'备机':'待确认';
      return `<section><div class="wa-node"><b>${node(id)}</b>${badge(health,aligned?'ok':a.at?'fail':'user')}</div>
        <div class="wa-role">${role}${a.epoch?' · 第 '+ui.esc(a.epoch)+' 代':''}</div>
        <div>守卫心跳　${ui.esc(ageOf(a.at))}</div>
        <div class="${Math.abs(a.offset)>=3000?'wa-drift':''}">请求时差　${ui.esc(offset)}</div></section>`;
    }).join('');
  }
  function backups(c) {
    const peer=c.agents?.[c.holder==='nas'?'imac':'nas'];
    const compared=peer?.online && peer.aligned && c.match && c.registered && c.fresh;
    const same=compared && peer.copyAt===c.registered && peer.identical===true;
    const mismatch=compared && peer.copyAt===c.registered && peer.identical===false;
    const text=!c.reachable?'无法查询':!c.registered?'等待主机登记':!c.fresh?'主机快照超时':
      !peer?.online?'等待备机心跳':!compared?'等待代次一致':!peer.copyAt?'备机尚未核验':
      same?'摘要一致':mismatch?'摘要不一致':peer.copyAt>c.registered?'等待主机更新':'等待同步';
    return `<div class="wa-heading"><h3>快照核对</h3>${badge(text,same?'ok':mismatch||c.registered&&!c.fresh?'fail':'super')}</div>
      ${field('主机登记',time(c.registered))}${field('备机副本',time(peer?.copyAt))}
      ${field('新鲜度上限',Math.floor(current.maxAge/1000)+' 秒')}
      <p class="admin-note">只有生成时间相同的两份快照才比较 SHA-256。${mismatch?'请暂停交接，并核对两端的备份。':'同步期间两端日期可能暂时不同。'}</p>`;
  }
  function commands(data) {
    const info=data.container;
    const status=info ? phases[info.status] || '未知' : data.canInspect?'核验失败':'只读';
    const controls=ui.superUser() && info?.actions;
    const buttons=controls ? ['start','restart','stop'].filter(op=>info.actions.includes(op))
      .map(op=>`<button type="button" data-witness="${op}" class="admin-btn ${op==='stop'?'danger':''}"${data.busy?' disabled':''}>${names[op]}容器</button>`).join(''):'';
    const note=!data.canInspect?'此节点只读。请在 NAS 后台或已接入的 Windows 部署端管理。':
      !info?'无法确认容器身份和权限，请在 NAS 核实登记。':!ui.superUser()?'管理员只读。容器操作需要超级管理员权限。':
      data.busy?'有维护任务正在进行或已禁用操作。':!buttons?'当前状态不允许操作。':'所有操作需要确认，并记入用户管理中的登录记录。';
    return `<article class="admin-card wa-commands">
        <div class="wa-heading"><h3>容器管理</h3>${badge(status,info?.status==='running'?'ok':'user')}</div>
        ${info ? field('Docker 健康检查',labels[info.health] || '待检查')+field('上次启动',time(info.started)) : ''}
        ${field('证书有效期至',time(data.certUntil),data.certUntil-data.at<30*86400000?'bad':'')}
        <p class="admin-note">${note}</p>
        ${buttons?`<div class="admin-actions">${buttons}</div>`:''}</article>`;
  }

  function render(data) {
    current=data;
    stamp.textContent='更新于 '+clock(data.at);
    if (!data.configured) {
      body.innerHTML=`<article class="admin-card"><div class="wa-heading"><h3>仲裁服务</h3>${badge(data.unavailable?'无法访问 NAS':'未接入','user')}</div>
        <p class="admin-note">${data.unavailable?'请检查本机的 NAS 部署连接。':'此实例尚未绑定仲裁策略。请在宿主机完成双端预检后接入。'}页面不会自动初始化仲裁或修改角色。</p></article>`;
      return;
    }
    const c=data.check || {}, local=data.placement==='nas-docker', strict=data.mode==='enforce';
    const remaining=Math.max(0,Math.ceil((c.until-data.at)/1000));
    const lease=!c.reachable?'—':!c.until?'未签发':remaining?remaining+' 秒':'已过期';
    const healthy=c.reachable && c.match && data.stable && !c.fenced;
    const status=!c.reachable?'无法连接':!c.match?'代次不符':!data.stable?'角色不符':c.fenced?'已隔离':'签名通过';
    const rule=local?'容器与 NAS 共用主机。NAS 整机离线时，iMac 保持待命。容器停机不影响现有写入许可。':
      strict?'写入依赖有效租约。'+(data.autoCapable?'非计划接管还须核对独立隔离证明和快照。':'缺少独立隔离凭据，仅允许计划交接。'):
      '只核对两端状态，不签发非计划接管许可。';
    const notices=[];
    if (!healthy) notices.push(!c.reachable?'本次未收到有效签名，请检查服务、证书和两端时间。':'本机与仲裁记录不一致或已隔离，请暂停交接。');
    if (c.reachable && (!remaining || strict && remaining<=20)) notices.push(strict?'租约已进入停写保护期或尚未签发。':'观察租约尚未生效或已到期，请核对主机守卫。');
    if (Object.values(c.agents || {}).some(a=>a.online && Math.abs(a.offset)>=3000))
      notices.push('守卫请求时差接近 5 秒限制，可能影响验签。请核对两端校时和网络。');
    if (data.certUntil && data.certUntil-data.at<30*86400000) notices.push('证书即将到期或已失效，请安排更新。');
    body.innerHTML=`<article class="admin-card wa-hero">
      <div class="wa-heading"><h3>${local?'NAS · Docker':'外部仲裁器'}</h3>${badge(status,healthy?'ok':'fail')}</div>
      <div class="wa-stats">
        ${stat('运行模式',strict?'强制':local?'同机观察':'观察',data.autoCapable?'需要隔离回执':'禁止自动接管')}
        ${stat('写入许可',node(data.holder),'本机记录 · 第 '+data.epoch+' 代')}
        ${stat(strict?'租约剩余':'观察租约',lease,c.reachable?'到期 '+clock(c.until):'等待核验')}
      </div>
      <p class="wa-rule">${rule}</p>${notices.map(text=>`<p class="wa-notice" role="alert">${ui.esc(text)}</p>`).join('')}
    </article>
    ${local ? `<article class="admin-card">
      <div class="wa-heading"><h3>守卫心跳</h3><span>每分钟上报</span></div>
      <div class="wa-nodes">${machines(c)}</div>
      <p class="admin-note">请求时差为仲裁器收件时间减去守卫签名时间，包含网络耗时。连续 3 分钟没有上报时显示超时。</p>
    </article>
    <div class="wa-detail"><article class="admin-card">${backups(c)}</article>${commands(data)}</div>` : ''}`;
  }
  function stop() {
    clearInterval(countdown);
    clearTimeout(timer);
    seq++;
    current=null;
    refresh.disabled=false;
    body.replaceChildren();
    stamp.textContent='';
  }
  async function load() {
    if (pending || !ui.active() || document.hidden) return;
    clearTimeout(timer);
    clearInterval(countdown);
    const mine=++seq;
    refresh.disabled=true;
    if (!current) stamp.textContent='正在核验…';
    try {
      const result=await ui.api(url,24000);
      if (mine===seq && ui.active()) {
        render(result);
        const remaining=result.check?.until-result.at;
        const tag=body.querySelector('.wa-stats > div:last-child b');
        if (remaining>0 && tag) {
          const start=performance.now();
          countdown=setInterval(()=>{
            if (seq!==mine || !ui.active()) { clearInterval(countdown); return; }
            const seconds=Math.ceil((remaining-performance.now()+start)/1000);
            tag.textContent=seconds>0?seconds+' 秒':'已过期';
            if (seconds<=0 || (result.mode==='enforce' && seconds<=20 && remaining>20000)) {
              clearInterval(countdown);
              load();
            }
          },1000);
        }
      }
    } catch(e) {
      if (mine!==seq || !ui.active()) return;
      current=null;
      stamp.textContent='读取失败';
      body.innerHTML=`<article class="admin-card"><p class="wa-notice" role="alert">${ui.esc(e.message)}</p></article>`;
    } finally {
      if (mine===seq) {
        refresh.disabled=false;
        if (ui.active() && !document.hidden) timer=setTimeout(load,30000);
      }
    }
  }
  body.addEventListener('click',async e=>{
    const op=e.target.closest('[data-witness]')?.dataset.witness, info=current?.container;
    if (pending || !ui.active() || !Object.hasOwn(names,op) || !ui.superUser() || !info?.actions?.includes(op) || current.busy) return;
    const impact=op==='stop'?'心跳和快照核验会暂停，直到手动启动。':op==='restart'?'重启期间核验会短暂中断。':'启动后会恢复接收守卫心跳。';
    if (!window.confirm('确认'+names[op]+' NAS 仲裁观察容器？\n'+impact+'\n不会切换主备，也不会开启自动接管。')) return;
    const mine=++seq;
    pending=true;
    clearInterval(countdown);
    clearTimeout(timer);
    refresh.disabled=true;
    body.querySelectorAll('button').forEach(b=>{ b.disabled=true; });
    stamp.textContent='正在'+names[op]+'…';
    try {
      await ui.apiPost(url,{action:op,revision:info.revision,confirm:true},45000);
      if (mine===seq && ui.active()) ui.toast('观察容器已'+names[op],'ok');
    } catch(e) {
      if (mine===seq && ui.active()) ui.toast(e.message,'err');
    } finally {
      pending=false;
      if (ui.active()) await load();
    }
  });
  refresh.addEventListener('click',load);
  document.addEventListener('visibilitychange',()=>{
    if (ui.active()) { if (document.hidden) stop(); else load(); }
  });
  return {load,stop};
};
