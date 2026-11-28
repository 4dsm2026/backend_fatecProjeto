import { randomBytes } from 'node:crypto'
import type { Papel, PrismaClient } from '@prisma/client'
import { describe, expect, inject, it } from 'vitest'
import {
  createEnrollmentRequest,
  getEligibility,
  getEnrollmentSummary,
  replyEnrollmentRequest,
  transitionEnrollmentRequest,
} from '../_helpers/matricula'
import { createSetor, vincularUsuarioAoSetor } from '../_helpers/setores'
import type { HalCollection } from '../_setup/contracts'
import { createTestApp } from '../_setup/createTestApp'

const PASSWORD = `J10-Fixture-${randomBytes(8).toString('hex')}aA1!`

async function createActor(prisma: PrismaClient, baseUrl: string, role: Papel, label: string) {
  const { hash } = await import('argon2')
  const email = `${label}-${randomBytes(4).toString('hex')}@example.test`
  const user = await prisma.usuario.create({
    data: {
      nome: label,
      emailPessoal: email,
      ra: role === 'USUARIO' ? String(Math.floor(100000000 + Math.random() * 899999999)) : null,
      senhaHash: await hash(PASSWORD),
      papel: role,
      precisaTrocarSenha: false,
      cursoNome: 'Análise e Desenvolvimento de Sistemas',
      semestreAtual: '4º semestre',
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

type NotificationItem = { id: string; tipo: string; meta?: { solicitacaoMatriculaId?: string; status?: string } | null }
type AuditLogItem = { id: string; acao: string; alvo: string | null; feitoPorId: string | null }

describe('J10: Jornada E2E Trancamento e Destrancamento na Secretaria/SIGA', () => {
  it('aluno solicita trancamento -> Secretaria analisa/pede ajuste/defere -> aluno solicita destrancamento -> Secretaria autoriza e volta para Regular', async () => {
    const { PrismaClient } = await import('@prisma/client')
    const prisma = new PrismaClient({ datasources: { db: { url: inject('integrationDatabaseUrl') } } })
    try {
      const ctx = await createTestApp()
      const baseUrl = ctx.baseUrl
      const journeyStart = new Date(Date.now() - 1000)

      const admin = await createActor(prisma, baseUrl, 'ADMINISTRADOR', 'j10-admin')
      const secretaria = await createActor(prisma, baseUrl, 'BACKOFFICE', 'j10-secretaria')
      const aluno = await createActor(prisma, baseUrl, 'USUARIO', 'j10-aluno')

      // 1. Vincular atendente ao setor "Secretaria Acadêmica" (alvosDaSecretaria)
      const setorSec = await createSetor(ctx, admin.session, { nome: 'Secretaria Acadêmica J10' })
      await vincularUsuarioAoSetor(ctx, admin.session, {
        usuarioId: secretaria.user.id,
        setorId: setorSec.resource.id,
        papelId: 'integration-reference-role',
      })

      // 2. Aluno abre pedido de TRANCAMENTO
      const tranc = await createEnrollmentRequest(ctx, aluno.session, {
        tipo: 'TRANCAMENTO',
        semestre: '2026-2',
        motivo: 'TRABALHO_HORARIO',
        justificativa: 'Horário de trabalho incompatível.',
      })

      // 3. Secretaria é notificada, coloca em análise e solicita documento (PENDENTE_ALUNO)
      const secNotif1 = await fetch(new URL('/notifications?page=0&size=20', baseUrl), {
        headers: { authorization: `Bearer ${secretaria.session.accessToken}` },
      })
      const secNotif1Json = (await secNotif1.json()) as HalCollection<NotificationItem, 'notifications'>
      expect(secNotif1Json._embedded.notifications.some((n) => n.meta?.solicitacaoMatriculaId === tranc.resource.id)).toBe(true)

      await transitionEnrollmentRequest(ctx, secretaria.session, tranc.resource.id, 'EM_ANALISE')
      await transitionEnrollmentRequest(ctx, secretaria.session, tranc.resource.id, 'PENDENTE_ALUNO', 'Enviar declaração de horário da empresa.')

      // 4. Aluno responde pendência (/replies) -> volta para EM_ANALISE -> Secretaria defere após lançar no SIGA
      const replied = await replyEnrollmentRequest(ctx, aluno.session, tranc.resource.id, 'Declaração de horário enviada.')
      expect(replied.body.status).toBe('EM_ANALISE')

      const deferredTranc = await transitionEnrollmentRequest(
        ctx,
        secretaria.session,
        tranc.resource.id,
        'DEFERIDO',
        'Trancamento registrado no SIGA para 2026-2.',
      )
      expect(deferredTranc.body.status).toBe('DEFERIDO')

      const userTrancadaRes = await fetch(new URL(`/users/${aluno.user.id}`, baseUrl), {
        headers: { authorization: `Bearer ${secretaria.session.accessToken}` },
      })
      const userTrancada = (await userTrancadaRes.json()) as { situacaoAcademica: string }
      expect(userTrancada.situacaoAcademica).toBe('Trancada')

      // 5. Aluno consulta elegibilidade e abre requerimento de DESTRANCAMENTO (não pode destrancar sozinho)
      const eligTrancada = await getEligibility(ctx, aluno.session)
      expect(eligTrancada.body.podeTrancar).toBe(false)
      expect(eligTrancada.body.podeDestrancar).toBe(true)

      const destr = await createEnrollmentRequest(ctx, aluno.session, {
        tipo: 'DESTRANCAMENTO',
        semestre: '2027-1',
        motivo: 'TRABALHO_HORARIO',
        justificativa: 'Turno normalizado, solicito destrancamento para 2027-1.',
      })
      const selfAttempt = await transitionEnrollmentRequest(ctx, aluno.session, destr.resource.id, 'DEFERIDO')
      expect(selfAttempt.status).toBe(409)

      // 6. Secretaria analisa e defere o DESTRANCAMENTO -> situação volta para Regular
      await transitionEnrollmentRequest(ctx, secretaria.session, destr.resource.id, 'EM_ANALISE')
      const deferredDestr = await transitionEnrollmentRequest(
        ctx,
        secretaria.session,
        destr.resource.id,
        'DEFERIDO',
        'Matrícula reativada no SIGA.',
      )
      expect(deferredDestr.body.status).toBe('DEFERIDO')

      const userRegularRes = await fetch(new URL(`/users/${aluno.user.id}`, baseUrl), {
        headers: { authorization: `Bearer ${secretaria.session.accessToken}` },
      })
      const userRegular = (await userRegularRes.json()) as { situacaoAcademica: string }
      expect(userRegular.situacaoAcademica).toBe('Regular')

      // 7. Verifica resumo (/summary) e trilha em /admin/audit-logs
      const summary = await getEnrollmentSummary(ctx, secretaria.session, '2027-1')
      expect(summary.body.deferidos.DESTRANCAMENTO).toBe(1)

      const auditAlunoRes = await fetch(
        new URL(
          `/admin/audit-logs?userId=${encodeURIComponent(aluno.user.id)}&from=${encodeURIComponent(journeyStart.toISOString())}&page=0&size=20`,
          baseUrl,
        ),
        { headers: { authorization: `Bearer ${admin.session.accessToken}` } },
      )
      const auditAluno = (await auditAlunoRes.json()) as HalCollection<AuditLogItem, 'audit-logs'>
      expect(auditAluno._embedded['audit-logs'].some((l) => l.acao === 'matricula.solicitar' && l.alvo === tranc.resource.id)).toBe(true)
      expect(auditAluno._embedded['audit-logs'].some((l) => l.acao === 'matricula.solicitar' && l.alvo === destr.resource.id)).toBe(true)

      const auditSecRes = await fetch(
        new URL(
          `/admin/audit-logs?userId=${encodeURIComponent(secretaria.user.id)}&from=${encodeURIComponent(journeyStart.toISOString())}&page=0&size=20`,
          baseUrl,
        ),
        { headers: { authorization: `Bearer ${admin.session.accessToken}` } },
      )
      const auditSec = (await auditSecRes.json()) as HalCollection<AuditLogItem, 'audit-logs'>
      expect(auditSec._embedded['audit-logs'].some((l) => l.acao === 'matricula.status' && l.alvo === destr.resource.id)).toBe(true)
    } finally {
      await prisma.$disconnect()
    }
  })
})
