#!/usr/bin/env python3
"""iMac 作为主机时向 NAS 同步独立备份。沿用原有 com.gp.nas-sync 调用周期。"""
import calendar
from datetime import datetime
import hashlib
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import time

spec = spec_from_file_location('pull_smb', Path(__file__).with_name('pull-smb.py'))
common = module_from_spec(spec)
spec.loader.exec_module(common)
NAME = re.compile(r'gp-\d{14}\.sqlite', re.ASCII)


def stamp(name):
    return calendar.timegm(datetime.strptime(name, 'gp-%Y%m%d%H%M%S.sqlite').timetuple())


def active_since(root):
    role = json.loads((root / 'data/switch/role.json').read_text(encoding='utf-8'))
    if role.get('role') == 'standby' and role.get('instance') == 'imac':
        return None
    if role.get('role') != 'active' or role.get('instance') != 'imac':
        raise PermissionError('role')
    at = max(int(role.get('roleChangedAt') or 0), int(role.get('switchAt') or 0))
    if at <= 0 or at > time.time() * 1000:
        raise ValueError('role time')
    return at


def allowed_files(root, since, now):
    files = []
    for local in (root / 'backup').iterdir():
        if local.is_symlink() or not NAME.fullmatch(local.name) or not local.is_file():
            continue
        when = stamp(local.name)
        # 以 UTC 文件名和 mtime 两者的较早值判断时效，且两者均须在成为主机之后。
        mt = local.stat().st_mtime
        if min(when, mt) * 1000 > since and max(when, mt) <= now - 60:
            files.append(local)
    return sorted(files, reverse=True)[:24]


def matches(smb, target, digest):
    sha = hashlib.sha256()
    with smb.open_file(target, mode='rb') as stream:
        for chunk in iter(lambda: stream.read(256 * 1024), b''):
            sha.update(chunk)
    return sha.digest() == digest


def send(smb, remote, local, still_active):
    common.verify(local)
    digest = common.digest(local)
    name = local.name
    target = remote + '\\' + name
    staging = remote + '\\.sync-' + secrets.token_hex(16) + '.tmp'
    when = stamp(name)
    created = False
    try:
        with local.open('rb') as src, smb.open_file(staging, mode='xb') as dest:
            created = True
            shutil.copyfileobj(src, dest, 256 * 1024)
        if not matches(smb, staging, digest):
            raise ValueError('upload integrity')
        smb.utime(staging, (when, when))
        if not still_active():
            raise PermissionError('role changed')
        smb.rename(staging, target)
        created = False
    finally:
        if created:
            smb.remove(staging)


def prune_names(names):
    # 沿用原策略，最近 24 份以及最近 7 个 UTC 日期每天的第一份（倒序）。
    ordered = sorted((n for n in names if NAME.fullmatch(n)), reverse=True)
    keep = set(ordered[:24])
    days = set()
    for name in ordered:
        day = name[3:11]
        if len(days) < 7 and day not in days:
            keep.add(name)
            days.add(day)
    return [n for n in ordered if n not in keep]


def sync(smb, remote, root, since):
    def still_active():
        return since is not None and active_since(root) == since

    if not still_active():
        raise PermissionError('not active')
    files = allowed_files(root, since, time.time())
    if not files or time.time() - stamp(files[0].name) > common.MAX_AGE:
        raise TimeoutError('waiting for new backup')
    names = set(smb.listdir(remote))
    copied = 0
    for local in files:
        if not still_active():
            raise PermissionError('role changed')
        if local.name in names:
            if local == files[0] and not matches(smb, remote + '\\' + local.name, common.digest(local)):
                raise ValueError('existing copy differs')
            continue
        send(smb, remote, local, still_active)
        copied += 1
        names.add(local.name)
    if copied and still_active():
        for name in prune_names(names):
            if not still_active():
                break
            smb.remove(remote + '\\' + name)
    return files[0].name, copied


def main():
    os.umask(0o077)
    root = Path.home() / 'gp'
    log = root / 'logs/nas-sync.log'
    stage = '检查主机角色'
    try:
        since = active_since(root)
        if not since:
            common.log_line(log, 'skip: iMac 当前为备机，不推送本地库')
            return 0
        import smbclient
        signal.signal(signal.SIGALRM, common.abort)
        signal.alarm(180)
        stage = '建立加密连接'
        host, share, user, password = common.read_settings(root / '.nas-cred')
        smbclient.register_session(host, username=user, password=password, connection_timeout=12,
                                   require_signing=True, encrypt=True)
        try:
            stage = '推送接管后生成的有效快照'
            name, copied = sync(smbclient, rf'\\{host}\{share}\gp\data\bridge-backup', root, since)
        finally:
            smbclient.reset_connection_cache()
        common.log_line(log, f'ok: SMB3 最新 {name}，新增 {copied} 份，校验通过')
        return 0
    except Exception as error:
        common.log_line(log, f'error: SMB3 {stage}失败 {type(error).__name__}')
        return 2
    finally:
        signal.alarm(0)


if __name__ == '__main__':
    raise SystemExit(main())
