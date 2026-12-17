// Windows 部署端通过已有的 SSH 链路请求 NAS 宿主机执行固定功能。没有通用容器命令。
import {fileURLToPath} from 'node:url';
import manager from '../src/lib/witness-admin.js';
const [action,revision]=process.argv.slice(2);
const admin=manager.create({data:fileURLToPath(new URL('../data',import.meta.url)),instance:'nas'});
try {
  const data=action==='status' ? await admin.status() : await admin.execute(action,revision);
  console.log('GP_WITNESS '+JSON.stringify(data));
} catch (e) {
  console.log('GP_WITNESS '+JSON.stringify({error:e.status===409?'conflict':'unavailable'}));
  process.exitCode=1;
}
