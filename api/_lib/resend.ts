import { Resend } from 'resend'

export type SendEmailParams = {
  to: string
  subject: string
  html: string
  reply_to?: string
  attachments?: Array<{ filename: string; content: Buffer }>
}

// Constructed on first send, not at import — the SDK throws when the key is
// missing, which would otherwise take down every route, not just email ones.
let _resend: Resend | null = null

function getResend(): Resend {
  if (!_resend) {
    _resend = new Resend(process.env.RESEND_API_KEY)
  }
  return _resend
}

export async function sendEmail(params: SendEmailParams) {
  const { data, error } = await getResend().emails.send({
    from: 'Edge Four <reports@edgefourllc.com>',
    to: params.to,
    subject: params.subject,
    html: params.html,
    replyTo: params.reply_to,
    attachments: params.attachments,
  })

  if (error) {
    throw new Error(`Resend error: ${error.message}`)
  }

  return { resend_id: data!.id }
}
