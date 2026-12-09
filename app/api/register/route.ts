import { NextResponse } from "next/server"
import { submitToAirtable } from "../../../lib/airtable"
import {
  type CleanValues,
  type RegistrationType,
  CONSENT_KEY,
  buildSummaryText,
  getAllFields,
  isRegistrationType,
  validateRegistration,
} from "../../../lib/registration-fields"

const WEBHOOK_TIMEOUT_MS = 10_000
const DELIVERY_ERROR = "We couldn't submit your registration. Please try again or contact us directly."

interface Submission {
  source: "Website form"
  message_id: string
  form_type: RegistrationType
  email: string
  phone: string
  fields: CleanValues
  text: string
}

const str = (value: CleanValues[string] | undefined): string => (typeof value === "string" ? value : "")

function buildSubmission(type: RegistrationType, fields: CleanValues): Submission {
  return {
    source: "Website form",
    message_id: `web-${type}-${crypto.randomUUID()}`,
    form_type: type,
    email: str(fields.email),
    phone: str(fields.phone),
    fields,
    text: buildSummaryText(type, fields),
  }
}

async function sendToWebhook(url: string, submission: Submission) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(submission),
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new Error(`Intake webhook responded with ${response.status}`)
  }
}

type Delivery = "Sent to bot" | "Bot failed - add by hand" | "Bot not connected"

/**
 * Keeps a raw copy of every registration in Airtable so nothing is lost if the bot webhook is down.
 * The bot (Make.com) creates the real Candidate / Family / Allied Health record.
 */
async function saveBackup(submission: Submission, delivery: Delivery) {
  const { form_type: type, fields } = submission
  const name = (
    type === "family" ? [str(fields.contactFirstName), str(fields.familyName)] : [str(fields.firstName), str(fields.lastName)]
  )
    .filter(Boolean)
    .join(" ")

  await submitToAirtable("AIRTABLE_REGISTER_TABLE", "Website form submissions", {
    "Submission ID": submission.message_id,
    "Form type": type,
    Name: name,
    Email: submission.email,
    Phone: submission.phone,
    Summary: submission.text,
    "Raw data": JSON.stringify(submission.fields),
    Delivery: delivery,
    "Submitted At": new Date().toISOString(),
  })
}

export async function POST(request: Request) {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 })
  }

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 })
  }
  const input = body as Record<string, unknown>

  if (!isRegistrationType(input.type)) {
    return NextResponse.json({ error: "Please choose a registration type." }, { status: 400 })
  }
  const type = input.type

  // Validates required fields, email, phone, consent and exact option values;
  // drops unknown keys; trims and caps strings.
  const { values, errors } = validateRegistration(type, input)
  const errorKeys = Object.keys(errors)
  if (errorKeys.length > 0) {
    const labels = getAllFields(type)
      .filter((f) => errorKeys.indexOf(f.key) !== -1)
      .map((f) => (f.key === CONSENT_KEY ? "Consent" : f.label))
    return NextResponse.json(
      {
        error: `Please check these fields: ${labels.join("; ")}.`,
        fieldErrors: errors,
      },
      { status: 400 },
    )
  }

  const submission = buildSubmission(type, values)

  let delivery: Delivery = "Bot not connected"
  const webhookUrl = process.env.MAKE_INTAKE_WEBHOOK_URL
  if (webhookUrl) {
    try {
      await sendToWebhook(webhookUrl, submission)
      delivery = "Sent to bot"
    } catch (error) {
      delivery = "Bot failed - add by hand"
      console.error("Register webhook failed:", error instanceof Error ? error.message : error)
    }
  }

  let backupSaved = false
  try {
    await saveBackup(submission, delivery)
    backupSaved = true
  } catch (error) {
    console.error("Register Airtable backup failed:", error instanceof Error ? error.message : error)
  }

  if (delivery === "Sent to bot" || backupSaved) {
    return NextResponse.json({ success: true })
  }
  return NextResponse.json({ error: DELIVERY_ERROR }, { status: 502 })
}
