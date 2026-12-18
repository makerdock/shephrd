#!/usr/bin/env python3
"""Inline plan-lens CSS and JS into a page and check the basics.

Usage: python3 build.py <content.html> <out.html>

content.html is a full page that carries two markers:
  <!-- plan-lens:css -->   inside <head>, replaced by <style>…</style>
  <!-- plan-lens:js -->    last thing in <body>, replaced by <script>…</script>
Mermaid (assets/vendor) is inlined when the page has a pre.mermaid. Fails on any external script, stylesheet, font or url().
Exits non-zero when a check fails; prints what to fix.
"""
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent / "assets"


EXT = r"(?:https?:)?//[^\s\"')>]+"


def external_refs(html: str) -> list[str]:
    """External script, stylesheet, font or CSS url(): the in-app viewer blocks the network.
    Inline <script> bodies are not scanned (the Mermaid bundle has URLs in it); <a href> is fine."""
    found = []
    for tag in re.findall(r"<(?:script|link)\b[^>]*>", html, re.I):
        m = re.search(r"\b(?:src|href)\s*=\s*[\"']?(" + EXT + ")", tag, re.I)
        if m and (tag[:5].lower() == "<scri" or re.search(r"rel\s*=\s*[\"']?[^\"'>]*(stylesheet|preload|prefetch|icon|modulepreload)", tag, re.I)):
            found.append(m.group(1))
    css = re.findall(r"<style\b[^>]*>(.*?)</style>", html, re.S | re.I) + re.findall(r'\bstyle\s*=\s*"([^"]*)"', html, re.I)
    for c in css:
        found += re.findall(r"@import\s+(?:url\()?\s*[\"']?(" + EXT + ")", c, re.I)
        found += re.findall(r"url\(\s*[\"']?(" + EXT + ")", c, re.I)
    return [f"external resource: {u}: inline it or remove it (the in-app viewer blocks the network)" for u in dict.fromkeys(found)]


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__)
        return 2
    src, out = Path(sys.argv[1]), Path(sys.argv[2])
    html = src.read_text(encoding="utf-8")
    css = (HERE / "plan-lens.css").read_text(encoding="utf-8")
    js = (HERE / "plan-lens.js").read_text(encoding="utf-8")
    problems = []
    for marker in ("<!-- plan-lens:css -->", "<!-- plan-lens:js -->"):
        if marker not in html:
            problems.append(f"missing marker {marker}")
    if not html.lstrip().lower().startswith("<!doctype html>"):
        problems.append("page must begin with <!DOCTYPE html>")
    if 'name="claude:search"' not in html:
        problems.append('add <meta name="claude:search" content="…"> right after <title>')
    # the Needs-you band decides through the app's bridge or copies answers: it needs the .foot and its .copy button
    if 'class="sec needs"' in html and not re.search(r'<div class="foot">.*?class="btn copy"', html, re.S):
        problems.append('the Needs-you band needs <div class="foot"> with <button class="btn copy">Copy answers</button> (the runtime adds Approve / Request changes inside the app)')
    # the app's bridge takes 40 answers per decision (ARTIFACT_DECISION_LIMITS in packages/shared)
    asks = len(re.findall(r'<li[^>]*class="ask[" ]', html))
    if asks > 40:
        problems.append(f"the Needs-you band has {asks} .ask cards; 40 at most")
    # every lens data block must parse and reference real lanes/nodes
    for i, block in enumerate(re.findall(r'<script type="application/json" class="lens-data">(.*?)</script>', html, re.S)):
        try:
            data = json.loads(block)
        except json.JSONDecodeError as e:
            problems.append(f"lens {i}: JSON does not parse: {e}")
            continue
        lanes = {l["id"] for l in data.get("lanes", [])}
        nodes = {n["id"] for n in data.get("nodes", [])}
        seen = set()
        for l in data.get("lanes", []):
            if len(l.get("sub", "")) > 24:
                problems.append(f"lens {i}: lane {l['id']} sub is over 24 characters")
        for n in data.get("nodes", []):
            if n.get("lane") not in lanes:
                problems.append(f"lens {i}: node {n['id']} has unknown lane {n.get('lane')}")
            # a card is about 150px wide at five lanes; longer subtitles get cut with an ellipsis
            if len(n.get("sub", "")) > 20 or len(n.get("title", "")) > 20:
                problems.append(f"lens {i}: card {n['id']} text is too long for a card (title <= 20, sub <= 20 characters); put the rest in its detail")
            cell = (n.get("lane"), n.get("row"))
            if cell in seen:
                problems.append(f"lens {i}: two cards share lane {cell[0]} row {cell[1]}")
            seen.add(cell)
        for e in data.get("edges", []):
            for end in ("from", "to"):
                if e.get(end) not in nodes:
                    problems.append(f"lens {i}: edge {e.get('from')}>{e.get('to')} names unknown node {e.get(end)}")
        keys = {f"{e['from']}>{e['to']}" for e in data.get("edges", [])}
        for s in data.get("steps", []):
            for nid in s.get("nodes", []):
                if nid not in nodes:
                    problems.append(f"lens {i}: step '{s.get('title')}' names unknown node {nid}")
            for k in s.get("edges", []):
                if k.replace(" ", "") not in keys:
                    problems.append(f"lens {i}: step '{s.get('title')}' names unknown edge {k}")
    problems += external_refs(html)
    if problems:
        print("plan-lens build: FAILED")
        for p in problems:
            print(" -", p)
        return 1
    html = html.replace("<!-- plan-lens:css -->", "<style>\n" + css + "\n</style>")
    lib = ""
    if re.search(r'<pre[^>]*class="[^"]*\bmermaid\b', html):
        # the in-app viewer blocks the network: ship Mermaid inside the page, only when there are charts
        mm = (HERE / "vendor" / "mermaid.min.js").read_text(encoding="utf-8")
        lib = "<script>\n" + mm.replace("</script", "<\\/script") + "\n</script>\n"
    html = html.replace("<!-- plan-lens:js -->", lib + "<script>\n" + js + "\n</script>")
    problems = external_refs(html)
    if problems:
        print("plan-lens build: FAILED")
        for p in problems:
            print(" -", p)
        return 1
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html, encoding="utf-8")
    print(f"plan-lens build: ok -> {out} ({len(html):,} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
