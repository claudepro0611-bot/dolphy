// Key-less local voice parser: turns an Uzbek (Latin / Cyrillic) or simple
// Russian command transcript into the SAME VoiceCommand shape that
// POST /api/voice-command returns, without any network call. Names are
// resolved against the catalog the browser already holds (fuzzy match on
// name / SKU / barcode); an id is only returned when one catalog entry is a
// clear best match, otherwise it stays null and the name goes to `missing`.
// Name matching: words go through the synonym dictionary first
// (lib/voice-synonyms.ts: smetana = qaymoq, maslo = sariyog'), then are compared
// by spelling, by a phonetic key (Cyrillic transliterated; o/a, e/i/y, v/f,
// x/h, q/k, zh/j, ts/s folded) and by its consonant skeleton, with an edit
// distance allowance scaled by length (short names: exact key only).
// Pure module (no React; only the synonym data is imported):
// scripts/voice-local-test.mjs runs it directly with Node.
// Customer payments ("Ali 500 ming to'ladi", "Ali do'konidan 2 million naqd
// keldi", "oplata ot Ali 500000"): an explicit payment word, or "... keldi /
// oldim" with an amount, a known CUSTOMER name (better than any supplier) and
// no item / quantity; with items it stays a receipt.
// Recognizer quirks: detached case suffixes ("Qobil dan", "Ali ga") are glued
// back, role words (yetkazuvchi, postavshik, firma, aka ...) are kept out of
// names, and a weight / volume next to an item AND a count ("suzma 300 grmm
// yuz dona") is the item's size spec, not its quantity. Without a count the
// catalog decides: "400g qaymoq" / "qaymoq 400g" picks "Qaymoq 400g" (sizes
// compared in g / ml, so "Qaymoq 0,4 kg" too) with the quantity still to ask;
// before an item sold by the piece it is a spec as well; for a weighed item
// with no such size ("sut 2 kg") it stays the quantity.
// Aliases (item.aliases) are matched exactly like the name; an item scores by
// the best of its name and aliases.

import type { VoiceAction, VoiceCommand } from './voice-command'
import { VOICE_SYNONYMS } from './voice-synonyms'
import { bridgeLang } from './voice-lang'

export interface LocalCatalogItem {
  id: string
  name: string
  sku?: string | null
  barcodes?: (string | null | undefined)[]
  /** Catalog unit (production: kg / l / g / pcs / m) for g -> kg, ml -> l conversion. */
  unit?: string | null
  /** Other names of the item (prod_items / products .aliases): matched like the name. */
  aliases?: (string | null | undefined)[] | null
}

export interface LocalNamed { id: string; name: string }

export interface LocalCatalog {
  items: LocalCatalogItem[]
  suppliers: LocalNamed[]
  customers: LocalNamed[]
  warehouses: LocalNamed[]
  /** Retail: variant sizes (S, M, XL, 42, 50 ml) kept in the heard name but not matched as item words. */
  sizeWords?: string[]
  /** Retail: variant colors (qora, oq ...), same treatment as sizeWords. */
  colorWords?: string[]
}

export type LocalConfidence = 'high' | 'medium' | 'low'

export const LOCAL_CONFIDENCE: Record<LocalConfidence, number> = { high: 0.9, medium: 0.7, low: 0.4 }

export function confidenceLevel(n: number): LocalConfidence {
  return n >= 0.85 ? 'high' : n >= 0.6 ? 'medium' : 'low'
}

/** Minimum similarity for a catalog match; HIGH = no confidence downgrade. */
const THRESHOLD = 0.62
const HIGH = 0.85
/** Best and second best closer than this (different ids) = ambiguous -> null. */
const AMBIGUITY_GAP = 0.04

// ---------------------------------------------------------------------------
// Normalisation

const CYRILLIC: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'j', з: 'z', и: 'i', й: 'y', к: 'k',
  л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'x', ц: 'ts',
  ч: 'ch', ш: 'sh', щ: 'sh', ъ: '', ы: 'i', ь: '', э: 'e', ю: 'yu', я: 'ya', ў: 'o', қ: 'q', ғ: 'g', ҳ: 'h',
}

function transliterate(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === 'е' && (i === 0 || !/[а-яёўқғҳ]/.test(s[i - 1]))) { out += 'ye'; continue }
    out += CYRILLIC[ch] ?? ch
  }
  return out
}

