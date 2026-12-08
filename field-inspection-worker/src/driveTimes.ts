// ── Google Maps drive times for ISR (PM availability) and Dispatch ──
// POST /api/fleet/drive-times  { requests: [{ to: {lat,lng}, from: [{lat,lng}, ...], traffic?: boolean }] }
// → { results: [[{ min, mi } | null, ...], ...] }  (one list per request, one entry per "from")
// Uses the Routes API (computeRouteMatrix) with the GOOGLE_MAPS_KEY secret.
// Same people as truck locations (auth.ts requireLocationUser).
import type { Env } from './types'

type Pt = { lat: number; lng: number }
type Req = { to: Pt; from: Pt[]; traffic?: boolean }
type Out = { min: number; mi: number } | null

const MAX_REQUESTS = 40
const MAX_FROM = 10
const cache = new Map<string, { at: number; v: Out }>()

function pt(p: unknown): Pt | null {
	const o = p as { lat?: unknown; lng?: unknown; lon?: unknown }
	const lat = Number(o?.lat), lng = Number(o?.lng ?? o?.lon)
	if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
	return { lat, lng }
}
const wp = (p: Pt) => ({ waypoint: { location: { latLng: { latitude: p.lat, longitude: p.lng } } } })
// Trucks move, so their spot is rounded to ~100 m; traffic answers last 5 min, others a day.
const key = (a: Pt, b: Pt, traffic: boolean) =>
	[a.lat.toFixed(3), a.lng.toFixed(3), b.lat.toFixed(4), b.lng.toFixed(4), traffic ? 't' : 'n'].join(',')

async function matrix(env: Env, to: Pt, from: Pt[], traffic: boolean): Promise<Out[]> {
	const resp = await fetch('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'X-Goog-Api-Key': env.GOOGLE_MAPS_KEY || '',
			'X-Goog-FieldMask': 'originIndex,destinationIndex,duration,distanceMeters,condition',
		},
		body: JSON.stringify({
			origins: from.map(wp),
			destinations: [wp(to)],
			travelMode: 'DRIVE',
			routingPreference: traffic ? 'TRAFFIC_AWARE' : 'TRAFFIC_UNAWARE',
		}),
	})
	const text = await resp.text()
	if (!resp.ok) {
		let msg = 'Google Routes ' + resp.status
		try { msg = (JSON.parse(text) as { error?: { message?: string } }).error?.message || msg } catch { /* keep status */ }
		throw new Error(msg)
	}
	const rows = JSON.parse(text) as Array<{ originIndex?: number; duration?: string; distanceMeters?: number; condition?: string }>
	const out: Out[] = from.map(() => null)
	for (const r of rows) {
		if (r.condition !== 'ROUTE_EXISTS' || r.duration == null) continue
		const i = r.originIndex || 0
		out[i] = { min: Math.max(1, Math.round(parseInt(r.duration, 10) / 60)), mi: Math.round((r.distanceMeters || 0) / 160.934) / 10 }
	}
	return out
}

export async function driveTimes(env: Env, body: unknown): Promise<{ results: Out[][] } | { error: string; status: number }> {
	if (!env.GOOGLE_MAPS_KEY) return { error: 'Google drive times are not set up (GOOGLE_MAPS_KEY)', status: 503 }
	const list = (body as { requests?: unknown[] })?.requests
	if (!Array.isArray(list) || !list.length) return { error: 'requests[] is required', status: 400 }
	if (list.length > MAX_REQUESTS) return { error: 'At most ' + MAX_REQUESTS + ' requests at once', status: 400 }
	const reqs: Req[] = []
	for (const r of list) {
		const o = r as { to?: unknown; from?: unknown[]; traffic?: unknown }
		const to = pt(o?.to), from = Array.isArray(o?.from) ? o.from.map(pt) : []
		if (!to || !from.length || from.length > MAX_FROM || from.some(f => !f)) return { error: 'Each request needs "to" and 1–' + MAX_FROM + ' "from" points', status: 400 }
		reqs.push({ to, from: from as Pt[], traffic: o.traffic !== false })
	}
	const now = Date.now()
	const results = await Promise.all(reqs.map(async r => {
		const traffic = r.traffic !== false, ttl = traffic ? 5 * 60e3 : 24 * 3600e3
		const out: Out[] = r.from.map(f => { const h = cache.get(key(f, r.to, traffic)); return h && now - h.at < ttl ? h.v : undefined }) as Out[]
		const miss = r.from.map((f, i) => (out[i] === undefined ? i : -1)).filter(i => i >= 0)
		if (miss.length) {
			const got = await matrix(env, r.to, miss.map(i => r.from[i]), traffic)
			miss.forEach((i, k) => { out[i] = got[k]; cache.set(key(r.from[i], r.to, traffic), { at: now, v: got[k] }) })
		}
		return out
	}))
	if (cache.size > 5000) cache.clear()
	return { results }
}
