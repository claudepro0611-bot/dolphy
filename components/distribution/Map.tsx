'use client'

// Client-only wrapper around LeafletMap (Leaflet touches window on import).

import dynamic from 'next/dynamic'

export type { MapPoint } from './LeafletMap'

export const DistMap = dynamic(() => import('./LeafletMap'), {
  ssr: false,
  loading: () => <div className="h-[320px] w-full animate-pulse rounded-xl bg-gray-100 dark:bg-gray-800" />,
})

/** Parses "41.31, 69.27", a Google / Yandex maps link or "geo:" URI into a point. */
export function parseLocation(text: string): { lat: number; lng: number } | null {
  const s = text.trim()
  const patterns = [
    /@(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/, // google .../@41.3,69.2,15z
    /[?&](?:q|ll|query)=(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/, // ?q=41.3,69.2
    /pt=(-?\d{1,3}\.\d+),(-?\d{1,2}\.\d+)/, // yandex pt=lng,lat
    /(-?\d{1,2}\.\d+)\s*[,; ]\s*(-?\d{1,3}\.\d+)/, // plain
  ]
  for (let i = 0; i < patterns.length; i++) {
    const m = patterns[i].exec(s)
    if (!m) continue
    let lat = Number(m[1]), lng = Number(m[2])
    if (i === 2) [lat, lng] = [lng, lat]
    if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) }
  }
  return null
}
