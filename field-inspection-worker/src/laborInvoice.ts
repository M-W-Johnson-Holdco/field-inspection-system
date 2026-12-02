import type { Env } from './types'
import { jsonResponse } from './cors'

// PT/TC portal Payables tab → Labor Payments. The browser sends one crew /
// subcontractor invoice PDF plus context from the Labor Payments sheet (the
// known crew names, the QB Category and Type of Work dropdowns, and recent
// rows as examples of how lines are written). Claude returns one line per job
// in that sheet's format; the portal opens them in the crew-payment form for
// a person to check and finish before anything is written to the sheet.

// Anthropic caps a request at 32 MB; base64 adds a third.
const MAX_PDF_BASE64_CHARS = 30 * 1024 * 1024
const MAX_CONTEXT_CHARS = 60_000

const SYSTEM = `You read invoices that roofing crews and subcontractors send a roofing contractor, and turn each one into rows for the contractor's "Labor Payments" sheet. A person reviews every row before it is saved, so leave anything you can't read from the invoice empty rather than guessing.
How the sheet is kept (follow the examples you are given exactly):
- One row per JOB. If the invoice lists several charges for the same job (base labor, extra OSB/decking sheets, cornice returns, fascia, rolled roofing, dump fee, trip charge, etc.), combine them into ONE row whose cost is that job's total on the invoice, and list the extras in "notes" the way the examples do, e.g. "3 OSB, 5 Cornice returns, $91.81 Dump" or "2 OSB, 20 Lft. CF, $125.65 Dump". Do not repeat the base labor in notes. Leave notes "" when there are no extras.
- A deduction / backcharge / credit for a job is its own row with a negative cost, type of work "Backcharge" if that option exists, and a short note saying what it is.
- job_number: the contractor's job number for that job as printed on the invoice (usually 4 digits like 9143, sometimes like "GA 14-2309"). "" if the invoice doesn't show one. Never use the invoice number, a PO number or a street number as the job number.
- homeowner and address: the customer name and job address as printed for that job ("" if not printed). They are used to look the job up when there is no job number.
- qb_category and type_of_work: pick from the given option lists only, matching how the examples categorise similar work for this kind of crew (roof replacement → usually "Roof Labor"; repairs → "Roof Repair Labor"; gutters → "Gutter Labor"). Insurance vs retail can't always be told from an invoice: if you can't tell, use "". Never invent an option.
- squares: the roof squares for the job if the invoice prints them (e.g. "24.3 SQ"), else 0.
- crew: the name of whoever sent the invoice (the payee). If it matches one of the known crew names (allowing for punctuation, "LLC", spacing or small spelling differences), return that known name exactly; otherwise return the name as printed.
- invoice_number, invoice_date (MM/DD/YYYY) and invoice_total as printed ("" / 0 if not printed). Numbers have no $ or commas.
- start_date: the date the crew started the work, only if the invoice prints one (labelled e.g. "Start Date", "Date Started", "Job Start", "Work Date", "Install Date"), MM/DD/YYYY. Never use the invoice date, due date or paid date. "" if not printed. Per line, start_date is that job's start date if printed for it, else "".
- warnings: short notes for the reviewer about anything unclear (e.g. "Line for 123 Oak St has no job number", "Invoice total $4,210 doesn't match the lines", "Handwritten amount, check it"). Empty list if none.`

const str = { type: 'string' }
const num = { type: 'number' }
const SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['crew', 'invoice_number', 'invoice_date', 'start_date', 'invoice_total', 'lines', 'warnings'],
	properties: {
		crew: str,
		invoice_number: str,
		invoice_date: str,
		start_date: str,
		invoice_total: num,
		lines: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['job_number', 'homeowner', 'address', 'start_date', 'cost', 'qb_category', 'type_of_work', 'notes', 'squares'],
				properties: {
					job_number: str, homeowner: str, address: str, start_date: str, cost: num,
					qb_category: str, type_of_work: str, notes: str, squares: num,
				},
			},
		},
		warnings: { type: 'array', items: str },
	},
}

type Body = {
	pdf?: unknown
	crews?: unknown
	categories?: unknown
	types?: unknown
	examples?: unknown
}

function strList(v: unknown, max: number): string[] {
	return Array.isArray(v) ? v.map((x) => String(x ?? '').slice(0, 200)).filter((x) => x.trim()).slice(0, max) : []
}

export async function handleLaborInvoiceExtract(request: Request, env: Env, origin: string): Promise<Response> {
	let body: Body
	try {
		body = (await request.json()) as Body
	} catch {
		return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
	}
	const pdf = String(body.pdf || '').replace(/^data:application\/pdf;base64,/, '')
	// %PDF- in base64 always starts "JVBERi0".
	if (!pdf.startsWith('JVBERi0')) return jsonResponse({ error: 'Send the invoice as a PDF.' }, origin, 400)
	if (pdf.length > MAX_PDF_BASE64_CHARS) {
		return jsonResponse({ error: 'That PDF is too large (keep it under about 20 MB).' }, origin, 413)
	}

	const examples = Array.isArray(body.examples) ? body.examples.slice(0, 60) : []
	let context = JSON.stringify({
		known_crews: strList(body.crews, 300),
		qb_category_options: strList(body.categories, 100),
		type_of_work_options: strList(body.types, 100),
		recent_rows_as_examples: examples,
	})
	if (context.length > MAX_CONTEXT_CHARS) context = context.slice(0, MAX_CONTEXT_CHARS)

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
			model: env.LABOR_INVOICE_MODEL || 'claude-opus-5-5',
			max_tokens: 16000,
			fallbacks: 'default',
			// Reading a printed invoice into a fixed format: low effort is accurate and fast.
			output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
			system: SYSTEM,
			messages: [
				{
					role: 'user',
					content: [
						{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } },
						{ type: 'text', text: 'Sheet context (JSON):\n' + context + '\n\nTurn this invoice into Labor Payments rows.' },
					],
				},
			],
		}),
	})
	if (!anthropicResp.ok) {
		const detail = await anthropicResp.text()
		console.error('labor-invoice anthropic error', anthropicResp.status, detail)
		return jsonResponse({ error: `Claude request failed (${anthropicResp.status})` }, origin, 502)
	}
	const data = (await anthropicResp.json()) as { stop_reason?: string; content?: { type: string; text?: string }[] }
	if (data.stop_reason === 'refusal') return jsonResponse({ error: 'Claude declined to read this invoice.' }, origin, 502)
	if (data.stop_reason === 'max_tokens') return jsonResponse({ error: 'The invoice is too long to read in one pass.' }, origin, 502)
	const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('')
	try {
		return jsonResponse(JSON.parse(text), origin)
	} catch {
		return jsonResponse({ error: 'Claude returned malformed JSON' }, origin, 502)
	}
}
