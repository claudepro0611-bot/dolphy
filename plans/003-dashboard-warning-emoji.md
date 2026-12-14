# 003 — Replace the emoji in the negative-balance banner
Rules: ST-11 and CLAUDE.md "No emojis in UI". Severity red. Blocking: none.

## Problem
`app/(dashboard)/dashboard/page.tsx:820`: `⚠️ Balans manfiy ({companyBalance.toLocaleString()} UZS). Iltimos to&apos;lov qiling.`

## Target
Import `AlertTriangle` from `lucide-react` (existing import block at lines 12-17) and render
`<AlertTriangle className="mr-1.5 inline h-4 w-4 align-[-3px]" aria-hidden="true" />` before the text; remove the emoji. Text unchanged.

## Scope bounds
Telegram bot button emoji (`app/api/telegram/webhook/route.ts`) are chat content, not web UI: untouched. `©` in login is not an emoji.

## Verification
tsc clean; grep for `\p{Extended_Pictographic}` in app/ and components/ shows only the Telegram strings.
