// 为本机生成只用于 TLS 客户端认证的身份。仲裁请求仍需宿主机独立签名。
// 只输出公开证书。应用只读挂载 state，可做连通性检查，不能取得 host.pem。
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import authority from '../src/lib/writer-authority.js';
import protocol from '../src/lib/witness.js';

export function prepareClient(folder,role) {
  authority.check(['nas','imac','health'].includes(role),'未知证书用途');
  if (!fs.existsSync(folder)) {
    const scratch=fs.mkdtempSync(path.join(path.dirname(folder),'.gp-client-'));
    try {
      const pem=path.join(scratch,'client.key'), ini=path.join(scratch,'client.cnf');
      fs.writeFileSync(ini,'[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=gp-observer-'+role+
        '\n[v3]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n',
      {flag:'wx',mode:0o600});
      const exec=args=>execFileSync('/usr/bin/openssl',args,{timeout:12000,stdio:'ignore'});
      exec(['ecparam','-name','prime256v1','-genkey','-noout','-out',pem]);
      exec(['req','-new','-x509','-sha256','-days','730','-key',pem,'-config',ini,'-extensions','v3',
        '-out',path.join(scratch,'client.crt')]);
      fs.unlinkSync(ini);
      fs.chmodSync(pem,0o600);
      fs.renameSync(scratch,folder);
    } finally { if (fs.existsSync(scratch)) fs.rmSync(scratch,{recursive:true}); }
  }
  authority.check(fs.lstatSync(folder).isDirectory(),'证书目录无效');
  const cert=fs.readFileSync(path.join(folder,'client.crt'));
  const key=crypto.createPrivateKey(fs.readFileSync(path.join(folder,'client.key')));
  protocol.verifyClient(cert,role);
  const x=new crypto.X509Certificate(cert);
  authority.check(x.checkPrivateKey(key) && Date.parse(x.validTo)>Date.now()+30*86400000,
    '客户端证书和密钥不一致或即将到期，请在维护窗口轮换');
  return x.toString();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  process.umask(0o077);
  const role=process.argv[2];
  const states=authority.stateDir();
  const s=authority.inspect(states,role);
  authority.check(['nas','imac'].includes(role) && !s.witness?.fenceKey && s.witness?.mode!=='enforce',
    '只允许在未强制接入的宿主机上准备客户端证书');
  process.stdout.write(prepareClient(path.join(states,'observer-tls'),role));
}
