import { jsonResponse } from './cors'
import { normalizeEmail } from './access'

// PT/TC portal Fleet tab: read-only Samsara data (driver safety, device health,
// vehicle faults). PT and TC are separate Samsara accounts, each with its own
// read-only API token (secrets SAMSARA_PT_TOKEN / SAMSARA_TC_TOKEN, created
// with Read scopes only). Samsara doesn't allow browser (CORS) calls, and the
// tokens must never reach the page, so the portal asks this worker.
//
// Who may see it: KV key "fleet_allow" in PERMISSIONS, {"PT":[emails],"TC":[emails]}.
// The account is the portal the person signed in to (from their Google
// credential's client id), and the list is checked again on every call, so
// removing someone takes effect at once.

const API = 'https://api.samsara.com'
export const FLEET_ALLOW_KEY = 'fleet_allow'

type Org = 'PT' | 'TC'
type Env = { SAMSARA_PT_TOKEN?: string; SAMSARA_TC_TOKEN?: string; PERMISSIONS: KVNamespace }
type Json = Record<string, any>

export async function fleetAllowed(env: Env, org: Org, email: string): Promise<boolean> {
	const doc = await env.PERMISSIONS.get(FLEET_ALLOW_KEY, 'json') as Record<string, string[]> | null
	const list = (doc && Array.isArray(doc[org])) ? doc[org] : []
	const me = normalizeEmail(email)
	return list.some(e => normalizeEmail(e) === me)
}

function tokenFor(env: Env, org: Org): string {
	const t = org === 'PT' ? env.SAMSARA_PT_TOKEN : env.SAMSARA_TC_TOKEN
	if (!t) throw new Error(`Samsara is not set up for ${org}`)
	return t
}

class SamsaraError extends Error {
	constructor(public status: number, message: string) { super(message) }
}

async function sget(token: string, path: string, params: Record<string, string | undefined> = {}): Promise<Json> {
	const qs = new URLSearchParams()
	for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, v)
	const url = `${API}${path}${qs.toString() ? '?' + qs : ''}`
	for (let attempt = 0; attempt < 3; attempt++) {
		const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } })
		if (resp.status === 429) {
			const wait = Math.min(3, parseFloat(resp.headers.get('Retry-After') || '1') || 1)
			await new Promise(r => setTimeout(r, wait * 1000))
			continue
		}
		if (!resp.ok) {
			let msg = ''
			try { msg = ((await resp.json()) as Json)?.message || '' } catch { /* not JSON */ }
			throw new SamsaraError(resp.status, msg || `Samsara ${path} returned ${resp.status}`)
		}
		return await resp.json() as Json
	}
	throw new SamsaraError(429, 'Samsara rate limit, try again shortly')
}

/** Follow Samsara's cursor pagination, up to maxPages. */
async function sgetAll(token: string, path: string, params: Record<string, string | undefined>, maxPages = 10): Promise<Json[]> {
	const out: Json[] = []
	let after: string | undefined
	for (let i = 0; i < maxPages; i++) {
		const page = await sget(token, path, { ...params, after })
		out.push(...((page.data as Json[]) || []))
		const p = page.pagination as Json | undefined
		if (!p?.hasNextPage || !p.endCursor) break
		after = p.endCursor
	}
	return out
}

/** Run one section; a failure (e.g. a scope the token lacks) becomes a note, not a crash. */
async function section<T>(name: string, errors: Record<string, string>, fn: () => Promise<T>, fallback: T): Promise<T> {
	try { return await fn() } catch (err) {
		const e = err as SamsaraError
		errors[name] = /licen/i.test(e.message || '') ? 'Not included in this Samsara plan'
			: e.status === 401 || e.status === 403
			? 'The Samsara token is missing the read scope for this'
			: e.status === 404 ? 'Not available on this Samsara account' : (e.message || 'Failed')
		console.error(`[samsara ${name}]`, e.status, e.message)
		return fallback
	}
}

