#!/usr/bin/env python3
"""Two-client realtime delivery test against the isolated Supabase stack.

Proves actual event delivery, not just subscription:
  * client A and client B open INDEPENDENT websockets to Realtime
  * both join the same topic the app uses (`diner:<sessionToken>`)
  * the Edge Function publish path (`POST /realtime/v1/api/broadcast`) fires
  * only the clients on that topic receive the event

Two separate sockets is the point: one client proves nothing about fan-out.
"""
import base64, hashlib, hmac, json, os, socket, struct, sys, time
import urllib.request

HOST, PORT = "127.0.0.1", 54321
# No default: the CLI stack prints its own JWT secret via `supabase status`.
JWT_SECRET = os.environ["REALTIME_JWT_SECRET"]
SERVICE_KEY = os.environ.get("SERVICE_KEY", "")


def b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def jwt(role="service_role"):
    h = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    p = {"role": role, "iss": "supabase", "iat": int(time.time()), "exp": int(time.time()) + 3600}
    b = b64(json.dumps(p).encode())
    sig = b64(hmac.new(JWT_SECRET.encode(), f"{h}.{b}".encode(), hashlib.sha256).digest())
    return f"{h}.{b}.{sig}"


class WS:
    def __init__(self, token):
        self.sock = socket.create_connection((HOST, PORT), timeout=15)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (
            f"GET /realtime/v1/websocket?apikey={token}&vsn=1.0.0 HTTP/1.1\r\n"
            f"Host: {HOST}:{PORT}\r\n"
            "Upgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("handshake closed")
            buf += chunk
        head, _, rest = buf.partition(b"\r\n\r\n")
        status = head.split(b"\r\n")[0].decode()
        if "101" not in status:
            raise RuntimeError(f"handshake failed: {status}")
        self.buf = rest

    def send(self, payload: str):
        data = payload.encode()
        mask = os.urandom(4)
        n = len(data)
        if n < 126:
            hdr = struct.pack("!BB", 0x81, 0x80 | n)
        elif n < 65536:
            hdr = struct.pack("!BBH", 0x81, 0x80 | 126, n)
        else:
            hdr = struct.pack("!BBQ", 0x81, 0x80 | 127, n)
        self.sock.sendall(hdr + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _fill(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("closed")
            self.buf += chunk

    def recv(self, timeout=10):
        self.sock.settimeout(timeout)
        self._fill(2)
        b1, b2 = self.buf[0], self.buf[1]
        ln = b2 & 0x7F
        off = 2
        if ln == 126:
            self._fill(4); ln = struct.unpack("!H", self.buf[2:4])[0]; off = 4
        elif ln == 127:
            self._fill(10); ln = struct.unpack("!Q", self.buf[2:10])[0]; off = 10
        self._fill(off + ln)
        payload = self.buf[off:off + ln]
        self.buf = self.buf[off + ln:]
        if (b1 & 0x0F) == 0x8:
            raise RuntimeError("server closed")
        return payload.decode()


def broadcast(topic, event, payload):
    body = json.dumps({"messages": [{"topic": topic, "event": event, "payload": payload}]}).encode()
    req = urllib.request.Request(
        f"http://{HOST}:{PORT}/realtime/v1/api/broadcast", data=body,
        headers={"content-type": "application/json", "apikey": SERVICE_KEY,
                 "authorization": f"Bearer {SERVICE_KEY}"},
    )
    with urllib.request.urlopen(req, timeout=15) as r:
        return r.status


def main():
    results = []

    def check(name, ok, detail=""):
        results.append({"test": name, "passed": bool(ok), "detail": detail})
        print(("  PASS  " if ok else "  FAIL  ") + name + (f"   [{detail}]" if detail else ""))

    tok = jwt()
    # supabase-js prefixes channel topics with "realtime:" before sending the join.
    topic = "realtime:diner:e2e-realtime-token"
    other = "realtime:menu:e2e-other-topic"

    try:
        a = WS(tok)
        b = WS(tok)
        off = WS(tok)
        check("three independent sockets open", True)
    except Exception as e:
        check("three independent sockets open", False, str(e)[:80])
        print(json.dumps(results)); return 1

    def phx_join(ws, t, ref):
        ws.send(json.dumps({"topic": t, "event": "phx_join",
                            "payload": {"config": {"broadcast": {"self": False}}},
                            "ref": ref}))
        for _ in range(8):
            try:
                msg = json.loads(ws.recv(8))
            except Exception:
                return False
            if msg.get("event") == "phx_reply" and msg.get("ref") == ref:
                return msg.get("payload", {}).get("status") == "ok"
        return False

    check("client A joins diner topic", phx_join(a, topic, "1"))
    check("client B joins diner topic", phx_join(b, topic, "2"))
    check("client C joins a DIFFERENT topic", phx_join(off, other, "3"))

    time.sleep(0.5)
    status = broadcast(topic[len("realtime:"):], "ORDER_CREATED", {"orderId": "e2e-order", "type": "ORDER_CREATED"})
    check("broadcast accepted", status in (200, 201, 202, 204), f"http={status}")

    def drain(ws, expect, seconds=8):
        deadline = time.time() + seconds
        while time.time() < deadline:
            try:
                raw = ws.recv(max(1, deadline - time.time()))
            except Exception:
                return False
            if expect in raw:
                return True
        return False

    check("client A receives the event", drain(a, "ORDER_CREATED"))
    check("client B receives the same event", drain(b, "ORDER_CREATED"))
    check("client C does NOT receive it (topic isolation)", not drain(off, "ORDER_CREATED", 3))

    for s in (a, b, off):
        try: s.sock.close()
        except Exception: pass

    passed = sum(1 for r in results if r["passed"])
    print(f"\nREALTIME: {len(results)} checks  PASS={passed}  FAIL={len(results)-passed}")
    try:
        json.dump(results, open("/tmp/realtime-results.json", "w"), indent=1)
    except OSError:
        pass
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
