// 手动回归。只在新建的测试实例内写入模拟自选，测试会话只经标准输入传递。
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {startApp,bootstrapAdmin} from '../helpers/app.mjs';

const app=await startApp({mode:'sqlite',env:{
  GP_SWITCH_DISABLE:'1', GP_IMAC_DISABLE:'1', GP_PAPER_INDUSTRY_DISABLE:'1', GP_PAPER_HOURS_DISABLE:'0',
}});
try {
  const admin=await bootstrapAdmin(app,'mobileqa');
  const watchlist=['1.600519','0.000001','1.600036','0.300750','1.600000','0.002594',
    '1.601318','1.600900','0.000858','0.000333','1.601398','1.600309']
    .map((secid,i)=>({secid,code:secid.slice(2),name:'布局样本'+(i+1)}));
  const funds=['510300','510500','159915'].map((code,i)=>({code,name:'测试基金'+(i+1)}));
  if(process.argv.includes('--quotes')) funds.unshift({code:'001156', type:'open', name:'长名称回归样本成长灵活配置混合型基金A'});
  const holdings=Object.fromEntries(funds.map(({code},i)=>[code,{shares:500*(i+1),cost:3,
    addedAt:Date.now()-70*86400000,updatedAt:Date.now()}]));
  const r=await admin.post('/api/portfolio',{watchlist,funds,holdings});
  if (r.status!==200||r.body?.conflict) throw Error('写入本地测试数据失败');
  const script=fileURLToPath(new URL(process.argv.includes('--quotes')?'verify-quotes.py':'verify-mobile.py',import.meta.url));
  await new Promise((resolve,reject)=>{
    const child=spawn(process.env.PYTHON||'python',['-B',script],{
      windowsHide:true,stdio:['pipe','inherit','inherit'],timeout:260000,env:{...process.env,PYTHONUTF8:'1'},
    });
    child.once('error',reject);
    child.once('close',code=>code===0?resolve():reject(new Error('手机布局或交互检查失败，请核对上方提示及 Python Playwright 环境')));
    child.stdin.once('error',reject);
    child.stdin.end(JSON.stringify({base:app.base,cookie:admin.cookie,watchlist}));
  });
} finally {
  await app.stop();
}
