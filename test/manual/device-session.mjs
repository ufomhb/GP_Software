#!/usr/bin/env node
// 真机验收的临时入口。默认只监听回环，手机永远拿不到测试后端的登录 cookie。
// LAN 模式必须显式提供本机私有网卡地址，仅允许同子网。没有公网转发或常驻任务。
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { startApp,bootstrapAdmin } from '../helpers/app.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
const version=JSON.parse(fs.readFileSync(path.resolve(here,'../../package.json'))).version;
const secret=()=>crypto.randomBytes(32).toString('base64url');
const assets=/^\/(?:css|js|vendor|icons|fonts)\/[a-zA-Z0-9_./-]+\.(?:css|js|woff2?|png|svg|ico)$/;
const reads=new Set(('auth/me health portfolio portfolio/health quotes watchlist overview us us/minutes sector-confirm sector/constituents sector/members sectors sectors/period '+
  'stock stock/news distribution rank flow market/turnover screener screener/score search advice calendar csi300-ratio index-compare index-periods intraday kline hk/kline hk/minute hk/quote hk/quotes '+
  'ten-day timeline ladder longhu longhu/seats longhu/stock metals/intraday money-moves news changelog ui/config battle f10 strategy/performance alerts alerts/all fund-alerts '+
  'funds/board funds/compare funds/daily-proxy funds/detail funds/distribution funds/flow funds/hot funds/intraday-series funds/metrics funds/open-flow funds/pnl-series funds/search funds/sector-flow '+
  'funds/stock-detail funds/stock-rank funds/theme funds/themes funds/warnings funds/watch paper paper/alerts paper/flow paper/pnl paper/ranking paper/review paper/statement')
  .split(' ').map(p=>'/api/'+p));
const views='dashboard china global us commodities sectors funds strategy data fundwatch stockwatch paper'.split(' ');
const slots=['iphone','android'];
const privateIP=ip=>/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
const integer=ip=>ip.split('.').reduce((sum,v)=>(sum<<8)+Number(v),0);
function permitted(host) {
  if (host==='127.0.0.1') return ip=>ip===host;
  const net=Object.values(os.networkInterfaces()).flat().find(n=>!n.internal && n.family==='IPv4' && n.address===host);
  if (!net || !privateIP(host)) throw new Error('仅可选择本机私有网络地址');
  return ip=>privateIP(ip) && ((integer(ip)^integer(host)) & integer(net.netmask))===0;
}

function send(res,status,content='',type='text/plain; charset=utf-8',extra={}) {
  res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','Referrer-Policy':'no-referrer',
    'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY',
    'Content-Security-Policy':"default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    ...extra});
  res.end(content);
}
async function json(req,limit) {
  const size=Number(req.headers['content-length']);
  if (req.headers['content-type']!=='application/json' || !Number.isInteger(size) || size<2 || size>limit) throw new Error('bad body');
  const chunks=[];for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString());
}
function summary(data,slot,completed,automation) {
  const bounded=(v,max=10000)=>Number.isInteger(v) && v>=0 && v<=max ? v : 0;
  const flags=o=>Object.fromEntries(['touch','keyboard','landscape','portrait','background','swipe','modal','paper'].map(k=>[k,o?.[k]===true]));
  const actions=['watch','detail','fund','paper','rotate','resume'].map(k=>[k,['pass','fail'].includes(data.manual?.[k])?data.manual[k]:'pending']);
  const observed=flags(data.events);
  const checks=views.map(view=>{
    const r=data.checks?.find(v=>v.view===view);
    return {view,ok:r?.ok===true && Number.isInteger(r?.overflow) && r.overflow>=0 && r.overflow<=1,width:bounded(r?.width),overflow:bounded(r?.overflow),
      readyMs:bounded(r?.readyMs,120000)};
  });
  const match=data.browser===(slot==='iphone'?'iPhone Safari':'Android Chrome');
  const errors=Number.isInteger(data.errors) && data.errors>=0 ? Math.min(data.errors,10000) : 1;
  const manualDone=actions.every(([,result])=>result!=='pending');
  const evidence=!automation && match && Object.values(observed).every(Boolean) && manualDone && data.declared===true && completed;
  return {version,slot,at:new Date().toISOString(),environment:match?data.browser:'未匹配指定浏览器',
    realDevice:automation?'浏览器模拟，禁止计入真机验收':evidence?'操作人确认，待复核':'尚未确认',
    automation,completed,checks,errors,observed,
    manual:Object.fromEntries(actions),readyForReview:evidence && !errors && checks.every(v=>v.ok && v.width>0 && v.overflow<=1)
      && actions.every(([,result])=>result==='pass')};
}

