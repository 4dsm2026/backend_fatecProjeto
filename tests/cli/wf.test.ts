import { describe, it, expect, beforeEach, vi } from "vitest";
import argon2 from "argon2";

vi.mock("../../src/lib/prisma");

import { prismaMock } from "../../src/lib/__mocks__/prisma";
import { resetMocks } from "../helpers/reset";
import {
  ErroCli,
  alterarAtivo,
  definirSenha,
  desbloquear,
  encerrarSessoes,
  encerrarTodasSessoes,
  localizarUsuario,
  problemaNaSenha,
  type UsuarioCli,
} from "../../src/cli/comandos";
import { executar } from "../../src/cli/wf";

const ctx = { operador: "ubuntu" };
const SENHA_EQUIPE = "Senha-Forte-2026!";

function usuario(over: Partial<UsuarioCli> = {}): UsuarioCli {
  return {
    id: "u1",
    nome: "Admin do Sistema",
    papel: "ADMINISTRADOR",
    ativo: true,
    emailPessoal: "admin@example.com",
    emailEducacional: null,
    ra: null,
    ...over,
  };
}

function auditorias() {
  return prismaMock.auditoria.create.mock.calls.map((c: any[]) => c[0].data);
}

beforeEach(() => {
  resetMocks();
  prismaMock.sessao.updateMany.mockResolvedValue({ count: 2 });
  prismaMock.usuario.update.mockResolvedValue({});
});

describe("localizarUsuario", () => {
  it("busca por e-mail pessoal ou educacional quando tem @", async () => {
    prismaMock.usuario.findMany.mockResolvedValue([usuario()]);
    await localizarUsuario(prismaMock, " admin@example.com ");
    expect(prismaMock.usuario.findMany.mock.calls[0][0].where).toEqual({
      OR: [{ emailPessoal: "admin@example.com" }, { emailEducacional: "admin@example.com" }],
      deletadoEm: null,
    });
  });

  it("busca pelo RA quando não tem @", async () => {
    prismaMock.usuario.findMany.mockResolvedValue([usuario({ papel: "USUARIO", ra: "123456789" })]);
    await localizarUsuario(prismaMock, "123456789");
    expect(prismaMock.usuario.findMany.mock.calls[0][0].where).toEqual({ ra: "123456789", deletadoEm: null });
  });

  it("recusa quando não acha ou acha mais de um", async () => {
    prismaMock.usuario.findMany.mockResolvedValueOnce([]);
    await expect(localizarUsuario(prismaMock, "x@y.z")).rejects.toThrow(/Nenhum usuário/);
    prismaMock.usuario.findMany.mockResolvedValueOnce([usuario(), usuario({ id: "u2" })]);
    await expect(localizarUsuario(prismaMock, "x@y.z")).rejects.toThrow(/Mais de um/);
  });
});

describe("problemaNaSenha", () => {
  it("aplica a política do sistema a todos", () => {
    expect(problemaNaSenha("abcdefgh", "USUARIO")).toMatch(/maiúscula/);
    expect(problemaNaSenha("Aluno@2026", "USUARIO")).toBeNull();
  });

  it("exige 12 caracteres da equipe", () => {
    expect(problemaNaSenha("Aluno@2026", "ADMINISTRADOR")).toMatch(/12 caracteres/);
    expect(problemaNaSenha(SENHA_EQUIPE, "BACKOFFICE")).toBeNull();
  });
});

