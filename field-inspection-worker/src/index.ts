import systemPrompt from './prompts/parse-system-prompt.txt'
import measureFenceSystemPrompt from './prompts/measure-fence-system-prompt.txt'
import type { AuthUser, Env, Role } from './types'
import { loadPermissions, savePermissions, withBootstrapAdmins, sanitizePermissions, orgForEmail } from './access'
import { AuthError, authErrorResponse, requireAuthUser, requireGoogleAuthUser, requireGoogleIdTokenUser, requireReceiptsIdTokenUser, requireReceiptsUser, requirePortalIdentity, requireFleetIdTokenUser, requireFleetUser, requireLocationIdTokenUser, requireLocationUser } from './auth'
import { emptyCors, getCorsHeaders, jsonResponse } from './cors'
import { folderPathParams, getInspection, listInspections, putInspection } from './inspections'
import { createSessionToken } from './session'
import { transcribeAudio } from './transcribe'
import { handleWoTradesFromPdfs } from './woTrades'
import { handleReceiptExtract } from './receipts'
import { handleClaimsInvoiceExtract } from './claimsInvoice'
import { handleLaborInvoiceExtract } from './laborInvoice'
import { handleRewardsExtract } from './rewardsProgram'
import { handlePriceListExtract } from './priceList'
import { handleRampCode } from './ramp'
import { handleFleetSummary, fleetLocations } from './samsara'
import { driveTimes } from './driveTimes'

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const origin = request.headers.get('Origin') || ''
		const { pathname } = new URL(request.url)

		if (request.method === 'OPTIONS') {
			return emptyCors(origin)
		}

		try {
			// ── AI routes ── each call bills the Anthropic key, so they require
			// the same signed-in session as the rest of the API.
			if (request.method === 'POST' && pathname === '/measure-fence') {
				await requireAuthUser(request, env)
				return await handleMeasureFence(request, env, origin)
			}
			// TC portal Work Order: worksheet + estimate PDFs → Other Trades rows.
			if (request.method === 'POST' && pathname === '/wo-trades-from-pdfs') {
				await requireAuthUser(request, env)
				return await handleWoTradesFromPdfs(request, env, origin)
			}
			// TC/PT portal Billing: AccuLynx Receivables screenshot → payment rows.
			// Billing staff get a receipts-only token at portal login (below).
			if (request.method === 'POST' && pathname === '/api/receipts/extract') {
				await requireReceiptsUser(request, env)
				return await handleReceiptExtract(request, env, origin)
			}
			// TC/PT portal Claims tab: insurance estimate PDF → invoice data.
			// Same token as the receipt reader (admin, claims and billing roles).
			if (request.method === 'POST' && pathname === '/api/claims/invoice-extract') {
				await requireReceiptsUser(request, env)
				return await handleClaimsInvoiceExtract(request, env, origin)
			}
			// PT/TC portal Payables tab: crew invoice PDF → Labor Payments rows.
			// Same token (admin, claims, billing and production roles).
			if (request.method === 'POST' && pathname === '/api/payables/labor-extract') {
				await requireReceiptsUser(request, env)
				return await handleLaborInvoiceExtract(request, env, origin)
			}
			// PT portal Production › Suppliers & Mfrs: supplier price-list PDF → pricing rows.
			// Same token (admin, claims, billing and production roles).
			if (request.method === 'POST' && pathname === '/api/pricing/extract') {
				await requireReceiptsUser(request, env)
				return await handlePriceListExtract(request, env, origin)
			}
			// Same page › Mfr Rewards: a manufacturer rewards program PDF → product rates.
			if (request.method === 'POST' && pathname === '/api/rewards/extract') {
				await requireReceiptsUser(request, env)
				return await handleRewardsExtract(request, env, origin)
			}
			// TC/PT portal Payables → Ramp Receipts: a receipt marked Done sets its
			// QB Category on the matching charge in the user's company's Ramp.
			if (request.method === 'POST' && pathname === '/api/payables/ramp-code') {
				const email = await requireReceiptsUser(request, env)
				const org = orgForEmail(email)
				if (org !== 'PT' && org !== 'TC') return jsonResponse({ error: 'Ramp categorizing is set up for TC and Peachtree only' }, origin, 403)
				return await handleRampCode(request, env, origin, org)
			}
			if (request.method === 'POST' && (pathname === '/' || pathname === '')) {
				await requireAuthUser(request, env)
				return await handleParseTranscript(request, env, origin)
			}

			if (request.method === 'POST' && pathname === '/api/transcribe') {
				await requireAuthUser(request, env)
				const result = await transcribeAudio(request, env)
				return jsonResponse(result.body, origin, result.status)
			}

			// ── Authenticated inspection / permissions API ──
			if (pathname === '/api/session' && request.method === 'POST') {
				return await handleCreateSession(request, env, origin)
			}
			// TC/PT portals sign in with a Google ID token instead of an access token.
			if (pathname === '/api/session/google-id' && request.method === 'POST') {
				let body: { credential?: string }
				try {
					body = await request.json()
				} catch {
					return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
				}
				const { user, portalRole } = await requireGoogleIdTokenUser(String(body?.credential || ''), env)
				return await sessionResponse(user, env, origin, portalRole)
			}
			if (pathname === '/api/session/portal-identity' && request.method === 'POST') {
				let body: { credential?: string }
				try {
					body = await request.json()
				} catch {
					return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
				}
				return jsonResponse(await requirePortalIdentity(String(body?.credential || ''), env), origin)
			}
			if (pathname === '/api/session/receipts' && request.method === 'POST') {
				let body: { credential?: string }
				try {
					body = await request.json()
				} catch {
					return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
				}
				const who = await requireReceiptsIdTokenUser(String(body?.credential || ''), env)
				const session = await createSessionToken(who, env, null, 'receipts')
				return jsonResponse({ token: session.token, expiresAt: session.expiresAt }, origin)
			}
			// PT/TC portal Fleet tab (Samsara, read-only): a fleet-only token for
			// the people on that portal's fleet list (KV "fleet_allow").
			if (pathname === '/api/session/fleet' && request.method === 'POST') {
				let body: { credential?: string }
				try {
					body = await request.json()
				} catch {
					return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
				}
				const who = await requireFleetIdTokenUser(String(body?.credential || ''), env)
				const session = await createSessionToken(who, env, null, 'fleet:' + who.portal)
				return jsonResponse({ token: session.token, expiresAt: session.expiresAt, org: who.portal }, origin)
			}
			if (pathname === '/api/fleet/summary' && request.method === 'GET') {
				const { org } = await requireFleetUser(request, env)
				return await handleFleetSummary(request, env, org, origin)
			}
			// ISR PM availability + Dispatch: live truck locations (Samsara GPS),
			// for the portal roles that open ISR or Dispatch.
			if (pathname === '/api/session/locations' && request.method === 'POST') {
				let body: { credential?: string }
				try {
					body = await request.json()
				} catch {
					return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
				}
				const who = await requireLocationIdTokenUser(String(body?.credential || ''), env)
				const session = await createSessionToken(who, env, null, 'loc:' + who.portal)
				return jsonResponse({ token: session.token, expiresAt: session.expiresAt, org: who.portal }, origin)
			}
			if (pathname === '/api/fleet/locations' && request.method === 'GET') {
				const { org } = await requireLocationUser(request, env)
				try {
					return jsonResponse(await fleetLocations(env, org), origin)
				} catch (err) {
					console.error('[samsara locations]', err)
					return jsonResponse({ error: (err as Error).message || 'Samsara request failed' }, origin, 502)
				}
			}
			// Google Maps drive times from trucks / stops to a lead or job.
			if (pathname === '/api/fleet/drive-times' && request.method === 'POST') {
				await requireLocationUser(request, env)
				let body: unknown
				try {
					body = await request.json()
				} catch {
					return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
				}
				try {
					const r = await driveTimes(env, body)
					if ('error' in r) return jsonResponse({ error: r.error }, origin, r.status)
					return jsonResponse(r, origin)
				} catch (err) {
					console.error('[drive times]', err)
					return jsonResponse({ error: (err as Error).message || 'Google Routes request failed' }, origin, 502)
				}
			}
			if (pathname === '/api/permissions') {
				return await handlePermissions(request, env, origin)
			}
			if (pathname === '/api/inspections' && request.method === 'GET') {
				const user = await requireAuthUser(request, env)
				const folders = await listInspections(env, user)
				return jsonResponse({ folders }, origin)
			}
			if (pathname === '/api/inspections' && request.method === 'PUT') {
				const user = await requireAuthUser(request, env)
				let body: unknown
				try {
					body = await request.json()
				} catch {
					return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
				}
				const result = await putInspection(env, user, body as Parameters<typeof putInspection>[2])
				if ('error' in result) return jsonResponse({ error: result.error }, origin, result.status)
				return jsonResponse(result, origin)
			}

			const folderParams = folderPathParams(pathname)
			if (folderParams && request.method === 'GET') {
				const user = await requireAuthUser(request, env)
				const result = await getInspection(env, user, folderParams.org, folderParams.folder)
				if ('error' in result) return jsonResponse({ error: result.error }, origin, result.status)
				return jsonResponse(result, origin)
			}

			return jsonResponse({ error: 'Not found' }, origin, 404)
		} catch (err) {
			if (err instanceof AuthError) return authErrorResponse(err, origin)
			console.error(err)
			return jsonResponse({ error: 'Internal server error' }, origin, 500)
		}
	},
}

