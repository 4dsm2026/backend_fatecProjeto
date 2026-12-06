import { randomBytes } from 'node:crypto'
import type { Papel, PrismaClient } from '@prisma/client'
import { describe, expect, inject, it } from 'vitest'
import {
  copySurvey,
  createSurvey,
  getSurveyResults,
  submitSurveyResponse,
  transitionSurvey,
} from '../_helpers/pesquisas'
import type { HalCollection } from '../_setup/contracts'
import { createTestApp } from '../_setup/createTestApp'

const PASSWORD = `J9-Fixture-${randomBytes(8).toString('hex')}aA1!`

async function createActor(
  prisma: PrismaClient,
  baseUrl: string,
  role: Papel,
  label: string,
  cursoNome: string,
  situacaoAcademica: string | null = null,
) {
  const { hash } = await import('argon2')
  const email = `${label}-${randomBytes(4).toString('hex')}@example.test`
  const user = await prisma.usuario.create({
    data: {
      nome: label,
      emailPessoal: email,
      senhaHash: await hash(PASSWORD),
      papel: role,
      precisaTrocarSenha: false,
      cursoNome,
      turno: 'Noite',
      situacaoAcademica,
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

type NotificationItem = { id: string; tipo: string; meta?: { pesquisaId?: string } | null }
type AuditLogItem = { id: string; acao: string; alvo: string | null; feitoPorId: string | null }

describe('J9: Jornada E2E Pesquisa Institucional CPA (notificações, anonimato, resultados e auditoria)', () => {
  it('admin cria, abre, alunos elegíveis são notificados, 5 respondem anonimamente, encerra, copia e correlaciona auditoria', async () => {
    const { PrismaClient } = await import('@prisma/client')
    const prisma = new PrismaClient({ datasources: { db: { url: inject('integrationDatabaseUrl') } } })
    try {
      const ctx = await createTestApp()
      const baseUrl = ctx.baseUrl
      const journeyStart = new Date(Date.now() - 1000)

      const admin = await createActor(prisma, baseUrl, 'ADMINISTRADOR', 'j9-admin', 'Gestão')
      const coord = await createActor(prisma, baseUrl, 'BACKOFFICE', 'j9-coord', 'DSM')
      const alunosDsm = await Promise.all(
        Array.from({ length: 5 }, (_, i) => createActor(prisma, baseUrl, 'USUARIO', `j9-dsm-${i}`, 'DSM')),
      )
      const alunoComex = await createActor(prisma, baseUrl, 'USUARIO', 'j9-comex', 'COMEX')
      const alunoCancelado = await createActor(prisma, baseUrl, 'USUARIO', 'j9-cancelado', 'DSM', 'Cancelada')

      // 1. Admin cria pesquisa direcionada apenas para DSM
      const created = await createSurvey(ctx, admin.session, {
        titulo: 'CPA J9 2026-2',
        semestre: '2026-2',
        cursos: ['DSM'],
        perguntas: [
          { secao: 'Curso', texto: 'Infraestrutura de laboratórios', tipo: 'ESCALA', obrigatoria: true },
          { secao: 'Geral', texto: 'Comentário livre', tipo: 'TEXTO', obrigatoria: false },
        ],
      })
      const surveyId = created.resource.id

      // 2. Admin abre a pesquisa -> notifica apenas alunos ativos de DSM
      const opened = await transitionSurvey(ctx, admin.session, surveyId, 'ABERTA')
      expect(opened.status).toBe(200)

      const notifDsm0 = await fetch(new URL('/notifications?page=0&size=10', baseUrl), {
        headers: { authorization: `Bearer ${alunosDsm[0].session.accessToken}` },
      })
      const notifDsm0Json = (await notifDsm0.json()) as HalCollection<NotificationItem, 'notifications'>
      expect(notifDsm0Json._embedded.notifications.some((n) => n.meta?.pesquisaId === surveyId)).toBe(true)

      const notifComex = await fetch(new URL('/notifications?page=0&size=10', baseUrl), {
        headers: { authorization: `Bearer ${alunoComex.session.accessToken}` },
      })
      const notifComexJson = (await notifComex.json()) as HalCollection<NotificationItem, 'notifications'>
      expect(notifComexJson._embedded.notifications.some((n) => n.meta?.pesquisaId === surveyId)).toBe(false)

      const notifCancelado = await fetch(new URL('/notifications?page=0&size=10', baseUrl), {
        headers: { authorization: `Bearer ${alunoCancelado.session.accessToken}` },
      })
      const notifCanceladoJson = (await notifCancelado.json()) as HalCollection<NotificationItem, 'notifications'>
      expect(notifCanceladoJson._embedded.notifications.some((n) => n.meta?.pesquisaId === surveyId)).toBe(false)

      // 3. Os 5 alunos de DSM respondem
      const [q1, q2] = created.resource.perguntas!
      for (let i = 0; i < alunosDsm.length; i++) {
        const resp = await submitSurveyResponse(ctx, alunosDsm[i].session, surveyId, {
          [q1.id]: i === 0 ? 5 : 4,
          [q2.id]: `Opinião ${5 - i}`,
        })
        expect(resp.status).toBe(201)
      }

      // 4. Coordenação consulta resultados (desbloqueados na 5ª resposta)
      const results = await getSurveyResults(ctx, coord.session, surveyId, 'DSM')
      expect(results.status).toBe(200)
      expect(results.body.suprimido).toBe(false)
      expect(results.body.totalRespostas).toBe(5)
      expect(results.body.totalElegiveis).toBe(5)
      expect(results.body.perguntas[0].media).toBeCloseTo(4.2, 2)

      // 5. Admin encerra e copia para 2027-1
      await transitionSurvey(ctx, admin.session, surveyId, 'ENCERRADA')
      const copied = await copySurvey(ctx, admin.session, surveyId, { semestre: '2027-1' })
      expect(copied.status).toBe(201)

      // 6. Auditoria correlacionada em /admin/audit-logs
      const auditRes = await fetch(
        new URL(
          `/admin/audit-logs?userId=${encodeURIComponent(admin.user.id)}&from=${encodeURIComponent(journeyStart.toISOString())}&page=0&size=50`,
          baseUrl,
        ),
        { headers: { authorization: `Bearer ${admin.session.accessToken}` } },
      )
      expect(auditRes.status).toBe(200)
      const auditJson = (await auditRes.json()) as HalCollection<AuditLogItem, 'audit-logs'>
      const acoes = auditJson._embedded['audit-logs'].filter((l) => l.alvo === surveyId).map((l) => l.acao)
      expect(acoes).toContain('pesquisa.criar')
      expect(acoes).toContain('pesquisa.status')
    } finally {
      await prisma.$disconnect()
    }
  })
})
