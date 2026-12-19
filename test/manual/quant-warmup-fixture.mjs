// 验证想法的单户对照组。只允许改临时回环实例的副本，不进入发布包、不改动仓库服务。
// 使用既有 historyFor、按原规则取数和评分。在单户观察启用至第一次 tick 之间填充日线缓存。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ROOT } from '../helpers/app.mjs';

const hash=v=>createHash('sha256').update(v).digest('hex');
const relative='src/services/paper-quant-runner.js';
const original=path.join(ROOT,relative);
export function warmupFixture(){
  let baseHash,copyHash;
  function beforeStart({work,dataDir}){
    assert.equal(fs.realpathSync(path.dirname(work)),fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(work),/^gp-test-[a-zA-Z0-9]{6}$/);
    assert.equal(fs.realpathSync(dataDir),path.join(fs.realpathSync(work),'data'));
    const file=path.join(fs.realpathSync(work),relative);
    assert.equal(fs.realpathSync(file),file);
    assert.ok(fs.lstatSync(file).isFile() && fs.statSync(file).nlink===1 && file!==fs.realpathSync(original));
    baseHash=hash(fs.readFileSync(original));
    assert.equal(hash(fs.readFileSync(file)),baseHash);
    let src=fs.readFileSync(file,'utf8').replaceAll('\r\n','\n');
    const replaceOnce=(from,to)=>{
      assert.equal(src.split(from).length,2,'实现已变动，需要重新核对实验条件');
      src=src.replace(from,to);
    };
    replaceOnce('      return status(user);',`      if (body.enabled) {
        if (!account.adminAuto.observeOnly || process.env.GP_SWITCH_DISABLE!=='1' ||
            !process.argv.includes('--host=127.0.0.1')) throw Error('仅单户临时观察');
        const ids=new Set(watchOf(user).map(w=>w.secid).filter(Q.isStock));
        const generation=account.adminAuto.version;
        const live=()=>{
          const q=accountOf(currentAdmin(user.id)).adminAuto;
          return q.enabled && q.observeOnly && q.version===generation;
        };
        void warm(ids,L.shanghaiDateKey(clock()),holidaysOf(),new Set(),live).catch(()=>console.log('WARM_ABORT'));
      }
      return status(user);`);
    replaceOnce('async function warm(ids, day, holidays, adaptiveIds = new Set()) {',
      'async function warm(ids, day, holidays, adaptiveIds = new Set(), live=null) {');
    replaceOnce('.slice(0, 20);',`.slice(0,live?200:20);
      const began=clock();let active=0,peak=0,requested=0;`);
    replaceOnce('          const id = queue.shift();',`          if(live&&!live())return;
          const id = queue.shift();
          requested++;active++;peak=Math.max(peak,active);`);
    replaceOnce('      };\n      await Promise.all(Array.from({ length: 4 }, load));',
      `      };
      await Promise.all(Array.from({ length: 4 }, load));
      if(live)console.log('WARM_DONE '+JSON.stringify({requested,peak,ms:clock()-began,cache:histories.size}));`);
    replaceOnce('          } catch { /* 本轮显示缺日线，冷却后再取 */ }',
      `          } catch { /* 本轮显示缺日线，冷却后再取 */ }
          active--;
          if(live&&queue.length)await new Promise(resolve=>setTimeout(resolve,500));`);
    copyHash=hash(src);
    fs.writeFileSync(file,src);
    assert.notEqual(copyHash,baseHash);
  }
  function report(logs) {
    assert.equal(hash(fs.readFileSync(original)),baseHash);
    assert.ok(!logs.includes('WARM_ABORT'));
    const lines=logs.split(/\r?\n/).filter(v=>v.startsWith('WARM_DONE '));
    assert.equal(lines.length,1);
    const {requested,peak,ms,cache}=JSON.parse(lines[0].slice(10));
    assert.ok(peak<=4 && requested<=200 && cache<=requested && ms>0);
    return {baseHash,copyHash,productionChange:false,oneTestAccount:true,delayPerWorkerMs:500,requested,peak,ms,cache};
  }
  return {beforeStart,report};
}