async function createDemo() {
  const invite=secret();
  const app=await startApp({mode:'sqlite',env:{ALLOW_REGISTER:'1',INVITE_CODE:invite,GP_SWITCH_DISABLE:'1',GP_IMAC_DISABLE:'1',
    GP_PAPER_INDUSTRY_DISABLE:'1',GP_PAPER_HOURS_DISABLE:'0',GP_ROLE_FILE:'',GP_HOST_STATUS_FILE:'',
    GP_INSTANCE:'',GP_WRITER_DIR:'',GP_WRITER_HOME:'',GP_REQUIRE_WRITER:'',GP_REQUIRE_WITNESS:''}});
  try {
    await bootstrapAdmin(app,'ownerqa',secret());
    const user=app.client();
    const created=await user.post('/api/auth/register',{username:'phoneqa',password:secret(),invite});
    if (created.status!==200 || (await user.get('/api/admin/strategy')).status!==403)
      throw new Error('无法建立普通测试账号');
    const watchlist=['1.600519','0.000001','1.600036','0.300750','1.600000','0.002594',
      '1.601318','1.600900','0.000858','0.000333','1.601398','1.600309']
      .map((secid,i)=>({secid,code:secid.slice(2),name:'演示样本'+(i+1)}));
    const funds=['510300','510500','159915'].map((code,i)=>({code,name:'演示基金'+(i+1)}));
    const holdings=Object.fromEntries(funds.map(({code},i)=>[code,{shares:100*(i+1),cost:3,addedAt:Date.now()-75*86400000}]));
    const r=await user.post('/api/portfolio',{watchlist,funds,holdings});
    if (r.status!==200 || r.body?.conflict) throw new Error('无法初始化隔离数据');
    return {app,cookie:user.cookie};
  } catch (e) {await app.stop();throw e;}
}

export async function deviceSession({host='127.0.0.1',minutes=30,onReport=()=>{},backend=createDemo}={}) {
  const allow=permitted(host);
  if (!Number.isInteger(minutes) || minutes<1 || minutes>90) throw new Error('有效期须为 1 到 90 分钟');
  const {app,cookie}=await backend();
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(app.base)) {await app.stop();throw new Error('必须使用隔离后端');}
  const tokens=new Map(slots.map(s=>[secret(),s]));
  const clients=new Map();
  let origin='',closed=false;
  const expires=Date.now()+minutes*60000;
  const handle=async(req,res)=>{
    const deny=()=>send(res,403,'入口无效、已使用或已过期');
    if (closed || Date.now()>=expires || !allow(req.socket.remoteAddress) || 'http://'+req.headers.host!==origin ||
      !req.url.startsWith('/') || req.url.length>5000 || /[\\#]/.test(req.url) || req.url.startsWith('//')) return deny();
    const u=new URL(req.url,origin), p=u.pathname;
    if (u.origin!==origin || p.includes('%') || p.includes('..') || (req.headers.origin && req.headers.origin!==origin)) return deny();
    if (req.method==='GET' && p==='/pair') return send(res,200,fs.readFileSync(path.join(here,'device-pair.html')),'text/html; charset=utf-8');
    if (req.method==='GET' && p==='/device-pair.js') return send(res,200,fs.readFileSync(path.join(here,'device-pair.js')),'text/javascript');
    if (req.method==='POST' && req.headers.origin!==origin) return deny();
    if (p==='/pair' && req.method==='POST') {
      const {token,automated}=await json(req,160);
      const slot=tokens.get(token);
      if (!slot) return deny();
      tokens.delete(token);
      const session=secret();
      clients.set(session,{slot,requests:0,automation:automated!==false});
      return send(res,200,JSON.stringify({slot}),'application/json',{
        'Set-Cookie':'gp_mobile_qa='+session+'; HttpOnly; Path=/; SameSite=Strict; Max-Age='+Math.floor((expires-Date.now())/1000)});
    }
    const id=/(?:^|; *)gp_mobile_qa=([\w-]{43})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    const client=clients.get(id);
    if (!client || ++client.requests>3500) return deny();
    if (p==='/device-check.js' && req.method==='GET')
      return send(res,200,fs.readFileSync(path.join(here,'device-check.js')),'text/javascript; charset=utf-8');
    if (req.method==='POST' && p==='/__qa/report') {
      const data=await json(req,8000);
      client.automation ||= data.automated!==false;
      const report=summary(data,client.slot,data.completed===true,client.automation);
      onReport(report);
      if (report.completed) clients.delete(id);
      return send(res,200,JSON.stringify({ok:true,ready:report.readyForReview}),'application/json');
    }
    // 行情源配置不对外。刷新模拟盘时让前端直接取只读账户，不触发撮合。
    if (req.method==='GET' && p==='/api/source/status') return send(res,200,'{"ok":true,"capabilities":[]}','application/json');
    if (req.method==='POST' && p==='/api/paper/sweep') return send(res,200,'{"ok":true,"skipped":true}','application/json');
    if (req.method==='POST' && p==='/api/activity/ping') return send(res,200,'{"ok":true}','application/json');
    if (req.method!=='GET' || !(p==='/' || p==='/index.html' || assets.test(p) || reads.has(p))) return deny();
    if (/https?:|file:|\\|\/\//i.test(decodeURIComponent(u.search))) return deny();
    const response=await fetch(app.base+p+u.search,{headers:{cookie},redirect:'error',signal:AbortSignal.timeout(30000)});
    const type=response.headers.get('content-type') || 'application/octet-stream';
    if (p==='/' || p==='/index.html') {
      const html=(await response.text()).replace(/<script>\s*\/\/ PWA：[\s\S]*?<\/script>/,'')
        .replace(/<link rel="manifest"[^>]+>/,'').replace('</head>',
          '<script src="/device-check.js" defer></script></head>');
      return send(res,200,html,'text/html; charset=utf-8');
    }
    if (p==='/api/auth/me' || p==='/api/portfolio') {
      const payload=await response.json();
      if(payload.user) payload.user={id:payload.user.id,username:'phoneqa',role:'user',primary:false};
      return send(res,200,JSON.stringify(payload),'application/json');
    }
    return send(res,response.status,Buffer.from(await response.arrayBuffer()),type);
  };
  const server=http.createServer((req,res)=>handle(req,res).catch(()=>{if(!res.headersSent)send(res,400,'测试请求未完成');else res.destroy();}));
  server.requestTimeout=35000;
  server.maxConnections=64;
  try {
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,host,resolve);});
    origin='http://'+host+':'+server.address().port;
  } catch (err) {await app.stop();throw err;}
  async function close() {
    if(closed)return;
    closed=true;tokens.clear();clients.clear();clearTimeout(timeout);
    const drained=new Promise(r=>server.close(r));
    server.closeAllConnections();
    await drained;
    await app.stop();
  }
  const timeout=setTimeout(()=>close().catch(()=>{process.exitCode=1;}),minutes*60000);
  return { close,origin,expires,links:Object.fromEntries([...tokens].map(([token,slot])=>[slot,origin+'/pair#'+token])) };
}

