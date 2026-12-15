#!/usr/bin/env python3
"""Serves two fixture artifacts (a short plan and a very long report) at /api/artifacts/<id>/ for the reader renders
(`ArtifactReaderPaneTests/testRenders`): `python3 scripts/artifact-fixtures.py <port>`, then `SHEPHRD_URL=http://127.0.0.1:<port>/api`."""
import http.server, os, sys, tempfile

PLAN = "art-a1b2c3d4e5f6"
LONG = "art-b2c3d4e5f6a7"
CSS = """<style>:root{color-scheme:light dark}body{font:15px/1.6 -apple-system,system-ui;max-width:760px;margin:40px auto;padding:0 28px}
h1{font-size:30px;letter-spacing:-.02em}h2{margin-top:32px}code{font:13px ui-monospace,monospace;background:#8882;padding:1px 5px;border-radius:5px}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #8884;padding:6px 8px;text-align:left}</style>"""

def plan():
    return f"""<!doctype html><meta charset=utf-8>{CSS}<h1>Plan: full-size artifact reader</h1>
<p>The reader becomes an in-app pane under the tab strip instead of a sheet.</p><h2>Approach</h2><ol>
<li>Overlay the page area on <code>store.viewingArtifact</code>; the page stays mounted.</li><li>Hide the side chat while open.</li>
<li>Esc closes the find bar, then the reader.</li><li>Another tab closes the reader.</li></ol><h2>Tickets</h2>
<table><tr><th>#</th><th>Ticket</th><th>Files</th></tr><tr><td>1</td><td>Pane presentation</td><td>RootView, ArtifactViews</td></tr></table>
<h2>Risks</h2><p>WKWebView lifetime on reflow; Escape contention with the palette.</p>"""

def long_report():
    rows = "".join(f"<tr><td>{i}</td><td>Customer-{i}-with-a-quite-long-unbreakable-identifier-{'x'*60}</td><td>{i*37%1000}</td></tr>" for i in range(400))
    secs = "".join(f"<h2>Section {i}: 日本語の見出し 🚀 and a heading that goes on for a while</h2><p>{'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '*8}</p>" for i in range(120))
    return f"""<!doctype html><meta charset=utf-8>{CSS}<h1>Q4 retention report with an extremely long title that keeps going</h1>{secs}<table>{rows}</table>"""

root = tempfile.mkdtemp()
for id_, html in ((PLAN, plan()), (LONG, long_report())):
    d = os.path.join(root, "api", "artifacts", id_); os.makedirs(d)
    open(os.path.join(d, "index.html"), "w").write(html)
os.chdir(root)
http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), http.server.SimpleHTTPRequestHandler).serve_forever()
