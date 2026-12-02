import type { Env } from './types'
import { jsonResponse } from './cors'

// TC/PT portal Claims tab → Invoice Generator. The browser sends an insurance
// estimate PDF (Xactimate, Symbility, carrier or contractor estimates); Claude
// returns the claim details, every line item grouped by section, and the
// totals. The portal fills an editable invoice from it for the claims team to
// check before saving, emailing or uploading it.

// Anthropic caps a request at 32 MB; base64 adds a third.
const MAX_PDF_BASE64_CHARS = 30 * 1024 * 1024

const SYSTEM = `You read insurance property-claim estimate PDFs (Xactimate, Symbility, carrier and contractor estimates) for a roofing contractor, so the claims team can turn the estimate into an invoice.
Rules:
- Copy text exactly as printed. Use "" for anything not in the document; use 0 for a missing number. Never invent values.
- Numbers have no $ or commas. Depreciation is always written as a positive number, even when printed in parentheses or with a minus sign. A line's "rcv" is negative only when the line itself is a credit.
- Dates are MM/DD/YYYY.
- insured: the insured / homeowner / customer. property_address: the loss or property address (it may be the same as the mailing address).
- carrier: the insurance company. adjuster: the carrier's adjuster or estimator (not the contractor).
- sections: keep the estimate's own grouping (e.g. "Roof", "Dwelling Roof", "Gutters", "Front Elevation", "Interior - Kitchen"), in document order. If the estimate has no sections, use one section named "Estimate".
- items: one entry per priced line, in order. Skip sub-totals, section totals and headings. "num" is the printed line number (or ""). "description" is the full line description. "qty" is the quantity number and "unit" its unit (SQ, LF, SF, EA, HR…). "unit_price" is the price per unit. "tax", "op" (overhead & profit), "rcv" (replacement cost value / line total), "depreciation" and "acv" are the line's columns; use 0 when a column is missing. If only a line total is printed, put it in "rcv".
- totals: from the estimate's summary page ("Summary for Dwelling", "Recap", etc.). If a policy has several coverages, add the dwelling/other-structures numbers together. line_item_total is the sum before tax and O&P. rcv is Replacement Cost Value. recoverable_depreciation and non_recoverable_depreciation as printed (0 if not split, put the whole amount in recoverable_depreciation). acv is Actual Cash Value. deductible as printed. prior_payments is any "Less prior payments"/"advance payment" line. net_claim is the "Net Claim" / "Net Payment" amount. If a total is not printed, use 0.
- notes: short notes worth showing the claims team (e.g. "Estimate covers Dwelling and Other Structures", "O&P not included", "Line 14 total looks inconsistent"). Empty list if none.`

const ITEM = {
	type: 'object',
	additionalProperties: false,
	required: ['num', 'description', 'qty', 'unit', 'unit_price', 'tax', 'op', 'rcv', 'depreciation', 'acv'],
	properties: {
		num: { type: 'string' },
		description: { type: 'string' },
		qty: { type: 'number' },
		unit: { type: 'string' },
		unit_price: { type: 'number' },
		tax: { type: 'number' },
		op: { type: 'number' },
		rcv: { type: 'number' },
		depreciation: { type: 'number' },
		acv: { type: 'number' },
	},
}

const str = { type: 'string' }
const num = { type: 'number' }

const INVOICE_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['insured', 'claim', 'sections', 'totals', 'notes'],
	properties: {
		insured: {
			type: 'object',
			additionalProperties: false,
			required: ['name', 'mailing_address', 'property_address', 'phone', 'email'],
			properties: { name: str, mailing_address: str, property_address: str, phone: str, email: str },
		},
		claim: {
			type: 'object',
			additionalProperties: false,
			required: ['carrier', 'claim_number', 'policy_number', 'date_of_loss', 'type_of_loss', 'estimate_name', 'estimate_date', 'price_list', 'adjuster_name', 'adjuster_email', 'adjuster_phone', 'job_number'],
			properties: {
				carrier: str, claim_number: str, policy_number: str, date_of_loss: str, type_of_loss: str,
				estimate_name: str, estimate_date: str, price_list: str,
				adjuster_name: str, adjuster_email: str, adjuster_phone: str,
				job_number: str,
			},
		},
		sections: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['name', 'items'],
				properties: { name: str, items: { type: 'array', items: ITEM } },
			},
		},
		totals: {
			type: 'object',
			additionalProperties: false,
			required: ['line_item_total', 'material_tax', 'overhead', 'profit', 'rcv', 'recoverable_depreciation', 'non_recoverable_depreciation', 'acv', 'deductible', 'prior_payments', 'net_claim'],
			properties: {
				line_item_total: num, material_tax: num, overhead: num, profit: num, rcv: num,
				recoverable_depreciation: num, non_recoverable_depreciation: num, acv: num,
				deductible: num, prior_payments: num, net_claim: num,
			},
		},
		notes: { type: 'array', items: str },
	},
}

type Body = { pdf?: unknown }

export async function handleClaimsInvoiceExtract(request: Request, env: Env, origin: string): Promise<Response> {
	let body: Body
	try {
		body = (await request.json()) as Body
	} catch {
		return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
	}
	const pdf = String(body.pdf || '').replace(/^data:application\/pdf;base64,/, '')
	// %PDF- in base64 always starts "JVBERi0".
	if (!pdf.startsWith('JVBERi0')) return jsonResponse({ error: 'Send the estimate as a PDF.' }, origin, 400)
	if (pdf.length > MAX_PDF_BASE64_CHARS) {
		return jsonResponse({ error: 'That PDF is too large (keep it under about 20 MB).' }, origin, 413)
	}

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
			model: env.CLAIMS_INVOICE_MODEL || 'claude-opus-5-5',
			// Big estimates run to hundreds of lines.
			max_tokens: 32000,
			fallbacks: 'default',
			// Transcribing printed tables: low effort is accurate and much faster.
			output_config: { effort: 'low', format: { type: 'json_schema', schema: INVOICE_SCHEMA } },
			system: SYSTEM,
			messages: [
				{
					role: 'user',
					content: [
						{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } },
						{ type: 'text', text: 'Extract the claim details, every line item and the totals from this estimate.' },
					],
				},
			],
		}),
	})
	if (!anthropicResp.ok) {
		const detail = await anthropicResp.text()
		console.error('claims-invoice anthropic error', anthropicResp.status, detail)
		return jsonResponse({ error: `Claude request failed (${anthropicResp.status})` }, origin, 502)
	}
	const data = (await anthropicResp.json()) as { stop_reason?: string; content?: { type: string; text?: string }[] }
	if (data.stop_reason === 'refusal') {
		return jsonResponse({ error: 'Claude declined to read this estimate.' }, origin, 502)
	}
	if (data.stop_reason === 'max_tokens') {
		return jsonResponse({ error: 'The estimate is too long to read in one pass.' }, origin, 502)
	}
	const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('')
	try {
		return jsonResponse(JSON.parse(text), origin)
	} catch {
		return jsonResponse({ error: 'Claude returned malformed JSON' }, origin, 502)
	}
}
