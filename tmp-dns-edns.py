#!/usr/bin/env python3
import socket, struct, time

def build(name, edns=False):
    tid = 0x4321
    qn = b''.join(bytes([len(p)]) + p.encode() for p in name.split('.')) + b'\x00'
    ar = 1 if edns else 0
    pkt = struct.pack('>HHHHHH', tid, 0x0100, 1, 0, 0, ar) + qn + struct.pack('>HH', 16, 1)
    if edns:
        pkt += b'\x00' + struct.pack('>HHIH', 41, 4096, 0, 0)
    return pkt

def test(server, edns, name='_v2-origintunneld._tcp.argotunnel.com', n=6, timeout=3.0):
    ok = 0
    for _ in range(n):
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(timeout)
        try:
            s.sendto(build(name, edns), (server, 53))
            s.recvfrom(2000)
            ok += 1
        except Exception:
            pass
        finally:
            s.close()
    return ok, n

for server, label in [('192.168.31.1', 'router'), ('223.5.5.5', 'AliDNS')]:
    for edns in (False, True):
        ok, n = test(server, edns)
        print('%-10s %-14s EDNS=%-5s ok=%d/%d' % (label, server, edns, ok, n))
