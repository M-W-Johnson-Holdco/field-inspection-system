import type { Env } from './types'
import { jsonResponse } from './cors'

// PT portal Production › Suppliers & Mfrs › Mfr Rewards. The browser sends a
// manufacturer's contractor rewards program PDF (CertainTeed Contractor Cash
// Back, GAF Rewards plan summary…) plus the product rates already on the page;
// Claude returns the program's term and one row per product rate, so the page
// can show what's new / changed / gone before a person applies it.

const MAX_PDF_BASE64_CHARS = 30 * 1024 * 1024
const MAX_CONTEXT_CHARS = 60_000

const SYSTEM = `You read roofing manufacturers' contractor rewards programs (CertainTeed Contractor Cash Back, GAF Rewards / custom plan summaries, Owens Corning and similar) for a residential roofing contractor, and turn them into rate rows for the contractor's rewards page. A person reviews every row before it is saved, so leave anything you can't read empty rather than guessing.

Return:
- manufacturer: "GAF", "CertainTeed" or the brand as printed.
- plan: the program name and plan year / tier as printed, short (e.g. "Contractor Cash Back 2027", "Master Elite - 2027 custom plan").
- term_start, term_end: program dates as MM/DD/YYYY ("" if not printed).
- base_pct: a flat % back that applies to every qualifying product when the program pays that way (e.g. GAF "1.5% on qualifying products"); 0 if the program pays per product only.
- rates: one row per product (or product family) the program pays a specific rate on.
  - product: the product name as the program prints it, without ® / ™ (e.g. "Landmark PRO (including Solaris)", "WinterGuard Sand X", "Timberline HDZ Shingles"). One row per product even when several share a rate.
  - rate: the number only (2.5 for $2.50, 10 for 10%).
  - type: "$" for a dollar amount per unit, "%" for a percent of purchases.
  - per: for "$" rates the unit it is paid per, lower case and singular: square, bundle, roll, piece, carton, box, pail, stick, column…; "" for "%" rates.
  - group: the program's section heading for that product (e.g. "Roofing Shingle Products", "Integrity Roof System", "Roofing Low Slope", "Polymer & Vinyl Siding").
  - notes: anything that changes how the rate applies (tier, minimums, "per box of 10 sticks", caps); "" otherwise.
  When a rate is printed per a larger package but the product is sold in smaller units (e.g. "$1.00 per box" of ridge vent sticks), keep the program's unit and say so in notes.
- qualifying: when the program pays the base % on a list of qualifying products, that list, one product per entry as printed; [] otherwise.
- warnings: short notes for the reviewer (unreadable parts, rates that depend on tiers you couldn't resolve, products listed twice with different rates).`

const str = { type: 'string' }
const num = { type: 'number' }
const SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['manufacturer', 'plan', 'term_start', 'term_end', 'base_pct', 'rates', 'qualifying', 'warnings'],
	properties: {
		manufacturer: str,
		plan: str,
		term_start: str,
		term_end: str,
		base_pct: num,
		rates: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['product', 'rate', 'type', 'per', 'group', 'notes'],
				properties: { product: str, rate: num, type: { type: 'string', enum: ['$', '%'] }, per: str, group: str, notes: str },
			},
		},
		qualifying: { type: 'array', items: str },
		warnings: { type: 'array', items: str },
	},
}

type Body = { pdf?: unknown; name?: unknown; brand?: unknown; current?: unknown }

export async function handleRewardsExtract(request: Request, env: Env, origin: string): Promise<Response> {
	let body: Body
	try {
		body = (await request.json()) as Body
	} catch {
		return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
	}
	const pdf = String(body.pdf || '').replace(/^data:application\/pdf;base64,/, '')
	if (!pdf.startsWith('JVBERi0')) return jsonResponse({ error: 'Send the rewards program as a PDF.' }, origin, 400)
	if (pdf.length > MAX_PDF_BASE64_CHARS) return jsonResponse({ error: 'That PDF is too large (keep it under about 20 MB).' }, origin, 413)
	const brand = String(body.brand || '').slice(0, 40)
	const current = Array.isArray(body.current)
		? body.current.slice(0, 600).map((x) => {
				const v = (x || {}) as Record<string, unknown>
				return { product: String(v.product ?? '').slice(0, 160), rate: String(v.rate ?? '').slice(0, 20), type: String(v.type ?? '').slice(0, 2), per: String(v.per ?? '').slice(0, 20) }
			}).filter((x) => x.product)
		: []
	let context = JSON.stringify({ expected_manufacturer: brand, rates_on_the_page_now: current })
	if (context.length > MAX_CONTEXT_CHARS) context = context.slice(0, MAX_CONTEXT_CHARS)
	const fileName = String(body.name || '').replace(/[\r\n"]+/g, ' ').slice(0, 120)

	const resp = await fetch('https://api.anthropic.com/v1/messages', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'x-api-key': env.ANTHROPIC_API_KEY,
			'anthropic-version': '2026-10-21',
			'anthropic-beta': 'server-side-fallback-2026-07-01',
		},
		body: JSON.stringify({
			model: env.PRICE_LIST_MODEL || 'claude-opus-5-5',
			max_tokens: 32000,
			fallbacks: 'default',
			output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
			system: SYSTEM,
			messages: [
				{
					role: 'user',
					content: [
						{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } },
						{
							type: 'text',
							text: (fileName ? `File: "${fileName}"\n` : '') + 'Page context (JSON):\n' + context +
								'\n\nRead this rewards program. Use the same product wording as the rates already on the page when it is the same product, so changes line up.',
						},
					],
				},
			],
		}),
	})
	if (!resp.ok) {
		console.error('rewards anthropic error', resp.status, await resp.text())
		return jsonResponse({ error: `Claude request failed (${resp.status})` }, origin, 502)
	}
	const data = (await resp.json()) as { stop_reason?: string; content?: { type: string; text?: string }[] }
	if (data.stop_reason === 'refusal') return jsonResponse({ error: 'Claude declined to read this program.' }, origin, 502)
	if (data.stop_reason === 'max_tokens') return jsonResponse({ error: 'The program is too long to read in one pass — split the PDF.' }, origin, 502)
	const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('')
	try {
		return jsonResponse(JSON.parse(text), origin)
	} catch {
		return jsonResponse({ error: 'Claude returned malformed JSON' }, origin, 502)
	}
}
