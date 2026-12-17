'use strict';

// 将三分类拆成「是否越过震荡带」和「越过后方向」。只用已知特征及训练段标签。
// 参数固定于开发组。逐组重新估计的只有震荡概率曲线的截距，不用验证段求参数。
const { FACTOR_KEYS } = require('./factors');
const index = Object.fromEntries(FACTOR_KEYS.map((key,i)=>[key,i]));
const clamp = (x,a,b)=>Math.max(a,Math.min(b,x));
const weight = 0.8;
function observation(x) {
  const atr=x?.[index.atrPct],ret=x?.[index.ret1Atr],shift=x?.[index.volShift],shock=x?.[index.shock];
  if (!(atr>0) || ![atr,ret,shift,shock].every(Number.isFinite) || shift<0 || shift>2.001) return null;
  // 有成交量的场内基金和只有净值的场外基金，ATR 的口径不同。
  const group=Number.isFinite(x[index.volRatio])?'traded':'nav';
  const scale=clamp(atr,0.02,50) * Math.pow(clamp(shift,0.5,2),0.25)
    * (1+0.1*(Math.min(3,Math.abs(shock))-0.75));
  return {group,scale,ret:clamp(ret,-1.5,1.5)};
}

function fit(rows) {
  const groups={traded:[],nav:[]};
  for (const r of rows) {
    // 上下阈值不同，不能再把两个方向往 1/2 收缩。
    if (r.asymmetric) return null;
    const o=observation(r.x);
    if (o) groups[o.group].push({scale:o.scale,date:r.date,y:r.y});
  }
  // 波动因子覆盖不足时，避免用少量完整行代表其他样本。
  if (groups.traded.length+groups.nav.length<rows.length*0.8) return null;
  const fits={};
  for (const [key,list] of Object.entries(groups)) {
    const n=list.length;
    if (n<30 || new Set(list.map(r=>r.date)).size<18) continue;
    const counts=[0,0,0];
    for (const r of list) counts[r.y]++;
    if (Math.min(...counts)<3) continue;
    const target=(counts[1]+1)/(n+3);
    // 随波动增大，落入固定震荡带的概率单调下降。二分求使训练段平均概率匹配的截距。
    let lo=-18,hi=18;
    for(let i=0;i<26;i++) {
      const mid=(lo+hi)/2, k=Math.exp(mid);
      const sum=list.reduce((s,r)=>s+k/(k+r.scale),0);
      if (sum/n<target) lo=mid;
      else hi=mid;
    }
    fits[key]={k:Math.exp((lo+hi)/2),n};
  }
  return Object.keys(fits).length ? {fits,weight} : null;
}

function predict(model,x,base,frequency) {
  const obs=observation(x);
  const k=obs && model?.fits?.[obs.group]?.k;
  if (!Number.isFinite(k) || k<=0 || model.weight!==weight || !frequency || !base) return base;
  const moving=frequency[0]+frequency[2];
  if (!(moving>0)) return base;
  const flat=clamp(k/(k+obs.scale),0.01,0.99);
  // 缩减方向频率的采样偏差。对单日冲击的反转修正最多 7.5 个百分点。
  const up=clamp(0.5+0.4*(frequency[0]/moving-0.5)-0.05*obs.ret,0.05,0.95);
  const p=[(1-flat)*up,flat,(1-flat)*(1-up)];
  return p.map((v,i)=>weight*v+(1-weight)*base[i]);
}
module.exports={fit,predict};
