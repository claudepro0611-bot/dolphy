# 002 — List transition properties where `transition-all` animates layout
Rules: G-4 (+G-5 for 500 ms). Severity red/orange. Blocking: none. TOUCHES-DS: no.

## Problem (verified)
`transition-all` animates every property. CLAUDE.md sanctions `transition-all duration-200` as the HOVER transition of cards, so the 11 hover-card sites are left alone (US-001). The remaining sites animate size/position and must name the property:
- `app/(dashboard)/dashboard/page.tsx:329`, `app/(dashboard)/sozlamalar/page.tsx:471` progress fill: `transition-all duration-500` -> `transition-[width] duration-300`
- `components/production/home/OnboardingChecklist.tsx:77` progress fill (`width: pct%`): `transition-all duration-200` -> `transition-[width] duration-200`
- `components/distribution/orders/AddProductsDialog.tsx:125`, `components/distribution/orders/OrderEditor.tsx:61` toggle knob (`left`): `transition-all` -> `transition-[left]`
- `components/ui/StatsPanel.tsx:33` (`grid-rows`): `transition-all duration-200` -> `transition-[grid-template-rows] duration-200`
- `components/layout/Sidebar.tsx:700` (max-height, opacity, margin): `transition-all duration-200 ease-in-out` -> `transition-[max-height,opacity,margin] duration-200 ease-in-out`

## Scope bounds
Only the class token changes. Hover-card `transition-all duration-200` stays (sanctioned). `mahsulotlar/page.tsx:954` also stays (hover card).

## Verification
tsc clean. Behaviour: same animation, only the animated property list is explicit. Not visually verified in a browser.
