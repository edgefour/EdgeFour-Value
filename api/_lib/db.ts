/**
 * Database client using Drizzle ORM connected to Supabase/PostgreSQL.
 */

import { db } from '../../src/db/index.js'
import {
  sessions,
  valuations,
  formEvents,
  emailsSent,
  bookings,
  functionErrors,
} from '../../src/db/schema/index.js'
import { eventTypeEnum } from '../../src/db/schema/form-events.js'
import { desc, eq } from 'drizzle-orm'

export async function insertSession(data: Record<string, unknown>) {
  await db.insert(sessions).values({
    sessionId: data.session_id as string,
    referrer: (data.referrer as string) ?? null,
    utmSource: (data.utm_source as string) ?? null,
    utmMedium: (data.utm_medium as string) ?? null,
    utmCampaign: (data.utm_campaign as string) ?? null,
    // user_agent is sent by the API but the schema has deviceType/browser —
    // leave null for now; UA parsing can be added later
  }).onConflictDoNothing()
  return { ok: true }
}

export async function insertValuation(data: Record<string, unknown>) {
  const result = await db.insert(valuations).values({
    sessionId: data.session_id as string,
    recalculationNumber: 1,
    businessName: (data.business_name as string) ?? null,
    industry: (data.industry as string) ?? null,
    city: (data.city as string) ?? null,
    state: (data.state as string) ?? null,
    yearsInBusiness: data.years_in_business != null ? Number(data.years_in_business) : null,
    employees: data.employees != null ? Number(data.employees) : null,
  }).returning({ id: valuations.id })

  const row = result[0]
  if (!row) throw new Error('Failed to insert valuation')
  return { valuation_id: row.id }
}

export async function updateValuation(
  valuation_id: string,
  data: Record<string, unknown>,
) {
  const setValues: Record<string, unknown> = {
    updatedAt: new Date(),
  }

  // Map snake_case API fields to camelCase schema columns
  const fieldMap: Record<string, string> = {
    input_mode: 'inputMode',
    revenue: 'revenue',
    ebitda: 'ebitda',
    earnings: 'earnings',
    interest_expense: 'interestExpense',
    taxes_paid: 'taxesPaid',
    depreciation_amort: 'depreciationAmort',
    owner_salary: 'ownerSalary',
    market_salary: 'marketSalary',
    addbacks: 'addbacks',
    adj_ebitda: 'adjEbitda',
    base_multiple: 'baseMultiple',
    estimated_multiple: 'estimatedMultiple',
    years_bonus: 'yearsBonus',
    revenue_scale_bonus: 'revenueScaleBonus',
    valuation_low: 'valuationLow',
    valuation_base: 'valuationBase',
    valuation_high: 'valuationHigh',
    value_score: 'valueScore',
    score_band: 'scoreBand',
    trajectory_uplift_amount: 'trajectoryUpliftAmount',
    trajectory_new_valuation_low: 'trajectoryNewValuationLow',
    trajectory_new_valuation_base: 'trajectoryNewValuationBase',
    trajectory_new_valuation_high: 'trajectoryNewValuationHigh',
    trajectory_top_factors: 'trajectoryTopFactors',
    good_factors: 'goodFactors',
    bad_factors: 'badFactors',
    vip_recommendations: 'vipRecommendations',
    lead_email: 'leadEmail',
    quiz_timeline: 'quizTimeline',
    quiz_advisory_source: 'quizAdvisorySource',
    business_name: 'businessName',
    industry: 'industry',
  }

  // Numeric columns that use the `numeric` type (stored as strings in Drizzle)
  const numericColumns = new Set([
    'revenue', 'ebitda', 'earnings', 'interestExpense', 'taxesPaid',
    'depreciationAmort', 'ownerSalary', 'marketSalary', 'addbacks',
    'adjEbitda', 'baseMultiple', 'estimatedMultiple', 'yearsBonus',
    'revenueScaleBonus', 'valuationLow', 'valuationBase', 'valuationHigh',
    'trajectoryUpliftAmount', 'trajectoryNewValuationLow',
    'trajectoryNewValuationBase', 'trajectoryNewValuationHigh',
  ])

  for (const [apiKey, schemaKey] of Object.entries(fieldMap)) {
    if (apiKey in data) {
      const val = data[apiKey]
      if (val != null && numericColumns.has(schemaKey)) {
        setValues[schemaKey] = String(val)
      } else {
        setValues[schemaKey] = val
      }
    }
  }

  // Handle integer columns
  if ('value_score' in data) {
    setValues.valueScore = data.value_score != null ? Number(data.value_score) : null
  }

  // Handle timestamp columns
  if ('calculated_at' in data) {
    setValues.calculatedAt = data.calculated_at ? new Date(data.calculated_at as string) : null
  }
  if ('report_sent_at' in data) {
    setValues.reportSentAt = data.report_sent_at ? new Date(data.report_sent_at as string) : null
  }

  // Handle sliders — destructure into individual columns
  if (data.sliders && typeof data.sliders === 'object') {
    const s = data.sliders as Record<string, number>
    if (s.growth != null) setValues.growthSlider = s.growth
    if (s.owner_dep != null) setValues.ownerDepSlider = s.owner_dep
    if (s.recurring != null) setValues.recurringSlider = s.recurring
    if (s.cust_conc != null) setValues.custConcSlider = s.cust_conc
    if (s.systems != null) setValues.systemsSlider = s.systems
    if (s.fin_records != null) setValues.finRecordsSlider = s.fin_records
  }

  // .returning() lets us detect a no-op update (caller passed a stale or
  // unknown valuation_id). Without this we'd silently return 200 OK and the
  // user's frontend would think the save succeeded.
  const updated = await db.update(valuations)
    .set(setValues)
    .where(eq(valuations.id, valuation_id))
    .returning({ id: valuations.id })
  return { ok: updated.length > 0, rowCount: updated.length }
}

