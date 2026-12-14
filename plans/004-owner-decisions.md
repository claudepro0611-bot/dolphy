# 004 — Findings that need an owner decision (NOT executed)

## REQUIRES-APPROVAL
1. **KR-19 monospace** (`font-mono`, 36 uses, 23 files, e.g. ticket numbers in `requests/page.tsx:273`). Canon: monospace only for code/CLI/diff, not IDs or numbers. Route A: replace by the text font (+ `tabular-nums` is a separate rule, TY-1, already used project-wide). Route B: keep as the product's ID style. Tradeoff: ID readability vs. consistency.
2. **DEC-9 gradient wordmark** (`app/(auth)/login/page.tsx:90`, `bg-gradient-to-r from-blue-600 to-[#60C1E5] bg-clip-text`). Allowed only if it is brand identity in the design system. A wordmark image already exists (`/brand/dolphy-wordmark-dark.png`). Route A: use the image/solid colour. Route B: keep as brand.

## REQUIRES-APPROVAL + TOUCHES-DS
3. **DS-2a / B-1 hardcoded chart colours** (64 real sites in 23 files after discarding 129 hits inside `app/globals.css`, the token file itself; 87 distinct hex values, e.g. axis ticks `#A1A1AA`/`#637A98` in dashboard and distributsiya pages, `#1b365d`, `#005a9c`). Fix belongs at the source: a shared chart palette (new tokens in `app/globals.css` or `lib/chart-theme.ts`). The palette itself is a design choice.

## Discarded (not findings in this project)
B-2 (5 729 palette classes) and B-3/B-4: Floxen prescribes them. E-3 (border + shadow-sm card): prescribed card pattern. H-1 em dash: detector counts the `'—'` empty-value placeholder in code. D-4 (10): gray text is on transparent/gray, not coloured fill. C-4/C-6: cosmetic, no rule in the pinned canon.
