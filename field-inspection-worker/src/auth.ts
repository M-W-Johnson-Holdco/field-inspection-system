import type { Env, AuthUser } from './types'
import {
	hasAppAccess,
	loadPermissions,
	normalizeEmail,
	orgForEmail,
	roleForEmail,
} from './access'
import { jsonResponse } from './cors'
import { looksLikeJwt, verifySessionToken } from './session'
import { portalCanUseReceipts, portalForAudience, portalInspectionRole, portalSheetRole } from './portalRoles'
import type { Role } from './types'
import { fleetAllowed } from './samsara'

export class AuthError extends Error {
	status: number
	constructor(message: string, status = 401) {
		super(message)
		this.status = status
	}
}

function bearerToken(request: Request): string | null {
	const header = request.headers.get('Authorization') || ''
	const match = /^Bearer\s+(.+)$/i.exec(header)
	return match?.[1]?.trim() || null
}

async function authUserFromEmail(
	env: Env,
	profile: { email: string; name?: string; picture?: string },
	portalRole?: Role | null,
): Promise<AuthUser> {
	const email = normalizeEmail(profile.email)
	if (!email) throw new AuthError('Account has no email')

	const org = orgForEmail(email)
	if (!org) throw new AuthError('Email domain is not allowed', 403)

	// The inspection permissions list wins; otherwise fall back to the role
	// mapped from the user's portal (carried in a signed session claim).
	const permissions = await loadPermissions(env)
	const role = hasAppAccess(email, permissions) ? roleForEmail(email, permissions) : (portalRole || null)
	if (!role) throw new AuthError('You do not have access to this app', 403)

	return {
		email,
		name: profile.name || email,
		picture: profile.picture,
		role,
		org,
	}
}

/** Verify a Google OAuth access token (used to mint app sessions). */
export async function requireGoogleAuthUser(request: Request, env: Env): Promise<AuthUser> {
	const token = bearerToken(request)
	if (!token) throw new AuthError('Missing Authorization bearer token')
	if (looksLikeJwt(token)) {
		throw new AuthError('A Google access token is required to create a session', 401)
	}

	const userinfoResp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
		headers: { Authorization: `Bearer ${token}` },
	})
	if (!userinfoResp.ok) {
		throw new AuthError('Invalid or expired Google token', 401)
	}

	const profile = await userinfoResp.json() as {
		email?: string
		email_verified?: boolean | string
		name?: string
		picture?: string
	}

	if (profile.email_verified === false || profile.email_verified === 'false') {
		throw new AuthError('Google email is not verified', 403)
	}

	return authUserFromEmail(env, {
		email: profile.email || '',
		name: profile.name,
		picture: profile.picture,
	})
}

/**
 * Verify a Google Sign-In ID token (the `credential` the TC/PT portals get
 * from google.accounts.id) so a portal login can mint an app session. The
 * token must have been issued to one of the portals' own OAuth clients
 * (PORTAL_GOOGLE_CLIENTS). Users not on the inspection permissions list get
 * a role mapped from that portal's own UserPermissions sheet.
 */
export async function requireGoogleIdTokenUser(
	idToken: string,
	env: Env,
): Promise<{ user: AuthUser; portalRole: Role | null }> {
	const { portal, email, name, picture } = await verifyPortalIdToken(idToken, env)
	let portalRole: Role | null = null
	if (!hasAppAccess(email, await loadPermissions(env))) {
		try {
			portalRole = await portalInspectionRole(portal, email, env)
		} catch (err) {
			console.error('[portal role]', err)
			throw new AuthError('Could not check your portal role, try again shortly', 503)
		}
		if (!portalRole) throw new AuthError('Your portal role does not include inspections', 403)
	}

	const user = await authUserFromEmail(env, { email, name, picture }, portalRole)
	return { user, portalRole }
}

/**
 * Portal login → a receipts-only token for the Billing tab's receipt reader.
 * Allowed for the portal roles that see the Billing tab (portalCanUseReceipts);
 * the token carries scope 'receipts', so it never opens the inspection API.
 */
