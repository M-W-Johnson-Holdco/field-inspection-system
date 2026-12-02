import type { Env } from './types'
import { jsonResponse } from './cors'

// TC/PT portal Billing tab → Payment Receipt. The browser sends a screenshot of
// an AccuLynx "Receivables" panel; Claude returns the payment rows, which the
// portal puts in the receipt form for billing staff to check before saving.

// Screenshots are small; this caps a pasted full-screen PNG at ~7.5 MB.
const MAX_IMAGE_BASE64_CHARS = 10 * 1024 * 1024
const MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])

const SYSTEM = `You read screenshots of payment records (usually the AccuLynx "Receivables" panel) for a roofing contractor.
Rules:
- One entry per payment row. Skip the TOTALS row.
- "date" is the payment DATE column, not "Last edited", written MM/DD/YYYY.
- "amount" is a number with no $ or commas.
- Copy names, methods, reference/check numbers and memos exactly as shown. Use "" for anything not visible.
- If no payment rows are visible, return an empty payments list.`

const PAYMENTS_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['payments'],
	properties: {
		payments: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['date', 'from', 'method', 'ref', 'memo', 'amount'],
				properties: {
					date: { type: 'string' },
					from: { type: 'string' },
					method: { type: 'string' },
					ref: { type: 'string' },
					memo: { type: 'string' },
					amount: { type: 'number' },
				},
			},
		},
	},
}

type Body = { image?: unknown; mediaType?: unknown }

export async function handleReceiptExtract(request: Request, env: Env, origin: string): Promise<Response> {
	let body: Body
	try {
		body = await request.json() as Body
	} catch {
		return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
	}
	const mediaType = String(body.mediaType || '')
	const image = String(body.image || '').replace(/^data:image\/[a-z]+;base64,/, '')
	if (!MEDIA_TYPES.has(mediaType) || !image) {
		return jsonResponse({ error: 'Send a PNG or JPG screenshot.' }, origin, 400)
	}
	if (image.length > MAX_IMAGE_BASE64_CHARS) {
		return jsonResponse({ error: 'That screenshot is too large. Crop it to the Receivables panel.' }, origin, 413)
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
			model: env.RECEIPT_MODEL || 'claude-opus-5-5',
			max_tokens: 4096,
			fallbacks: 'default',
			// Reading a table off a screenshot is simple work.
			output_config: { effort: 'low', format: { type: 'json_schema', schema: PAYMENTS_SCHEMA } },
			system: SYSTEM,
			messages: [
				{
					role: 'user',
					content: [
						{ type: 'image', source: { type: 'base64', media_type: mediaType, data: image } },
						{ type: 'text', text: 'Extract the payment rows from this screenshot.' },
					],
				},
			],
		}),
	})
	if (!anthropicResp.ok) {
		const detail = await anthropicResp.text()
		console.error('receipts anthropic error', anthropicResp.status, detail)
		return jsonResponse({ error: `Claude request failed (${anthropicResp.status})` }, origin, 502)
	}
	const data = await anthropicResp.json() as { stop_reason?: string; content?: { type: string; text?: string }[] }
	if (data.stop_reason === 'refusal') {
		return jsonResponse({ error: 'Claude declined to read this screenshot.' }, origin, 502)
	}
	if (data.stop_reason === 'max_tokens') {
		return jsonResponse({ error: 'Too many rows to read in one pass. Crop the screenshot.' }, origin, 502)
	}
	const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('')
	try {
		const parsed = JSON.parse(text) as { payments?: unknown }
		return jsonResponse({ payments: Array.isArray(parsed.payments) ? parsed.payments : [] }, origin)
	} catch {
		return jsonResponse({ error: 'Claude returned malformed JSON' }, origin, 502)
	}
}
