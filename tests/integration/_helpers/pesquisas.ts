import type {
  CreateSurveyInput,
  CreatedHttpResource,
  SurveyResource,
  SurveyResultsResource,
  SurveyStatus,
  TestContext,
  TestSession,
  UpdateSurveyInput,
} from '../_setup/contracts'

export type { SurveyResource, SurveyResultsResource }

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

export async function createSurvey(
  ctx: TestContext,
  session: TestSession,
  input: CreateSurveyInput,
): Promise<CreatedHttpResource<SurveyResource>> {
  const { status, response, body } = await postJson<SurveyResource>(ctx, session, '/surveys', input)
  if (status !== 201) {
    throw new Error(`POST /surveys: esperado 201, recebido ${status}. ${JSON.stringify(body)}`)
  }
  return { resource: body, response }
}

export async function updateSurvey(
  ctx: TestContext,
  session: TestSession,
  surveyId: string,
  input: UpdateSurveyInput,
): Promise<{ status: number; response: Response; body: SurveyResource }> {
  const response = await fetch(new URL(`/surveys/${encodeURIComponent(surveyId)}`, ctx.baseUrl), {
    method: 'PATCH',
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(input),
  })
  const body = (await response.clone().json()) as SurveyResource
  return { status: response.status, response, body }
}

export function transitionSurvey(
  ctx: TestContext,
  session: TestSession,
  surveyId: string,
  status: SurveyStatus,
): Promise<{ status: number; response: Response; body: SurveyResource }> {
  return postJson<SurveyResource>(ctx, session, `/surveys/${encodeURIComponent(surveyId)}/status`, { status })
}

export function copySurvey(
  ctx: TestContext,
  session: TestSession,
  surveyId: string,
  input: { semestre: string; titulo?: string },
): Promise<{ status: number; response: Response; body: SurveyResource }> {
  return postJson<SurveyResource>(ctx, session, `/surveys/${encodeURIComponent(surveyId)}/copies`, input)
}

export function submitSurveyResponse(
  ctx: TestContext,
  session: TestSession,
  surveyId: string,
  respostas: Record<string, number | string | null>,
): Promise<{ status: number; response: Response; body: { pesquisaId: string; respondida: boolean } }> {
  return postJson(ctx, session, `/surveys/${encodeURIComponent(surveyId)}/responses`, { respostas })
}

export async function getSurveyResults(
  ctx: TestContext,
  session: TestSession,
  surveyId: string,
  curso?: string,
): Promise<{ status: number; response: Response; body: SurveyResultsResource }> {
  const url = new URL(`/surveys/${encodeURIComponent(surveyId)}/results`, ctx.baseUrl)
  if (curso) url.searchParams.set('curso', curso)
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${session.accessToken}` },
  })
  const body = (await response.clone().json()) as SurveyResultsResource
  return { status: response.status, response, body }
}
