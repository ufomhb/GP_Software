#!/usr/bin/env python3
import socket, struct, time, sys

def q(name, server, timeout=3.0, proto='udp'):
    tid = 0x1234
    parts = name.split('.')
    qn = b''.join(bytes([len(p)]) + p.encode() for p in parts) + b'\x00'
    pkt = struct.pack('>HHHHHH', tid, 0x0100, 1, 0, 0, 0) + qn + struct.pack('>HH', 1, 1)
    if proto == 'udp':
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(timeout)
        try:
            t0 = time.time()
            s.sendto(pkt, (server, 53))
            d, _ = s.recvfrom(1500)
            return True, round((time.time()-t0)*1000)
        except Exception:
            return False, -1
        finally:
            s.close()

def run(label, server, name='_v2-origintunneld._tcp.argotunnel.com', n=8):
    ok = 0
    times = []
    for i in range(n):
        good, ms = q(name, server)
        if good:
            ok += 1
            times.append(ms)
    avg = round(sum(times)/len(times)) if times else -1
    print('%-42s %s  ok=%d/%d  avg=%sms' % (label, server, ok, n, avg))

print('--- UDP/53 success rate (SRV name used by cloudflared) ---')
run('router', '192.168.31.1')
run('AliDNS', '223.5.5.5')
run('DNSPod', '119.29.29.29')
run('Cloudflare', '1.1.1.1')
run('Google', '8.8.8.8')

print('--- simple A record ---')
for name in ['baidu.com', 'argotunnel.com', 'api.cloudflare.com']:
    run('router A', '192.168.31.1', name=name, n=4)
