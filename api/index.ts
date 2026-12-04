import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { validateCalculateInput, validateEmail } from './_lib/validate.js'
import { calculate } from './_lib/calculator.js'
import {
  insertSession,
  insertValuation,
  updateValuation,
  updateSession,
  insertFormEvent,
  updateEmailRecord,
  insertBooking,
  getValuationById,
  lookupValuationByEmail,
  logError,
} from './_lib/db.js'
import { sendReport } from './_lib/send-email.js'
import { buildReportEmail } from './_lib/email-template.js'
import { buildFormAttachment } from './_lib/form-attachment.js'
import type {
  CalculateInput,
  SaveSessionRequest,
  SaveStep1Request,
  SaveValuationRequest,
  SendReportRequest,
  SubmitQuizRequest,
  TrackEventRequest,
} from '../shared/types.js'

const app = new Hono().basePath('/api')
const CALENDLY_SIGNATURE_TOLERANCE_SECONDS = 300

function safeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a)
  const bBuf = Buffer.from(b)
  if (aBuf.length !== bBuf.length) return false
  return timingSafeEqual(aBuf, bBuf)
}

function verifyCalendlyWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  nowMs = Date.now(),
): boolean {
  if (!signatureHeader) return false

  // Split on the FIRST '=' only — Calendly currently uses hex digests (no '='
  // in values) but base64 schemes would have padding. Slicing keeps us
  // forward-compatible without silently corrupting the value.
  const fields = signatureHeader
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .reduce<Record<string, string>>((acc, part) => {
      const eq = part.indexOf('=')
      if (eq <= 0) return acc
      const key = part.slice(0, eq).trim()
      const value = part.slice(eq + 1).trim()
      if (!key || !value) return acc
      acc[key] = value
      return acc
    }, {})

  const timestamp = Number(fields.t)
  const signature = fields.v1
  if (!Number.isFinite(timestamp) || !signature) {
    return false
  }

  const nowSec = Math.floor(nowMs / 1000)
  if (Math.abs(nowSec - timestamp) > CALENDLY_SIGNATURE_TOLERANCE_SECONDS) {
    return false
  }

  const signedPayload = `${timestamp}.${rawBody}`
  const expectedSignature = createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex')
  return safeEqual(signature, expectedSignature)
}

app.use(
  '*',
  cors({
    origin: process.env.ALLOWED_ORIGIN ?? 'http://localhost:8888',
    allowMethods: ['POST', 'OPTIONS'],
    allowHeaders: ['Content-Type'],
  }),
)

// ── save-session ────────────────────────────────────────────────────────────
app.post('/save-session', async (c) => {
  try {
    const body = (await c.req.json()) as SaveSessionRequest

    if (!body.session_id) {
      return c.json({ error: 'session_id is required' }, 400)
    }

    await insertSession({
      session_id: body.session_id,
      referrer: body.referrer ?? null,
      utm_source: body.utm_source ?? null,
      utm_medium: body.utm_medium ?? null,
      utm_campaign: body.utm_campaign ?? null,
      user_agent: body.user_agent ?? null,
    })

    return c.json({ ok: true })
  } catch (err) {
    await logError(null, 'save-session', String(err))
    return c.json({ error: 'Internal server error' }, 500)
  }
})

// ── save-step1 ──────────────────────────────────────────────────────────────
app.post('/save-step1', async (c) => {
  try {
    const body = (await c.req.json()) as SaveStep1Request

    if (!body.session_id || !body.business_name || !body.industry) {
      return c.json(
        { error: 'session_id, business_name, and industry are required' },
        400,
      )
    }

    // Defensive upsert: the client calls /save-session on load, but that request
    // is fire-and-forget. If /save-step1 arrives first, this guarantees the FK
    // on valuations.session_id still has a parent row.
    await insertSession({ session_id: body.session_id })

    const { valuation_id } = await insertValuation({
      session_id: body.session_id,
      business_name: body.business_name,
      industry: body.industry,
      city: body.city ?? null,
      state: body.state ?? null,
      years_in_business: body.years_in_business,
      employees: body.employees ?? null,
    })

    await updateSession(body.session_id, { furthest_step: 'financials' })

    return c.json({ valuation_id })
  } catch (err) {
    await logError(null, 'save-step1', String(err))
    return c.json({ error: 'Internal server error' }, 500)
  }
})

// ── calculate ───────────────────────────────────────────────────────────────
app.post('/calculate', async (c) => {
  try {
    const body = (await c.req.json()) as CalculateInput

    const validation = validateCalculateInput(body)
    if (!validation.valid) {
      return c.json({ error: validation.error }, 400)
    }

    const result = calculate(body)
    return c.json(result)
  } catch (err) {
    await logError(null, 'calculate', String(err))
    return c.json({ error: 'Internal server error' }, 500)
  }
})

