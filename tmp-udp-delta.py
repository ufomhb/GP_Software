#!/usr/bin/env python3
import os, re, time

def snapshot():
    out = {}
    try:
        with open('/proc/net/udp') as f:
            for ln in f.readlines()[1:]:
                p = ln.split()
                inode = p[9]
                drops = int(p[12]) if len(p) > 12 else 0
                out[inode] = (drops, p[1], int(p[4].split(':')[1], 16))
    except Exception as e:
        print('err', e)
    return out

def owners():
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
    res = {}
    for inode, pid in inode2pid.items():
        try:
            res[inode] = open('/proc/%s/comm' % pid).read().strip()
        except OSError:
            pass
    return res

a = snapshot()
time.sleep(10)
b = snapshot()
own = owners()

print('=== per-socket drop deltas over 10s (only >0) ===')
found = False
for inode, (d1, local, rxq) in b.items():
    prev = a.get(inode, (d1, local, 0))[0]
    delta = d1 - prev
    if delta > 0:
        found = True
        print('delta_drops=%-7d total=%-9d local=%-20s owner=%s' % (delta, d1, local, own.get(inode, '?')))
if not found:
    print('(no per-socket drop increase measured, but global counter may still rise)')

print('=== global udp counter ===')
for i in range(2):
    line = [l for l in open('/proc/net/snmp') if l.startswith('Udp:')][1].split()
    print('InDatagrams=%s InErrors=%s RcvbufErrors=%s OutDatagrams=%s' % (line[1], line[3], line[5], line[4]))
    time.sleep(5)
