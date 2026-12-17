import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import authority from '../../src/lib/writer-authority.js';
import witness from '../../src/lib/witness.js';
import db from '../../src/lib/witness-store.js';

export async function loopback() {
  const sock=net.createServer();
  const port=await new Promise((resolve,reject)=>{
    sock.once('error',reject);
    sock.listen(0,'127.0.0.1',()=>resolve(sock.address().port));
  });
  await new Promise(resolve=>sock.close(resolve));
  return 'http://127.0.0.1:'+port;
}
export function role(host,value) {
  const now=Date.now();
  const record={schema:1,role:value,instance:host.instance,roleChangedAt:now,switchAt:now,
    priority:host.instance==='nas'?100:90,by:'manual',switchId:'sw-test'};
  authority.persist(path.join(host.data,'switch','role.json'),JSON.stringify(record));
}
export function pair({nasData,imacData,mode='enforce',external=true,now=Date.now(),url='http://127.0.0.1:1',maxAge=1800000}={}) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'gp-witness-test-'));
  const dir=path.join(home,'third');
  const fencer=crypto.generateKeyPairSync('ed25519').privateKey;
  function make(instance,dataDir) {
    const dir=path.join(home,instance);
    const host={instance,dir,data:dataDir || path.join(dir,'gp','data')};
    fs.mkdirSync(path.join(host.data,'switch'),{recursive:true});
    role(host,instance==='nas'?'active':'standby');
    host.publicKey=authority.transact(host,'key').publicKey;
    host.key=crypto.createPrivateKey(fs.readFileSync(path.join(dir,'host.pem')));
    host.states=path.join(dir,'state');
    host.status=()=>authority.status(host.data,host.instance,host.states,true);
    host.state=()=>authority.inspect(host.states,instance);
    host.raw=()=>fs.readFileSync(path.join(host.states,'writer.json'),'utf8');
    host.stopped=()=>true;
    return host;
  }
  const nas=make('nas',nasData),imac=make('imac',imacData);
  for(const [h,peer] of [[nas,imac],[imac,nas]]) {
    authority.transact({...h,peerKey:peer.publicKey,holder:'nas'},'enroll');
  }
  const raw={nas:nas.raw(),imac:imac.raw()};
  const policy=db.initialize({dir,...raw,url,mode,maxAge,now,
    fenceKey:mode==='enforce' && external ? authority.publicPart(fencer) : ''});
  for(const h of [nas,imac]) {
    role(h,'standby');
    authority.transact({...h,policy},'attach');
    h.message=(op,details={},at=Date.now())=>witness.request(policy,h.state(),h.key,op,details,at);
  }
  return {home,dir,policy,raw,nas,imac,fencer,clear:()=>fs.rmSync(home,{recursive:true,force:true})};
}