// ── save-valuation ──────────────────────────────────────────────────────────
// Accepts only the raw inputs (sliders + financials) and re-runs the calculator
// server-side. Persists every derived field so the email and analytics queries
// can read from a single source of truth.
app.post('/save-valuation', async (c) => {
  try {
    const body = (await c.req.json()) as SaveValuationRequest

    if (!body.session_id || !body.valuation_id) {
      return c.json(
        { error: 'session_id and valuation_id are required' },
        400,
      )
    }

    const calcInput: CalculateInput = {
      industry: body.industry,
      years_in_business: body.years_in_business,
      revenue: body.revenue,
      ebitda: body.ebitda,
      earnings: body.earnings,
      interest_expense: body.interest_expense,
      taxes_paid: body.taxes_paid,
      depreciation_amort: body.depreciation_amort,
      input_mode: body.input_mode,
      owner_salary: body.owner_salary,
      market_salary: body.market_salary,
      addbacks: body.addbacks,
      sliders: body.sliders,
    }

    const validation = validateCalculateInput(calcInput)
    if (!validation.valid) {
      return c.json({ error: validation.error }, 400)
    }

    const result = calculate(calcInput)

    const { rowCount } = await updateValuation(body.valuation_id, {
      input_mode: body.input_mode,
      revenue: body.revenue,
      ebitda: body.ebitda,
      earnings: body.earnings ?? null,
      interest_expense: body.interest_expense ?? null,
      taxes_paid: body.taxes_paid ?? null,
      depreciation_amort: body.depreciation_amort ?? null,
      owner_salary: body.owner_salary,
      market_salary: body.market_salary,
      addbacks: body.addbacks,
      adj_ebitda: result.adj_ebitda,
      base_multiple: result.base_multiple,
      estimated_multiple: result.estimated_multiple,
      years_bonus: result.years_bonus,
      revenue_scale_bonus: result.revenue_scale_bonus,
      valuation_low: result.valuation_low,
      valuation_base: result.valuation_base,
      valuation_high: result.valuation_high,
      value_score: result.value_score,
      score_band: result.score_band,
      trajectory_uplift_amount: result.trajectory.uplift_amount,
      trajectory_new_valuation_low: result.trajectory.new_valuation_low,
      trajectory_new_valuation_base: result.trajectory.new_valuation_base,
      trajectory_new_valuation_high: result.trajectory.new_valuation_high,
      trajectory_top_factors: result.trajectory.top_factors,
      good_factors: result.good_factors,
      bad_factors: result.bad_factors,
      vip_recommendations: result.vip_recommendations,
      sliders: body.sliders,
      calculated_at: new Date().toISOString(),
    })

    if (rowCount === 0) {
      return c.json({ error: 'valuation not found — call /save-step1 first' }, 404)
    }

    await updateSession(body.session_id, { furthest_step: 'results' })

    return c.json({ valuation_id: body.valuation_id })
  } catch (err) {
    await logError(null, 'save-valuation', String(err))
    return c.json({ error: 'Internal server error' }, 500)
  }
})

// ── submit-quiz ─────────────────────────────────────────────────────────────
app.post('/submit-quiz', async (c) => {
  try {
    const body = (await c.req.json()) as SubmitQuizRequest

    if (!body.session_id || !body.valuation_id || !body.lead_email) {
      return c.json(
        { error: 'session_id, valuation_id, and lead_email are required' },
        400,
      )
    }

    const emailCheck = validateEmail(body.lead_email)
    if (!emailCheck.valid) {
      return c.json({ error: emailCheck.error }, 400)
    }

    await updateValuation(body.valuation_id, {
      lead_email: emailCheck.trimmed,
      quiz_timeline: body.quiz_timeline,
      quiz_advisory_source: body.quiz_advisory_source,
    })

    await updateSession(body.session_id, {
      furthest_step: 'quiz',
      completed: true,
    })

    return c.json({ ok: true })
  } catch (err) {
    await logError(null, 'submit-quiz', String(err))
    return c.json({ error: 'Internal server error' }, 500)
  }
})

