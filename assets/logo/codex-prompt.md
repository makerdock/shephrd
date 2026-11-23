You are designing an ORIGINAL logo mark for "Shephrd", a native macOS app (plus an iPhone companion) that acts as a shepherd for fleets of AI coding agents: many agents working in parallel, one calm overseer keeping them together.

Requirements:
- Simple, geometric, flat. Must stay recognisable at 16x16 px.
- No text, letters or wordmark inside the mark.
- Must not resemble any existing brand's logo.
- Works as a macOS app icon (Apple squircle background, full-bleed 1024x1024 artboard with the mark centred and comfortable padding) and as an iOS app icon (square 1024, no transparency, iOS applies its own mask).
- Also provide a monochrome "template" variant of the bare mark (single colour #000000 on transparent, no background) for small UI use.

Produce 3 distinct options. For each option N (1, 2, 3) write these files into the directory assets/logo/codex/ (create it):
- optionN-icon.svg      : 1024x1024 viewBox, full-colour app icon with background (square, edge to edge, no transparency; the macOS squircle mask is applied later by us)
- optionN-mark.svg      : the bare mark, monochrome #000000 on transparent, viewBox tight-ish square
Hand-write the SVG source yourself (plain paths/circles/rects, no embedded raster, no external fonts, no filters that rasterise badly).
Then write assets/logo/codex/NOTES.md describing each option in 2-3 sentences: the concept and why it reads at 16px.
Only write files inside assets/logo/codex/. Do not modify anything else in the repository.
