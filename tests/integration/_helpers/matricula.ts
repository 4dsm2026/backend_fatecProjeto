import type {
  CreateEnrollmentRequestInput,
  CreatedHttpResource,
  EnrollmentEligibilityResource,
  EnrollmentRequestResource,
  EnrollmentRequestStatus,
  EnrollmentSummaryResource,
  TestContext,
  TestSession,
} from '../_setup/contracts'

export type { EnrollmentEligibilityResource, EnrollmentRequestResource, EnrollmentSummaryResource }

async function postJson<T>(
  ctx: TestContext,
  session: TestSession,
  path: string,
  body: object,
): Promise<{ status: number; response: Response; body: T }> {
  const response = await fetch(new URL(path, ctx.baseUrl), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  const data = (await response.clone().json()) as T
  return { status: response.status, response, body: data }
}

export async function createEnrollmentRequest(
  ctx: TestContext,
  session: TestSession,
  input: CreateEnrollmentRequestInput,
): Promise<CreatedHttpResource<EnrollmentRequestResource>> {
  const { status, response, body } = await postJson<EnrollmentRequestResource>(
    ctx,
    session,
    '/enrollment-requests',
    input,
  )
  if (status !== 201) {
    throw new Error(`POST /enrollment-requests: esperado 201, recebido ${status}. ${JSON.stringify(body)}`)
  }
  return { resource: body, response }
}

export function postEnrollmentRequestRaw(
  ctx: TestContext,
  session: TestSession,
  input: Record<string, unknown>,
): Promise<{ status: number; response: Response; body: unknown }> {
  return postJson(ctx, session, '/enrollment-requests', input)
}

export function transitionEnrollmentRequest(
  ctx: TestContext,
  session: TestSession,
  id: string,
  status: EnrollmentRequestStatus,
  comentario?: string,
): Promise<{ status: number; response: Response; body: EnrollmentRequestResource }> {
  return postJson<EnrollmentRequestResource>(
    ctx,
    session,
    `/enrollment-requests/${encodeURIComponent(id)}/status`,
    comentario !== undefined ? { status, comentario } : { status },
  )
}

export function replyEnrollmentRequest(
  ctx: TestContext,
  session: TestSession,
  id: string,
  justificativa: string,
): Promise<{ status: number; response: Response; body: EnrollmentRequestResource }> {
  return postJson<EnrollmentRequestResource>(
    ctx,
    session,
    `/enrollment-requests/${encodeURIComponent(id)}/replies`,
    { justificativa },
  )
}

export async function getEligibility(
  ctx: TestContext,
  session: TestSession,
): Promise<{ status: number; response: Response; body: EnrollmentEligibilityResource }> {
  const response = await fetch(new URL('/enrollment-requests/eligibility', ctx.baseUrl), {
    headers: { authorization: `Bearer ${session.accessToken}` },
  })
  const body = (await response.clone().json()) as EnrollmentEligibilityResource
  return { status: response.status, response, body }
}

export async function getEnrollmentSummary(
  ctx: TestContext,
  session: TestSession,
  semestre?: string,
): Promise<{ status: number; response: Response; body: EnrollmentSummaryResource }> {
  const url = new URL('/enrollment-requests/summary', ctx.baseUrl)
  if (semestre) url.searchParams.set('semestre', semestre)
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${session.accessToken}` },
  })
  const body = (await response.clone().json()) as EnrollmentSummaryResource
  return { status: response.status, response, body }
}
