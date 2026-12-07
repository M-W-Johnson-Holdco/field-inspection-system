import { jsonResponse } from './cors'

// TC and PT portals, Payables → Ramp Receipts: when a receipt is marked Done,
// its QB Category is set on the matching Ramp card transaction (each
// company's own Ramp), so the bookkeeper
// doesn't have to re-categorize it in Ramp.
//
// Ramp's API sets a card transaction's coding through its line items
// (PATCH /developer/v1/transactions/{id} with the full line_items list). One
// line for the whole amount is sent, keeping the line's other coding (Class,
// Customer/Job) and replacing only the Category (GL account).
//
// The receipt rows come from the Ramp → AccuLynx sync's emails, which don't
// carry Ramp's transaction id, so the charge is found by amount, card holder,
// purchase date (±5 days) and merchant. Anything not certain is refused, not
// guessed: no match, several matches, already synced to QuickBooks, or
// already split across several lines.
//
// Secrets: RAMP_PT_CLIENT_ID / RAMP_PT_CLIENT_SECRET and RAMP_TC_CLIENT_ID /
// RAMP_TC_CLIENT_SECRET (each company's Ramp developer app; scopes
// transactions:read transactions:write accounting:read accounting:write).

const RAMP = 'https://api.ramp.com/developer/v1'
// accounting:write lets the category be set without splitting (POST /accounting/codings).
// Ramp silently leaves out any scope the app isn't allowed, so the granted list is checked.
const SCOPES = 'transactions:read transactions:write accounting:read accounting:write'

type Env = { RAMP_PT_CLIENT_ID?: string; RAMP_PT_CLIENT_SECRET?: string; RAMP_TC_CLIENT_ID?: string; RAMP_TC_CLIENT_SECRET?: string }
export type RampCo = 'PT' | 'TC'
type Sel = { id?: string; type?: string; name?: string; category_info?: { id?: string; name?: string } }
type Line = { amount?: { amount?: number }; memo?: string | null; id?: string | null; accounting_field_selections?: Sel[] }
type Tx = {
	id: string; amount?: number; merchant_name?: string; user_transaction_time?: string; sync_status?: string; state?: string
	card_holder?: { first_name?: string; last_name?: string }; line_items?: Line[]
}
type Acct = { ramp_id: string; name: string; is_active?: boolean; gl_account_category_info?: { ramp_id?: string } }

// Per company: each has its own Ramp business, token and chart of accounts.
const tokenCache: Partial<Record<RampCo, { token: string; exp: number; scope: string }>> = {}
const acctCache: Partial<Record<RampCo, { list: Acct[]; at: number }>> = {}

async function rampToken(env: Env, co: RampCo): Promise<{ token: string; scope: string }> {
	const c = tokenCache[co]
	if (c && c.exp > Date.now() + 60_000) return c
	const id = co === 'TC' ? env.RAMP_TC_CLIENT_ID : env.RAMP_PT_CLIENT_ID, secret = co === 'TC' ? env.RAMP_TC_CLIENT_SECRET : env.RAMP_PT_CLIENT_SECRET
	if (!id || !secret) throw new RampError(`${co} Ramp isn't connected to the worker yet (RAMP_${co}_CLIENT_ID / RAMP_${co}_CLIENT_SECRET).`, 503)
	const r = await fetch(`${RAMP}/token`, {
		method: 'POST',
		headers: { Authorization: 'Basic ' + btoa(`${id}:${secret}`), 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ grant_type: 'client_credentials', scope: SCOPES }),
	})
	const d = await r.json().catch(() => ({})) as { access_token?: string; expires_in?: number; scope?: string }
	if (!r.ok || !d.access_token) throw new RampError('Ramp sign-in failed (' + r.status + ').', 502)
	const scope = d.scope || ''
	if (!/accounting:write|transactions:write/.test(scope)) throw new RampError('The Ramp app isn\'t allowed to change categories (accounting:write or transactions:write).', 502)
	const t = { token: d.access_token, exp: Date.now() + (d.expires_in || 600) * 1000, scope }
	tokenCache[co] = t
	return t
}

class RampError extends Error { constructor(msg: string, public status = 400) { super(msg) } }

