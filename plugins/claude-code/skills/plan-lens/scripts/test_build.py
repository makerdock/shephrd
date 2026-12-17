#!/usr/bin/env python3
"""Tests for build.py: self-contained output, charts-only inlining, the external-reference check, and a real
headless Chromium load from file:// with zero network requests. Run: python3 -m unittest scripts/test_build.py"""
import base64, json, os, re, shutil, socket, struct, subprocess, sys, tempfile, time, unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
BUILD = HERE / "build.py"
PAGE = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>t</title><meta name="claude:search" content="t">
<!-- plan-lens:css -->
%s</head><body>
%s
<!-- plan-lens:js -->
</body></html>
"""
CHART = '<pre class="mermaid">flowchart LR\n  A[Start] --> B[End]\n</pre>'


def build(head="", body="", name="o"):
    d = Path(tempfile.mkdtemp())
    (d / "c.html").write_text(PAGE % (head, body), encoding="utf-8")
    r = subprocess.run([sys.executable, str(BUILD), str(d / "c.html"), str(d / f"{name}.html")], capture_output=True, text=True)
    out = d / f"{name}.html"
    return r, (out.read_text(encoding="utf-8") if out.exists() else None), out


def chromium():
    for n in ("chromium", "chromium-browser", "google-chrome", "chrome"):
        if shutil.which(n):
            return shutil.which(n)


class Cdp:
    """Minimal DevTools client over a stdlib websocket."""
    def __init__(self, port):
        import urllib.request
        for _ in range(100):
            try:
                tabs = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json"))
                ws = next(t["webSocketDebuggerUrl"] for t in tabs if t["type"] == "page")
                break
            except Exception:
                time.sleep(0.1)
        else:
            raise RuntimeError("no DevTools page")
        host, path = re.match(r"ws://([^/]+)(/.*)", ws).groups()
        self.s = socket.create_connection((host.split(":")[0], int(host.split(":")[1])))
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall(f"GET {path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.s.recv(1)
        self.n, self.events = 0, []

    def _send(self, obj):
        data = json.dumps(obj).encode()
        mask = os.urandom(4)
        hdr = b"\x81" + (bytes([0x80 | len(data)]) if len(data) < 126 else b"\xfe" + struct.pack(">H", len(data)) if len(data) < 65536 else b"\xff" + struct.pack(">Q", len(data)))
        self.s.sendall(hdr + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _read(self, n):
        b = b""
        while len(b) < n:
            c = self.s.recv(n - len(b))
            if not c:
                raise EOFError
            b += c
        return b

    def _recv(self):
        data = b""
        while True:
            h = self._read(2)
            ln = h[1] & 0x7F
            if ln == 126: ln = struct.unpack(">H", self._read(2))[0]
            elif ln == 127: ln = struct.unpack(">Q", self._read(8))[0]
            data += self._read(ln)
            if h[0] & 0x80:
                return json.loads(data)

    def call(self, method, **params):
        self.n += 1
        self._send({"id": self.n, "method": method, "params": params})
        while True:
            m = self._recv()
            if m.get("id") == self.n:
                return m.get("result", m)
            if "method" in m:
                self.events.append(m)

    def drain(self, secs):
        self.s.settimeout(0.2)
        end = time.time() + secs
        while time.time() < end:
            try:
                m = self._recv()
                if "method" in m: self.events.append(m)
            except (socket.timeout, TimeoutError):
                pass
        self.s.settimeout(None)


class BuildTest(unittest.TestCase):
    def test_chart_page_is_self_contained(self):
        r, html, _ = build(body=CHART)
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertNotRegex(html, r'<script[^>]+src=')
        self.assertNotRegex(html, r'<link[^>]+href=')
        self.assertNotIn("cdn.jsdelivr.net", html)
        self.assertGreater(len(html), 2_000_000)
        self.assertEqual(html.count("</script"), html.count("<script"))

    def test_no_chart_page_has_no_mermaid(self):
        r, html, _ = build(body="<p>hi</p>")
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertLess(len(html), 300_000)
        self.assertNotIn("mermaidAPI", html)

    def test_external_references_fail(self):
        cases = {
            "script": ('', '<script src="https://cdn.example.com/x.js"></script>'),
            "protocol-relative script": ('', '<script src="//cdn.example.com/x.js"></script>'),
            "stylesheet": ('<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=X">', ''),
            "import": ('<style>@import url("https://a.example/x.css");</style>', ''),
            "url()": ('<style>.a{background:url(https://a.example/i.png)}</style>', ''),
            "font-face": ('<style>@font-face{font-family:F;src:url(https://a.example/f.woff2)}</style>', ''),
            "inline style": ('', '<div style="background:url(\'https://a.example/i.png\')"></div>'),
        }
        for name, (head, body) in cases.items():
            with self.subTest(name):
                r, html, out = build(head, body)
                self.assertEqual(r.returncode, 1)
                self.assertIn("external resource", r.stdout)
                self.assertFalse(out.exists())

    def test_plain_links_are_fine(self):
        r, _, _ = build(body='<a href="https://example.com">x</a><style>.a{color:red}</style>')
        self.assertEqual(r.returncode, 0, r.stdout)

    @unittest.skipUnless(chromium(), "no Chromium on this machine")
    def test_chromium_file_load_renders_with_no_network(self):
        r, html, out = build(body=CHART)
        self.assertEqual(r.returncode, 0, r.stdout)
        prof = tempfile.mkdtemp()
        with socket.socket() as t:
            t.bind(("127.0.0.1", 0)); port = t.getsockname()[1]
        p = subprocess.Popen([chromium(), "--headless=new", "--no-sandbox", "--disable-gpu", f"--remote-debugging-port={port}", f"--user-data-dir={prof}", "about:blank"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            c = Cdp(port)
            c.call("Network.enable"); c.call("Page.enable")
            c.call("Page.navigate", url=out.as_uri())
            ok = None
            for _ in range(60):
                c.drain(0.5)
                ok = c.call("Runtime.evaluate", returnByValue=True, expression="""JSON.stringify({svg: !!document.querySelector('pre.mermaid svg'), done: document.querySelector('pre.mermaid')?.hasAttribute('data-done'),
                  ext: [...document.querySelectorAll('script[src],link[href]')].filter(e => /^(https?:)?\\/\\//.test(e.src || e.href)).length})""")["result"]["value"]
                if json.loads(ok)["done"]:
                    break
            c.drain(1)
            st = json.loads(ok)
            self.assertTrue(st["svg"] and st["done"], st)
            self.assertEqual(st["ext"], 0)
            urls = [e["params"]["request"]["url"] for e in c.events if e["method"] == "Network.requestWillBeSent"]
            self.assertEqual([u for u in urls if not u.startswith(("file:", "data:", "about:"))], [])
        finally:
            c.s.close(); p.kill(); p.wait(); shutil.rmtree(prof, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
