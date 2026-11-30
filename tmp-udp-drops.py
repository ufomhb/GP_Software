#!/usr/bin/env python3
import os, glob, re

print('=== UDP sockets with drops (top 15) ===')
rows = []
try:
    with open('/proc/net/udp') as f:
        lines = f.readlines()[1:]
    for ln in lines:
        p = ln.split()
        local, rem, st = p[1], p[2], p[3]
        rxq = int(p[4].split(':')[1], 16)
        drops = int(p[12]) if len(p) > 12 else -1
        inode = p[9]
        rows.append((drops, rxq, local, rem, inode))
except Exception as e:
    print('err', e)

rows.sort(reverse=True)
for drops, rxq, local, rem, inode in rows[:15]:
    print('drops=%-8d rxq=%-8d local=%-22s rem=%-22s inode=%s' % (drops, rxq, local, rem, inode))

# map inodes to pids
inode2pid = {}
for pid in os.listdir('/proc'):
    if not pid.isdigit():
        continue
    try:
        for fd in os.listdir('/proc/%s/fd' % pid):
            try:
                tgt = os.readlink('/proc/%s/fd/%s' % (pid, fd))
            except OSError:
                continue
            m = re.match(r'socket:\[(\d+)\]', tgt)
            if m:
                inode2pid[m.group(1)] = pid
    except OSError:
        continue

print('=== owners of top UDP sockets ===')
for drops, rxq, local, rem, inode in rows[:8]:
    pid = inode2pid.get(inode, '?')
    name = '?'
    if pid != '?':
        try:
            name = open('/proc/%s/comm' % pid).read().strip()
            cmdline = open('/proc/%s/cmdline' % pid, 'rb').read().replace(b'\x00', b' ').decode('utf-8', 'replace')[:110]
        except OSError:
            cmdline = ''
        print('drops=%-8d pid=%-8s %-20s %s' % (drops, pid, name, cmdline))
    else:
        print('drops=%-8d pid=? (socket not owned by a user process)' % drops)

print('=== sysctl rmem ===')
for k in ['net.core.rmem_max', 'net.core.rmem_default', 'net.core.netdev_max_backlog', 'net.ipv4.udp_rmem_min', 'net.ipv4.udp_mem']:
    try:
        print(k, '=', open('/proc/sys/' + k.replace('.', '/')).read().strip())
    except Exception as e:
        print(k, 'err', e)