// ── send-report ────────────────────────────────────────────────────────────
// Builds the email entirely from the persisted valuation row. The client only
// supplies identifiers + recipient — every dollar amount and bullet is derived
// from the saved calculator result, so the email cannot be tampered with by a
// malicious client and stays consistent with what's queryable for analytics.
app.post('/send-report', async (c) => {
  try {
    const body = (await c.req.json()) as SendReportRequest

    if (!body.session_id || !body.valuation_id || !body.recipient_email) {
      return c.json(
        { error: 'session_id, valuation_id, and recipient_email are required' },
        400,
      )
    }

    const emailCheck = validateEmail(body.recipient_email)
    if (!emailCheck.valid) {
      return c.json({ error: emailCheck.error }, 400)
    }

    const v = await getValuationById(body.valuation_id)
    if (!v) {
      return c.json({ error: 'valuation not found' }, 404)
    }

    // Every field below must be populated before we can build the email.
    // We refuse to render with placeholders so the recipient never sees
    // "Your Business" or a zeroed-out valuation slipping through silently.
    // After the null check we widen to the non-null shape so the rest of the
    // handler doesn't need bangs that could rot if the check is moved.
    const required = {
      businessName: v.businessName,
      industry: v.industry,
      valuationLow: v.valuationLow,
      valuationBase: v.valuationBase,
      valuationHigh: v.valuationHigh,
      valueScore: v.valueScore,
      scoreBand: v.scoreBand,
      adjEbitda: v.adjEbitda,
      estimatedMultiple: v.estimatedMultiple,
      goodFactors: v.goodFactors,
      badFactors: v.badFactors,
      vipRecommendations: v.vipRecommendations,
      trajectoryTopFactors: v.trajectoryTopFactors,
      trajectoryUpliftAmount: v.trajectoryUpliftAmount,
      trajectoryNewValuationBase: v.trajectoryNewValuationBase,
    }
    const missing = Object.entries(required).filter(([, val]) => val == null).map(([k]) => k)
    if (missing.length > 0) {
      // Client-induced 422 — the valuation row exists but never had
      // /save-valuation called against it (e.g. pre-migration row, or quiz
      // abandoned). Not a system error, so don't pollute function_errors.
      console.warn(`[send-report] valuation ${body.valuation_id} incomplete; missing: ${missing.join(', ')}`)
      return c.json({ error: `valuation is incomplete; missing: ${missing.join(', ')}` }, 422)
    }

    const r = required as { [K in keyof typeof required]: NonNullable<(typeof required)[K]> }
    const topFactors = r.trajectoryTopFactors as Array<{ name: string; delta: number }>

    const html = buildReportEmail({
      business_name: r.businessName,
      industry: r.industry,
      valuation_low: Number(r.valuationLow),
      valuation_base: Number(r.valuationBase),
      valuation_high: Number(r.valuationHigh),
      value_score: r.valueScore,
      score_band: r.scoreBand,
      adj_ebitda: Number(r.adjEbitda),
      estimated_multiple: Number(r.estimatedMultiple),
      good_factors: r.goodFactors as Array<{ name: string; description: string }>,
      bad_factors: r.badFactors as Array<{ name: string; description: string }>,
      trajectory_top_factors: topFactors,
      trajectory_uplift: topFactors.length > 0
        ? {
            uplift_amount: Number(r.trajectoryUpliftAmount),
            new_valuation_base: Number(r.trajectoryNewValuationBase),
          }
        : undefined,
      vip_recommendations: r.vipRecommendations as Array<{ title: string; body: string }>,
    })

    const attachment = await buildFormAttachment(v)

    await sendReport({
      session_id: body.session_id,
      valuation_id: body.valuation_id,
      recipient_email: emailCheck.trimmed,
      business_name: r.businessName,
      html,
      attachments: [attachment],
    })

    await updateValuation(body.valuation_id, {
      report_sent_at: new Date().toISOString(),
    })

    return c.json({ ok: true })
  } catch (err) {
    await logError(null, 'send-report', String(err))
    return c.json({ error: 'Failed to send report' }, 500)
  }
})

// ── track-event ─────────────────────────────────────────────────────────────
app.post('/track-event', async (c) => {
  try {
    const body = (await c.req.json()) as TrackEventRequest

    if (!body.session_id || !body.event_type || !body.step) {
      return c.json(
        { error: 'session_id, event_type, and step are required' },
        400,
      )
    }

    await insertFormEvent({
      session_id: body.session_id,
      event_type: body.event_type,
      step: body.step,
      to_step: body.to_step ?? null,
      field_name: body.field_name ?? null,
      current_value: body.current_value ?? null,
      step_duration_ms: body.step_duration_ms ?? null,
      metadata: body.metadata ?? null,
    })

    await updateSession(body.session_id, { last_seen_at: new Date().toISOString() })

    return c.body(null, 204)
  } catch (err) {
    await logError(null, 'track-event', String(err))
    // Fire-and-forget: still return 204
    return c.body(null, 204)
  }
})

