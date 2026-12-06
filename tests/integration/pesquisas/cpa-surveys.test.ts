import { randomBytes, randomUUID } from 'node:crypto'
import type { Papel, PrismaClient } from '@prisma/client'
import { describe, expect, inject, it } from 'vitest'
import {
  copySurvey,
  createSurvey,
  getSurveyResults,
  submitSurveyResponse,
  transitionSurvey,
  updateSurvey,
} from '../_helpers/pesquisas'
import type { HalCollection, ProblemDetails, SurveyResource } from '../_setup/contracts'
import { createTestApp } from '../_setup/createTestApp'

// Senha gerada a cada execução: só existe no banco descartável do Testcontainers.
const PASSWORD = `Cpa-${randomUUID()}-A1!`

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
  extra?: { cursoNome?: string; situacaoAcademica?: string | null },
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
      cursoNome: extra?.cursoNome ?? 'Desenvolvimento de Software Multiplataforma',
      turno: 'Noite',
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

const PERGUNTAS_TESTE = [
  { secao: 'Curso', texto: 'As disciplinas contribuem para sua formação?', tipo: 'ESCALA' as const, obrigatoria: true },
  { secao: 'Você', texto: 'Pretende concluir o curso?', tipo: 'MULTIPLA' as const, opcoes: ['Sim', 'Não'], obrigatoria: true },
  { secao: 'Aberto', texto: 'Sugestões de melhoria', tipo: 'TEXTO' as const, obrigatoria: false },
]

