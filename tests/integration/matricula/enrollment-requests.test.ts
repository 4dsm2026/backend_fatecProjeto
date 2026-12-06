import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import type { Papel, PrismaClient } from '@prisma/client'
import { describe, expect, inject, it } from 'vitest'
import {
  createEnrollmentRequest,
  getEligibility,
  getEnrollmentSummary,
  postEnrollmentRequestRaw,
  replyEnrollmentRequest,
  transitionEnrollmentRequest,
} from '../_helpers/matricula'
import type { HalCollection } from '../_setup/contracts'
import { createTestApp } from '../_setup/createTestApp'

// Senha gerada a cada execução: só existe no banco descartável do Testcontainers.
const PASSWORD = `Matricula-${randomUUID()}-A1!`

async function withDatabase(run: (prisma: PrismaClient, baseUrl: string) => Promise<void>) {
  const { PrismaClient } = await import('@prisma/client')
  const prisma = new PrismaClient({ datasources: { db: { url: inject('integrationDatabaseUrl') } } })
  try {
    await run(prisma, (await createTestApp()).baseUrl)
  } finally {
    await prisma.$disconnect()
  }
}

async function createActor(
  prisma: PrismaClient,
  baseUrl: string,
  role: Papel,
  label: string,
  extra?: { cursoNome?: string; semestreAtual?: string; situacaoAcademica?: string | null },
) {
  const { hash } = await import('argon2')
  const email = `${label}-${randomBytes(4).toString('hex')}@example.test`
  const user = await prisma.usuario.create({
    data: {
      nome: label,
      emailPessoal: email,
      ra: role === 'USUARIO' ? String(randomInt(100000000, 1000000000)) : null,
      senhaHash: await hash(PASSWORD),
      papel: role,
      precisaTrocarSenha: false,
      cursoNome: extra?.cursoNome ?? 'Análise e Desenvolvimento de Sistemas',
      semestreAtual: extra?.semestreAtual ?? '3º semestre',
      situacaoAcademica: extra?.situacaoAcademica ?? null,
    },
  })
  const res = await fetch(new URL('/sessions', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  })
  expect(res.status).toBe(201)
  return { user, session: (await res.json()) as { accessToken: string } }
}