async function main(args) {
  const arg=prefix=>args.find(v=>v.startsWith(prefix))?.slice(prefix.length);
  const host=arg('--trusted-lan=') || '127.0.0.1';
  const minutes=Number(arg('--minutes=') || '30');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gp-phone-check-'));
  const entry=path.join(dir,'open.html');
  const session=await deviceSession({host,minutes,onReport:r=>{
    const result=path.join(dir,r.slot+'.json');
    fs.writeFileSync(result,JSON.stringify(r,null,2)+'\n',{mode:0o600});
    console.log(r.slot,r.completed?'已提交':'已保存进度',result);
  }});
  const clear=()=>{
    for(const name of ['open.html','iphone.png','android.png']) {
      const file=path.join(dir,name);
      if(fs.existsSync(file))fs.unlinkSync(file);
    }
  };
  process.once('exit',clear);
  for(const sig of ['SIGINT','SIGTERM'])process.once(sig,async()=>{await session.close();clear();});
  const parts=[];
  for(const [slot,link] of Object.entries(session.links)) {
    const qr=spawnSync(process.env.PYTHON || 'python',['-B','-c',
      'import sys,qrcode;qrcode.make(sys.stdin.read()).save(sys.argv[1])',path.join(dir,slot+'.png')],
      {windowsHide:true,input:link,stdio:['pipe','ignore','ignore'],timeout:8000});
    parts.push('<section><h2>'+slot+'</h2>'+(qr.status===0 ? '<img width="280" src="'+slot+'.png"><br>' : '')+
      '<a href="'+link+'">复制本机一次性入口</a></section>');
  }
  fs.writeFileSync(entry,'<!doctype html><meta charset="utf-8"><title>寰球智投 · 手机验收</title>'+
    '<style>body{font:18px system-ui;background:#eef3f9;color:#132639;text-align:center;padding:28px}section{display:inline-block;margin:20px;padding:22px;background:white;border-radius:16px}a{color:#0659a4}</style>'+
    '<h1>寰球智投 · 手机验收</h1><p>仅供授权的测试手机使用。每个入口限用一次，'+minutes+' 分钟后关闭。</p>'+
    (host==='127.0.0.1'?'<p>当前仅限本机，手机需使用 USB 端口转发。</p>':'<p>仅限同一受信任的局域网。</p>')+parts.join(''),{mode:0o600});
  console.log('请在本机打开',entry,'端口',new URL(session.origin).port,'有效期至',new Date(session.expires).toLocaleString());
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url)
  main(process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=1;});
