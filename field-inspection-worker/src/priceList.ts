import type { Env } from './types'
import { jsonResponse } from './cors'

// PT portal Production › Suppliers & Mfrs › Material Pricing. The browser sends
// one supplier price-list PDF plus the page's category list and the products
// already on the page; Claude returns one row per priced product, categorised,
// and says which existing product (if any) each one is, so an SRS list lands
// on the same rows as the ABC prices. A person reviews every row before it is
// added to the page.

// Anthropic caps a request at 32 MB; base64 adds a third.
const MAX_PDF_BASE64_CHARS = 30 * 1024 * 1024
const MAX_CONTEXT_CHARS = 80_000

const SYSTEM = `You read roofing supply price lists (ABC Supply, SRS / Roofing Supply Group / Suncoast, Beacon/QXO and similar) for a residential roofing contractor and turn them into rows for the contractor's material pricing page. A person reviews every row before it is saved, so leave anything you can't read empty rather than guessing.

One row per priced product line. Skip headers, section titles, page furniture and comments. A product listed twice (e.g. on two pages or in two colors at the same price) is one row; mention both item numbers in item_number separated by " / ".

Fields:
- item_number: the supplier's item / SKU number as printed ("" if none).
- name: a clean, readable product name. Start with the brand as the contractor writes it: "GAF", "CT" for CertainTeed, "OC" for Owens Corning, "Atlas", "IKO", "Tamko", "Malarkey"; brand-less accessories have no prefix. Use the manufacturer's real product spelling (Timberline HDZ, Seal-A-Ridge, Pro-Start, Deck-Armor, Tiger Paw, StormGuard, WeatherWatch, Landmark PRO, WinterGuard, RoofRunner, SwiftStart, Shadow Ridge) and fix obvious typos. Expand abbreviations: H/R or H&R -> "H&R", I/W or I&W -> "Ice & Water", RV -> "Ridge Vent", SYN -> "Synthetic". Keep sizes and package info that tell products apart (25 LF, 2 SQ, 4', 10 SQ, 1.5", 3/SQ is NOT needed). Drop color names unless the price differs by color.
- brand: the manufacturer as printed or obvious ("" for generic items).
- mfr: exactly one of GAF, CertainTeed, Any, Other.
  GAF = any GAF product (including Cobra and Master Flow). CertainTeed = any CertainTeed product (including Flintlastic, Vycor/Grace sold by CertainTeed).
  Other = shingles and shingle-system parts (starter, hip & ridge, synthetic underlayment, ice & water, ridge vent) made by another shingle manufacturer (Atlas, IKO, Owens Corning, Tamko, Malarkey...).
  Any = brand-neutral accessories used on any roof: nails, staples, caps, drip edge, metal, flashing, valley, pipe boots, sealants, paint, sheathing/OSB/plywood, deck tape, generic vents (Air Vent, Lomanco, Kennedy...), and store-brand / economy underlayment or ice & water (ABC ProGuard, MaxFelt, Resisto, Tarco, Continental, Mule-Hide).
- category: exactly one of the categories you are given. Use "Other" only when nothing fits.
- unit: the unit of measure as printed (SQ, BD, RL, PC, BX, EA, TB, SH...).
- price: the unit price as a number with no $ or commas. 0 when the list says CALL, TBD or shows no price (and say so in price_note).
- price_note: "" normally; "CALL" / "no price" / anything odd about the price.
- match: if this is the SAME product as one of the existing products you are given (same manufacturer, same product line and variant, same package size), that existing name copied exactly; otherwise "". Suppliers word names differently ("GAF TIMBERLINE HDZ" and "GAF Timberline HDZ" are the same product; "Shadow Ridge 30 LF" and "Shadow Ridge IR 33 LF" are not). When in doubt, "".
- match_price: when match is set, the price per the EXISTING product's unit. Same unit -> equal to price. Different unit -> convert only when the list itself prints the conversion (e.g. "3 BD/SQ" lets $40/BD become $120/SQ); otherwise set match to "" instead. 0 when match is "".

Also return supplier (as printed, e.g. "ABC Supply", "SRS Distribution"), account (customer / account name or number as printed, "" if none), effective_date and expiration_date (MM/DD/YYYY, "" if not printed), card_surcharge (the list's note about credit card surcharges or fees, "" if none), and warnings: short notes for the reviewer (unreadable lines, prices that look wrong, duplicates with different prices).`

const str = { type: 'string' }
const num = { type: 'number' }

