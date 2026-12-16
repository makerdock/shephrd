# Phase 0: Figma clipboard probe

Goal: learn whether a real Figma copy survives (1) a web paste event, (2) the macOS pasteboard read the app will use, and (3) a copy back into Figma. Nothing here is built into the app; it is two files you run on your own Mac.

You need: a Mac with Figma desktop (and Figma in a browser), and this folder (`mac/web/canvas-probe/`). Test file: any Figma file with four things — a plain **frame**, a **component**, an **auto-layout** frame, and a frame with an **image** fill.

## A. What the page sees
1. Open `index.html` in Safari (double-click).
2. In Figma desktop select the frame and press ⌘C. Click the dashed box in the page, press ⌘V.
3. The page shows the clipboard types and whether Figma's `figmeta` / `figma` markers are present. Press **Save sample**.
4. Repeat for the component, the auto-layout frame, and the image frame (4 samples). Repeat once from Figma in a browser.

## B. What the app will see (NSPasteboard)
After each Figma ⌘C, in Terminal in this folder:
`swift pasteboard.swift dump ~/Desktop/figma-probe/<frame|component|autolayout|image>`
This saves every raw pasteboard type (including `public.html`) and `types.txt`.

## C. Copy back
1. Take a saved `public.html.bin` (rename to `x.html`) and run `swift pasteboard.swift write x.html`, or in the page press **Copy back as text/html**.
2. Paste into Figma desktop, then Figma in the browser. Note for each of the four samples: pasted at all? layers right? component still a component? auto-layout kept? image shown?

## Send back
Zip `~/Desktop/figma-probe` plus the `figma-sample-*.json` downloads, and fill this table:

| sample | page paste has Figma data | pasteboard has public.html | paste into Figma desktop | paste into Figma web |
|---|---|---|---|---|
| frame | | | | |
| component | | | | |
| auto-layout | | | | |
| image | | | | |

The samples become the canary test fixtures (`mac/web/canvas/test/fixtures/figma/`). They are real design data: use a throwaway Figma file, not client work.