// Safety event labels → the groups the tab shows. v2 labels are PascalCase, legacy camelCase.
function labelGroup(label: string): string {
	const l = label.toLowerCase()
	if (l.includes('speed')) return 'speeding'
	if (l === 'braking' || l.includes('harshbrak')) return 'braking'
	if (l === 'acceleration' || l.includes('harshaccel')) return 'acceleration'
	if (l.includes('turn')) return 'turn'
	if (l.includes('mobile') || l.includes('phone') || l.includes('distract') || l.includes('bluetooth')) return 'phone'
	if (l.includes('following') || l.includes('tailgat')) return 'following'
	if (l.includes('seatbelt')) return 'seatbelt'
	if (l.includes('crash') || l.includes('collis') || l.includes('rollover')) return 'crash'
	if (l.includes('redlight') || l.includes('stop') || l.includes('yield')) return 'signs'
	return 'other'
}

// Gateway statuses that are normal; everything else is flagged.
const GATEWAY_OK = new Set(['connected', 'vehicle off'])

const cache = new Map<string, { at: number; body: Json }>()
const CACHE_MS = 2 * 60 * 1000

export async function fleetSummary(env: Env, org: Org, days: number): Promise<Json> {
	const key = `${org}:${days}`
	const hit = cache.get(key)
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.body

	const token = tokenFor(env, org)
	const errors: Record<string, string> = {}
	const end = new Date()
	const start = new Date(end.getTime() - days * 86400000)
	const startTime = start.toISOString(), endTime = end.toISOString()

	const [drivers, vehicles, gpsStats, engineStats, faults, gateways, devices, events, dvirs, assignments] = await Promise.all([
		section('drivers', errors, () => sgetAll(token, '/fleet/drivers', { driverActivationStatus: 'active', limit: '512' }), [] as Json[]),
		section('vehicles', errors, () => sgetAll(token, '/fleet/vehicles', { limit: '512' }), [] as Json[]),
		section('gps', errors, () => sgetAll(token, '/fleet/vehicles/stats', { types: 'gps' }), [] as Json[]),
		section('engineStates', errors, () => sgetAll(token, '/fleet/vehicles/stats', { types: 'engineStates' }), [] as Json[]),
		// Fault codes need a Samsara license some accounts don't have, so they're asked for on their own.
		section('faultCodes', errors, () => sgetAll(token, '/fleet/vehicles/stats', { types: 'faultCodes' }), [] as Json[]),
		section('gateways', errors, () => sgetAll(token, '/gateways', {}), [] as Json[]),
		section('cameras', errors, () => sgetAll(token, '/devices', { includeHealth: 'true', limit: '100' }), [] as Json[]),
		section('safetyEvents', errors, async () => {
			try {
				return await sgetAll(token, '/safety-events/stream', {
					startTime, endTime, queryByTimeField: 'createdAtTime', includeDriver: 'true', includeAsset: 'true',
				}, 20)
			} catch (err) {
				if ((err as SamsaraError).status !== 404) throw err
				return await sgetAll(token, '/fleet/safety-events', { startTime, endTime }, 20)
			}
		}, [] as Json[]),
		section('dvirs', errors, () => sgetAll(token, '/dvirs/stream', { startTime, endTime, safetyStatus: 'unsafe', limit: '200' }, 5), [] as Json[]),
		section('assignments', errors, () => sgetAll(token, '/fleet/driver-vehicle-assignments', { filterBy: 'vehicles' }, 5), [] as Json[]),
	])

	const driverName = new Map<string, string>()
	for (const d of drivers) driverName.set(String(d.id), d.name || d.username || 'Driver ' + d.id)
	const vehicleById = new Map<string, Json>()
	for (const v of vehicles) vehicleById.set(String(v.id), v)
	const vehicleName = (id: unknown) => vehicleById.get(String(id))?.name || (id ? 'Vehicle ' + id : '')

	// Current driver per vehicle (assignment with no end time), else the static driver.
	const currentDriver = new Map<string, string>()
	for (const a of assignments) {
		if (a.isPassenger || a.endTime && new Date(a.endTime) < end) continue
		if (a.vehicle?.id && a.driver?.id) currentDriver.set(String(a.vehicle.id), a.driver.name || driverName.get(String(a.driver.id)) || '')
	}

	// Safety scores, in batches of 100 drivers.
	const scores = new Map<string, Json>()
	const ids = [...driverName.keys()]
	for (let i = 0; i < ids.length && !errors.safetyScores; i += 100) {
		const batch = ids.slice(i, i + 100)
		const rows = await section('safetyScores', errors,
			() => sgetAll(token, '/safety-scores/drivers', { startTime, endTime, driverIds: batch.join(',') }, 3), [] as Json[])
		for (const r of rows) scores.set(String(r.driverId), r)
	}

	// Safety events → per driver tallies and a recent list.
	type Tally = { driverId: string; name: string; total: number; groups: Record<string, number>; lastEvent?: string }
	const byDriver = new Map<string, Tally>()
	const recent: Json[] = []
	for (const e of events) {
		const did = String(e.driver?.id || '')
		const name = e.driver?.name || driverName.get(did) || 'Unassigned driver'
		const time = e.createdAtTime || (e.startMs ? new Date(e.startMs).toISOString() : e.time) || ''
		const labels: string[] = (e.behaviorLabels || []).map((b: Json) => String(b.label || b.name || '')).filter(Boolean)
		const groups = [...new Set(labels.map(labelGroup))]
		const k = did || 'none'
		const t = byDriver.get(k) || { driverId: did, name, total: 0, groups: {} }
		t.total++
		for (const g of groups.length ? groups : ['other']) t.groups[g] = (t.groups[g] || 0) + 1
		if (!t.lastEvent || time > t.lastEvent) t.lastEvent = time
		byDriver.set(k, t)
		const assetId = e.asset?.id || e.vehicle?.id
		recent.push({
			time, driver: name, vehicle: e.asset?.name || e.vehicle?.name || vehicleName(assetId),
			labels, state: e.eventState || e.coachingState || '',
			gForce: e.maxAccelerationGForce ?? null,
			speed: e.speedingMetadata ? {
				mph: Math.round((e.speedingMetadata.maxSpeedKilometersPerHour || 0) * 0.621371),
				limitMph: Math.round((e.speedingMetadata.postedSpeedLimitKilometersPerHour || 0) * 0.621371),
			} : null,
			address: e.location?.address?.formattedAddress || e.location?.address?.name || '',
			url: e.inboxEventUrl || e.incidentReportUrl || '',
		})
	}
	recent.sort((a, b) => String(b.time).localeCompare(String(a.time)))

	const driverRows = [...new Set([...driverName.keys(), ...[...byDriver.values()].map(t => t.driverId).filter(Boolean)])].map(id => {
		const t = byDriver.get(id)
		const s = scores.get(id)
		return {
			driverId: id, name: driverName.get(id) || t?.name || id,
			score: typeof s?.driverScore === 'number' ? s.driverScore : null,
			driveHours: s?.driveTimeMilliseconds ? Math.round(s.driveTimeMilliseconds / 360000) / 10 : null,
			miles: s?.driveDistanceMeters ? Math.round(s.driveDistanceMeters / 1609.34) : null,
			events: t?.total || 0, groups: t?.groups || {}, lastEvent: t?.lastEvent || null,
		}
	})
	const unassigned = byDriver.get('none')
	if (unassigned) driverRows.push({ driverId: '', name: 'No driver assigned', score: null, driveHours: null, miles: null, events: unassigned.total, groups: unassigned.groups, lastEvent: unassigned.lastEvent || null })
	driverRows.sort((a, b) => (b.events - a.events) || ((a.score ?? 101) - (b.score ?? 101)))

	// Vehicle health: last GPS, engine state, check-engine lights and trouble codes.
	const staleMs = 3 * 86400000
	const vehicleRows = vehicles.map(v => {
		const st = { ...(engineStats.find(s => String(s.id) === String(v.id)) || {}), ...(gpsStats.find(s => String(s.id) === String(v.id)) || {}) }
		const gps = st.gps || {}
		const fc = (faults.find(s => String(s.id) === String(v.id)) || {}).faultCodes || {}
		const cel = fc.j1939?.checkEngineLights || {}
		const dtcs: Json[] = [
			...(fc.j1939?.diagnosticTroubleCodes || []).map((c: Json) => ({ code: `SPN ${c.spnId} FMI ${c.fmiId}`, desc: c.spnDescription || c.fmiDescription || '' })),
			...(fc.obdii?.diagnosticTroubleCodes || []).flatMap((c: Json) => [...(c.confirmedDtcs || []), ...(c.pendingDtcs || [])].map((d: Json) => ({ code: d.dtcShortCode || d.dtcId, desc: d.dtcDescription || '' }))),
		]
		const checkEngine = !!(cel.warningIsOn || cel.stopIsOn || cel.protectIsOn || cel.emissionsIsOn) ||
			!!(fc.obdii?.checkEngineLightIsOn || (fc.obdii?.diagnosticTroubleCodes || []).some((c: Json) => c.checkEngineLightIsOn))
		const lastSeen = gps.time || st.engineState?.time || null
		return {
			id: String(v.id), name: v.name || '', makeModel: [v.year, v.make, v.model].filter(Boolean).join(' '),
			driver: currentDriver.get(String(v.id)) || v.staticAssignedDriver?.name || '',
			engine: st.engineState?.value || '', lastSeen,
			stale: errors.gps ? false : lastSeen ? end.getTime() - new Date(lastSeen).getTime() > staleMs : true,
			location: gps.reverseGeo?.formattedLocation || gps.address?.name || '',
			lat: gps.latitude ?? null, lng: gps.longitude ?? null, mph: gps.speedMilesPerHour ?? null,
			checkEngine, dtcs: dtcs.slice(0, 10),
		}
	}).sort((a, b) => a.name.localeCompare(b.name))

	const isCam = (m: unknown) => /^(CM|AHD|AIM)/i.test(String(m || ''))
	const gatewayRows = gateways.filter(g => !isCam(g.model)).map(g => {
		const status = String(g.connectionStatus?.healthStatus || 'Status Unknown')
		return {
			serial: g.serial, model: g.model, vehicle: vehicleName(g.asset?.id), status,
			lastConnected: g.connectionStatus?.lastConnected || null, ok: GATEWAY_OK.has(status.toLowerCase()),
		}
	}).sort((a, b) => Number(a.ok) - Number(b.ok) || String(a.vehicle).localeCompare(String(b.vehicle)))

	// Dash cams: full health from the (beta) Devices API when the token can read
	// it; otherwise just how long since each camera last connected, from /gateways.
	const camVehicle = new Map<string, string>()
	for (const g of gateways) {
		if (isCam(g.model)) continue
		for (const a of (g.accessoryDevices || []) as Json[]) if (a.serial) camVehicle.set(String(a.serial).toUpperCase(), vehicleName(g.asset?.id))
	}
	const camFromGateways = gateways.filter(g => isCam(g.model)).map(g => {
		const last = g.connectionStatus?.lastConnected || null
		const daysOff = last ? Math.floor((end.getTime() - new Date(last).getTime()) / 86400000) : null
		const ok = daysOff !== null && daysOff < 7
		return {
			serial: g.serial, model: g.model, vehicle: camVehicle.get(String(g.serial || '').toUpperCase()) || (vehicleById.has(String(g.asset?.id)) ? vehicleName(g.asset?.id) : ''),
			status: daysOff === null ? 'neverConnected' : ok ? 'connected' : 'offline', reason: ok ? '' : daysOff === null ? 'Never connected' : `Not connected for ${daysOff} days`,
			reasonSince: last, action: ok ? '' : 'Check the camera is plugged in and the vehicle has been driven', lastConnected: last, uptime50h: null, ok,
		}
	})
	const cameraRows = (devices.length ? devices.filter(d => isCam(d.model)).map(d => {
		const h = d.health || {}
		const cam = h.healthDetails?.cameraDetails || h.healthDetails?.cameraConnectorDetails || {}
		return {
			serial: d.serial, model: d.model, vehicle: d.asset?.name || vehicleName(d.asset?.id),
			status: h.healthStatus || 'dataPending', reason: h.primaryHealthReason || '',
			reasonSince: h.primaryHealthReasonStartTime || null, action: h.recommendedAction || '',
			lastConnected: d.lastConnectedTime || cam.gatewayLastConnectedTime || null,
			uptime50h: cam.lastFiftyHoursUptimePercentage ?? null,
			ok: h.healthStatus === 'healthy' || h.healthStatus === 'dataPending',
		}
	}) : camFromGateways).sort((a, b) => Number(a.ok) - Number(b.ok) || String(a.vehicle).localeCompare(String(b.vehicle)))
	const camerasBasic = !devices.length && camFromGateways.length > 0
	const camerasError = errors.cameras || ''
	if (camerasBasic) delete errors.cameras

	const dvirRows = dvirs.filter(d => d.safetyStatus === 'unsafe').map(d => ({
		time: d.updatedAtTime || d.startTime || '', type: d.type || '', vehicle: vehicleName(d.vehicle?.id),
		defects: (d.defectIds || []).length, notes: d.mechanicNotes || '',
	})).sort((a, b) => String(b.time).localeCompare(String(a.time)))

	const scored = driverRows.filter(d => d.score !== null)
	const body = {
		org, days, generatedAt: end.toISOString(),
		totals: {
			vehicles: vehicles.length, drivers: driverName.size, events: events.length,
			avgScore: scored.length ? Math.round(scored.reduce((s, d) => s + (d.score as number), 0) / scored.length) : null,
			gatewaysDown: gatewayRows.filter(g => !g.ok).length,
			camerasDown: cameraRows.filter(c => !c.ok).length,
			checkEngine: vehicleRows.filter(v => v.checkEngine || v.dtcs.length).length,
			stale: vehicleRows.filter(v => v.stale).length,
			unsafeDvirs: dvirRows.length,
		},
		drivers: driverRows, events: recent.slice(0, 200), vehicles: vehicleRows,
		gateways: gatewayRows, cameras: cameraRows, camerasBasic, camerasError, dvirs: dvirRows, errors,
	}
	cache.set(key, { at: Date.now(), body })
	return body
}