async function handleCreateSession(request: Request, env: Env, origin: string): Promise<Response> {
	const user = await requireGoogleAuthUser(request, env)
	return sessionResponse(user, env, origin)
}

async function sessionResponse(user: AuthUser, env: Env, origin: string, portalRole?: Role | null): Promise<Response> {
	const session = await createSessionToken(user, env, portalRole)
	return jsonResponse({
		token: session.token,
		expiresAt: session.expiresAt,
		expiresIn: session.expiresIn,
		user: {
			email: user.email,
			name: user.name,
			picture: user.picture || null,
			role: user.role,
			org: user.org,
		},
	}, origin)
}

async function handlePermissions(request: Request, env: Env, origin: string): Promise<Response> {
	const user = await requireAuthUser(request, env)

	if (request.method === 'GET') {
		const permissions = await loadPermissions(env)
		return jsonResponse({ permissions, me: user }, origin)
	}

	if (request.method === 'PUT') {
		if (user.role !== 'admin') {
			return jsonResponse({ error: 'Admin role required' }, origin, 403)
		}
		let body: unknown
		try {
			body = await request.json()
		} catch {
			return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
		}
		const incoming = (body as { permissions?: unknown })?.permissions ?? body
		const permissions = await savePermissions(env, withBootstrapAdmins(sanitizePermissions(incoming)))
		return jsonResponse({ permissions }, origin)
	}

	return jsonResponse({ error: 'Method not allowed' }, origin, 405)
}