async function rampGet(token: string, url: string): Promise<any> {
	const r = await fetch(url.startsWith('http') ? url : RAMP + url, { headers: { Authorization: `Bearer ${token}` } })
	if (!r.ok) throw new RampError(`Ramp ${r.status}: ${(await r.text()).slice(0, 200)}`, 502)
	return r.json()
}
async function rampAll(token: string, path: string, maxPages = 20): Promise<any[]> {
	let url: string | null = path, out: any[] = []
	for (let i = 0; url && i < maxPages; i++) {
		const d: any = await rampGet(token, url)
		out = out.concat(d.data || [])
		url = d.page?.next || null
	}
	return out
}

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
// App spellings that differ from QuickBooks.
const ALIAS: Record<string, string> = { mercedezbenzsuite: 'mercedesbenzsuite' }

async function accounts(token: string, co: RampCo): Promise<Acct[]> {
	const c = acctCache[co]
	if (c && Date.now() - c.at < 3600_000) return c.list
	const list = (await rampAll(token, '/accounting/accounts?page_size=100')) as Acct[]
	acctCache[co] = { list, at: Date.now() }
	return list
}
// QB Category (the account's last name part, e.g. "Fuel") -> Ramp GL account.
// Two with the same name: the one deeper in the chart (e.g. "Cost of Goods
// Sold:Materials:Commercial Materials" over a top-level "Commercial Materials").
function glFor(list: Acct[], qb: string): Acct | null {
	const k = ALIAS[norm(qb)] || norm(qb)
	const hits = list.filter(a => a.is_active !== false && norm(String(a.name).split(':').pop()) === k)
	hits.sort((a, b) => b.name.split(':').length - a.name.split(':').length)
	return hits[0] || null
}

function parseDate(s: string): Date | null {
	let m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})/)
	if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
	m = String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/)
	if (m) return new Date(Date.UTC(+m[3] < 100 ? 2000 + +m[3] : +m[3], +m[1] - 1, +m[2]))
	return null
}
const day = (d: Date) => d.toISOString().slice(0, 10)

function summary(tx: Tx) {
	const gl = (tx.line_items?.[0]?.accounting_field_selections || []).find(s => s.type === 'GL_ACCOUNT')
	return {
		id: tx.id, merchant: tx.merchant_name, amount: tx.amount, date: String(tx.user_transaction_time || '').slice(0, 10),
		cardHolder: [tx.card_holder?.first_name, tx.card_holder?.last_name].filter(Boolean).join(' '),
		syncStatus: tx.sync_status, category: gl?.name || '',
	}
}

async function findTx(token: string, b: Body): Promise<Tx> {
	if (b.rampId) return rampGet(token, `/transactions/${encodeURIComponent(b.rampId)}`)
	const when = parseDate(b.purchased || '') || parseDate(b.date || '')
	if (!when) throw new RampError('The receipt has no purchase date to find it in Ramp by.')
	const cents = Math.round(Number(b.amount) * 100)
	if (!(cents > 0)) throw new RampError('The receipt amount isn\'t a dollar amount.')
	const from = new Date(when.getTime() - 5 * 864e5), to = new Date(when.getTime() + 4 * 864e5)
	const txs = (await rampAll(token, `/transactions?page_size=100&from_date=${day(from)}T00:00:00Z&to_date=${day(to)}T00:00:00Z`)) as Tx[]
	let hits = txs.filter(t => Math.round(Number(t.amount) * 100) === cents && t.state !== 'DECLINED')
	const who = norm(b.uploadedBy)
	if (who) { const h = hits.filter(t => norm(`${t.card_holder?.first_name}${t.card_holder?.last_name}`) === who); if (h.length) hits = h }
	if (hits.length > 1 && b.merchant) {
		const m = norm(b.merchant), h = hits.filter(t => { const n = norm(t.merchant_name); return n && (n.includes(m) || m.includes(n)) })
		if (h.length) hits = h
	}
	if (hits.length > 1) {
		// Same amount, card holder and merchant: the one closest to the purchase date, if only one is.
		const gap = (t: Tx) => Math.abs((parseDate(String(t.user_transaction_time || '')) || when).getTime() - when.getTime())
		hits.sort((a, c) => gap(a) - gap(c))
		if (gap(hits[0]) < gap(hits[1])) hits = [hits[0]]
	}
	if (!hits.length) throw new RampError(`No Ramp charge of $${(cents / 100).toFixed(2)} around ${day(when)}${b.uploadedBy ? ' for ' + b.uploadedBy : ''}.`, 404)
	if (hits.length > 1) throw new RampError(`${hits.length} Ramp charges match ($${(cents / 100).toFixed(2)}, ${b.uploadedBy || 'any card'}, ${day(when)}) — categorize this one in Ramp.`, 409)
	return hits[0]
}