describe('Integração HTTP + MySQL: Pesquisa Institucional CPA (/surveys)', () => {
  it('ciclo completo de gestão (MODELO_CPA, edição em rascunho, bloqueio após abrir, cópia e RBAC 4 perfis)', async () =>
    withDatabase(async (db, baseUrl) => {
      const ctx = { baseUrl }
      const admin = await createActor(db, baseUrl, 'ADMINISTRADOR', 'cpa-admin')
      const backoffice = await createActor(db, baseUrl, 'BACKOFFICE', 'cpa-backoffice')
      const tecnico = await createActor(db, baseUrl, 'TECNICO', 'cpa-tecnico')
      const aluno = await createActor(db, baseUrl, 'USUARIO', 'cpa-aluno')

      // Apenas ADMINISTRADOR cria pesquisa
      for (const nonAdmin of [backoffice, tecnico, aluno]) {
        const denied = await fetch(new URL('/surveys', baseUrl), {
          method: 'POST',
          headers: { authorization: `Bearer ${nonAdmin.session.accessToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ titulo: 'Sem permissão', semestre: '2026-2' }),
        })
        expect(denied.status).toBe(403)
      }

      // 201 com modelo padrão da CPA
      const created = await createSurvey(ctx, admin.session, {
        titulo: 'CPA Institucional 2026-2',
        semestre: '2026-2',
        modelo: true,
      })
      expect(created.response.headers.get('location')).toBe(`/surveys/${created.resource.id}`)
      expect(created.resource.status).toBe('RASCUNHO')
      expect(created.resource.perguntas?.length).toBeGreaterThan(10)

      // Edição permitida enquanto RASCUNHO
      const edited = await updateSurvey(ctx, admin.session, created.resource.id, {
        titulo: 'CPA Editada 2026-2',
        perguntas: PERGUNTAS_TESTE,
      })
      expect(edited.status).toBe(200)
      expect(edited.body.titulo).toBe('CPA Editada 2026-2')
      expect(edited.body.perguntas).toHaveLength(3)

      // Abre a pesquisa
      const opened = await transitionSurvey(ctx, admin.session, created.resource.id, 'ABERTA')
      expect(opened.status).toBe(200)
      expect(opened.body.status).toBe('ABERTA')
      expect(opened.body.aceitaRespostas).toBe(true)

      // Bloqueia edição e exclusão após abrir (409)
      const editAfterOpen = await updateSurvey(ctx, admin.session, created.resource.id, { titulo: 'Bloqueada' })
      expect(editAfterOpen.status).toBe(409)
      const deleteAfterOpen = await fetch(new URL(`/surveys/${created.resource.id}`, baseUrl), {
        method: 'DELETE',
        headers: { authorization: `Bearer ${admin.session.accessToken}` },
      })
      expect(deleteAfterOpen.status).toBe(409)

      // Encerra e copia para 2027-1
      const closed = await transitionSurvey(ctx, admin.session, created.resource.id, 'ENCERRADA')
      expect(closed.status).toBe(200)
      const copied = await copySurvey(ctx, admin.session, created.resource.id, { semestre: '2027-1' })
      expect(copied.status).toBe(201)
      expect(copied.body.status).toBe('RASCUNHO')
      expect(copied.body.semestre).toBe('2027-1')
      expect(copied.body.perguntas).toHaveLength(3)
    }))

  it('segmentação por curso, expiração por fechaEm, reabertura limpa prazo e paginação do aluno', async () =>
    withDatabase(async (db, baseUrl) => {
      const ctx = { baseUrl }
      const admin = await createActor(db, baseUrl, 'ADMINISTRADOR', 'cpa-seg-admin')
      const alunoDsm = await createActor(db, baseUrl, 'USUARIO', 'cpa-dsm', {
        cursoNome: 'Desenvolvimento de Software Multiplataforma',
      })
      const alunoComex = await createActor(db, baseUrl, 'USUARIO', 'cpa-comex', {
        cursoNome: 'Comércio Exterior',
      })

      const s = await createSurvey(ctx, admin.session, {
        titulo: 'CPA Exclusiva DSM',
        semestre: '2026-2',
        cursos: ['Desenvolvimento de Software Multiplataforma'],
        perguntas: PERGUNTAS_TESTE,
      })
      await transitionSurvey(ctx, admin.session, s.resource.id, 'ABERTA')
      // Simula prazo expirado enquanto a pesquisa já está ABERTA
      await db.pesquisa.update({
        where: { id: s.resource.id },
        data: { fechaEm: new Date(Date.now() - 60_000) },
      })

      // Aluno de outro curso recebe 404
      const comexGet = await fetch(new URL(`/surveys/${s.resource.id}`, baseUrl), {
        headers: { authorization: `Bearer ${alunoComex.session.accessToken}` },
      })
      expect(comexGet.status).toBe(404)

      // Paginação para aluno (size e page respeitados)
      const listDsm = await fetch(new URL('/surveys?page=0&size=5', baseUrl), {
        headers: { authorization: `Bearer ${alunoDsm.session.accessToken}` },
      })
      expect(listDsm.status).toBe(200)
      const listJson = (await listDsm.json()) as HalCollection<SurveyResource, 'surveys'>
      expect(listJson.page.size).toBe(5)
      expect(listJson.page.number).toBe(0)
      expect(listJson._embedded.surveys).toHaveLength(1)

      // Prazo vencido bloqueia resposta (409)
      const [q1, q2] = s.resource.perguntas!
      const vencida = await submitSurveyResponse(ctx, alunoDsm.session, s.resource.id, { [q1.id]: 5, [q2.id]: 'Sim' })
      expect(vencida.status).toBe(409)

      // Encerra e reabre -> limpa fechaEm vencido e passa a aceitar respostas
      await transitionSurvey(ctx, admin.session, s.resource.id, 'ENCERRADA')
      const reaberta = await transitionSurvey(ctx, admin.session, s.resource.id, 'ABERTA')
      expect(reaberta.status).toBe(200)
      expect(reaberta.body.fechaEm).toBeNull()
      expect(reaberta.body.aceitaRespostas).toBe(true)

      const ok = await submitSurveyResponse(ctx, alunoDsm.session, s.resource.id, { [q1.id]: 5, [q2.id]: 'Sim' })
      expect(ok.status).toBe(201)
    }))

  it('validação estrita de respostas, concorrência real no MySQL, anonimato e supressão com mínimo de 5 respostas', async () =>
    withDatabase(async (db, baseUrl) => {
      const ctx = { baseUrl }
      const admin = await createActor(db, baseUrl, 'ADMINISTRADOR', 'cpa-anon-admin')
      const alunosDsm = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          createActor(db, baseUrl, 'USUARIO', `cpa-dsm-${i}`, {
            cursoNome: 'Desenvolvimento de Software Multiplataforma',
          }),
        ),
      )
      const alunosGpi = await Promise.all(
        Array.from({ length: 2 }, (_, i) =>
          createActor(db, baseUrl, 'USUARIO', `cpa-gpi-${i}`, {
            cursoNome: 'Gestão da Produção Industrial',
          }),
        ),
      )
      // Aluno cancelado não deve entrar na contagem de elegíveis
      await createActor(db, baseUrl, 'USUARIO', 'cpa-cancelado', {
        cursoNome: 'Desenvolvimento de Software Multiplataforma',
        situacaoAcademica: 'Cancelada',
      })

      const created = await createSurvey(ctx, admin.session, {
        titulo: 'CPA Anonimato 2026-2',
        semestre: '2026-2',
        perguntas: PERGUNTAS_TESTE,
      })
      await transitionSurvey(ctx, admin.session, created.resource.id, 'ABERTA')
      const [q1, q2, q3] = created.resource.perguntas!

      // Validação 400 RFC 7807 para obrigatória ausente e opção inválida no service
      const invalida = await submitSurveyResponse(ctx, alunosDsm[0].session, created.resource.id, {
        [q1.id]: null,
        [q2.id]: 'Talvez',
      })
      expect(invalida.status).toBe(400)
      expect(invalida.response.headers.get('content-type')).toContain('application/problem+json')
      const problem = invalida.body as unknown as ProblemDetails
      expect(problem.errors?.length).toBe(2)

      // Validação Zod 400 para escala fora do intervalo (9 > 5)
      const foraEscala = await submitSurveyResponse(ctx, alunosDsm[0].session, created.resource.id, {
        [q1.id]: 9,
        [q2.id]: 'Sim',
      })
      expect(foraEscala.status).toBe(400)

      // Concorrência real: duas requisições simultâneas do mesmo aluno -> 1x 201 e 1x 409
      const [r1, r2] = await Promise.all([
        submitSurveyResponse(ctx, alunosDsm[0].session, created.resource.id, {
          [q1.id]: 5,
          [q2.id]: 'Sim',
          [q3.id]: 'Zebra: melhorar laboratórios',
        }),
        // Mesmo conteúdo nas duas: o resultado não depende de qual vence a corrida.
        submitSurveyResponse(ctx, alunosDsm[0].session, created.resource.id, {
          [q1.id]: 5,
          [q2.id]: 'Sim',
          [q3.id]: 'Zebra: melhorar laboratórios',
        }),
      ])
      expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([201, 409])

      // Outros 3 alunos de DSM respondem (total = 4 respostas -> ainda suprimido!)
      for (const a of alunosDsm.slice(1, 4)) {
        const res = await submitSurveyResponse(ctx, a.session, created.resource.id, { [q1.id]: 4, [q2.id]: 'Sim' })
        expect(res.status).toBe(201)
      }

      const suppressed = await getSurveyResults(ctx, admin.session, created.resource.id)
      expect(suppressed.status).toBe(200)
      expect(suppressed.body.suprimido).toBe(true)
      expect(suppressed.body.totalRespostas).toBe(4)
      expect(suppressed.body.perguntas).toEqual([])
      const dsmPart = suppressed.body.participacao.find(
        (p) => p.curso === 'Desenvolvimento de Software Multiplataforma',
      )
      // 5 alunos DSM ativos (o 6º está com situacaoAcademica = 'Cancelada')
      expect(dsmPart?.elegiveis).toBe(5)
      expect(dsmPart?.respondentes).toBe(4)

      // 5ª resposta libera resultados globais e do recorte DSM
      const res5 = await submitSurveyResponse(ctx, alunosDsm[4].session, created.resource.id, {
        [q1.id]: 0, // "não sei" não entra na média
        [q2.id]: 'Não',
        [q3.id]: 'Abacaxi: mais horários de biblioteca',
      })
      expect(res5.status).toBe(201)

      // 2 respostas de GPI -> global tem 7 (>=5), mas recorte ?curso=GPI fica suprimido (<5)!
      for (const g of alunosGpi) {
        const res = await submitSurveyResponse(ctx, g.session, created.resource.id, { [q1.id]: 3, [q2.id]: 'Sim' })
        expect(res.status).toBe(201)
      }

      const globalResults = await getSurveyResults(ctx, admin.session, created.resource.id)
      expect(globalResults.status).toBe(200)
      expect(globalResults.body.suprimido).toBe(false)
      expect(globalResults.body.totalRespostas).toBe(7)
      const q1Res = globalResults.body.perguntas.find((p) => p.id === q1.id)!
      // Notas válidas: 5 + 4 + 4 + 4 + 3 + 3 = 23 / 6 = 3.83 (e 1 naoSei)
      expect(q1Res.naoSei).toBe(1)
      expect(q1Res.media).toBeCloseTo(3.83, 2)
      // Textos ordenados alfabeticamente (Abacaxi antes de Zebra)
      const q3Res = globalResults.body.perguntas.find((p) => p.id === q3.id)!
      expect(q3Res.textos).toEqual(['Abacaxi: mais horários de biblioteca', 'Zebra: melhorar laboratórios'])

      const gpiFiltered = await getSurveyResults(ctx, admin.session, created.resource.id, 'Gestão da Produção Industrial')
      expect(gpiFiltered.status).toBe(200)
      expect(gpiFiltered.body.suprimido).toBe(true)
      expect(gpiFiltered.body.perguntas).toEqual([])

      // Prova estrutural no MySQL: tabelas separadas e UUIDv4 nas respostas
      const [participacoes, respostas] = await Promise.all([
        db.pesquisaParticipacao.findMany({ where: { pesquisaId: created.resource.id } }),
        db.pesquisaResposta.findMany({ where: { pesquisaId: created.resource.id } }),
      ])
      expect(participacoes).toHaveLength(7)
      expect(respostas).toHaveLength(7)
      for (const r of respostas) {
        expect(r.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
      }
    }))
})