function schema(categories: string[]) {
	return {
		type: 'object',
		additionalProperties: false,
		required: ['supplier', 'account', 'effective_date', 'expiration_date', 'card_surcharge', 'items', 'warnings'],
		properties: {
			supplier: str,
			account: str,
			effective_date: str,
			expiration_date: str,
			card_surcharge: str,
			items: {
				type: 'array',
				items: {
					type: 'object',
					additionalProperties: false,
					required: ['item_number', 'name', 'brand', 'mfr', 'category', 'unit', 'price', 'price_note', 'match', 'match_price'],
					properties: {
						item_number: str,
						name: str,
						brand: str,
						mfr: { type: 'string', enum: ['GAF', 'CertainTeed', 'Any', 'Other'] },
						category: { type: 'string', enum: categories },
						unit: str,
						price: num,
						price_note: str,
						match: str,
						match_price: num,
					},
				},
			},
			warnings: { type: 'array', items: str },
		},
	}
}

type Body = { pdf?: unknown; categories?: unknown; existing?: unknown; name?: unknown }

export async function handlePriceListExtract(request: Request, env: Env, origin: string): Promise<Response> {
	let body: Body
	try {
		body = (await request.json()) as Body
	} catch {
		return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
	}
	const pdf = String(body.pdf || '').replace(/^data:application\/pdf;base64,/, '')
	// %PDF- in base64 always starts "JVBERi0".
	if (!pdf.startsWith('JVBERi0')) return jsonResponse({ error: 'Send the price list as a PDF.' }, origin, 400)
	if (pdf.length > MAX_PDF_BASE64_CHARS) {
		return jsonResponse({ error: 'That PDF is too large (keep it under about 20 MB).' }, origin, 413)
	}
	const categories = Array.isArray(body.categories)
		? [...new Set(body.categories.map((c) => String(c ?? '').trim().slice(0, 60)).filter(Boolean))].slice(0, 80)
		: []
	if (!categories.includes('Other')) categories.push('Other')
	const existing = Array.isArray(body.existing)
		? body.existing.slice(0, 1500).map((x) => {
				const v = (x || {}) as Record<string, unknown>
				return { name: String(v.name ?? '').slice(0, 160), mfr: String(v.mfr ?? '').slice(0, 20), unit: String(v.unit ?? '').slice(0, 10) }
			}).filter((x) => x.name)
		: []
	let context = JSON.stringify({ categories, existing_products: existing })
	if (context.length > MAX_CONTEXT_CHARS) context = context.slice(0, MAX_CONTEXT_CHARS)
	const fileName = String(body.name || '').replace(/[\r\n"]+/g, ' ').slice(0, 120)

	const anthropicResp = await fetch('https://api.anthropic.com/v1/messages', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'x-api-key': env.ANTHROPIC_API_KEY,
			'anthropic-version': '2026-10-21',
			// A safety decline is re-run on Anthropic's recommended fallback model.
			'anthropic-beta': 'server-side-fallback-2026-07-01',
		},
		body: JSON.stringify({
			model: env.PRICE_LIST_MODEL || 'claude-opus-5-5',
			max_tokens: 32000,
			fallbacks: 'default',
			// Matching products across suppliers' wording needs some care.
			output_config: { effort: 'medium', format: { type: 'json_schema', schema: schema(categories) } },
			system: SYSTEM,
			messages: [
				{
					role: 'user',
					content: [
						{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } },
						{ type: 'text', text: (fileName ? `File: "${fileName}"\n` : '') + 'Page context (JSON):\n' + context + '\n\nTurn this price list into rows.' },
					],
				},
			],
		}),
	})
	if (!anthropicResp.ok) {
		const detail = await anthropicResp.text()
		console.error('price-list anthropic error', anthropicResp.status, detail)
		return jsonResponse({ error: `Claude request failed (${anthropicResp.status})` }, origin, 502)
	}
	const data = (await anthropicResp.json()) as { stop_reason?: string; content?: { type: string; text?: string }[] }
	if (data.stop_reason === 'refusal') return jsonResponse({ error: 'Claude declined to read this price list.' }, origin, 502)
	if (data.stop_reason === 'max_tokens') return jsonResponse({ error: 'The price list is too long to read in one pass — split the PDF and drop the parts.' }, origin, 502)
	const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('')
	try {
		return jsonResponse(JSON.parse(text), origin)
	} catch {
		return jsonResponse({ error: 'Claude returned malformed JSON' }, origin, 502)
	}
}
