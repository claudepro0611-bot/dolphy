# 001 — Keyboard access for click-only controls
Rule: B-8a (detector), canon pinned public-2026.11.06-1 (2ff9cedd…ab78f). Severity red. Blocking: none. TOUCHES-DS: no.

## Problem (verified; 25 detector hits, 19 discarded as `onClick={e => e.stopPropagation()}` wrappers around real links/buttons/checkboxes)
- `app/(dashboard)/pos/page.tsx:284` product card `<div onClick={onOpen} className={cn('group flex cursor-pointer ...`: not focusable.
- `components/customers/CustomerImportDialog.tsx:147` and `components/prays-list/PriceListForm.tsx:271`: file drop zone `<div onClick={() => fileRef.current?.click()}`: no keyboard way to open the file picker.
- `components/ui/CountrySelect.tsx:85` clear `<span role="button" tabIndex={0}` has no key handler (Enter/Space do nothing).
- Backdrops with pointer-only close: `app/(dashboard)/layout.tsx:44`, `components/customers/CustomerDrawer.tsx:444`, `components/prays-list/PriceListForm.tsx:242` (decorative; not announced).

## Target
- POS card: add `role="button" tabIndex={0}` and `onKeyDown={e => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen() } }}`; add `focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-400 dark:focus-visible:ring-gray-500` (monochrome focus, per CLAUDE.md). The `e.target` guard keeps the inner +/- buttons working (a card contains buttons, so it cannot be a `<button>`).
- Drop zones: add `role="button" tabIndex={0}` and `onKeyDown` Enter/Space -> `fileRef.current?.click()`.
- CountrySelect clear: add `onKeyDown` Enter/Space -> `e.preventDefault(); e.stopPropagation(); onChange('')`.
- Backdrops: add `aria-hidden="true"`.

## Scope bounds
Do not touch the 19 `stopPropagation` wrappers, markup structure, classes other than the focus ring above, or translations.

## Verification
`npx tsc --noEmit` clean; eslint on the 6 files shows no new errors. Not visually verified in a browser (state this in the handoff).
