import { NextResponse, type NextRequest } from 'next/server'
import { updateSession } from '@/lib/supabase/middleware'

// The site's public domain. Every visit to a *.vercel.app address (browsers
// and the mobile app) is sent here (308, path + query kept). Not redirected:
// /api/* (cron, webhooks) and /mobile/* (excluded from this proxy by the
// matcher below).
const CANONICAL_HOST = 'dolphy.uz'

export function proxy(request: NextRequest) {
  const host = request.headers.get('host') ?? ''
  if (host.endsWith('.vercel.app') && !request.nextUrl.pathname.startsWith('/api/')) {
    const url = new URL(request.nextUrl.pathname + request.nextUrl.search, `https://${CANONICAL_HOST}`)
    return NextResponse.redirect(url, 308)
  }
  return updateSession(request)
}

export const config = {
  matcher: [
    {
      // mobile/ = public files for the Dolphy mobile app (version.json), no login;
      // manifest.webmanifest must load before login too (Add to Home Screen).
      source: '/((?!_next/static|_next/image|favicon.ico|manifest.webmanifest|mobile/|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
      // Client-side navigations and prefetches (RSC requests) skip the proxy:
      // dashboard pages are static client shells (all data comes from
      // Supabase under RLS), so their RSC payload can be served from the
      // nearest Vercel edge instead of a round trip to the function region.
      // Full page loads (typed URL, refresh, login) still run the auth,
      // role and permission checks in updateSession.
      missing: [
        { type: 'header', key: 'rsc' },
        { type: 'header', key: 'next-router-prefetch' },
      ],
    },
  ],
}