export async function handleFleetSummary(request: Request, env: Env, org: Org, origin: string): Promise<Response> {
	const days = Math.max(1, Math.min(90, parseInt(new URL(request.url).searchParams.get('days') || '30', 10) || 30))
	try {
		return jsonResponse(await fleetSummary(env, org, days), origin)
	} catch (err) {
		console.error('[samsara]', err)
		return jsonResponse({ error: (err as Error).message || 'Samsara request failed' }, origin, 502)
	}
}

// ── Live truck locations for ISR (PM availability) and Dispatch ──
// Who may read them is decided in auth.ts (portal roles that open ISR or Dispatch).
const locCache = new Map<string, { at: number; body: Json }>()

export async function fleetLocations(env: Env, org: Org): Promise<Json> {
	const hit = locCache.get(org)
	if (hit && Date.now() - hit.at < 60 * 1000) return hit.body
	const token = tokenFor(env, org)
	const errors: Record<string, string> = {}
	const [vehicles, gps, assignments, drivers] = await Promise.all([
		section('vehicles', errors, () => sgetAll(token, '/fleet/vehicles', { limit: '512' }), [] as Json[]),
		section('gps', errors, () => sgetAll(token, '/fleet/vehicles/stats', { types: 'gps' }), [] as Json[]),
		section('assignments', errors, () => sgetAll(token, '/fleet/driver-vehicle-assignments', { filterBy: 'vehicles' }, 5), [] as Json[]),
		section('drivers', errors, () => sgetAll(token, '/fleet/drivers', { driverActivationStatus: 'active', limit: '512' }), [] as Json[]),
	])
	const now = Date.now()
	const driverName = new Map<string, string>()
	for (const d of drivers) driverName.set(String(d.id), d.name || '')
	const current = new Map<string, string>()
	for (const a of assignments) {
		if (a.isPassenger || (a.endTime && new Date(a.endTime).getTime() < now)) continue
		if (a.vehicle?.id && a.driver?.id) current.set(String(a.vehicle.id), a.driver.name || driverName.get(String(a.driver.id)) || '')
	}
	const trucks = vehicles.map(v => {
		const g = (gps.find(x => String(x.id) === String(v.id)) || {}).gps || {}
		if (g.latitude == null) return null
		return {
			vehicle: v.name || '', driver: current.get(String(v.id)) || v.staticAssignedDriver?.name || '',
			lat: g.latitude, lng: g.longitude, address: g.reverseGeo?.formattedLocation || g.address?.name || '',
			mph: typeof g.speedMilesPerHour === 'number' ? Math.round(g.speedMilesPerHour) : null, time: g.time || null,
		}
	}).filter(Boolean)
	const body = { org, generatedAt: new Date(now).toISOString(), trucks, errors }
	locCache.set(org, { at: now, body })
	return body
}
