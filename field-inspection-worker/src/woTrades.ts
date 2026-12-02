import woTradesSystemPrompt from './prompts/wo-trades-system-prompt.txt'
import type { Env } from './types'
import { jsonResponse } from './cors'

// TC/PT portal Work Order → "Other Trades" table (and TC's Revised Estimate).
// The browser sends the worksheet invoice and the insurance estimate, each as a
// PDF or as one or more screenshots; Claude compares them and returns one row
// per non-main-roof line item, flagged where the two disagree.

// Anthropic caps a request at 32 MB; base64 adds a third, so keep the files
// well under that. Each image is also capped (the portal shrinks big ones).
const MAX_TOTAL_BASE64_CHARS = 30 * 1024 * 1024
const MAX_IMAGE_BASE64_CHARS = 5 * 1024 * 1024
const MAX_FILES = 12
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

type Body = { files?: unknown; pdfs?: unknown; trades?: unknown }
type InFile = { mediaType: string; data: string; name: string }

function pdfBase64(value: unknown): string | null {
	const s = String(value || '').replace(/^data:application\/pdf;base64,/, '')
	// %PDF- in base64 always starts "JVBERi0".
	return s.startsWith('JVBERi0') ? s : null
}

// { media_type, data, name } from the portal → a checked file, or an error string.
function readFile(value: unknown): InFile | string {
	const v = (value || {}) as { media_type?: unknown; data?: unknown; name?: unknown }
	const mediaType = String(v.media_type || '').toLowerCase()
	const name = String(v.name || '').replace(/[\r\n"]+/g, ' ').slice(0, 80)
	const data = String(v.data || '').replace(/^data:[^,]*,/, '')
	if (mediaType === 'application/pdf') {
		const pdf = pdfBase64(data)
		return pdf ? { mediaType, data: pdf, name } : `${name || 'A file'} is not a readable PDF.`
	}
	if (IMAGE_TYPES.has(mediaType)) {
		if (!data) return `${name || 'An image'} is empty.`
		if (data.length > MAX_IMAGE_BASE64_CHARS) return `${name || 'An image'} is too large (keep each screenshot under about 3.5 MB).`
		return { mediaType, data, name }
	}
	return `${name || 'A file'} is not a PDF, PNG, JPG, WebP or GIF.`
}

function rowsSchema(trades: string[]) {
	return {
		type: 'object',
		additionalProperties: false,
		required: ['rows', 'general_flags'],
		properties: {
			rows: {
				type: 'array',
				items: {
					type: 'object',
					additionalProperties: false,
					required: ['trade', 'source_trade', 'description', 'rcv', 'depreciation', 'nrd', 'flag'],
					properties: {
						trade: { type: 'string', enum: [...trades, 'Other'] },
						source_trade: { type: 'string' },
						description: { type: 'string' },
						rcv: { type: 'number' },
						depreciation: { type: 'number' },
						nrd: { type: 'boolean' },
						flag: { type: 'string' },
					},
				},
			},
			general_flags: { type: 'array', items: { type: 'string' } },
		},
	}
}

export async function handleWoTradesFromPdfs(request: Request, env: Env, origin: string): Promise<Response> {
	let body: Body
	try {
		body = (await request.json()) as Body
	} catch {
		return jsonResponse({ error: 'Invalid JSON body' }, origin, 400)
	}
	// Any order — Claude works out which file is the worksheet invoice. Older
	// portal builds send { pdfs: [base64, base64] }.
	const raw: unknown[] = Array.isArray(body.files)
		? body.files
		: Array.isArray(body.pdfs)
			? body.pdfs.map((data) => ({ media_type: 'application/pdf', data }))
			: []
	if (raw.length < 2) {
		return jsonResponse({ error: 'Send both documents: the worksheet invoice and the insurance estimate (PDFs or screenshots).' }, origin, 400)
	}
	if (raw.length > MAX_FILES) {
		return jsonResponse({ error: `Too many files (${raw.length}) — send at most ${MAX_FILES}.` }, origin, 400)
	}
	const files: InFile[] = []
	for (const item of raw) {
		const f = readFile(item)
		if (typeof f === 'string') return jsonResponse({ error: f }, origin, 400)
		files.push(f)
	}
	if (files.reduce((n, f) => n + f.data.length, 0) > MAX_TOTAL_BASE64_CHARS) {
		return jsonResponse({ error: 'The files are too large together (keep them under about 20 MB).' }, origin, 413)
	}
	const trades = Array.isArray(body.trades)
		? body.trades.map((t) => String(t || '').trim()).filter((t) => t && t.length <= 60).slice(0, 80)
		: []
	if (!trades.length) return jsonResponse({ error: 'Missing trade list' }, origin, 400)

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
			model: 'claude-opus-5-5',
			max_tokens: 16000,
			fallbacks: 'default',
			output_config: { effort: 'high', format: { type: 'json_schema', schema: rowsSchema(trades) } },
			system: woTradesSystemPrompt,
			messages: [
				{
					role: 'user',
					content: [
						...files.flatMap((f, i) => [
							{
								type: 'text',
								text: `File ${i + 1} of ${files.length}: ${f.mediaType === 'application/pdf' ? 'PDF' : 'screenshot'}${f.name ? ` "${f.name}"` : ''}`,
							},
							f.mediaType === 'application/pdf'
								? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: f.data } }
								: { type: 'image', source: { type: 'base64', media_type: f.mediaType, data: f.data } },
						]),
						{ type: 'text', text: 'Allowed trades: ' + trades.join(', ') + '\n\nReturn the Other Trades rows for this job.' },
					],
				},
			],
		}),
	})

	if (!anthropicResp.ok) {
		const detail = await anthropicResp.text()
		console.error('wo-trades anthropic error', anthropicResp.status, detail)
		return jsonResponse({ error: `Claude request failed (${anthropicResp.status})`, detail: detail.slice(0, 500) }, origin, 502)
	}

	const data = (await anthropicResp.json()) as {
		stop_reason?: string
		content?: Array<{ type: string; text?: string }>
	}
	if (data.stop_reason === 'refusal') {
		return jsonResponse({ error: 'Claude declined to read these documents.' }, origin, 502)
	}
	if (data.stop_reason === 'max_tokens') {
		return jsonResponse({ error: 'The estimate was too long to finish in one pass.' }, origin, 502)
	}
	const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('')
	try {
		return jsonResponse(JSON.parse(text), origin)
	} catch {
		return jsonResponse({ error: 'Claude returned malformed JSON', raw: text.slice(0, 500) }, origin, 502)
	}
}
