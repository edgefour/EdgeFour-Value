import { describe, expect, test, vi } from 'vitest'
import { sendReport } from '../api/_lib/send-email.js'
import { createTestValuation } from './helpers.js'

// Mock the Resend wrapper — this test covers the sendReport contract, not the
// Resend SDK. Without it the real send path runs and would email for real.
vi.mock('../api/_lib/resend.js', () => ({
  sendEmail: vi.fn(async () => ({ resend_id: `resend_mock_${crypto.randomUUID()}` })),
}))

describe('sendReport', () => {
  test('returns a resend_id on success', async () => {
    const { session_id, valuation_id } = await createTestValuation()
    const result = await sendReport({
      session_id,
      valuation_id,
      recipient_email: 'test@example.com',
      business_name: 'Acme Corp',
      html: '<p>Test email</p>',
    })
    expect(result.resend_id).toBeDefined()
    expect(result.resend_id).toMatch(/^resend_mock_/)
  })
})
