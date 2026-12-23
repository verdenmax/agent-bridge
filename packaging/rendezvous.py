"""Fixed-size IPv4 rendezvous messages for a single owner's existing control channel.

The public socket only handles probes. notify(frame) delivers a validated source
address to the desktop via its authenticated control channel. No CLI data here.
"""
import ipaddress
import os
import select
import socket
import struct
import threading
import time


def pack(addr):
    return socket.inet_aton(addr[0]) + struct.pack("!H", addr[1])


class Broker:
    def __init__(self, host_id, local_test=False):
        self.tag = bytes.fromhex(host_id)[:16]
        if len(self.tag)!=16:
            raise ValueError('invalid endpoint')
        self.pending = {}
        self.local_test = local_test

    def receive(self, udp, data, addr, notify):
        if len(data) != 36 or data[:4] not in (b"ABQ2", b"ABR2", b"ABH2"):
            return False
        ip = ipaddress.ip_address(addr[0])
        if not ip.is_global and not (self.local_test and ip.is_loopback):
            return True
        if ip.is_multicast or addr[1] < 1024:
            return True
        now = time.monotonic()
        self.pending = {k:v for k,v in self.pending.items() if v[0]>now}
        nonce, proof = data[4:20], data[20:]
        if data.startswith(b"ABQ2") and proof != self.tag:
            return True
        entry = self.pending.get(nonce)
        if data.startswith(b"ABQ2") and not entry and len(self.pending) < 64:
            entry = (now+7, addr, os.urandom(16), None)
            self.pending[nonce] = entry
        if not entry:
            return True
        expiry, phone, challenge, ticket = entry
        if data.startswith(b"ABQ2") and phone == addr:
            udp.sendto(b"ABC2"+nonce+challenge, phone)
        elif data.startswith(b"ABR2") and phone == addr and challenge == proof and ticket is None:
            ticket = os.urandom(16)
            self.pending[nonce] = (expiry, phone, challenge, ticket)
            notify(b"ABN2"+nonce+ticket+pack(phone))
        elif data.startswith(b"ABH2") and ticket is not None and ticket == proof:
            udp.sendto(b"ABD2"+nonce+pack(addr), phone)
            # Confirm this candidate was distributed, not that the phone received it.
            udp.sendto(b"ABK2"+nonce, addr)
        return True


class Desktop:
    """Local UDP adapter. QUIC terminates only at the existing Bridge endpoint."""
    def __init__(self, broker, destination):
        self.broker = broker
        self.destination = destination
        self.slots = threading.BoundedSemaphore(32)
        self._lock = threading.Lock()
        self._counts = {}

    def _stage(self, key):
        with self._lock:
            self._counts[key] = self._counts.get(key, 0) + 1

    def statistics(self):
        """Cumulative stages, never addresses, identifiers or pairing material."""
        with self._lock:
            return self._counts.copy()

    def start(self, frame):
        if len(frame) != 42 or not frame.startswith(b"ABN2") or not self.slots.acquire(False):
            return
        threading.Thread(target=self._serve, args=(frame,), daemon=True).start()

    def _serve(self, frame):
        self._stage("started")
        try:
            self.serve(frame)
        except OSError:
            self._stage("socket_error")
        finally:
            self.slots.release()

    def serve(self, frame):
        phone = (socket.inet_ntoa(frame[-6:-2]), int.from_bytes(frame[-2:], "big"))
        punch = b"ABP2"+frame[4:20]
        seen = set()
        def once(stage):
            if stage not in seen:
                seen.add(stage)
                self._stage(stage)
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as peer, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as local:
            local.connect(self.destination)
            deadline = time.monotonic()+7
            established = False
            verified = False
            next_probe = 0
            while time.monotonic() < deadline:
                now = time.monotonic()
                if not established and now >= next_probe:
                    peer.sendto(b"ABH2"+frame[4:36], self.broker)
                    peer.sendto(punch, phone)
                    next_probe = now+0.25
                for source in select.select([peer, local], [], [], 1 if established else .25)[0]:
                    data, sender = source.recvfrom(4097)
                    if not 0 < len(data) <= 4096:
                        continue
                    if source is local:
                        once("host_reply")
                        peer.sendto(data, phone)
                    elif sender == self.broker and data == b"ABK2"+frame[4:20]:
                        once("candidate_sent")
                    elif data == punch and sender[0] != phone[0]:
                        once("different_ip")
                    elif (not established and data == punch and sender[0] == phone[0]
                          and sender[1] >= 1024 and sender != self.broker):
                        # The phone may have a different mapping for this destination.
                        once("peer_probe")
                        if phone != sender:
                            once("different_port")
                        phone = sender
                        verified = True
                        peer.sendto(b"ABA2"+frame[4:20], phone)
                    elif sender == phone and data != punch and (
                            established or (verified and len(data)>=1200 and data[0]&128)):
                        if not established:
                            once("quic_initial")
                        established = True
                        deadline = time.monotonic()+60
                        local.send(data)
            if not established:
                self._stage("timeout")