export async function requireReceiptsIdTokenUser(idToken: string, env: Env) {
	const { portal, email, name, picture } = await verifyPortalIdToken(idToken, env)
	if (!orgForEmail(email)) throw new AuthError('Email domain is not allowed', 403)
	let ok = false
	try {
		ok = await portalCanUseReceipts(portal, email, env)
	} catch (err) {
		console.error('[portal role]', err)
		throw new AuthError('Could not check your portal role, try again shortly', 503)
	}
	if (!ok) throw new AuthError('Your portal role does not include billing', 403)
	return { email, name: name || email, picture }
}

/**
 * Portal login → who the person is and their raw portal role, for the CRM
 * workers (peachtree-crm / tc-crm), which call this over a service binding and
 * then mint their own session. Returns only the caller's own identity, so it
 * reveals nothing the holder of the Google credential doesn't already know.
 */
export async function requirePortalIdentity(idToken: string, env: Env) {
	const { portal, email, name } = await verifyPortalIdToken(idToken, env)
	let role: string | null = null
	try {
		role = await portalSheetRole(portal, email, env)
	} catch (err) {
		console.error('[portal role]', err)
		throw new AuthError('Could not check your portal role, try again shortly', 503)
	}
	if (!role) throw new AuthError(email + ' is not on the portal UserPermissions list', 403)
	return { portal, email, name: name || email, role }
}

/** Receipt reader calls: a receipts token, or any regular app session. */
export async function requireReceiptsUser(request: Request, env: Env): Promise<string> {
	const token = bearerToken(request)
	if (!token || !looksLikeJwt(token)) throw new AuthError('Missing Authorization bearer token')
	const claims = await verifySessionToken(token, env)
	if (!claims) throw new AuthError('Session expired or invalid', 401)
	if (claims.scope && claims.scope !== 'receipts') throw new AuthError('This sign-in is not for receipts', 403)
	return claims.email
}

/** Fleet tab (Samsara): Google credential → allowed only if on that portal's fleet list. */
export async function requireFleetIdTokenUser(idToken: string, env: Env) {
	const { portal, email, name, picture } = await verifyPortalIdToken(idToken, env)
	if (!orgForEmail(email)) throw new AuthError('Email domain is not allowed', 403)
	if (!await fleetAllowed(env, portal, email)) throw new AuthError('The Fleet tab is limited to selected people', 403)
	return { portal, email, name: name || email, picture }
}

/** Fleet API calls: a fleet token (scope "fleet:PT" / "fleet:TC"); the list is re-checked each call. */
export async function requireFleetUser(request: Request, env: Env): Promise<{ email: string; org: 'PT' | 'TC' }> {
	const token = bearerToken(request)
	if (!token || !looksLikeJwt(token)) throw new AuthError('Missing Authorization bearer token')
	const claims = await verifySessionToken(token, env)
	if (!claims) throw new AuthError('Session expired or invalid', 401)
	const org = claims.scope === 'fleet:PT' ? 'PT' : claims.scope === 'fleet:TC' ? 'TC' : null
	if (!org) throw new AuthError('This sign-in is not for the Fleet tab', 403)
	if (!await fleetAllowed(env, org, claims.email)) throw new AuthError('The Fleet tab is limited to selected people', 403)
	return { email: claims.email, org }
}

/**
 * Live truck locations (ISR PM availability, Dispatch): the portal roles that
 * open ISR or Dispatch, mirroring each portal's ROLE_TABS. PT: ISR is admin +
 * isr, Dispatch is admin + production + claims. TC has no ISR; Dispatch sits in
 * Production & Claims, which every role but billing opens.
 */
const LOCATION_ROLES: Record<'PT' | 'TC', Set<string>> = {
	PT: new Set(['admin', 'isr', 'production', 'claims']),
	TC: new Set(['admin', 'claims', 'sales', 'production', 'viewer', 'hr']),
}
const locRoleCache = new Map<string, { at: number; ok: boolean }>()
async function canSeeLocations(portal: 'PT' | 'TC', email: string, env: Env): Promise<boolean> {
	const key = portal + ':' + normalizeEmail(email)
	const hit = locRoleCache.get(key)
	if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.ok
	let role: string | null
	try {
		role = await portalSheetRole(portal, email, env)
	} catch (err) {
		console.error('[portal role]', err)
		throw new AuthError('Could not check your portal role, try again shortly', 503)
	}
	const ok = !!role && LOCATION_ROLES[portal].has(role)
	locRoleCache.set(key, { at: Date.now(), ok })
	return ok
}