/** Lowercase Latin, no apostrophes, punctuation -> spaces, commas kept as " , ". */
export function normalizeText(input: string): string {
  let s = transliterate(input.toLowerCase().normalize('NFC'))
  s = s.replace(/[ʻʼ'`‘’´ʹ]/g, '')
  s = s.replace(/(\d)[,.](\d)/g, '$1§$2') // decimal separator survives punctuation removal
  s = s.replace(/[-–—_/]/g, ' ')
  s = s.replace(/,/g, ' , ')
  s = s.replace(/[.!?;:()"«»\[\]{}+*#№]/g, ' ')
  s = s.replace(/§/g, '.')
  // Glued digits and letters: "10ta" -> "10 ta", but keep "2xl", "3xl" sizes.
  s = s.replace(/(\d)([a-z])/g, (m, d: string, l: string, off: number, all: string) => {
    const rest = all.slice(off + 1)
    return /^xl\b/.test(rest) ? m : `${d} ${l}`
  })
  return s.replace(/\s+/g, ' ').trim()
}

/** Spelling key (old): ch / sh / c / q / x / w folded, doubles collapsed. */
function phon(s: string): string {
  return s
    .replace(/ch/g, '1').replace(/sh/g, '2')
    .replace(/c/g, 'k').replace(/q/g, 'k').replace(/x/g, 'h').replace(/w/g, 'v')
    .replace(/(.)\1+/g, '$1')
}

/**
 * Phonetic key: the sounds speech-to-text confuses folded together, so
 * "tvarog" / "творог" / "tvorog" share one key. Cyrillic (Russian + Uzbek) is
 * transliterated first; sh (2) and ch (1) stay distinct.
 */
export function phonKey(word: string): string {
  let s = transliterate(word.toLowerCase()).replace(/[ʻʼ'`‘’´ʹ\s]/g, '')
  s = s.replace(/^ye/, 'e')
  s = s.replace(/shch/g, '2').replace(/sh/g, '2').replace(/ch/g, '1')
  s = s.replace(/dzh|dj|zh/g, 'j').replace(/kh/g, 'h').replace(/gh/g, 'g').replace(/ph/g, 'v').replace(/ts/g, 's')
  s = s.replace(/c(?=[eiy])/g, 's').replace(/c/g, 'k')
  s = s.replace(/x/g, 'h').replace(/q/g, 'k').replace(/[fw]/g, 'v')
  s = s.replace(/o/g, 'a').replace(/[eiy]/g, 'i')
  return s.replace(/(.)\1+/g, '$1')
}

/** Consonant skeleton of a phonetic key (first letter kept, vowels dropped). */
function skeleton(key: string): string {
  return key ? (key[0] + key.slice(1).replace(/[aiu]/g, '')).replace(/(.)\1+/g, '$1') : ''
}

/**
 * Similarity of two phonetic keys: equal key 0.96, equal skeleton (3+
 * letters) 0.9, otherwise a small edit distance scaled by length (none for
 * keys up to 4 letters). Same first sound required for any fuzzy hit.
 */
function keySim(ka: string, sa: string, kb: string, sb: string): number {
  if (!ka || !kb) return 0
  if (ka === kb) return 0.96
  if (ka[0] !== kb[0]) return 0
  if (sa === sb && sa.length >= 3) return 0.9
  const L = Math.max(ka.length, kb.length)
  const allow = L <= 4 ? 0 : L <= 7 ? 1 : L <= 10 ? 2 : 3
  if (allow && Math.abs(ka.length - kb.length) <= allow) {
    const d = lev(ka, kb)
    if (d <= allow) return 0.9 - 0.03 * d
  }
  if (sa.length >= 5 && Math.abs(sa.length - sb.length) <= 1 && lev(sa, sb) <= 1) return 0.82
  return 0
}

// --- Synonyms (lib/voice-synonyms.ts): one canonical token per group.

let synExact: Map<string, string> | null = null
let synPhon: Map<string, string> | null = null

function synonymMaps(): [Map<string, string>, Map<string, string>] {
  if (!synExact || !synPhon) {
    synExact = new Map()
    synPhon = new Map()
    for (const group of VOICE_SYNONYMS) {
      const canon = normalizeText(group[0]).replace(/\s/g, '')
      for (const v of group) {
        const n = normalizeText(v).replace(/\s/g, '')
        if (!n) continue
        if (!synExact.has(n)) synExact.set(n, canon)
        // Short words ("sol", "sir", "sut") only by exact spelling.
        const k = phonKey(n)
        if (k.length >= 4 && !synPhon.has(k)) synPhon.set(k, canon)
      }
    }
  }
  return [synExact, synPhon]
}

/** Case suffixes a synonym may carry ("smetanani", "sutdan"); not "ka" / "qa" / "ta" ("sirka" is vinegar). */
const SYN_SUFFIXES = ['lardan', 'larni', 'larga', 'lari', 'lar', 'ning', 'dagi', 'idan', 'iga', 'ini', 'dan', 'ga', 'ni', 'da', 'si', 'i']

/** Words cached up to this many entries, then the cache starts over. */
const CACHE_MAX = 50000
const canonCache = new Map<string, string>()

function synLookup(w: string): string | undefined {
  const [exact, ph] = synonymMaps()
  const hit = exact.get(w)
  if (hit) return hit
  const k = phonKey(w)
  return k.length >= 4 ? ph.get(k) : undefined
}

/** Canonical synonym token of a normalized word (the word itself if none). */
function canonical(w: string): string {
  const cached = canonCache.get(w)
  if (cached !== undefined) return cached
  const u = unitOf(w)
  let c = u && u.kind !== 'pcs' && u.kind !== 'pack' ? u.kind : synLookup(w)
  if (c === undefined) {
    for (const s of SYN_SUFFIXES) {
      if (w.endsWith(s) && w.length - s.length >= 3) {
        c = synLookup(w.slice(0, -s.length))
        if (c) break
      }
    }
  }
  if (canonCache.size >= CACHE_MAX) canonCache.clear()
  canonCache.set(w, c ?? w)
  return c ?? w
}

const SUFFIXES = [
  'larimizdan', 'larimizga', 'laridan', 'lariga', 'larini', 'larning', 'lardan', 'larga', 'larni',
  'lari', 'lar', 'imizdan', 'imizga', 'imiz', 'dagi', 'ning', 'idan', 'iga', 'ini', 'dan', 'ga',
  'ka', 'qa', 'ni', 'da', 'si', 'ta', 'i',
]

/** Russian case / adjective endings ("osnovnogo" ~ "osnovnoy", "kefira" ~ "kefir"); stem kept >= 4 letters. */
const RU_ENDINGS = ['yami', 'ami', 'ogo', 'ego', 'omu', 'emu', 'ymi', 'imi', 'aya', 'yaya', 'ov', 'ev', 'om', 'em', 'oy', 'ey', 'oe', 'ee', 'yy', 'iy', 'ah', 'yah', 'ye', 'yu', 'ya', 'a', 'u', 'y', 'e']

function stems(w: string): string[] {
  const out = new Set([w])
  for (const s of RU_ENDINGS) {
    if (w.endsWith(s) && w.length - s.length >= 4) { out.add(w.slice(0, -s.length)); break }
  }
  for (const s of SUFFIXES) {
    if (w.endsWith(s) && w.length - s.length >= 3) {
      const st = w.slice(0, -s.length)
      out.add(st)
      for (const s2 of SUFFIXES) if (st.endsWith(s2) && st.length - s2.length >= 3) out.add(st.slice(0, -s2.length))
    }
  }
  return [...out]
}

function lev(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[b.length]
}

function ratio(a: string, b: string): number {
  const m = Math.max(a.length, b.length)
  return m === 0 ? 1 : 1 - lev(a, b) / m
}

/** Precomputed per-word keys (canonical word, its stems' spelling / phonetic keys and skeletons). */
interface WordInfo { w: string; spell: string[]; keys: string[]; skels: string[] }

const infoCache = new Map<string, WordInfo>()

function wordInfo(w: string): WordInfo {
  const cached = infoCache.get(w)
  if (cached) return cached
  const st = stems(w)
  const keys = st.map(phonKey)
  const info: WordInfo = { w, spell: st.map(phon), keys, skels: keys.map(skeleton) }
  if (infoCache.size >= CACHE_MAX) infoCache.clear()
  infoCache.set(w, info)
  return info
}

const simCache = new Map<string, number>()

function infoSim(a: WordInfo, b: WordInfo): number {
  if (a.w === b.w) return 1
  const ck = `${a.w}\u0001${b.w}`
  const cached = simCache.get(ck)
  if (cached !== undefined) return cached
  let best = 0
  for (const x of a.spell) {
    for (const y of b.spell) {
      const r = x === y ? 0.97 : ratio(x, y)
      if (r > best) best = r
    }
  }
  if (best < 0.96) {
    for (let i = 0; i < a.keys.length; i++) {
      for (let j = 0; j < b.keys.length; j++) {
        const r = keySim(a.keys[i], a.skels[i], b.keys[j], b.skels[j])
        if (r > best) best = r
      }
    }
  }
  if (simCache.size >= CACHE_MAX * 4) simCache.clear()
  simCache.set(ck, best)
  return best
}

function wordSim(a: string, b: string): number {
  return infoSim(wordInfo(canonical(a)), wordInfo(canonical(b)))
}

function trigrams(s: string): Map<string, number> {
  const p = `  ${s} `
  const m = new Map<string, number>()
  for (let i = 0; i < p.length - 2; i++) {
    const g = p.slice(i, i + 3)
    m.set(g, (m.get(g) ?? 0) + 1)
  }
  return m
}

function dice(a: string, b: string): number {
  if (!a || !b) return 0
  const A = trigrams(a)
  const B = trigrams(b)
  let inter = 0
  let total = 0
  for (const [g, n] of A) { total += n; inter += Math.min(n, B.get(g) ?? 0) }
  for (const n of B.values()) total += n
  return total ? (2 * inter) / total : 0
}

interface Candidate {
  id: string
  /** Canonical (synonym-mapped) name tokens and their keys. */
  tokens: string[]
  infos: WordInfo[]
  /** Numbers and unit words ("1kg", "100 ml") count less than name words. */
  weights: number[]
  compact: string
  /** Phonetic key / skeleton of the name words joined (numbers and units left out). */
  key: string
  skel: string
  /** Name words (not numbers / units). */
  nameWords: number
  codes: string[]
  codeKeys: string[]
}

type Entry = { id: string; name: string; sku?: string | null; barcodes?: (string | null | undefined)[]; aliases?: (string | null | undefined)[] | null }

/** Aliases per item at most (the UI caps them at 30). */
const ALIAS_MAX = 30

const isNumOrUnit = (t: string) => /\d/.test(t) || unitOf(t) !== null

/** Keys are computed once per catalog list (cached by array identity and length). */
const prepCache = new WeakMap<readonly Entry[], { len: number; out: Candidate[] }>()

function candidate(id: string, name: string, codes: string[]): Candidate | null {
  const tokens = normalizeText(name).split(' ').filter(t => t && t !== ',').map(canonical)
  if (tokens.length === 0) return null
  const key = phonKey(tokens.filter(t => !isNumOrUnit(t)).join(''))
  return {
    id,
    tokens,
    infos: tokens.map(wordInfo),
    weights: tokens.map(t => (isNumOrUnit(t) ? 0.3 : 1)),
    compact: phon(tokens.join('')),
    key,
    skel: skeleton(key),
    nameWords: tokens.filter(t => !isNumOrUnit(t)).length,
    codes,
    codeKeys: codes.map(phonKey).filter(k => k.length >= 3),
  }
}

/**
 * One candidate per name: the item's name (with its SKU / barcodes) and one
 * per alias, all under the item id. bestMatch keeps the best score per id, so
 * an item scores by the best of its name and aliases; an alias equal to
 * another item's name ties with it and stays ambiguous.
 */
function prepare(entries: readonly Entry[]): Candidate[] {
  const hit = prepCache.get(entries)
  if (hit && hit.len === entries.length) return hit.out
  const out: Candidate[] = []
  for (const e of entries) {
    const codes = [e.sku, ...(e.barcodes ?? [])]
      .map(c => (c ? normalizeText(c).replace(/\s/g, '') : ''))
      .filter(Boolean)
    const main = candidate(e.id, e.name, codes)
    if (main) out.push(main)
    const seen = new Set([normalizeText(e.name)])
    for (const a of (e.aliases ?? []).slice(0, ALIAS_MAX)) {
      const n = typeof a === 'string' ? normalizeText(a) : ''
      if (!n || seen.has(n)) continue
      seen.add(n)
      const c = candidate(e.id, a as string, [])
      if (c) out.push(c)
    }
  }
  prepCache.set(entries, { len: entries.length, out })
  return out
}

interface Query { raw: string; infos: WordInfo[]; phon: string; key: string; skel: string; rawKey: string; nameWords: number }

function makeQuery(query: string[]): Query {
  const words = query.map(canonical)
  const named = words.filter(w => !isNumOrUnit(w))
  const key = phonKey(named.join(''))
  const raw = query.join('')
  return { raw, infos: words.map(wordInfo), phon: phon(words.join('')), key, skel: skeleton(key), rawKey: phonKey(raw), nameWords: named.length }
}

const WORD_MIN = 0.7

function score(q: Query, c: Candidate): number {
  if (q.infos.length === 0 || c.tokens.length === 0) return 0
  if (c.codes.includes(q.raw)) return 1
  if (q.phon === c.compact) return 1
  if (q.rawKey.length >= 3 && c.codeKeys.includes(q.rawKey)) return 0.97
  let pSum = 0
  for (const qi of q.infos) {
    let best = 0
    for (const ti of c.infos) { const s = infoSim(qi, ti); if (s > best) best = s }
    pSum += best >= WORD_MIN ? best : 0
  }
  const p = pSum / q.infos.length
  let wSum = 0
  let rSum = 0
  for (let k = 0; k < c.infos.length; k++) {
    let best = 0
    for (const qi of q.infos) { const s = infoSim(qi, c.infos[k]); if (s > best) best = s }
    wSum += c.weights[k]
    rSum += c.weights[k] * (best >= WORD_MIN ? best : 0)
  }
  const r = wSum ? rSum / wSum : 0
  const tokenScore = 0.7 * p + 0.3 * r
  const d = dice(q.phon, c.compact)
  const prefix = q.phon.length >= 4 && c.compact.startsWith(q.phon) ? 0.6 + 0.4 * (q.phon.length / c.compact.length) : 0
  // Name glued or split differently ("cocacola", "coca cola"): joined keys. One
  // word against one word is already covered by the token similarity above.
  const whole = q.nameWords > 1 || c.nameWords > 1 ? keySim(q.key, q.skel, c.key, c.skel) : 0
  return Math.max(tokenScore, d, prefix, whole)
}

interface Match { id: string | null; score: number; ambiguous: boolean }

function bestMatch(query: string[], list: Candidate[]): Match {
  if (query.length === 0) return { id: null, score: 0, ambiguous: false }
  const q = makeQuery(query)
  let best: { id: string; s: number } | null = null
  let second = 0
  for (const c of list) {
    const s = score(q, c)
    if (!best || s > best.s) {
      if (best && best.id !== c.id) second = Math.max(second, best.s)
      best = { id: c.id, s }
    } else if (c.id !== best.id) second = Math.max(second, s)
  }
  if (!best || best.s < THRESHOLD) return { id: null, score: best?.s ?? 0, ambiguous: false }
  if (best.s < 0.99 && second >= best.s - AMBIGUITY_GAP) return { id: null, score: best.s, ambiguous: true }
  if (best.s >= 0.99 && second >= 0.99) return { id: null, score: best.s, ambiguous: true }
  return { id: best.id, score: best.s, ambiguous: false }
}

// ---------------------------------------------------------------------------
// Numbers

type NumKind = 'unit' | 'ten' | 'teen' | 'hundreds' | 'hundred' | 'thousand' | 'million' | 'half'

const NUM_WORDS: Record<string, [number, NumKind]> = {
  // Uzbek
  bir: [1, 'unit'], ikki: [2, 'unit'], uch: [3, 'unit'], tort: [4, 'unit'], besh: [5, 'unit'],
  olti: [6, 'unit'], yetti: [7, 'unit'], sakkiz: [8, 'unit'], toqqiz: [9, 'unit'], tokkiz: [9, 'unit'],
  on: [10, 'ten'], yigirma: [20, 'ten'], ottiz: [30, 'ten'], qirq: [40, 'ten'], ellik: [50, 'ten'],
  oltmish: [60, 'ten'], yetmish: [70, 'ten'], sakson: [80, 'ten'], toqson: [90, 'ten'],
  yuz: [100, 'hundred'], ming: [1000, 'thousand'], million: [1e6, 'million'], mln: [1e6, 'million'],
  yarim: [0.5, 'half'], bitta: [1, 'unit'],
  // Russian (transliterated)
  odin: [1, 'unit'], odna: [1, 'unit'], odno: [1, 'unit'], dva: [2, 'unit'], dve: [2, 'unit'],
  tri: [3, 'unit'], chetyre: [4, 'unit'], pyat: [5, 'unit'], shest: [6, 'unit'], sem: [7, 'unit'],
  vosem: [8, 'unit'], devyat: [9, 'unit'], desyat: [10, 'ten'],
  odinnadtsat: [11, 'teen'], dvenadtsat: [12, 'teen'], trinadtsat: [13, 'teen'], chetyrnadtsat: [14, 'teen'],
  pyatnadtsat: [15, 'teen'], shestnadtsat: [16, 'teen'], semnadtsat: [17, 'teen'], vosemnadtsat: [18, 'teen'],
  devyatnadtsat: [19, 'teen'],
  dvadtsat: [20, 'ten'], tridtsat: [30, 'ten'], sorok: [40, 'ten'], pyatdesyat: [50, 'ten'],
  shestdesyat: [60, 'ten'], semdesyat: [70, 'ten'], vosemdesyat: [80, 'ten'], devyanosto: [90, 'ten'],
  sto: [100, 'hundreds'], dvesti: [200, 'hundreds'], trista: [300, 'hundreds'], chetyresta: [400, 'hundreds'],
  pyatsot: [500, 'hundreds'], shestsot: [600, 'hundreds'], semsot: [700, 'hundreds'], vosemsot: [800, 'hundreds'],
  devyatsot: [900, 'hundreds'],
  tysyacha: [1000, 'thousand'], tysyachi: [1000, 'thousand'], tysyach: [1000, 'thousand'], tisyach: [1000, 'thousand'],
  tisyacha: [1000, 'thousand'], tisyachi: [1000, 'thousand'],
  polovina: [0.5, 'half'],
  milliona: [1e6, 'million'], millionov: [1e6, 'million'], tysyachu: [1000, 'thousand'], tisyachu: [1000, 'thousand'],
}

/** Suffixes that may be glued to a number word / digits ("beshta", "8000dan"). */
const NUM_SUFFIXES = ['tadan', 'tasi', 'ta', 'dan']

interface NumTok { value: number; kind: NumKind | 'digit'; suffix: string }

function numToken(tok: string): NumTok | null {
  // 8+ digits is a barcode / code, not a quantity.
  const d = /^(\d{1,7}(?:\.\d+)?)$/.exec(tok)
  if (d) return { value: Number(d[1]), kind: 'digit', suffix: '' }
  const w = NUM_WORDS[tok]
  if (w) return { value: w[0], kind: w[1], suffix: tok === 'bitta' ? 'ta' : '' }
  for (const s of NUM_SUFFIXES) {
    if (tok.endsWith(s) && tok.length > s.length) {
      const stem = tok.slice(0, -s.length)
      const sw = NUM_WORDS[stem] ?? (stem === 'bit' ? NUM_WORDS.bitta : undefined)
      if (sw && sw[1] !== 'half') return { value: sw[0], kind: sw[1], suffix: s }
      if (sw && sw[1] === 'half' && s !== 'dan') return { value: sw[0], kind: sw[1], suffix: s }
    }
  }
  return null
}

type UnitKind = 'pcs' | 'kg' | 'g' | 'l' | 'ml' | 'pack' | 'm'

const UNIT_WORDS: Record<string, UnitKind> = {
  ta: 'pcs', tadan: 'pcs', tasi: 'pcs', dona: 'pcs', donadan: 'pcs', shtuk: 'pcs', shtuki: 'pcs', shtuka: 'pcs', sht: 'pcs',
  kg: 'kg', kilo: 'kg', kilodan: 'kg', kilogramm: 'kg', kilogram: 'kg', kilogramdan: 'kg',
  gramm: 'g', gram: 'g', gr: 'g', g: 'g', grammdan: 'g',
  litr: 'l', l: 'l', litrdan: 'l', litra: 'l', litrov: 'l',
  ml: 'ml', millilitr: 'ml',
  pachka: 'pack', pachkadan: 'pack', quti: 'pack', qutidan: 'pack', karobka: 'pack', korobka: 'pack',
  blok: 'pack', yashik: 'pack', paket: 'pack', qop: 'pack', banka: 'pack', shisha: 'pack', butilka: 'pack',
  metr: 'm',
}

/** Spellings / adjective forms the recognizer produces for measure units ("grmm", "300 grammlik"). */
const UNIT_FUZZY: [RegExp, UnitKind][] = [
  [/^(grm+|gra?m+|grams|grammov|gramma)$/, 'g'],
  [/^(kgs?|kilogrammov|kilogramma)$/, 'kg'],
  [/^(mil+ilitr\w*|mls)$/, 'ml'],
  [/^(litrlar|litrga)$/, 'l'],
  [/^(shtuk\w*|shtk|sht)$/, 'pcs'],
  [/^(pachk\w*|pachek|korob\w*|upakov\w*|yashik\w*|butyl\w*|bloka|blokov)$/, 'pack'],
]
/** "300 grammlik / grammli", "1 litrlik", "0.5 kilolik": always a size spec, never the quantity. */
const UNIT_ADJ = /^(grm+|gra?m+|gr|g|kilo|kilogramm?|kg|litr|l|ml|millilitr)(lik|li)$/

interface UnitInfo { kind: UnitKind; adj: boolean }

/** Unit of a token: exact word, a known misspelling, or an adjective form ("grammlik"). */
function unitOf(t: string): UnitInfo | null {
  const u = UNIT_WORDS[t]
  if (u) return { kind: u, adj: false }
  for (const [re, k] of UNIT_FUZZY) if (re.test(t)) return { kind: k, adj: false }
  const a = UNIT_ADJ.exec(t)
  if (a) {
    const base = a[1]
    const kind: UnitKind = /^(kilo|kilogramm?|kg)$/.test(base) ? 'kg' : /^(litr|l)$/.test(base) ? 'l' : /^(ml|millilitr)$/.test(base) ? 'ml' : 'g'
    return { kind, adj: true }
  }
  return null
}

const MEASURE = new Set<UnitKind>(['g', 'kg', 'l', 'ml'])

/** Case suffixes the recognizer writes as separate words ("Qobil dan", "Ali ga", "Жобр дан"). */
const DETACHED_SUFFIX = new Set(['dan', 'ga', 'ge', 'ning', 'ni', 'da', 'dagi', 'nikidan', 'niki'])

/**
 * Glue a detached case suffix to the word before it: "qobil yetkazuvchi dan"
 * -> "qobil yetkazuvchidan". Not after numbers, units, price / separator words
 * ("12000 dan" is a price, "CC15 dan" a code).
 */
export function glueDetached(norm: string): string {
  const out: string[] = []
  for (const t of norm.split(' ')) {
    const prev = out[out.length - 1]
    if (DETACHED_SUFFIX.has(t) && prev && /^[a-z]+$/.test(prev) && !DETACHED_SUFFIX.has(prev)
      && !SEPARATORS.has(prev) && !PRICE_MARKERS.has(prev) && !PRICE_CUES.has(prev) && NUM_WORDS[prev] === undefined && unitOf(prev) === null) {
      out[out.length - 1] = prev + t
      continue
    }
    out.push(t)
  }
  return out.join(' ')
}

const PRICE_MARKERS = new Set(['som', 'sum', 'somdan', 'sumdan', 'dan', 'rubl', 'rubley', 'rublya', 'sumga', 'somga', 'soma', 'sumov'])
const PRICE_CUES = new Set(['narxi', 'narx', 'narxida', 'narxidan', 'tsena', 'tsenoy', 'po', 'bahosi', 'za', 'tsene'])
const SIZE_CUES = new Set(['razmer', 'razmeri', 'razmerli', 'razmerda', 'olcham', 'olchami', 'olchamli', 'size'])
const SEPARATORS = new Set([',', 'va', 'hamda', 'i', 'yana', 'keyin', 'plyus', 'eshche', 'yeshche', 'potom'])

// Customer payment / sale payment words.
type PayMethod = 'cash' | 'card' | 'transfer'
const PAY_CUE = /\b(tolad\w*|tolov\w*|tolab|tolash|tolagan|tolanadi|tolandi|oplat\w*|zaplat\w*|uplat\w*|vnes\w*|vnyos\w*|pul|puli|pulini)\b/
/** "to'ladik / to'ladim": WE paid (a supplier), not a customer payment. */
const WE_PAID = /\b(toladik|toladim|tolaymiz|toladi(k|m)\w*|zaplatili|oplatili)\b/
const METHOD_WORDS: [RegExp, PayMethod][] = [
  [/^(naqd\w*|naqt\w*|nalich\w*|nal|kesh|cash)$/, 'cash'],
  [/^(karta\w*|kartochk\w*|plastik\w*|terminal\w*|card)$/, 'card'],
  [/^(otkazma\w*|perechisl\w*|perevod\w*|bank\w*|beznal\w*|transfer)$/, 'transfer'],
]
const DEBT_WORDS = /^(nasiya\w*|qarzga|qarzdor\w*|dolg|vdolg|kredit\w*)$/
const PAY_FILLER = /^(orqali|bilan|qilib|qildi|berdi|berib|berildi|keldi|kelgan|keltirdi|tushdi|oldim|oldik|olindi|qabul|qildim|qildik|ot|so|ga|ni|summa\w*|qarzini|qarzidan|qarz\w*|nasiya\w*|dolg\w*|v|za|po|ming|mijoz\w*|klient\w*|pokupatel\w*|dokondan)$/

function methodWord(t: string): PayMethod | null {
  for (const [re, m] of METHOD_WORDS) if (re.test(t)) return m
  return null
}

// ---------------------------------------------------------------------------
// Intent

type Intent = 'create_receipt' | 'create_sale' | 'create_transfer' | 'create_writeoff' | 'ask_question'

const RE = {
  debt: /\b(qarz\w*|dolg\w*|dolzh\w*|doljn\w*|doljen\w*)\b/,
  salesCount: /\b(qancha|nechta|necha|skolko)\b/,
  salesWord: /\b(sotdik|sotdim|sotildi|sotilgan|sotuv\w*|savdo\w*|prodal\w*|prodazh\w*|prodaj\w*)\b/,
  stock: /\b(qoldi|qoldiq\w*|qolgan|qoldimi|ostal\w*|ostatok\w*|ostatk\w*)\b/,
  writeoff: /\b(hisobdan|buzil\w*|brak\w*|spisa\w*|spish\w*|aynig\w*|achig\w*|chirig\w*|singan|sindi|shikast\w*|yaroqsiz\w*|isporch\w*|prosroch\w*)\b|muddati\s+(otgan|otdi|otib|tugagan|tugadi)/,
  transfer: /\b(otkaz\w*|kochir\w*|peremest\w*|peremesh\w*|transfer\w*)\b/,
  // "krim" / "kirm" are common spellings in chat; "qo'sh" normalizes to "qosh".
  receipt: /\b(kirim\w*|krim\w*|kirm\w*|kiriti\w*|kirit|prixod\w*|prihod\w*|oprixod\w*|postup\w*|prinya\w*|primi|prinyat\w*|dobav\w*|privez\w*|zavez\w*|kupil\w*|zakupi\w*|keldi|kelgan|keltirildi|tushdi|qabul|oldik|oldim|zakup\w*|qosh\w*)\b|\bsotib\s+ol\w*/,
  sale: /\b(sot|sotdik|sotdim|sotildi|soting|sotish|sotamiz|sotuv\w*|sotilsin|sotib\s+yubor\w*|prodaj\w*|proday\w*|prodat\w*|otpust\w*|realizuy\w*|prodal\w*|prodat\w*|prodazh\w*|jonat\w*|otgruz\w*|realizats\w*)\b/,
}

/** Tokens that only carry the intent / politeness: removed before entity extraction. */
const INTENT_TOKENS: RegExp[] = [
  /^(kirim\w*|krim\w*|kirm\w*|kiriti\w*|kirit|prixod\w*|prihod\w*|oprixod\w*|postup\w*|prinya\w*|primi|prinyat\w*|dobav\w*|privez\w*|zavez\w*|kupil\w*|zakupi\w*|keldi|kelgan|keltirildi|tushdi|qabul|oldik|oldim|zakup\w*|qosh\w*|sotib)$/,
  /^(sot|sotdik|sotdim|sotildi|soting|sotish|sotamiz|sotuv\w*|sotilsin|prodaj\w*|proday\w*|prodat\w*|otpust\w*|realizuy\w*|prodal\w*|prodat\w*|prodazh\w*|jonat\w*|otgruz\w*|realizats\w*)$/,
  /^(otkaz\w*|kochir\w*|peremest\w*|peremesh\w*|transfer\w*)$/,
  /^(hisobdan|chiqar\w*|buzil\w*|brak\w*|spisa\w*|spish\w*|aynig\w*|achig\w*|chirig\w*|singan|sindi|shikast\w*|yaroqsiz\w*|isporch\w*|prosroch\w*|muddati|otgan|otdi|tugagan|tugadi)$/,
  /^(qil|qiling|qilib|qildim|qildik|qilamiz|qilish|qilinsin|qilsin|qilindi|iltimos|endi|ham|kerak|mana|bor|edi|bugun|bugungi|pozhaluysta|sdelay|sdelat|oformi\w*|nado|nuzhno|davay|zapishi|zapisat|dokument|nakladnuyu|eto|mne|bizga|menga|uchun|olib|yubor\w*|yuboring|tovar|tovari|mahsulot|mahsuloti|sklad\w*|na|v|so|s|ga|ni|kerakli)$/,
]

const QUESTION_TOKENS = /^(qancha|nechta|necha|skolko|qoldi|qoldiq\w*|qolgan|qoldimi|ostal\w*|ostatok\w*|ostatk\w*|qarz\w*|dolg\w*|dolzh\w*|doljn\w*|doljen\w*|bizdan|biz|bizning|my|nam|nas|u|bor|sotdik|sotdim|sotildi|sotilgan|sotuv\w*|savdo\w*|prodal\w*|prodazh\w*|prodaj\w*|bugun|segodnya|jami|hammasi|umumiy|berishimiz|olishimiz|kerak|boldi|edi|ekan|mi)$/

function detectIntents(joined: string): Intent[] {
  const found: Intent[] = []
  if (RE.debt.test(joined) || RE.stock.test(joined) || (RE.salesCount.test(joined) && RE.salesWord.test(joined) && !/\bsotib\b/.test(joined))) {
    found.push('ask_question')
  }
  if (RE.writeoff.test(joined)) found.push('create_writeoff')
  // "o'tkazma orqali / bilan" = paid by bank transfer, not a stock transfer.
  if (RE.transfer.test(joined.replace(/\botkazma\w*\s+(orqali|bilan)\b|\botkazmadan\b/g, ' '))) found.push('create_transfer')
  const receipt = RE.receipt.test(joined)
  if (receipt) found.push('create_receipt')
  const saleText = joined.replace(/\bsotib\s+ol\w*/g, ' ')
  if (RE.sale.test(saleText)) found.push('create_sale')
  return found
}

function writeoffReason(joined: string): 'spoiled' | 'expired' | 'damaged' | 'other' {
  if (/muddati\s+(otgan|otdi|otib|tugagan|tugadi)|\b(srok\w*|prosroch\w*)\b/.test(joined)) return 'expired'
  if (/\b(buzil\w*|aynig\w*|achig\w*|chirig\w*|isporch\w*)\b/.test(joined)) return 'spoiled'
  if (/\b(singan|sindi|shikast\w*|brak\w*|razbit\w*|polomk\w*)\b/.test(joined)) return 'damaged'
  return 'other'
}

// ---------------------------------------------------------------------------
// Token roles

interface Tok {
  t: string
  used: boolean
  /** Role words said with this name ("Qobil aka dan" -> t "qobildan", role ["aka"]); matched only if the catalog name has them. */
  role?: string[]
}

/** Role / legal-form words around a supplier or customer name: never part of the heard name. */
const ROLE_STRONG = /^(yetkazuvchi|yetkazuvchilar|yetkazuvchimiz|postavshik|postavshika|postavshiki|postavshchik|postavshchika|taminotchi|taminotchimiz|mchj|ooo|firma|firmasi)$/
/** Address words ("Akmal aka"): only split off when they carry the case suffix. */
const ROLE_WEAK = /^(aka|opa|akasi|opasi|akam|opam)$/
const ROLE_SUFFIXES = ['nikidan', 'dan', 'ning', 'ga', 'ge', 'da', 'ni', '']

function roleSplit(t: string): { role: string; suffix: string; strong: boolean } | null {
  for (const suf of ROLE_SUFFIXES) {
    if (!t.endsWith(suf)) continue
    const stem = suf ? t.slice(0, -suf.length) : t
    if (ROLE_STRONG.test(stem)) return { role: stem, suffix: suf, strong: true }
    if (ROLE_WEAK.test(stem)) return { role: stem, suffix: suf, strong: false }
  }
  return null
}

/**
 * Role words out of names: "qobil yetkazuvchidan" -> "qobildan" (role kept
 * aside), "yetkazib beruvchi" = one role word, an unsuffixed "yetkazuvchi /
 * postavshik / firma / mchj" is dropped ("ot postavshika Kobil").
 */
function mergeRoles(toks: Tok[]): Tok[] {
  const out: Tok[] = []
  for (let i = 0; i < toks.length; i++) {
    let t = toks[i].t
    const bm = t === 'yetkazib' ? /^beruvchi(\w*)$/.exec(toks[i + 1]?.t ?? '') : null
    if (bm) { t = `yetkazuvchi${bm[1]}`; i++ }
    const r = roleSplit(t)
    if (!r) { out.push(bm ? { t, used: false } : toks[i]); continue }
    const prev = out[out.length - 1]
    if (r.suffix && prev && !prev.used && /^[a-z]+$/.test(prev.t) && !SEPARATORS.has(prev.t) && !isNumberish(prev.t)
      && !INTENT_TOKENS.some(re => re.test(prev.t)) && !roleSplit(prev.t)) {
      prev.t += r.suffix === 'ge' ? 'ga' : r.suffix
      prev.role = [...(prev.role ?? []), r.role]
      continue
    }
    if (r.strong && !r.suffix) continue
    out.push(bm ? { t, used: false } : toks[i])
  }
  return out
}

const WAREHOUSE_WORD = /^(ombor|omborxona|sklad)(i|imiz)?(dan|ga|da|ning)?$/
const WAREHOUSE_ADJ = new Set(['asosiy', 'xom', 'ashyo', 'tayyor', 'mahsulot', 'sovutgich', 'muzlatgich', 'katta', 'kichik', 'yangi', 'eski', 'birinchi', 'ikkinchi', 'markaziy', 'glavniy', 'osnovnoy', 'filial', 'dokon'])

type Role = 'from' | 'to' | 'at'

interface RoleHit { role: Role; id: string | null; heard: string; score: number; ambiguous: boolean }

function isNumberish(t: string): boolean {
  return numToken(t) !== null || UNIT_WORDS[t] !== undefined || PRICE_MARKERS.has(t) || /^\d/.test(t)
}

function plainWord(tok: Tok | undefined): tok is Tok {
  return !!tok && !tok.used && !SEPARATORS.has(tok.t) && !isNumberish(tok.t) && !PRICE_CUES.has(tok.t) && !WAREHOUSE_WORD.test(tok.t)
}

/** Best span of up to 3 tokens ending at `end` (the last token's suffix stripped to `lastStem`). */
function bestSpan(toks: Tok[], end: number, lastStem: string | null, list: Candidate[], allowWithout: boolean): { len: number; match: Match; words: string[] } {
  let best: { len: number; match: Match; words: string[] } = { len: 0, match: { id: null, score: 0, ambiguous: false }, words: [] }
  for (let len = 1; len <= 3; len++) {
    const start = end - len + 1
    if (start < 0) break
    const words: string[] = []
    let ok = true
    for (let k = start; k <= end; k++) {
      if (k === end && lastStem !== null) { words.push(lastStem); continue }
      if (!plainWord(toks[k])) { ok = false; break }
      words.push(toks[k].t)
    }
    if (!ok) break
    if (lastStem === null && words.length === 0) continue
    const m = bestMatch(words, list)
    const better = m.score > best.match.score + 0.02 || (best.len === 0)
    if (better) best = { len, match: m, words }
  }
  if (!allowWithout && best.match.score < THRESHOLD) best = { ...best, len: Math.min(best.len, 1) }
  return best
}

function suffixOf(t: string): { stem: string; suffix: 'dan' | 'ga' | 'ning' } | null {
  if (t.length < 5 && !/(ga|ka|qa)$/.test(t)) return null
  // "alige": the recognizer's spelling of "aliga".
  const m = /^(.{2,}?)(nikidan|dan|ning|iga|ga|ge|ka|qa)$/.exec(t)
  if (!m) return null
  const suf = m[2]
  const stem = m[1]
  if (suf === 'dan' || suf === 'nikidan') return stem.length >= 2 ? { stem, suffix: 'dan' } : null
  if (suf === 'ning') return { stem, suffix: 'ning' }
  if (suf === 'iga') return { stem: `${stem}i`, suffix: 'ga' }
  if (stem.length < 2) return null
  return { stem, suffix: 'ga' }
}

// ---------------------------------------------------------------------------
// Line assembly

/** Weight / volume said with an item next to a count ("suzma 300 g, 100 dona"): picks the variant, not the quantity. */
interface Spec { v: number; unit: UnitKind }
interface Ev { k: 'item'; words: string[]; heard: string[]; spec?: Spec; countBefore?: boolean }
interface EvQty { k: 'qty'; v: number; unit: UnitKind | null }
interface EvPrice { k: 'price'; v: number }
interface EvBare { k: 'bare'; v: number }
interface EvSep { k: 'sep' }
interface EvExtra { k: 'extra'; word: string }
type Event = Ev | EvQty | EvPrice | EvBare | EvSep | EvExtra | { k: 'boundary' }

interface Line { words: string[] | null; heard: string[]; qty: number | null; unit: UnitKind | null; price: number | null; spec: Spec | null }

function tokenize(norm: string): Tok[] {
  const raw = norm.split(' ').filter(Boolean)
  const toks: Tok[] = []
  for (let i = 0; i < raw.length; i++) {
    // "8 000" / "1 200 000" -> one number
    let t = raw[i]
    if (/^\d{1,3}$/.test(t)) while (/^\d{3}$/.test(raw[i + 1] ?? '')) { t += raw[i + 1]; i++ }
    toks.push({ t, used: false })
  }
  return toks
}

function round(n: number, d = 3): number {
  const f = 10 ** d
  return Math.round(n * f) / f
}

/** Number sequence starting at i: value, index after it, glued suffix. */
function readNumber(toks: Tok[], i: number): { value: number; next: number; suffix: string } | null {
  const first = numToken(toks[i].t)
  if (!first) return null
  let total = 0
  let cur = 0
  let lastKind: NumKind | 'digit' | null = null
  let j = i
  let suffix = ''
  while (j < toks.length && !toks[j].used) {
    const n = numToken(toks[j].t)
    if (!n) break
    if (n.kind === 'digit' && lastKind !== null) break
    if (n.kind === 'unit' && lastKind !== null && (lastKind === 'unit' || lastKind === 'digit' || lastKind === 'teen' || lastKind === 'half')) break
    if ((n.kind === 'ten' || n.kind === 'teen') && lastKind !== null && !['hundred', 'hundreds', 'thousand', 'million'].includes(lastKind)) break
    if (n.kind === 'hundreds' && lastKind !== null && !['thousand', 'million'].includes(lastKind)) break
    switch (n.kind) {
      case 'digit': case 'unit': case 'ten': case 'teen': case 'hundreds': cur += n.value; break
      case 'half': cur += 0.5; break
      case 'hundred': cur = (cur || 1) * 100; break
      case 'thousand': total += (cur || 1) * 1000; cur = 0; break
      case 'million': total = (total + (cur || 1)) * 1e6; cur = 0; break
    }
    lastKind = n.kind
    j++
    if (n.suffix) { suffix = n.suffix; break }
  }
  return { value: round(total + cur, 6), next: j, suffix }
}

/** A count quantity starts at j: "100 dona", "yuz ta", "10 shtuk", "beshta". */
function countAt(toks: Tok[], j: number): boolean {
  if (!toks[j] || toks[j].used) return false
  const n = readNumber(toks, j)
  if (!n) return false
  if (n.suffix === 'ta' || n.suffix === 'tasi' || n.suffix === 'tadan') return true
  const after = toks[n.next]
  return !!after && !after.used && unitOf(after.t)?.kind === 'pcs'
}

function isItemWord(tok: Tok | undefined): boolean {
  return !!tok && !tok.used && /[a-z]/.test(tok.t) && !SEPARATORS.has(tok.t) && !isNumberish(tok.t) && unitOf(tok.t) === null
    && !PRICE_CUES.has(tok.t) && !SIZE_CUES.has(tok.t) && !INTENT_TOKENS.some(r => r.test(tok.t))
}

const specText = (s: Spec) => `${s.v} ${s.unit}`

/**
 * Catalog check for a weight / volume said without a count: true = it is the
 * item's size spec ("400g qaymoq" when "Qaymoq 400g" exists), false = the
 * quantity ("sut 2 kg" for a weighed item). `before` = said before the item.
 */
type SpecCheck = (words: string[], spec: Spec, before: boolean) => boolean

function buildEvents(toks: Tok[], sizeWords: Set<string>, colorWords: Set<string>, asSpec: SpecCheck = () => false): Event[] {
  const ev: Event[] = []
  let span: Ev | null = null
  let pendingSpec: Spec | null = null
  let priceCue = false
  const close = () => { if (span) { ev.push(span); span = null } }
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i]
    if (tok.used) { close(); if (ev.length && ev[ev.length - 1].k !== 'boundary') ev.push({ k: 'boundary' }); continue }
    const t = tok.t
    if (SEPARATORS.has(t)) { close(); ev.push({ k: 'sep' }); continue }
    if (PRICE_CUES.has(t)) { close(); priceCue = true; continue }
    if (SIZE_CUES.has(t)) {
      // "razmer 42" / "42 razmer": the number is a size, not a quantity.
      const nx = toks[i + 1]
      if (nx && !nx.used && /^\d+$/.test(nx.t)) {
        nx.used = true
        if (span) span.heard.push(nx.t)
        else ev.push({ k: 'extra', word: nx.t })
        i++
      }
      continue
    }
    const num = readNumber(toks, i)
    if (num) {
      const nx = toks[num.next]
      if (nx && !nx.used && SIZE_CUES.has(nx.t) && Number.isInteger(num.value)) {
        if (span) span.heard.push(String(num.value))
        else ev.push({ k: 'extra', word: String(num.value) })
        i = num.next
        continue
      }
      let unit: UnitKind | null = null
      let unitAdj = false
      let isPrice = priceCue
      let next = num.next
      if (num.suffix === 'dan') isPrice = true
      else if (num.suffix) unit = 'pcs'
      else {
        const after = toks[next]
        const u = after && !after.used ? unitOf(after.t) : null
        if (u) {
          unit = u.kind
          unitAdj = u.adj
          next++
        }
      }
      // Weight / volume next to an item AND a count: the item's size spec, not
      // the quantity ("suzma 300 grmm yuz dona", "10 ta suzma 300 g",
      // "300 gramm suzma 10 ta", "300 grammlik suzma"). Without a count a
      // kg / l amount stays the quantity of a weighed item.
      // "500 gr dan 10 ta": "dan" after a weight followed by a count = "of the 500 g item".
      const danCount = !isPrice && !!unit && MEASURE.has(unit) && toks[next]?.t === 'dan' && !toks[next].used && countAt(toks, next + 1)
      if (danCount) next++
      if (!isPrice && unit && MEASURE.has(unit) && (danCount || !(toks[next] && !toks[next].used && PRICE_MARKERS.has(toks[next].t)))) {
        const sp: Spec = { v: num.value, unit }
        const open = span as Ev | null
        let spec = unitAdj || (danCount && !!open)
        if (!spec && open) spec = countAt(toks, next) || (!!open.countBefore && !isItemWord(toks[next]))
        if (!spec && !open && isItemWord(toks[next])) {
          let j = next
          while (isItemWord(toks[j])) j++
          if (unit === 'g' || unit === 'ml') spec = countAt(toks, j)
          // No count: the catalog decides ("400g qaymoq" -> "Qaymoq 400g").
          if (!spec) spec = asSpec(toks.slice(next, j).map(x => x.t), sp, true)
        }
        if (!spec && open && !countAt(toks, next)) spec = asSpec(open.words, sp, false)
        if (spec && !(open && open.spec)) {
          if (open) { open.spec = sp; open.heard.push(specText(sp)) } else pendingSpec = sp
          i = next - 1
          continue
        }
      }
      close()
      priceCue = false
      if (!num.suffix) {
        const p = toks[next]
        if (p && !p.used && PRICE_MARKERS.has(p.t)) {
          if (unit === null) isPrice = true
          next++
        }
      }
      if (isPrice) ev.push({ k: 'price', v: num.value })
      else if (unit) ev.push({ k: 'qty', v: num.value, unit })
      else ev.push({ k: 'bare', v: num.value })
      i = next - 1
      continue
    }
    if (unitOf(t) && (t.length > 2 || !sizeWords.has(t))) continue // stray unit word (never its own line)
    if (PRICE_MARKERS.has(t)) continue
    if (INTENT_TOKENS.some(r => r.test(t))) continue
    if (sizeWords.has(t) || colorWords.has(t)) {
      if (span) span.heard.push(t)
      else ev.push({ k: 'extra', word: t })
      continue
    }
    if (!span) {
      const last = ev[ev.length - 1]
      span = { k: 'item', words: [], heard: [], countBefore: !!last && last.k === 'qty' && last.unit === 'pcs' }
      if (pendingSpec) { span.spec = pendingSpec; span.heard.push(specText(pendingSpec)); pendingSpec = null }
    }
    span.words.push(t)
    span.heard.push(t)
  }
  close()
  return ev
}

function assemble(ev: Event[], hasPrice: boolean): Line[] {
  const lines: Line[] = []
  let cur: Line | null = null
  let sealed = false
  let pendingExtra: string[] = []
  const newLine = () => {
    cur = { words: null, heard: [...pendingExtra], qty: null, unit: null, price: null, spec: null }
    pendingExtra = []
    lines.push(cur)
    sealed = false
    return cur
  }
  for (const e of ev) {
    const c = cur as Line | null
    switch (e.k) {
      case 'item': {
        const l = !c || sealed || c.words ? newLine() : c
        l.words = e.words
        l.spec = e.spec ?? null
        l.heard.push(...e.heard)
        break
      }
      case 'qty': {
        const l = !c || c.qty !== null || (sealed && c.words) ? newLine() : c
        l.qty = e.v
        l.unit = e.unit
        break
      }
      case 'price': {
        const l = !c || c.price !== null ? newLine() : c
        l.price = e.v
        break
      }
      case 'bare': {
        if (c && c.qty === null && !(sealed && c.words)) c.qty = e.v
        else if (hasPrice && c && c.price === null && c.qty !== null) c.price = e.v
        else newLine().qty = e.v
        break
      }
      case 'sep':
        // "Coca-Cola, 10 ta, ..." - a comma only closes a line that already has its quantity.
        if (c && c.words && c.qty !== null) sealed = true
        break
      case 'extra':
        if (c && !sealed) c.heard.push(e.word)
        else pendingExtra.push(e.word)
        break
      default:
        break
    }
  }
  // A line needs an item word; a leftover number only stands alone when nothing was named.
  const named = lines.filter(l => l.words)
  return named.length ? named : lines.filter(l => l.qty !== null || l.price !== null)
}

const baseSize = (v: number, u: UnitKind): [number, UnitKind] => (u === 'kg' ? [v * 1000, 'g'] : u === 'l' ? [v * 1000, 'ml'] : [v, u])

/** Weights / volumes written in a catalog name ("Suzma 300g", "Qaymoq 0,4 kg"), in g / ml. */
function nameSizes(name: string): [number, UnitKind][] {
  const toks = normalizeText(name).split(' ')
  const out: [number, UnitKind][] = []
  for (let i = 0; i < toks.length - 1; i++) {
    if (!/^\d+(\.\d+)?$/.test(toks[i])) continue
    const u = unitOf(toks[i + 1])
    if (u && MEASURE.has(u.kind)) out.push(baseSize(Number(toks[i]), u.kind))
  }
  return out
}

/** The name carries exactly this size (g / kg and ml / l converted). */
function hasSize(name: string, spec: Spec): boolean {
  const want = baseSize(spec.v, spec.unit)
  return nameSizes(name).some(g => g[1] === want[1] && Math.abs(g[0] - want[0]) < 1e-6)
}

/** The catalog name's own weight / volume ("Suzma 300g") agrees with the heard spec; a name without one fits any. */
function specFits(name: string, spec: Spec): boolean {
  return nameSizes(name).length === 0 || hasSize(name, spec)
}

/** Items matching the name this close to the best one may be picked by their size. */
const SPEC_MARGIN = 0.2

/**
 * The item named by `words` whose name carries `spec` ("qaymoq" + 400 g among
 * Qaymoq 400g / Qaymoq 200g / Qaymoq 0.4kg). null = no such item; two equally
 * good sized items = ambiguous.
 */
function specPick(words: string[], spec: Spec, list: Candidate[], nameOf: (id: string) => string): Match | null {
  if (words.length === 0) return null
  const q = makeQuery(words)
  const byId = new Map<string, number>()
  for (const c of list) {
    const s = score(q, c)
    if (s > (byId.get(c.id) ?? 0)) byId.set(c.id, s)
  }
  let top = 0
  for (const s of byId.values()) if (s > top) top = s
  if (top < THRESHOLD) return null
  const floor = Math.max(THRESHOLD, top - SPEC_MARGIN)
  const sized = [...byId].filter(([id, s]) => s >= floor && hasSize(nameOf(id), spec)).sort((a, b) => b[1] - a[1])
  if (sized.length === 0) return null
  const [id, s] = sized[0]
  if (sized.length > 1 && sized[1][1] >= s - AMBIGUITY_GAP) return { id: null, score: s, ambiguous: true }
  return { id, score: s, ambiguous: false }
}

// ---------------------------------------------------------------------------
// Customer payment

/**
 * "Ali 500 ming to'ladi" -> create_customer_payment. `explicit` = a payment
 * word was said; otherwise ("Ali do'konidan 2 million naqd keldi") it is only
 * a payment when the name is a known customer (better than any supplier) and
 * nothing looks like an item or a quantity. null = not a customer payment.
 */
function parsePayment(norm: string, catalog: LocalCatalog, explicit: boolean): VoiceCommand | null {
  const joined = ` ${norm.replace(/ , /g, ' ')} `
  if (WE_PAID.test(joined)) return null
  const toks = tokenize(norm)
  let method: PayMethod | null = null
  for (const tok of toks) {
    const m = methodWord(tok.t)
    if (m) { if (!method) method = m; tok.used = true }
  }
  // Amounts: the largest number said; a quantity ("10 ta", "5 kg") means items.
  let amount: number | null = null
  let hasQty = false
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].used) continue
    const num = readNumber(toks, i)
    if (!num) continue
    let next = num.next
    const after = toks[next]
    if (num.suffix === 'ta' || (after && !after.used && UNIT_WORDS[after.t])) hasQty = true
    while (toks[next] && !toks[next].used && (PRICE_MARKERS.has(toks[next].t) || UNIT_WORDS[toks[next].t])) next++
    for (let k = i; k < next; k++) toks[k].used = true
    if (amount === null || num.value > amount) amount = num.value
    i = next - 1
  }
  if (hasQty && !explicit) return null
  const words = toks
    .filter(x => !x.used && !SEPARATORS.has(x.t) && !isNumberish(x.t) && !PAY_CUE.test(` ${x.t} `) && !PAY_FILLER.test(x.t) && !DEBT_WORDS.test(x.t) && !INTENT_TOKENS.some(r => r.test(x.t)))
    .map(x => { const sx = suffixOf(x.t); return sx && sx.suffix !== 'ning' ? sx.stem : sx ? sx.stem : x.t })
    .filter(w => w.length >= 2)
  const customers = prepare(catalog.customers)
  const suppliers = prepare(catalog.suppliers)
  const items = prepare(catalog.items)
  // Best customer span (up to 3 words) anywhere in the remaining words.
  let best: { start: number; len: number; m: Match } = { start: 0, len: 0, m: { id: null, score: 0, ambiguous: false } }
  for (let st = 0; st < words.length; st++) {
    for (let len = 1; len <= 3 && st + len <= words.length; len++) {
      const m = bestMatch(words.slice(st, st + len), customers)
      if (m.score > best.m.score + 0.02 || best.len === 0) best = { start: st, len, m }
    }
  }
  const sm = words.length ? bestMatch(words, suppliers) : { id: null, score: 0, ambiguous: false }
  const rest = words.filter((_, i) => i < best.start || i >= best.start + best.len)
  const restIsItem = rest.some(w => bestMatch([w], items).score >= THRESHOLD)
  if (!explicit) {
    if (amount === null || !best.m.id || best.m.score < sm.score || restIsItem) return null
  } else if (sm.id && sm.score > best.m.score + AMBIGUITY_GAP) {
    // A supplier name: that is a supplier payment, not ours to post here.
    return null
  }
  const heard = best.len ? words.slice(best.start, best.start + best.len).join(' ') : words.join(' ')
  const missing: string[] = []
  let level: LocalConfidence = 'high'
  if (!best.m.id) { missing.push(M.payer); level = 'medium' } else if (best.m.score < HIGH) level = 'medium'
  if (amount === null || !(amount > 0)) { missing.push(M.amount); level = best.m.id ? 'medium' : 'low' }
  return {
    command: {
      action: 'create_customer_payment',
      customer_id: best.m.id,
      customer_name_heard: heard || null,
      amount: amount !== null && amount > 0 ? amount : null,
      method,
    },
    missing,
    confidence: LOCAL_CONFIDENCE[level],
  }
}

// ---------------------------------------------------------------------------
// Public entry

const M = {
  supplier: 'Kimdan?',
  customer: 'Qaysi mijozga?',
  item: 'Qaysi mahsulot?',
  qty: 'Nechta?',
  price: 'Narxi qancha?',
  from: 'Qaysi ombordan?',
  to: 'Qaysi omborga?',
  payer: 'Qaysi mijoz?',
  amount: 'Qancha?',
}

export function parseVoiceLocal(text: string, catalog: LocalCatalog, opts: { defaultAction?: 'create_receipt' } = {}): VoiceCommand {
  // English / Russian function words -> the parser's vocabulary (lib/voice-lang.ts).
  const norm = glueDetached(bridgeLang(normalizeText(text)))
  const joined = ` ${norm.replace(/ , /g, ' ')} `
  let detected = detectIntents(joined)
  // "nasiyaga / qarzga sot" is a sale on credit, not a debt question.
  if (detected.includes('create_sale') && /\b(nasiya\w*|qarzga|v dolg)\b/.test(joined)) detected = detected.filter(i => i !== 'ask_question')

  // Customer payment: an explicit payment word, or a receipt-like phrase
  // ("... dan ... keldi") that names a known customer with an amount and no items.
  if (norm && catalog.customers.length > 0) {
    const explicit = PAY_CUE.test(joined) && !detected.includes('create_sale') && !detected.includes('create_transfer') && !detected.includes('create_writeoff')
    const receiptLike = !explicit && detected.every(i => i === 'create_receipt') && !/\b(kirim\w*|krim\w*|prixod\w*|prihod\w*)\b/.test(joined)
    if (explicit || receiptLike) {
      const pay = parsePayment(norm, catalog, explicit)
      if (pay) return pay
    }
  }

  // Shop mode only does receipts: "Imagination 10 ta" without a verb is a receipt.
  const intents = detected.length === 0 && opts.defaultAction ? [opts.defaultAction] : detected
  const unknown: VoiceCommand = { command: { action: 'unknown', message: '' }, missing: [], confidence: LOCAL_CONFIDENCE.low }
  if (!norm || intents.length === 0) return unknown
  const intent = intents[0]
  let level: LocalConfidence = intents.length > 1 && !(intents.length === 2 && intents.includes('create_sale') && intents.includes('ask_question')) ? 'low' : 'high'
  const down = (l: LocalConfidence) => {
    const rank = { high: 2, medium: 1, low: 0 }
    if (rank[l] < rank[level]) level = l
  }

  const items = prepare(catalog.items)
  const suppliers = prepare(catalog.suppliers)
  const customers = prepare(catalog.customers)
  const warehouses = prepare(catalog.warehouses)
  const sizeWords = new Set((catalog.sizeWords ?? []).map(s => normalizeText(s).replace(/\s/g, '')).filter(Boolean))
  const colorWords = new Set((catalog.colorWords ?? []).flatMap(s => normalizeText(s).split(' ')).filter(w => w && w.length >= 2))

  const toks = mergeRoles(tokenize(norm))
  // Russian transfer prepositions (otherwise filler): "s / so" = from, "v / vo / na" = to.
  if (intent === 'create_transfer') {
    for (const tok of toks) {
      if (tok.t === 's' || tok.t === 'so') tok.t = 'iz'
      else if (tok.t === 'v' || tok.t === 'vo' || tok.t === 'na') tok.t = 'dlya'
    }
  }

  // Intent / politeness words out first (they must not become item names).
  const dropIntent = (t: string) => INTENT_TOKENS.some(r => r.test(t))
  for (const tok of toks) if (dropIntent(tok.t)) tok.used = true
  // Sale payment: "nasiyaga" = debt, "naqd / karta / o'tkazma" = the method.
  let salePayment: 'cash' | 'card' | 'transfer' | 'debt' | null = null
  if (intent === 'create_sale') {
    for (const tok of toks) {
      if (tok.used) continue
      if (DEBT_WORDS.test(tok.t)) { salePayment = 'debt'; tok.used = true; continue }
      const m = methodWord(tok.t)
      if (m) { if (salePayment !== 'debt') salePayment = salePayment ?? m; tok.used = true }
      else if (tok.t === 'orqali') tok.used = true
    }
  }
  if (intent === 'ask_question') for (const tok of toks) if (QUESTION_TOKENS.test(tok.t)) tok.used = true
  // Intent words are dropped entirely, so they do not split item names.
  const work: Tok[] = toks.filter(t => !t.used)

  // --- Warehouses: "<name> omboridan / omboriga / omborida"
  const whHits: RoleHit[] = []
  for (let i = 0; i < work.length; i++) {
    const m = WAREHOUSE_WORD.exec(work[i].t)
    if (!m || work[i].used) continue
    const role: Role = m[3] === 'dan' ? 'from' : m[3] === 'ga' ? 'to' : 'at'
    work[i].used = true
    let len = 0
    let match: Match = { id: null, score: 0, ambiguous: false }
    let words: string[] = []
    for (let l = 1; l <= 3; l++) {
      const start = i - l
      if (start < 0 || !plainWord(work[start])) break
      const ws = work.slice(start, i).map(x => x.t)
      const mm = bestMatch([...ws, 'ombor'], warehouses)
      const m2 = bestMatch(ws, warehouses)
      const pick = m2.score > mm.score ? m2 : mm
      if (pick.score > match.score + 0.02) { match = pick; len = l; words = ws }
    }
    if (match.score < THRESHOLD) {
      // Keep only typical warehouse adjectives as the heard name.
      let l = 0
      while (l < 3 && i - l - 1 >= 0 && plainWord(work[i - l - 1]) && WAREHOUSE_ADJ.has(work[i - l - 1].t)) l++
      len = l
      words = work.slice(i - l, i).map(x => x.t)
      // A single warehouse company: "omborga" alone is enough.
      if (warehouses.length === 1 && words.length === 0) match = { id: warehouses[0].id, score: 0.8, ambiguous: false }
    }
    for (let k = i - len; k < i; k++) work[k].used = true
    whHits.push({ role, id: match.id, heard: words.join(' '), score: match.score, ambiguous: match.ambiguous })
  }

  // --- Suffix roles: "<name>dan" (supplier / source), "<name>ga" (customer / target), "<name>ning".
  const sourceList = intent === 'create_receipt' ? suppliers
    : intent === 'create_sale' || intent === 'create_transfer' || intent === 'create_writeoff' ? warehouses : null
  const targetList = intent === 'create_sale' ? customers
    : intent === 'create_transfer' || intent === 'create_receipt' ? warehouses : null
  const primarySource = intent === 'create_receipt' || intent === 'create_transfer'
  const primaryTarget = intent === 'create_sale' || intent === 'create_transfer'
  const roleHits: { role: 'source' | 'target'; hit: RoleHit }[] = []

  // Russian prepositions: "ot <name>" (supplier), "dlya / klientu <name>" (customer).
  for (let i = 0; i < work.length - 1; i++) {
    const t = work[i].t
    if (work[i].used || !['ot', 'dlya', 'klientu', 'pokupatelyu', 'iz'].includes(t)) continue
    const role = t === 'ot' || t === 'iz' ? 'source' : 'target'
    const list = role === 'source' ? (t === 'iz' ? warehouses : sourceList) : targetList
    if (!list) continue
    let best: { len: number; match: Match; words: string[] } = { len: 0, match: { id: null, score: 0, ambiguous: false }, words: [] }
    for (let l = 1; l <= 3 && i + l < work.length; l++) {
      if (!plainWord(work[i + l])) break
      const ws = work.slice(i + 1, i + 1 + l).map(x => x.t)
      const m = bestMatch(ws, list)
      if (best.len === 0 || m.score > best.match.score + 0.02) best = { len: l, match: m, words: ws }
    }
    if (best.len === 0) continue
    if (best.match.score < THRESHOLD) best = { ...best, len: 1, words: best.words.slice(0, 1) }
    work[i].used = true
    for (let k = i + 1; k <= i + best.len; k++) work[k].used = true
    roleHits.push({ role, hit: { role: role === 'source' ? 'from' : 'to', id: best.match.id, heard: best.words.join(' '), score: best.match.score, ambiguous: best.match.ambiguous } })
  }

  for (let i = 0; i < work.length; i++) {
    const tok = work[i]
    if (tok.used || isNumberish(tok.t) || SEPARATORS.has(tok.t) || PRICE_CUES.has(tok.t)) continue
    const sx = suffixOf(tok.t)
    if (!sx || sx.suffix === 'ning') continue
    const role = sx.suffix === 'dan' ? 'source' : 'target'
    if (role === 'source' && roleHits.some(r => r.role === 'source')) continue
    if (role === 'target' && roleHits.some(r => r.role === 'target')) continue
    const list = role === 'source' ? sourceList : targetList
    if (!list) continue
    const primary = role === 'source' ? primarySource : primaryTarget
    let span = bestSpan(work, i, sx.stem, list, true)
    // Role words ("aka", "yetkazuvchi") count only when the catalog name has them.
    if (tok.role?.length) {
      const withRole = [...span.words, ...tok.role]
      const rm = bestMatch(withRole, list)
      if (rm.score > span.match.score + 0.02) span = { ...span, match: rm, words: withRole }
    }
    const itemScore = Math.max(bestMatch([tok.t], items).score, bestMatch([sx.stem], items).score)
    if (span.match.score >= THRESHOLD && span.match.score >= itemScore) {
      for (let k = i - span.len + 1; k <= i; k++) work[k].used = true
      roleHits.push({ role, hit: { role: role === 'source' ? 'from' : 'to', id: span.match.id, heard: span.words.join(' '), score: span.match.score, ambiguous: span.match.ambiguous } })
    } else if (primary && itemScore < THRESHOLD) {
      tok.used = true
      roleHits.push({ role, hit: { role: role === 'source' ? 'from' : 'to', id: null, heard: sx.stem, score: span.match.score, ambiguous: span.match.ambiguous } })
    }
  }

  // --- Unsuffixed name (Russian / English word order): "proday Frutty ayran 10 shtuk".
  // Only a confident catalog match that is not also an item name.
  const bareRole: 'source' | 'target' | null = intent === 'create_sale' ? 'target' : intent === 'create_receipt' ? 'source' : null
  if (bareRole && !roleHits.some(r => r.role === bareRole)) {
    const list = bareRole === 'target' ? customers : suppliers
    let best: { start: number; len: number; match: Match; words: string[] } | null = null
    for (let st = 0; st < work.length; st++) {
      for (let len = 1; len <= 3 && st + len <= work.length; len++) {
        const span = work.slice(st, st + len)
        if (!span.every(x => plainWord(x) && /[a-z]/.test(x.t) && !INTENT_TOKENS.some(r => r.test(x.t)))) break
        const ws = span.map(x => x.t)
        const m = bestMatch(ws, list)
        if (!m.id || m.score < THRESHOLD) continue
        const itemScore = bestMatch(ws, items).score
        if (m.score < HIGH ? itemScore >= THRESHOLD : itemScore >= m.score - 0.05) continue
        if (!best || m.score > best.match.score + 0.02) best = { start: st, len, match: m, words: ws }
      }
    }
    if (best) {
      for (let k = best.start; k < best.start + best.len; k++) work[k].used = true
      roleHits.push({ role: bareRole, hit: { role: bareRole === 'source' ? 'from' : 'to', id: best.match.id, heard: best.words.join(' '), score: best.match.score, ambiguous: false } })
    }
  }

  // --- Questions
  if (intent === 'ask_question') {
    const isDebt = RE.debt.test(joined)
    const isStock = !isDebt && RE.stock.test(joined)
    if (!isDebt && !isStock) {
      return { command: { action: 'ask_question', question: 'sales_today', item_id: null, supplier_id: null, customer_id: null }, missing: [], confidence: LOCAL_CONFIDENCE[level] }
    }
    // Remaining words (suffixes stripped) form the name.
    const nameWords = toks
      .filter(t => !t.used && !SEPARATORS.has(t.t) && !isNumberish(t.t))
      .map(t => { const sx = suffixOf(t.t); return sx ? sx.stem : t.t })
      .filter(w => w.length >= 2)
    if (isStock) {
      const m = nameWords.length ? bestMatch(nameWords, items) : { id: null, score: 0, ambiguous: false }
      if (!m.id) down('medium')
      else if (m.score < HIGH) down('medium')
      return {
        command: { action: 'ask_question', question: 'stock', item_id: m.id, supplier_id: null, customer_id: null },
        missing: m.id ? [] : [M.item],
        confidence: LOCAL_CONFIDENCE[level],
      }
    }
    const supplierCue = /\b(qarzmiz|qarzimiz|qarzdormiz|qarzdomiz|berishimiz|doljny|dolzhny)\b/.test(joined) || /\bbiz\b/.test(joined) && !/\bbizdan\b/.test(joined)
    const customerCue = /\b(qarzi|qarzdor|bizdan|olishimiz|doljen|dolzhen)\b/.test(joined) || /\w+ning\b/.test(joined)
    const targetHit = /\w(ga|ka|qa)\b/.test(joined) && supplierCue
    const sm = nameWords.length ? bestMatch(nameWords, suppliers) : { id: null, score: 0, ambiguous: false }
    const cm = nameWords.length ? bestMatch(nameWords, customers) : { id: null, score: 0, ambiguous: false }
    let question: 'supplier_debt' | 'customer_debt'
    if ((supplierCue || targetHit) && !customerCue) question = 'supplier_debt'
    else if (customerCue && !supplierCue) question = 'customer_debt'
    else question = sm.score > cm.score ? 'supplier_debt' : 'customer_debt'
    const m = question === 'supplier_debt' ? sm : cm
    if (nameWords.length && !m.id) down('medium')
    return {
      command: {
        action: 'ask_question', question, item_id: null,
        supplier_id: question === 'supplier_debt' ? m.id : null,
        customer_id: question === 'customer_debt' ? m.id : null,
      },
      missing: [],
      confidence: LOCAL_CONFIDENCE[level],
    }
  }

  // --- Lines
  const hasPrice = intent === 'create_receipt' || intent === 'create_sale'
  const itemById = new Map(catalog.items.map(i => [i.id, i]))
  const nameOf = (id: string) => itemById.get(id)?.name ?? ''
  const WEIGHED = new Set(['kg', 'l', 'g', 'ml'])
  // A weight / volume without a count is the item's size when a catalog item of
  // that name carries it; said before an item that is not weighed (pieces),
  // too. Otherwise (a weighed item) it stays the quantity in kg / l.
  const asSpec: SpecCheck = (words, sp, before) => {
    if (specPick(words, sp, items, nameOf)) return true
    if (!before) return false
    const m = bestMatch(words, items)
    const unit = m.id ? itemById.get(m.id)?.unit ?? null : null
    return !!m.id && !!unit && !WEIGHED.has(unit)
  }
  const events = buildEvents(work, sizeWords, colorWords, asSpec)
  // Split an unmatched multi-word span into two matched items ("kola fanta").
  const expanded: Event[] = []
  for (const e of events) {
    if (e.k !== 'item' || e.words.length < 2 || e.spec) { expanded.push(e); continue }
    const whole = bestMatch(e.words, items)
    if (whole.score >= THRESHOLD) { expanded.push(e); continue }
    let split: Event[] | null = null
    for (let cut = 1; cut < e.words.length && !split; cut++) {
      const a = e.words.slice(0, cut)
      const b = e.words.slice(cut)
      if (bestMatch(a, items).id && bestMatch(b, items).id) {
        split = [{ k: 'item', words: a, heard: a }, { k: 'item', words: b, heard: b }]
      }
    }
    expanded.push(...(split ?? [e]))
  }
  const lines = assemble(expanded, hasPrice)
  const missing: string[] = []
  const need = (m: string) => { if (!missing.includes(m)) missing.push(m) }

  const outLines = lines.map(l => {
    let m: Match = l.words ? bestMatch(l.words, items) : { id: null, score: 0, ambiguous: false }
    if (l.words && l.spec) {
      // "suzma 300 g": the name with its size first ("Suzma 300g" among 300g /
      // 500g), then the name alone if its catalog size agrees (or it has none).
      const spec = l.spec
      const fits = (x: Match) => !!x.id && specFits(itemById.get(x.id)?.name ?? '', spec)
      const full = bestMatch([...l.words, String(spec.v), spec.unit], items)
      if (fits(full)) m = full
      else {
        // Size written differently in the name ("Qaymoq 0.4kg" for "400 g").
        const sized = specPick(l.words, spec, items, nameOf)
        if (sized?.id) m = sized
        else if (!fits(m)) m = { id: null, score: Math.max(m.score, full.score), ambiguous: m.ambiguous || full.ambiguous || !!sized?.ambiguous }
      }
    }
    if (!m.id) { need(M.item); down('medium') } else if (m.score < HIGH) down('medium')
    let qty = l.qty
    const unit = m.id ? itemById.get(m.id)?.unit ?? null : null
    if (qty !== null && l.unit === 'g' && unit === 'kg') qty = round(qty / 1000)
    if (qty !== null && l.unit === 'ml' && unit === 'l') qty = round(qty / 1000)
    if (qty !== null && !(qty > 0)) qty = null
    if (qty === null) { need(M.qty); down('medium') }
    const price = l.price !== null && Number.isFinite(l.price) && l.price >= 0 ? l.price : null
    if (intent === 'create_receipt' && price === null) need(M.price)
    return { item_id: m.id, item_name_heard: l.heard.join(' '), qty, price }
  })
  if (outLines.length === 0) { need(M.item); down('low') }

  const source = roleHits.find(r => r.role === 'source')?.hit ?? null
  const target = roleHits.find(r => r.role === 'target')?.hit ?? null
  const whFrom = whHits.find(h => h.role === 'from') ?? null
  const whTo = whHits.find(h => h.role === 'to') ?? null
  const whAt = whHits.find(h => h.role === 'at') ?? null
  const checkHit = (h: RoleHit | null) => { if (h && !h.id) down('medium'); else if (h && h.score < HIGH) down('medium') }

  let command: VoiceAction
  switch (intent) {
    case 'create_receipt': {
      const wh = whTo ?? whAt ?? (target?.id ? target : null)
      checkHit(source); if (wh) checkHit(wh)
      if (!source?.id) need(M.supplier)
      command = {
        action: 'create_receipt', warehouse_id: wh?.id ?? null, supplier_id: source?.id ?? null,
        supplier_name_heard: source?.heard || null, lines: outLines,
      }
      break
    }
    case 'create_sale': {
      const wh = whFrom ?? whAt ?? (source?.id ? source : null)
      checkHit(target); if (wh) checkHit(wh)
      if (!target?.id) need(M.customer)
      command = {
        action: 'create_sale', customer_id: target?.id ?? null, customer_name_heard: target?.heard || null,
        warehouse_id: wh?.id ?? null, lines: outLines, payment: salePayment,
      }
      break
    }
    case 'create_transfer': {
      const from = whFrom ?? source
      const to = whTo ?? target
      checkHit(from); checkHit(to)
      if (!from?.id) need(M.from)
      if (!to?.id) need(M.to)
      command = {
        action: 'create_transfer', from_warehouse_id: from?.id ?? null, to_warehouse_id: to?.id ?? null,
        lines: outLines.map(l => ({ item_id: l.item_id, item_name_heard: l.item_name_heard, qty: l.qty })),
      }
      break
    }
    default: {
      const wh = whFrom ?? whAt ?? source
      if (wh) checkHit(wh)
      command = {
        action: 'create_writeoff', warehouse_id: wh?.id ?? null, reason: writeoffReason(joined),
        lines: outLines.map(l => ({ item_id: l.item_id, item_name_heard: l.item_name_heard, qty: l.qty })),
      }
    }
  }
  return { command, missing, confidence: LOCAL_CONFIDENCE[level] }
}

/**
 * Retail variant pick from a heard item phrase ("futbolka M qora"): the size
 * and color words that appear in it. null when the phrase does not name one.
 */
export function detectVariant(heard: string, sizes: string[], colors: string[]): { size: string | null; color: string | null } {
  const words = normalizeText(heard).split(' ').filter(Boolean)
  const compact = new Set(words)
  // "50 ml" -> also "50ml"
  for (let i = 0; i < words.length - 1; i++) compact.add(words[i] + words[i + 1])
  const key = (s: string) => normalizeText(s).replace(/\s/g, '')
  const size = sizes.find(s => compact.has(key(s))) ?? null
  const color = colors.find(c => {
    const parts = normalizeText(c).split(' ').filter(Boolean)
    return parts.length > 0 && parts.every(p => words.some(w => w === p || wordSim(w, p) >= 0.85))
  }) ?? null
  return { size, color }
}
