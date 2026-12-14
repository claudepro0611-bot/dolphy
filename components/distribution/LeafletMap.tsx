'use client'

// Leaflet map (OpenStreetMap tiles, no API key). Client only: import it via
// components/distribution/Map.tsx (next/dynamic, ssr: false).
//  * picker: click / drag-free pick of one point (CircleMarker, no icon assets)
//  * points: many clients (colour per group), click opens a popup
//    (optional link to the client card); `num` draws a numbered marker,
//    `route` joins the points in their order with a line (day route).

import 'leaflet/dist/leaflet.css'
import { useEffect, useMemo } from 'react'
import L from 'leaflet'
import Link from 'next/link'
import { CircleMarker, MapContainer, Marker, Polyline, Popup, TileLayer, useMap, useMapEvents } from 'react-leaflet'

export interface MapPoint {
  id: string; lat: number; lng: number; label: string; sub?: string; color?: string
  /** Numbered marker (route order). */
  num?: number
  /** Link shown in the popup. */
  href?: string
  hrefLabel?: string
}

const TASHKENT: [number, number] = [41.3111, 69.2797]

function ClickPick({ onPick }: { onPick: (lat: number, lng: number) => void }) {
  useMapEvents({ click: e => onPick(Number(e.latlng.lat.toFixed(6)), Number(e.latlng.lng.toFixed(6))) })
  return null
}

function FlyTo({ center, zoom }: { center: [number, number] | null; zoom?: number }) {
  const map = useMap()
  const lat = center?.[0], lng = center?.[1]
  useEffect(() => { if (lat !== undefined && lng !== undefined) map.setView([lat, lng], zoom ?? Math.max(map.getZoom(), 15)) }, [lat, lng, zoom, map])
  return null
}

function FitPoints({ points }: { points: MapPoint[] }) {
  const map = useMap()
  const sig = points.map(p => `${p.lat},${p.lng}`).join('|')
  useEffect(() => {
    if (points.length === 0) return
    if (points.length === 1) { map.setView([points[0].lat, points[0].lng], 15); return }
    const lats = points.map(p => p.lat), lngs = points.map(p => p.lng)
    map.fitBounds([[Math.min(...lats), Math.min(...lngs)], [Math.max(...lats), Math.max(...lngs)]], { padding: [30, 30] })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, map])
  return null
}

function numIcon(n: number, color: string) {
  return L.divIcon({
    className: '',
    iconSize: [26, 26],
    iconAnchor: [13, 13],
    popupAnchor: [0, -12],
    html: `<div style="width:26px;height:26px;border-radius:9999px;background:${color};color:#fff;border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font:600 11px/1 system-ui,sans-serif">${n}</div>`,
  })
}

function PopupBody({ p }: { p: MapPoint }) {
  return (
    <>
      <b>{p.label}</b>
      {p.sub ? <><br />{p.sub}</> : null}
      {p.href ? <><br /><Link href={p.href}>{p.hrefLabel ?? '→'}</Link></> : null}
    </>
  )
}

export default function LeafletMap({ value, onPick, points, height = 320, onPointClick, route }: {
  value?: { lat: number; lng: number } | null
  onPick?: (lat: number, lng: number) => void
  points?: MapPoint[]
  height?: number
  onPointClick?: (id: string) => void
  route?: boolean
}) {
  const center: [number, number] = value ? [value.lat, value.lng] : TASHKENT
  const line = useMemo(() => (route && points ? points.map(p => [p.lat, p.lng] as [number, number]) : null), [route, points])
  return (
    <MapContainer center={center} zoom={value ? 15 : 12} style={{ height, width: '100%', borderRadius: 12, zIndex: 0 }} scrollWheelZoom>
      <TileLayer attribution='&copy; OpenStreetMap' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
      {onPick && <ClickPick onPick={onPick} />}
      {value && <FlyTo center={[value.lat, value.lng]} />}
      {value && <CircleMarker center={[value.lat, value.lng]} radius={9} pathOptions={{ color: '#0f172a', fillColor: '#2563eb', fillOpacity: 0.9, weight: 2 }} />}
      {points && <FitPoints points={points} />}
      {line && line.length > 1 && <Polyline positions={line} pathOptions={{ color: '#64748b', weight: 2, dashArray: '6 6', opacity: 0.8 }} />}
      {points?.map(p => {
        const handlers = onPointClick ? { click: () => onPointClick(p.id) } : undefined
        return p.num !== undefined ? (
          <Marker key={p.id} position={[p.lat, p.lng]} icon={numIcon(p.num, p.color ?? '#2563eb')} eventHandlers={handlers}>
            <Popup><PopupBody p={p} /></Popup>
          </Marker>
        ) : (
          <CircleMarker key={p.id} center={[p.lat, p.lng]} radius={7}
            pathOptions={{ color: '#ffffff', fillColor: p.color ?? '#2563eb', fillOpacity: 0.95, weight: 1.5 }}
            eventHandlers={handlers}>
            <Popup><PopupBody p={p} /></Popup>
          </CircleMarker>
        )
      })}
    </MapContainer>
  )
}
