#!/usr/bin/env python3
"""从 NAS 读取独立快照，供原有的 com.gp.pull 使用。只写备份目录，不接管业务。"""
import calendar
import datetime as dt
import hashlib
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import stat
import tempfile
import time

NAME = re.compile(r'gp-\d{8}T\d{6}Z\.sqlite', re.ASCII)
KEEP = 24
MAX_AGE = 1800
REQUIRED = {'users', 'sessions', 'watchlist', 'portfolio_funds', 'portfolio_holdings',
            'push_config', 'strategy_meta', 'strategy_records', 'user_extras'}


def read_settings(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PermissionError('credential file')
    params = {}
    for line in path.read_text(encoding='utf-8-sig').splitlines():
        key, sep, val = line.partition('=')
        if sep and key in {'NAS_HOST', 'NAS_SHARE', 'NAS_USER', 'NAS_PASS', 'SMB_USER', 'SMB_PASS'}:
            if len(val) >= 2 and val[0] == val[-1] and val[0] in "'\"":
                val = val[1:-1]
            params[key] = val
    host = params.get('NAS_HOST') or os.getenv('NAS_HOST') or '192.168.31.175'
    share = params.get('NAS_SHARE') or os.getenv('NAS_SHARE') or 'data-231627738'
    user = params.get('NAS_USER') or params.get('SMB_USER')
    secret = params.get('NAS_PASS') or params.get('SMB_PASS')
    if (not user or not secret or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9.-]*', host)
            or share in {'.', '..'} or re.search(r'[\\/:]', share)):
        raise ValueError('settings')
    return host, share, user, secret


def timestamp(name):
    return calendar.timegm(dt.datetime.strptime(name, 'gp-%Y%m%dT%H%M%SZ.sqlite').timetuple())


def verify(file):
    db = sqlite3.connect(file.resolve().as_uri() + '?mode=ro&immutable=1', uri=True)
    try:
        db.execute('PRAGMA trusted_schema=OFF')
        names = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if (not REQUIRED.issubset(names) or db.execute('PRAGMA integrity_check').fetchone() != ('ok',)
                or db.execute('PRAGMA foreign_key_check').fetchone()):
            raise sqlite3.DatabaseError('snapshot')
    finally:
        db.close()


def digest(path):
    sha = hashlib.sha256()
    with path.open('rb') as file:
        for chunk in iter(lambda: file.read(256 * 1024), b''):
            sha.update(chunk)
    return sha.digest()


def copy_one(smb, source, dst, name, newest):
    target = dst / name
    when = timestamp(name)
    if target.is_symlink():
        raise PermissionError('target')
    if target.is_file() and not newest:
        return 0
    # 所有写入都在临时名下完成。只发布完整、校验通过的独立数据库。
    with tempfile.NamedTemporaryFile(dir=dst, prefix='.pull-', delete=False) as work:
        tmp = Path(work.name)
    try:
        with smb.open_file(source + '\\' + name, mode='rb') as remote, tmp.open('wb') as out:
            shutil.copyfileobj(remote, out, 256 * 1024)
            out.flush()
            os.fsync(out.fileno())
        verify(tmp)
        if target.exists():
            if not target.is_file() or digest(target) != digest(tmp):
                raise ValueError('existing copy differs')
            os.utime(target, (when, when))
            return 0
        os.utime(tmp, (when, when))
        os.link(tmp, target)
        return 1
    finally:
        tmp.unlink(missing_ok=True)


def sync(smb, src, dst):
    names = sorted((name for name in smb.listdir(src) if NAME.fullmatch(name)), reverse=True)[:KEEP]
    if not names:
        raise FileNotFoundError('no snapshot')
    latest = timestamp(names[0])
    if not -60 <= time.time() - latest <= MAX_AGE:
        raise TimeoutError('stale source')
    copied = sum(copy_one(smb, src, dst, name, i == 0) for i, name in enumerate(names))
    age = int(time.time() - latest)
    if not -60 <= age <= MAX_AGE:
        raise TimeoutError('stale copy')
    # 本次同步全部成功后才执行同一备份目录原有的 24 份保留策略。
    old = sorted((f for f in dst.iterdir() if NAME.fullmatch(f.name)
                  and not f.is_symlink() and f.is_file()), reverse=True)[KEEP:]
    for file in old:
        file.unlink()
    return names[0], age, copied


def log_line(path, message):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and path.stat().st_size > 262144:
        data = path.read_bytes().splitlines(keepends=True)[-200:]
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as log:
            log.writelines(data)
        os.replace(log.name, path)
    with path.open('a', encoding='utf-8') as log:
        log.write(time.strftime('%Y-%m-%d %H:%M:%S ') + message + '\n')


def abort(_signum, _frame):
    raise TimeoutError('transfer')


def main():
    os.umask(0o077)
    base = Path(os.getenv('GP_DIR') or Path.home() / 'gp')
    dst = Path(os.getenv('NAS_SNAPSHOT_DIR') or base / 'backup/from-nas')
    log = Path(os.getenv('PULL_LOG') or base / 'logs/pull-snapshots.log')
    cred = Path(os.getenv('NAS_CRED') or (base if (base/'.nas-cred').is_file() else Path.home()) / '.nas-cred')
    stage = '初始化'
    try:
        import smbclient
        signal.signal(signal.SIGALRM, abort)
        signal.alarm(180)
        dst.mkdir(parents=True, exist_ok=True)
        stage = '凭据检查'
        host, share, user, password = read_settings(cred)
        stage = '建立加密连接'
        smbclient.register_session(host, username=user, password=password, connection_timeout=12,
                                   require_signing=True, encrypt=True)
        try:
            stage = '读取与校验快照'
            name, age, copied = sync(smbclient, rf'\\{host}\{share}\gp\data\switch\snapshots', dst)
        finally:
            smbclient.reset_connection_cache()
        log_line(log, f'ok: SMB3 最新 {name}，滞后 {age} 秒，新增 {copied} 份，SQLite 完整性通过')
        return 0
    except Exception as error:
        # 异常正文可能包含共享名或凭据，不写入日志，也不回退到挂载路径。
        log_line(log, f'error: SMB3 {stage}失败 {type(error).__name__}，请检查网络、凭据和快照时效')
        return 2
    finally:
        signal.alarm(0)


if __name__ == '__main__':
    raise SystemExit(main())
