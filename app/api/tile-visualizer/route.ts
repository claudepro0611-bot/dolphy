import { NextResponse, type NextRequest } from 'next/server'
import sharp from 'sharp'
import { createClient } from '@/lib/supabase/server'
import { getCompanyId } from '@/lib/supabase/helpers'

// POST multipart { room, tile, surface } -> { image: dataUrl } | { error }.
// Re-draws the customer's room photo with the tile photo laid on the chosen
// surface. Feature `tile_visualizer` only (company_features, RLS-scoped read).
// Images are not stored: they pass through to the image model and back.

export const dynamic = 'force-dynamic'
export const maxDuration = 120

// Cloudflare Workers AI (FLUX.2 klein, multi-reference editing), free daily
// allowance. Needs CLOUDFLARE_API_TOKEN (Workers AI) + CLOUDFLARE_ACCOUNT_ID.
// Google's image models have no free tier, so they are not used.
const MODEL = '@cf/black-forest-labs/flux-2-klein-9b'
const MAX_BYTES = 3_000_000
const MAX_SIDE = 512

const SURFACES = {
  floor: 'the floor',
  walls: 'the walls',
  both: 'the floor and the walls',
} as const
type Surface = keyof typeof SURFACES

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const companyId = await getCompanyId(supabase)
  if (!companyId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const { data: feat } = await supabase
    .from('company_features')
    .select('is_active')
    .eq('company_id', companyId)
    .eq('feature_key', 'tile_visualizer')
    .maybeSingle()
  if (!feat?.is_active) return NextResponse.json({ error: 'feature_disabled' }, { status: 403 })

  let form: FormData
  try { form = await req.formData() } catch { return NextResponse.json({ error: 'invalid_input' }, { status: 400 }) }
  const room = form.get('room')
  const tile = form.get('tile')
  const surface = String(form.get('surface') ?? 'floor') as Surface
  if (!(room instanceof File) || !(tile instanceof File) || !(surface in SURFACES)) {
    return NextResponse.json({ error: 'invalid_input' }, { status: 400 })
  }
  if (room.size > MAX_BYTES || tile.size > MAX_BYTES || !room.type.startsWith('image/') || !tile.type.startsWith('image/')) {
    return NextResponse.json({ error: 'invalid_input' }, { status: 400 })
  }

  const KEEP: Record<Surface, string> = {
    floor: 'The walls, glass partition, ceiling, sink, toilet and all fixtures must stay exactly as in the first image, with the walls untouched. Do not put the tile on any wall.',
    walls: 'The floor, ceiling, sink, toilet and all fixtures must stay exactly as in the first image, with the floor untouched. Do not put the tile on the floor.',
    both: 'The ceiling, sink, toilet and all fixtures must stay exactly as in the first image.',
  }
  const prompt = [
    'Edit the first image (a room, usually a bathroom); the second image is a tile.',
    `Replace ONLY ${SURFACES[surface]} surface with the tile pattern from the second image.`,
    KEEP[surface],
    'Tile pattern, colours and finish copied from the second image, with realistic tile size, grout lines and correct perspective.',
    'Same camera angle and lighting. Output one photorealistic image.',
  ].join(' ')

  const token = process.env.CLOUDFLARE_API_TOKEN
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID
  if (!token || !accountId) {
    console.error('[tile-visualizer] CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID is not set')
    return NextResponse.json({ error: 'generation_failed' }, { status: 502 })
  }

  try {
    // The model accepts input images under 512x512: shrink both, keep the
    // room's aspect ratio for the output (sizes are multiples of 16).
    const roomBuf = Buffer.from(await room.arrayBuffer())
    const tileBuf = Buffer.from(await tile.arrayBuffer())
    const small = (b: Buffer) => sharp(b).rotate().resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer({ resolveWithObject: true })
    const roomImg = await small(roomBuf)
    const tileImg = await small(tileBuf)
    const w = Math.max(16, Math.round(roomImg.info.width / 16) * 16)
    const h = Math.max(16, Math.round(roomImg.info.height / 16) * 16)

    const body = new FormData()
    body.append('prompt', prompt)
    body.append('input_image_0', new Blob([new Uint8Array(roomImg.data)], { type: 'image/jpeg' }), 'room.jpg')
    body.append('input_image_1', new Blob([new Uint8Array(tileImg.data)], { type: 'image/jpeg' }), 'tile.jpg')
    body.append('width', String(Math.min(w, MAX_SIDE)))
    body.append('height', String(Math.min(h, MAX_SIDE)))

    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${MODEL}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body,
      signal: AbortSignal.timeout(110_000),
    })
    const json = await res.json().catch(() => null) as { result?: { image?: string }; errors?: { message?: string }[] } | null
    const b64 = json?.result?.image
    if (!res.ok || !b64) {
      console.error('[tile-visualizer] cloudflare', res.status, json?.errors?.[0]?.message ?? 'no image')
      return NextResponse.json({ error: 'generation_failed' }, { status: 502 })
    }
    return NextResponse.json({ image: `data:image/jpeg;base64,${b64}` })
  } catch (e) {
    console.error('[tile-visualizer]', e instanceof Error ? e.message : e)
    return NextResponse.json({ error: 'generation_failed' }, { status: 502 })
  }
}