describe('Integração HTTP + MySQL: Trancamento, Destrancamento e Cancelamento (/enrollment-requests)', () => {
  it('regras FATEC: alerta de 1º semestre só para Secretaria, limite de 2 trancamentos e cancelamento definitivo', async () =>
    withDatabase(async (db, baseUrl) => {
      const ctx = { baseUrl }
      const secretaria = await createActor(db, baseUrl, 'BACKOFFICE', 'mat-secretaria')
      const aluno = await createActor(db, baseUrl, 'USUARIO', 'mat-aluno-1sem', { semestreAtual: '1º semestre' })

      // Elegibilidade inicial: pode trancar e cancelar, NÃO pode destrancar (não está trancada)
      const elig0 = await getEligibility(ctx, aluno.session)
      expect(elig0.status).toBe(200)
      expect(elig0.body.podeTrancar).toBe(true)
      expect(elig0.body.podeDestrancar).toBe(false)
      expect(elig0.body.podeCancelar).toBe(true)
      expect(elig0.body.bloqueioDestrancamento).toMatch(/Somente matrículas trancadas/)

      // 1º Trancamento: aluno vê alertas vazios, Secretaria vê aviso de 1º semestre
      const t1 = await createEnrollmentRequest(ctx, aluno.session, {
        tipo: 'TRANCAMENTO',
        semestre: '2026-1',
        motivo: 'TRABALHO_HORARIO',
        justificativa: 'Mudança de escala no trabalho.',
      })
      expect(t1.resource.alertas).toEqual([])
      const t1Staff = await fetch(new URL(`/enrollment-requests/${t1.resource.id}`, baseUrl), {
        headers: { authorization: `Bearer ${secretaria.session.accessToken}` },
      })
      const t1StaffBody = (await t1Staff.json()) as { alertas: string[] }
      expect(t1StaffBody.alertas.some((a) => a.includes('1º semestre'))).toBe(true)

      // Secretaria defere 1º trancamento -> situacaoAcademica = 'Trancada'
      const def1 = await transitionEnrollmentRequest(ctx, secretaria.session, t1.resource.id, 'DEFERIDO', 'Lançado no SIGA')
      expect(def1.status).toBe(200)
      expect(def1.body.status).toBe('DEFERIDO')

      const uAfter1 = await db.usuario.findUnique({ where: { id: aluno.user.id }, select: { situacaoAcademica: true } })
      expect(uAfter1?.situacaoAcademica).toBe('Trancada')

      // Enquanto trancada: trancamento bloqueado, destrancamento liberado!
      const eligTrancada = await getEligibility(ctx, aluno.session)
      expect(eligTrancada.body.podeTrancar).toBe(false)
      expect(eligTrancada.body.podeDestrancar).toBe(true)
      const trancarDeNovo = await postEnrollmentRequestRaw(ctx, aluno.session, {
        tipo: 'TRANCAMENTO',
        motivo: 'SAUDE',
      })
      expect(trancarDeNovo.status).toBe(409)

      // Aluno solicita DESTRANCAMENTO e NÃO pode deferir sozinho
      const d1 = await createEnrollmentRequest(ctx, aluno.session, {
        tipo: 'DESTRANCAMENTO',
        semestre: '2026-2',
        motivo: 'TRABALHO_HORARIO',
        justificativa: 'Retorno às aulas no próximo semestre.',
      })
      const selfDefer = await transitionEnrollmentRequest(ctx, aluno.session, d1.resource.id, 'DEFERIDO')
      expect(selfDefer.status).toBe(409)

      // Secretaria analisa e defere o destrancamento -> volta para 'Regular'
      await transitionEnrollmentRequest(ctx, secretaria.session, d1.resource.id, 'EM_ANALISE')
      const defDestr = await transitionEnrollmentRequest(ctx, secretaria.session, d1.resource.id, 'DEFERIDO', 'Rematrícula/SIGA efetivada')
      expect(defDestr.status).toBe(200)
      const uAfterDestr = await db.usuario.findUnique({ where: { id: aluno.user.id }, select: { situacaoAcademica: true } })
      expect(uAfterDestr?.situacaoAcademica).toBe('Regular')

      // 2º Trancamento deferido + retorno para Regular -> 3º trancamento bloqueado (limite = 2)
      const t2 = await createEnrollmentRequest(ctx, aluno.session, {
        tipo: 'TRANCAMENTO',
        semestre: '2026-2',
        motivo: 'FINANCEIRO',
      })
      await transitionEnrollmentRequest(ctx, secretaria.session, t2.resource.id, 'DEFERIDO')
      const d2 = await createEnrollmentRequest(ctx, aluno.session, {
        tipo: 'DESTRANCAMENTO',
        semestre: '2027-1',
        motivo: 'FINANCEIRO',
      })
      await transitionEnrollmentRequest(ctx, secretaria.session, d2.resource.id, 'DEFERIDO')

      const t3 = await postEnrollmentRequestRaw(ctx, aluno.session, {
        tipo: 'TRANCAMENTO',
        semestre: '2027-1',
        motivo: 'SAUDE',
      })
      expect(t3.status).toBe(409)

      // Cancelamento sem cienteDefinitivo = 400; com cienteDefinitivo = 201 -> DEFERIDO bloqueia tudo
      const semCiente = await postEnrollmentRequestRaw(ctx, aluno.session, {
        tipo: 'CANCELAMENTO',
        motivo: 'TRANSFERENCIA',
      })
      expect(semCiente.status).toBe(400)

      const c1 = await createEnrollmentRequest(ctx, aluno.session, {
        tipo: 'CANCELAMENTO',
        semestre: '2027-1',
        motivo: 'TRANSFERENCIA',
        cienteDefinitivo: true,
      })
      await transitionEnrollmentRequest(ctx, secretaria.session, c1.resource.id, 'DEFERIDO')
      const eligCancelada = await getEligibility(ctx, aluno.session)
      expect(eligCancelada.body.situacaoAcademica).toBe('Cancelada')
      expect(eligCancelada.body.podeTrancar).toBe(false)
      expect(eligCancelada.body.podeDestrancar).toBe(false)
      expect(eligCancelada.body.podeCancelar).toBe(false)
    }))

  it('destrancamento indeferido mantém situação Trancada e permite novo requerimento posterior', async () =>
    withDatabase(async (db, baseUrl) => {
      const ctx = { baseUrl }
      const secretaria = await createActor(db, baseUrl, 'BACKOFFICE', 'mat-indef-sec')
      const aluno = await createActor(db, baseUrl, 'USUARIO', 'mat-indef-aluno', {
        situacaoAcademica: 'Trancada',
      })

      const d1 = await createEnrollmentRequest(ctx, aluno.session, {
        tipo: 'DESTRANCAMENTO',
        motivo: 'OUTRO',
        justificativa: 'Solicito retorno fora do período de rematrícula.',
      })
      await transitionEnrollmentRequest(ctx, secretaria.session, d1.resource.id, 'PENDENTE_ALUNO', 'Anexar justificativa formal.')
      const replied = await replyEnrollmentRequest(ctx, aluno.session, d1.resource.id, 'Justificativa complementar anexada.')
      expect(replied.status).toBe(200)
      expect(replied.body.status).toBe('EM_ANALISE')

      const indef = await transitionEnrollmentRequest(ctx, secretaria.session, d1.resource.id, 'INDEFERIDO', 'Prazo de rematrícula encerrado.')
      expect(indef.status).toBe(200)

      const u = await db.usuario.findUnique({ where: { id: aluno.user.id }, select: { situacaoAcademica: true } })
      expect(u?.situacaoAcademica).toBe('Trancada')

      const elig = await getEligibility(ctx, aluno.session)
      expect(elig.body.podeDestrancar).toBe(true)
    }))

  it('concorrência real no MySQL: duplo POST de abertura e dupla transição simultânea', async () =>
    withDatabase(async (db, baseUrl) => {
      const ctx = { baseUrl }
      const sec1 = await createActor(db, baseUrl, 'BACKOFFICE', 'mat-conc-sec1')
      const sec2 = await createActor(db, baseUrl, 'ADMINISTRADOR', 'mat-conc-sec2')
      const aluno = await createActor(db, baseUrl, 'USUARIO', 'mat-conc-aluno')

      // 1. Duplo POST simultâneo -> exatamente 1x 201 e 1x 409
      const [p1, p2] = await Promise.all([
        postEnrollmentRequestRaw(ctx, aluno.session, { tipo: 'TRANCAMENTO', motivo: 'SAUDE' }),
        postEnrollmentRequestRaw(ctx, aluno.session, { tipo: 'TRANCAMENTO', motivo: 'FINANCEIRO' }),
      ])
      expect([p1.status, p2.status].sort((a, b) => a - b)).toEqual([201, 409])

      const criadas = await db.solicitacaoMatricula.findMany({ where: { usuarioId: aluno.user.id } })
      expect(criadas).toHaveLength(1)
      const solId = criadas[0].id

      // 2. Dupla transição simultânea (DEFERIDO vs INDEFERIDO) -> exatamente 1x 200 e 1x 409
      const [t1, t2] = await Promise.all([
        transitionEnrollmentRequest(ctx, sec1.session, solId, 'DEFERIDO', 'Aprovado'),
        transitionEnrollmentRequest(ctx, sec2.session, solId, 'INDEFERIDO', 'Recusado'),
      ])
      expect([t1.status, t2.status].sort((a, b) => a - b)).toEqual([200, 409])

      const historico = await db.solicitacaoMatriculaHistorico.findMany({ where: { solicitacaoId: solId } })
      expect(historico).toHaveLength(2) // SOLICITADO + exatamente 1 decisão
    }))

  it('GET /enrollment-requests/summary e filtros de GET /users por curso e situação no MySQL', async () =>
    withDatabase(async (db, baseUrl) => {
      const ctx = { baseUrl }
      const sec = await createActor(db, baseUrl, 'BACKOFFICE', 'mat-sum-sec')
      const a1 = await createActor(db, baseUrl, 'USUARIO', 'mat-sum-a1', { cursoNome: 'DSM' })
      const a2 = await createActor(db, baseUrl, 'USUARIO', 'mat-sum-a2', { cursoNome: 'COMEX' })

      const s1 = await createEnrollmentRequest(ctx, a1.session, {
        tipo: 'TRANCAMENTO',
        semestre: '2026-2',
        motivo: 'TRANSPORTE',
      })
      await transitionEnrollmentRequest(ctx, sec.session, s1.resource.id, 'DEFERIDO')

      await createEnrollmentRequest(ctx, a2.session, {
        tipo: 'CANCELAMENTO',
        semestre: '2026-2',
        motivo: 'MUDANCA_CIDADE',
        cienteDefinitivo: true,
      })

      const summary = await getEnrollmentSummary(ctx, sec.session, '2026-2')
      expect(summary.status).toBe(200)
      expect(summary.body.totalEmAberto).toBe(1)
      expect(summary.body.deferidos).toEqual({ TRANCAMENTO: 1, DESTRANCAMENTO: 0, CANCELAMENTO: 0 })
      expect(summary.body.porCurso).toEqual([{ curso: 'DSM', TRANCAMENTO: 1, DESTRANCAMENTO: 0, CANCELAMENTO: 0 }])

      const usersTrancados = await fetch(new URL('/users?papel=USUARIO&curso=DSM&situacao=Trancada', baseUrl), {
        headers: { authorization: `Bearer ${sec.session.accessToken}` },
      })
      expect(usersTrancados.status).toBe(200)
      const usersJson = (await usersTrancados.json()) as HalCollection<{ id: string; situacaoAcademica: string }, 'users'>
      expect(usersJson._embedded.users.map((u) => u.id)).toEqual([a1.user.id])
    }))
})