function corsAi(body: string, origin: string, status = 200) {
	return new Response(body, {
		status,
		headers: {
			...getCorsHeaders(origin),
			'Content-Type': 'application/json',
		},
	})
}

async function handleParseTranscript(request: Request, env: Env, origin: string): Promise<Response> {
	let transcript: string
	try {
		const body = await request.json() as { transcript?: string }
		transcript = (body.transcript || '').trim()
	} catch {
		return corsAi(JSON.stringify({ error: 'Invalid JSON body' }), origin, 400)
	}

	if (!transcript) {
		return corsAi(JSON.stringify({ error: 'transcript is required' }), origin, 400)
	}

	const anthropicResp = await fetch('https://api.anthropic.com/v1/messages', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'x-api-key': env.ANTHROPIC_API_KEY,
			'anthropic-version': '2023-06-01',
		},
		body: JSON.stringify({
			model: 'claude-sonnet-4-6',
			max_tokens: 8192,
			system: systemPrompt,
			messages: [{ role: 'user', content: `TRANSCRIPT:\n\n${transcript}` }],
		}),
	})

	if (!anthropicResp.ok) {
		const err = await anthropicResp.text()
		return corsAi(JSON.stringify({ error: `Anthropic error: ${anthropicResp.status}`, detail: err }), origin, 502)
	}

	const anthropicData = await anthropicResp.json() as { content: { text: string }[], stop_reason?: string }
	let raw = anthropicData.content?.[0]?.text || ''

	raw = raw.replace(/```json\s*/gi, '').replace(/```/g, '').trim()
	const jsonStart = raw.indexOf('{')
	const jsonEnd = raw.lastIndexOf('}')
	if (jsonStart > -1 && jsonEnd > jsonStart) raw = raw.substring(jsonStart, jsonEnd + 1)
	raw = raw.replace(/,\s*}/g, '}').replace(/,\s*]/g, ']')

	try {
		JSON.parse(raw)
	} catch {
		const truncated = anthropicData.stop_reason === 'max_tokens'
		return corsAi(JSON.stringify({
			error: truncated
				? 'AI response was cut off before finishing (too much detail for one pass) — try a shorter transcript or split it into sections.'
				: 'AI returned malformed JSON',
			raw,
		}), origin, 502)
	}

	return corsAi(raw, origin)
}

