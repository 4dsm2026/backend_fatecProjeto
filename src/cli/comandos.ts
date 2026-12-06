// Operações da CLI de administração (`wf`). Sem entrada/saída de terminal aqui:
// cada função recebe o Prisma e os dados e devolve o texto do resultado, o que
// permite testá-las com o mock do Prisma. O terminal fica em `wf.ts`.
import type { Papel, PrismaClient } from "@prisma/client";
import { hashPassword } from "../security/password";
import { registrarAuditoria } from "../lib/auditoria";
import { zStrongPassword } from "../utils/zod-helpers";

type Db = Pick<PrismaClient, "usuario" | "sessao">;

/** Quem rodou o comando (usuário do servidor), gravado na auditoria. */
export type Contexto = { operador: string };

export class ErroCli extends Error {}

const SELECT_USUARIO = {
  id: true,
  nome: true,
  papel: true,
  ativo: true,
  emailPessoal: true,
  emailEducacional: true,
  ra: true,
} as const;

export type UsuarioCli = {
  id: string;
  nome: string;
  papel: Papel;
  ativo: boolean;
  emailPessoal: string | null;
  emailEducacional: string | null;
  ra: string | null;
};

/** Mínimo para contas da equipe (acesso a dados de todos os alunos). */
export const SENHA_MIN_EQUIPE = 12;

export function descrever(u: UsuarioCli): string {
  const login = u.emailPessoal ?? u.emailEducacional ?? (u.ra ? `RA ${u.ra}` : u.id);
  return `${u.nome} <${login}> (${u.papel}${u.ativo ? "" : ", inativo"})`;
}

/** Acha um usuário (não excluído) pelo e-mail pessoal, e-mail educacional ou RA. */
export async function localizarUsuario(db: Db, identificador: string): Promise<UsuarioCli> {
  const id = identificador.trim();
  if (!id) throw new ErroCli("Informe o e-mail ou o RA do usuário.");
  const where = id.includes("@")
    ? { OR: [{ emailPessoal: id }, { emailEducacional: id }] }
    : { ra: id };
  const achados = (await db.usuario.findMany({
    where: { ...where, deletadoEm: null },
    select: SELECT_USUARIO,
    take: 2,
  })) as UsuarioCli[];
  if (achados.length === 0) throw new ErroCli(`Nenhum usuário com "${id}".`);
  if (achados.length > 1) throw new ErroCli(`Mais de um usuário com "${id}". Use o outro e-mail ou o RA.`);
  return achados[0];
}

/** Devolve a mensagem de erro da política de senha, ou null se a senha serve. */
export function problemaNaSenha(senha: string, papel: Papel): string | null {
  const r = zStrongPassword.safeParse(senha);
  if (!r.success) return r.error.issues.map((i) => i.message).join("; ");
  if (papel !== "USUARIO" && senha.length < SENHA_MIN_EQUIPE) {
    return `Contas da equipe precisam de pelo menos ${SENHA_MIN_EQUIPE} caracteres`;
  }
  return null;
}

async function encerrarSessoesDe(db: Db, usuarioId: string): Promise<number> {
  const { count } = await db.sessao.updateMany({
    where: { usuarioId, revogadaEm: null },
    data: { revogadaEm: new Date() },
  });
  return count;
}

export async function definirSenha(
  db: Db,
  ctx: Contexto,
  u: UsuarioCli,
  senha: string,
  opcoes: { trocarNoLogin?: boolean } = {},
): Promise<string> {
  const problema = problemaNaSenha(senha, u.papel);
  if (problema) throw new ErroCli(`Senha recusada: ${problema}. Nada foi alterado.`);
  const trocar = opcoes.trocarNoLogin === true;
  await db.usuario.update({
    where: { id: u.id },
    data: {
      senhaHash: await hashPassword(senha),
      precisaTrocarSenha: trocar,
      loginAttempts: 0,
      lockedUntil: null,
      passwordUpdatedAt: new Date(),
    },
  });
  const sessoes = await encerrarSessoesDe(db, u.id);
  await registrarAuditoria({
    acao: "cli.senha_definida",
    alvo: u.id,
    meta: { origem: "cli", operador: ctx.operador, trocarNoLogin: trocar, sessoesEncerradas: sessoes },
  });
  return [
    `Senha de ${descrever(u)} alterada.`,
    trocar ? "Ela terá de ser trocada no próximo login." : "Não será pedida troca no próximo login.",
    `${sessoes} sessão(ões) encerrada(s).`,
  ].join(" ");
}

export async function desbloquear(db: Db, ctx: Contexto, u: UsuarioCli): Promise<string> {
  await db.usuario.update({
    where: { id: u.id },
    data: { loginAttempts: 0, lockedUntil: null },
  });
  await registrarAuditoria({ acao: "cli.usuario_desbloqueado", alvo: u.id, meta: { origem: "cli", operador: ctx.operador } });
  return `${descrever(u)} desbloqueado: tentativas zeradas.`;
}

export async function alterarAtivo(db: Db, ctx: Contexto, u: UsuarioCli, ativo: boolean): Promise<string> {
  if (u.ativo === ativo) return `${descrever(u)} já está ${ativo ? "ativo" : "inativo"}. Nada mudou.`;
  if (!ativo && u.papel === "ADMINISTRADOR") {
    const outros = await db.usuario.count({
      where: { papel: "ADMINISTRADOR", ativo: true, deletadoEm: null, id: { not: u.id } },
    });
    if (outros === 0) throw new ErroCli("Este é o único administrador ativo. Ative outro antes de desativar este.");
  }
  await db.usuario.update({ where: { id: u.id }, data: { ativo } });
  const sessoes = ativo ? 0 : await encerrarSessoesDe(db, u.id);
  await registrarAuditoria({
    acao: ativo ? "cli.usuario_ativado" : "cli.usuario_desativado",
    alvo: u.id,
    meta: { origem: "cli", operador: ctx.operador, sessoesEncerradas: sessoes },
  });
  return ativo
    ? `${descrever(u)} ativado.`
    : `${descrever(u)} desativado. ${sessoes} sessão(ões) encerrada(s).`;
}

export async function encerrarSessoes(db: Db, ctx: Contexto, u: UsuarioCli): Promise<string> {
  const sessoes = await encerrarSessoesDe(db, u.id);
  await registrarAuditoria({ acao: "cli.sessoes_encerradas", alvo: u.id, meta: { origem: "cli", operador: ctx.operador, sessoes } });
  return `${sessoes} sessão(ões) de ${descrever(u)} encerrada(s).`;
}

export async function encerrarTodasSessoes(db: Db, ctx: Contexto): Promise<string> {
  const { count } = await db.sessao.updateMany({
    where: { revogadaEm: null },
    data: { revogadaEm: new Date() },
  });
  await registrarAuditoria({ acao: "cli.sessoes_encerradas_todas", meta: { origem: "cli", operador: ctx.operador, sessoes: count } });
  return `${count} sessão(ões) encerrada(s). Todos terão de entrar de novo.`;
}