export async function requireLocationIdTokenUser(idToken: string, env: Env) {
	const { portal, email, name, picture } = await verifyPortalIdToken(idToken, env)
	if (!orgForEmail(email)) throw new AuthError('Email domain is not allowed', 403)
	if (!await canSeeLocations(portal, email, env)) throw new AuthError('Truck locations are for roles that use ISR or Dispatch', 403)
	return { portal, email, name: name || email, picture }
}

/** Location reads: a location token ("loc:PT"/"loc:TC") or a fleet token; access re-checked (cached 5 min). */
export async function requireLocationUser(request: Request, env: Env): Promise<{ email: string; org: 'PT' | 'TC' }> {
	const token = bearerToken(request)
	if (!token || !looksLikeJwt(token)) throw new AuthError('Missing Authorization bearer token')
	const claims = await verifySessionToken(token, env)
	if (!claims) throw new AuthError('Session expired or invalid', 401)
	const m = /^(loc|fleet):(PT|TC)$/.exec(claims.scope || '')
	if (!m) throw new AuthError('This sign-in is not for truck locations', 403)
	const org = m[2] as 'PT' | 'TC'
	const ok = m[1] === 'fleet' ? await fleetAllowed(env, org, claims.email) : await canSeeLocations(org, claims.email, env)
	if (!ok) throw new AuthError('Truck locations are for roles that use ISR or Dispatch', 403)
	return { email: claims.email, org }
}

/** Check a portal's Google Sign-In ID token; returns which portal and who. */
async function verifyPortalIdToken(idToken: string, env: Env) {
	if (!idToken || !looksLikeJwt(idToken)) throw new AuthError('Missing Google credential')

	// tokeninfo checks the signature and expiry; logins are infrequent, so
	// one round-trip per sign-in is fine.
	const resp = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`)
	if (!resp.ok) throw new AuthError('Invalid or expired Google credential', 401)

	const info = await resp.json() as {
		aud?: string
		iss?: string
		exp?: string
		email?: string
		email_verified?: string | boolean
		name?: string
		picture?: string
	}
	const portal = info.aud ? portalForAudience(info.aud, env) : null
	if (!portal) {
		throw new AuthError('Google credential was not issued for this app', 401)
	}
	if (info.iss !== 'accounts.google.com' && info.iss !== 'https://accounts.google.com') {
		throw new AuthError('Invalid Google credential issuer', 401)
	}
	if (!info.exp || Number(info.exp) * 1000 <= Date.now()) {
		throw new AuthError('Google credential expired', 401)
	}
	if (info.email_verified !== true && info.email_verified !== 'true') {
		throw new AuthError('Google email is not verified', 403)
	}

	return { portal, email: normalizeEmail(info.email || ''), name: info.name, picture: info.picture }
}

/**
 * Accept either an app session JWT or a Google access token.
 * Prefer session JWTs for normal API calls after sign-in.
 */
export async function requireAuthUser(request: Request, env: Env): Promise<AuthUser> {
	const token = bearerToken(request)
	if (!token) throw new AuthError('Missing Authorization bearer token')

	if (looksLikeJwt(token)) {
		const claims = await verifySessionToken(token, env)
		if (!claims) throw new AuthError('Session expired or invalid', 401)
		// Feature-scoped tokens (e.g. receipts) never open the inspection API.
		if (claims.scope) throw new AuthError('This sign-in is not for inspections', 403)
		return authUserFromEmail(env, {
			email: claims.email,
			name: claims.name,
			picture: claims.picture,
		}, claims.portalRole)
	}

	return requireGoogleAuthUser(request, env)
}

export function authErrorResponse(err: unknown, origin: string) {
	if (err instanceof AuthError) {
		return jsonResponse({ error: err.message }, origin, err.status)
	}
	return jsonResponse({ error: 'Unauthorized' }, origin, 401)
}