// ── resend-webhook ──────────────────────────────────────────────────────────
app.post('/resend-webhook', async (c) => {
  try {
    const rawBody = await c.req.text()

    // Verify webhook signature
    const webhookSecret = process.env.RESEND_WEBHOOK_SECRET
    if (!webhookSecret) {
      await logError(null, 'resend-webhook', 'RESEND_WEBHOOK_SECRET is not configured')
      return c.json({ error: 'Webhook secret is not configured' }, 500)
    }

    const { Resend } = await import('resend')
    const resend = new Resend(process.env.RESEND_API_KEY)
    try {
      resend.webhooks.verify({
        payload: rawBody,
        headers: {
          id: c.req.header('svix-id') ?? '',
          timestamp: c.req.header('svix-timestamp') ?? '',
          signature: c.req.header('svix-signature') ?? '',
        },
        webhookSecret,
      })
    } catch {
      return c.json({ error: 'Invalid webhook signature' }, 401)
    }

    const body = JSON.parse(rawBody) as {
      type: string
      data: { email_id: string }
    }

    const resend_id = body.data?.email_id
    if (!resend_id) {
      console.warn('[resend-webhook] Missing email_id in payload', { type: body.type, data: body.data })
      return c.json({ error: 'Missing email_id in payload' }, 400)
    }

    console.log(`[resend-webhook] event=${body.type} email_id=${resend_id}`)

    const now = new Date().toISOString()

    switch (body.type) {
      case 'email.delivered':
        await updateEmailRecord(resend_id, { delivered_at: now })
        break
      case 'email.opened':
        await updateEmailRecord(resend_id, { opened_at: now })
        break
      case 'email.bounced':
        await updateEmailRecord(resend_id, { bounced_at: now })
        break
      default:
        console.log(`[resend-webhook] unhandled event type: ${body.type}`)
    }

    return c.json({ ok: true })
  } catch (err) {
    await logError(null, 'resend-webhook', String(err))
    return c.json({ error: 'Internal server error' }, 500)
  }
})

// ── calendly-webhook ────────────────────────────────────────────────────────
app.post('/calendly-webhook', async (c) => {
  try {
    const webhookSecret = process.env.CALENDLY_WEBHOOK_SECRET
    if (!webhookSecret) {
      // Temporary graceful mode: if Calendly signing isn't configured yet,
      // acknowledge the webhook without persisting so user-facing flow is unaffected.
      return c.json({ ok: true, skipped: 'missing_webhook_secret' })
    }

    const rawBody = await c.req.text()
    const signatureHeader = c.req.header('calendly-webhook-signature') ?? undefined
    const isValid = verifyCalendlyWebhookSignature(rawBody, signatureHeader, webhookSecret)
    if (!isValid) {
      return c.json({ error: 'Invalid webhook signature' }, 401)
    }

    const body = JSON.parse(rawBody) as {
      event: string
      payload: {
        email: string
        name?: string
        event_type: { uuid: string }
        scheduled_event: {
          start_time: string
          end_time: string
        }
      }
    }

    if (body.event !== 'invitee.created') {
      return c.json({ ok: true })
    }

    const { email, name } = body.payload
    const calendly_event_id = body.payload.event_type.uuid

    const valuation = await lookupValuationByEmail(email)

    await insertBooking({
      session_id: valuation?.session_id ?? null,
      valuation_id: valuation?.valuation_id ?? null,
      lead_email: email,
      invitee_name: name ?? null,
      scheduled_start_at: body.payload.scheduled_event.start_time,
      scheduled_end_at: body.payload.scheduled_event.end_time,
      calendly_event_id,
    })

    return c.json({ ok: true })
  } catch (err) {
    await logError(null, 'calendly-webhook', String(err))
    return c.json({ error: 'Internal server error' }, 500)
  }
})

// Vercel Node.js adapter — converts IncomingMessage to Web Request
// so Hono can handle it. Vercel pre-reads the body into req.body/rawBody,
// so we must reconstruct it rather than streaming from the consumed socket.
export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const proto = req.headers['x-forwarded-proto'] || 'https'
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost'
  const url = `${proto}://${host}${req.url}`

  const headers = new Headers()
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const key = req.rawHeaders[i]
    const value = req.rawHeaders[i + 1]
    if (key !== undefined && value !== undefined) {
      headers.append(key, value)
    }
  }

  let body: RequestInit['body'] = null
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // Vercel helpers put pre-read body on req; fall back to collecting chunks
    const raw = (req as any).rawBody ?? (req as any).body
    if (raw instanceof Buffer) {
      body = raw
    } else if (typeof raw === 'string') {
      body = raw
    } else if (raw && typeof raw === 'object') {
      body = JSON.stringify(raw)
    } else {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      body = Buffer.concat(chunks)
    }
  }

  const request = new Request(url, { method: req.method, headers, body })
  const response = await app.fetch(request)

  res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
  if (response.body) {
    const reader = response.body.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      res.write(value)
    }
  }
  res.end()
}

// Also export the app for local Bun dev server
export { app }