export async function updateSession(
  session_id: string,
  data: Record<string, unknown>,
) {
  const setValues: Record<string, unknown> = {
    updatedAt: new Date(),
  }

  if ('furthest_step' in data) setValues.furthestStep = data.furthest_step
  if ('completed' in data) setValues.completed = data.completed
  if ('last_seen_at' in data) setValues.lastSeenAt = new Date(data.last_seen_at as string)

  await db.update(sessions).set(setValues).where(eq(sessions.sessionId, session_id))
  return { ok: true }
}

export async function insertFormEvent(data: Record<string, unknown>) {
  await db.insert(formEvents).values({
    sessionId: data.session_id as string,
    eventType: data.event_type as typeof eventTypeEnum[number],
    step: data.step as string,
    toStep: (data.to_step as string) ?? null,
    fieldName: (data.field_name as string) ?? null,
    currentValue: (data.current_value as string) ?? null,
    stepDurationMs: data.step_duration_ms != null ? Number(data.step_duration_ms) : null,
    metadata: (data.metadata as Record<string, unknown>) ?? null,
  })
}

export async function insertEmailRecord(data: Record<string, unknown>) {
  await db.insert(emailsSent).values({
    sessionId: data.session_id as string,
    valuationId: data.valuation_id as string,
    recipientEmail: data.recipient_email as string,
    subject: data.subject as string,
    resendId: (data.resend_id as string) ?? null,
    status: data.status as string,
    errorMessage: (data.error_message as string) ?? null,
  })
}

export async function updateEmailRecord(
  resend_id: string,
  data: Record<string, unknown>,
) {
  const setValues: Record<string, unknown> = {}
  if ('delivered_at' in data) setValues.deliveredAt = new Date(data.delivered_at as string)
  if ('opened_at' in data) setValues.openedAt = new Date(data.opened_at as string)
  if ('bounced_at' in data) setValues.bouncedAt = new Date(data.bounced_at as string)
  if ('status' in data) setValues.status = data.status

  const result = await db.update(emailsSent).set(setValues).where(eq(emailsSent.resendId, resend_id))
  console.log(`[updateEmailRecord] resend_id=${resend_id} fields=${Object.keys(setValues).join(',')} rowCount=${result.count}`)
}

export async function insertBooking(data: Record<string, unknown>) {
  await db.insert(bookings).values({
    sessionId: (data.session_id as string) ?? null,
    valuationId: (data.valuation_id as string) ?? null,
    leadEmail: data.lead_email as string,
    inviteeName: (data.invitee_name as string) ?? null,
    scheduledStartAt: new Date(data.scheduled_start_at as string),
    scheduledEndAt: new Date(data.scheduled_end_at as string),
    calendlyEventId: data.calendly_event_id as string,
  })
}

export async function getValuationById(valuation_id: string) {
  const result = await db
    .select()
    .from(valuations)
    .where(eq(valuations.id, valuation_id))
    .limit(1)

  return result[0] ?? null
}

export async function lookupValuationByEmail(
  email: string,
): Promise<{ session_id: string; valuation_id: string } | null> {
  const result = await db
    .select({ sessionId: valuations.sessionId, id: valuations.id })
    .from(valuations)
    .where(eq(valuations.leadEmail, email))
    .orderBy(desc(valuations.createdAt))
    .limit(1)

  const row = result[0]
  if (!row) return null
  return { session_id: row.sessionId, valuation_id: row.id }
}

export async function logError(
  session_id: string | null,
  function_name: string,
  error_message: string,
  payload?: unknown,
) {
  try {
    await db.insert(functionErrors).values({
      sessionId: session_id,
      functionName: function_name,
      errorMessage: error_message,
      payload: payload ?? null,
    })
  } catch (err) {
    // Fallback to console if DB itself is down
    console.error(`[error:${function_name}]`, {
      session_id,
      error_message,
      payload,
      db_error: String(err),
    })
  }
}