describe("definirSenha", () => {
  it("grava o hash, desbloqueia, encerra sessões e audita sem a senha", async () => {
    const msg = await definirSenha(prismaMock, ctx, usuario(), SENHA_EQUIPE);

    const { where, data } = prismaMock.usuario.update.mock.calls[0][0];
    expect(where).toEqual({ id: "u1" });
    expect(await argon2.verify(data.senhaHash, SENHA_EQUIPE)).toBe(true);
    expect(data).toMatchObject({ precisaTrocarSenha: false, loginAttempts: 0, lockedUntil: null });
    expect(prismaMock.sessao.updateMany.mock.calls[0][0].where).toEqual({ usuarioId: "u1", revogadaEm: null });

    const [aud] = auditorias();
    expect(aud).toMatchObject({ acao: "cli.senha_definida", alvo: "u1" });
    expect(JSON.stringify(aud)).not.toContain(SENHA_EQUIPE);
    expect(msg).toMatch(/alterada.*2 sessão/);
  });

  it("pode exigir troca no próximo login", async () => {
    await definirSenha(prismaMock, ctx, usuario({ papel: "USUARIO" }), "Aluno@2026", { trocarNoLogin: true });
    expect(prismaMock.usuario.update.mock.calls[0][0].data.precisaTrocarSenha).toBe(true);
  });

  it("não altera nada com senha fraca", async () => {
    await expect(definirSenha(prismaMock, ctx, usuario(), "curta")).rejects.toBeInstanceOf(ErroCli);
    expect(prismaMock.usuario.update).not.toHaveBeenCalled();
    expect(prismaMock.sessao.updateMany).not.toHaveBeenCalled();
  });
});

describe("desbloquear / ativar / desativar", () => {
  it("desbloqueia zerando tentativas", async () => {
    await desbloquear(prismaMock, ctx, usuario());
    expect(prismaMock.usuario.update.mock.calls[0][0].data).toEqual({ loginAttempts: 0, lockedUntil: null });
    expect(auditorias()[0].acao).toBe("cli.usuario_desbloqueado");
  });

  it("desativa e encerra as sessões", async () => {
    prismaMock.usuario.count.mockResolvedValue(1);
    const msg = await alterarAtivo(prismaMock, ctx, usuario(), false);
    expect(prismaMock.usuario.update.mock.calls[0][0].data).toEqual({ ativo: false });
    expect(prismaMock.sessao.updateMany).toHaveBeenCalled();
    expect(msg).toMatch(/desativado/);
  });

  it("não desativa o último administrador ativo", async () => {
    prismaMock.usuario.count.mockResolvedValue(0);
    await expect(alterarAtivo(prismaMock, ctx, usuario(), false)).rejects.toThrow(/único administrador/);
    expect(prismaMock.usuario.update).not.toHaveBeenCalled();
  });

  it("não faz nada se já está no estado pedido", async () => {
    const msg = await alterarAtivo(prismaMock, ctx, usuario({ ativo: true }), true);
    expect(msg).toMatch(/já está ativo/);
    expect(prismaMock.usuario.update).not.toHaveBeenCalled();
  });
});

describe("sessões", () => {
  it("encerra as de um usuário", async () => {
    await encerrarSessoes(prismaMock, ctx, usuario());
    expect(prismaMock.sessao.updateMany.mock.calls[0][0].where).toEqual({ usuarioId: "u1", revogadaEm: null });
  });

  it("encerra todas", async () => {
    const msg = await encerrarTodasSessoes(prismaMock, ctx);
    expect(prismaMock.sessao.updateMany.mock.calls[0][0].where).toEqual({ revogadaEm: null });
    expect(msg).toMatch(/2 sessão/);
  });
});

describe("executar (argumentos)", () => {
  it("mostra a ajuda", async () => {
    expect(await executar([], ctx)).toMatch(/wf senha definir/);
    expect(await executar(["ajuda"], ctx)).toMatch(/wf usuario desbloquear/);
  });

  it("recusa comando desconhecido e falta de alvo", async () => {
    await expect(executar(["apagar", "tudo"], ctx)).rejects.toThrow(/desconhecido/);
    await expect(executar(["usuario", "desbloquear"], ctx)).rejects.toThrow(/Falta o e-mail/);
  });

  it("não encerra todas as sessões sem confirmação fora do terminal", async () => {
    await expect(executar(["sessoes", "encerrar", "todos"], ctx)).rejects.toThrow(/--sim/);
    expect(prismaMock.sessao.updateMany).not.toHaveBeenCalled();
    await executar(["sessoes", "encerrar", "todos", "--sim"], ctx);
    expect(prismaMock.sessao.updateMany).toHaveBeenCalledOnce();
  });

  it("desbloqueia pelo RA", async () => {
    prismaMock.usuario.findMany.mockResolvedValue([usuario({ papel: "USUARIO", ra: "123456789" })]);
    expect(await executar(["usuario", "desbloquear", "123456789"], ctx)).toMatch(/desbloqueado/);
  });
});