function parseDataUrl(dataUrl: string): { mediaType: string; data: string } | null {
	const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl || '')
	if (!match) return null
	return { mediaType: match[1], data: match[2] }
}

async function handleMeasureFence(request: Request, env: Env, origin: string): Promise<Response> {
	let referencePhoto: string
	try {
		const body = (await request.json()) as { referencePhoto?: string }
		referencePhoto = body.referencePhoto || ''
	} catch {
		return corsAi(JSON.stringify({ error: 'Invalid JSON body' }), origin, 400)
	}

	const reference = parseDataUrl(referencePhoto)
	if (!reference) {
		return corsAi(JSON.stringify({ error: 'referencePhoto must be an image data URL' }), origin, 400)
	}

	const anthropicResp = await fetch('https://api.anthropic.com/v1/messages', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'x-api-key': env.ANTHROPIC_API_KEY,
			'anthropic-version': '2023-06-01',
		},
		body: JSON.stringify({
			model: 'claude-sonnet-4-6',
			max_tokens: 1024,
			system: measureFenceSystemPrompt,
			messages: [
				{
					role: 'user',
					content: [
						{ type: 'text', text: 'REFERENCE PHOTO (1ft blue tape placed vertically on a fence plank, with 2+ posts visible):' },
						{ type: 'image', source: { type: 'base64', media_type: reference.mediaType, data: reference.data } },
					],
				},
			],
		}),
	})

	if (!anthropicResp.ok) {
		const err = await anthropicResp.text()
		return corsAi(JSON.stringify({ error: `Anthropic error: ${anthropicResp.status}`, detail: err }), origin, 502)
	}

	const anthropicData = (await anthropicResp.json()) as { content: { text: string }[] }
	let raw = anthropicData.content?.[0]?.text || ''
	raw = raw.replace(/```json\s*/gi, '').replace(/```/g, '').trim()
	const jsonStart = raw.indexOf('{')
	const jsonEnd = raw.lastIndexOf('}')
	if (jsonStart > -1 && jsonEnd > jsonStart) raw = raw.substring(jsonStart, jsonEnd + 1)

	try {
		JSON.parse(raw)
	} catch {
		return corsAi(JSON.stringify({ error: 'AI returned malformed JSON', raw }), origin, 502)
	}

	return corsAi(raw, origin)
}