type Body = { amount?: number | string; purchased?: string; date?: string; uploadedBy?: string; merchant?: string; qbCategory?: string; rampId?: string; dryRun?: boolean }

export async function handleRampCode(request: Request, env: Env, origin: string, co: RampCo): Promise<Response> {
	let b: Body
	try { b = await request.json() } catch { return jsonResponse({ error: 'Invalid JSON body' }, origin, 400) }
	try {
		const qb = String(b.qbCategory || '').trim()
		if (!qb) throw new RampError('Pick a QB Category first.')
		const { token, scope } = await rampToken(env, co)
		const [tx, list] = await Promise.all([findTx(token, b), accounts(token, co)])
		const gl = glFor(list, qb)
		if (!gl) throw new RampError(`"${qb}" isn't a category in Ramp (QuickBooks).`, 422)
		const before = summary(tx)
		const lines = tx.line_items || []
		// Already right (synced or not): nothing to do.
		if (lines.length <= 1 && before.category === gl.name) return jsonResponse({ ok: true, unchanged: true, tx: before, category: gl.name }, origin)
		if (lines.length > 1) return jsonResponse({ ok: false, reason: 'split', message: 'This charge is split across several lines in Ramp — categorize it there.', tx: before }, origin)
		if (tx.sync_status === 'SYNCED') return jsonResponse({ ok: false, reason: 'synced', message: `Already synced to QuickBooks as "${before.category || 'no category'}" — change it in QuickBooks if needed.`, tx: before, category: gl.name }, origin)
		const glField = gl.gl_account_category_info?.ramp_id
		if (!glField) throw new RampError('Ramp didn\'t say which field holds the category.', 502)
		let how: string, url: string, method: string, body: unknown
		if (/accounting:write/.test(scope)) {
			// Sets only the Category; the charge's other coding is left as it is.
			how = 'coding'; method = 'POST'; url = `${RAMP}/accounting/codings`
			body = { object_type: 'TRANSACTION', object_id: tx.id, accounting_coding_selections: [{ accounting_field_id: glField, accounting_field_option_id: gl.ramp_id }] }
		} else {
			// Fallback: one line for the whole amount, keeping the line's ERP coding (Class, Customer/Job).
			const KEEP = new Set(['CUSTOMERS_JOBS', 'OTHER', 'COST_CENTER', 'PROJECT', 'REPORTING_TAG'])
			const keep = (lines[0]?.accounting_field_selections || [])
				.filter(s => KEEP.has(String(s.type)) && s.id && s.category_info?.id)
				.map(s => ({ field_id: s.category_info!.id, field_option_id: s.id }))
			const cents = lines[0]?.amount?.amount ?? Math.round(Number(tx.amount) * 100)
			how = 'split'; method = 'PATCH'; url = `${RAMP}/transactions/${encodeURIComponent(tx.id)}`
			body = { line_items: [{ amount: cents, ...(lines[0]?.memo ? { memo: lines[0].memo } : {}), accounting_field_selections: [...keep, { field_id: glField, field_option_id: gl.ramp_id }] }] }
		}
		if (b.dryRun) return jsonResponse({ ok: true, dryRun: true, how, tx: before, category: gl.name, request: body }, origin)
		const r = await fetch(url, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
		if (!r.ok) throw new RampError(`Ramp didn't take the category (${how}, ${r.status}): ${(await r.text()).slice(0, 400)}`, 502)
		// Read it back, so the result shows what Ramp now has.
		const after = summary(await rampGet(token, `/transactions/${encodeURIComponent(tx.id)}`) as Tx)
		if (after.category !== gl.name) throw new RampError(`Ramp accepted it but still shows "${after.category || 'no category'}".`, 502)
		return jsonResponse({ ok: true, tx: after, was: before.category, category: gl.name }, origin)
	} catch (e) {
		const err = e as RampError
		return jsonResponse({ ok: false, error: err.message || String(e) }, origin, err.status || 500)
	}
}
