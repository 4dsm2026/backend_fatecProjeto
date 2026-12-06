// CLI de administração do WorkFlow FATEC.
// No servidor: `wf <comando>` (bin/wf do repositório de infra roda isto no container do backend).
// Local: `pnpm wf <comando>` (usa o DATABASE_URL do .env).
import { prisma } from "../lib/prisma";
import {
  type Contexto,
  ErroCli,
  alterarAtivo,
  definirSenha,
  desbloquear,
  descrever,
  encerrarSessoes,
  encerrarTodasSessoes,
  localizarUsuario,
} from "./comandos";

const AJUDA = `CLI de administração do WorkFlow FATEC

  wf senha definir <email|RA> [--trocar-no-login]
      Define uma senha nova (pedida sem aparecer na tela). Zera o bloqueio e
      encerra as sessões do usuário. Com --trocar-no-login, a pessoa precisa
      trocar a senha ao entrar (use ao passar uma senha provisória).

  wf usuario desbloquear <email|RA>    zera as tentativas de login erradas
  wf usuario ativar <email|RA>         permite o login de novo
  wf usuario desativar <email|RA>      impede o login e encerra as sessões
  wf sessoes encerrar <email|RA>       desconecta o usuário em todos os aparelhos
  wf sessoes encerrar todos [--sim]    desconecta todo mundo (pede confirmação)

Encerrar sessões impede renovar o acesso; o acesso já emitido vale até expirar
(poucos minutos). Toda ação fica registrada na auditoria.`;

/** Lê uma linha sem mostrar o que é digitado. Fora de um terminal, lê da entrada padrão. */
function lerOculto(pergunta: string): Promise<string> {
  const entrada = process.stdin;
  if (!entrada.isTTY) {
    return new Promise((resolve) => {
      let dados = "";
      entrada.setEncoding("utf8");
      entrada.on("data", (d) => (dados += d));
      entrada.on("end", () => resolve(dados));
    });
  }
  return new Promise((resolve) => {
    process.stderr.write(pergunta);
    let valor = "";
    entrada.setRawMode(true);
    entrada.resume();
    entrada.setEncoding("utf8");
    const aoDigitar = (tecla: string) => {
      for (const c of tecla) {
        if (c === "\r" || c === "\n") {
          entrada.setRawMode(false);
          entrada.pause();
          entrada.off("data", aoDigitar);
          process.stderr.write("\n");
          resolve(valor);
          return;
        }
        if (c === "\u0003") {
          entrada.setRawMode(false);
          process.stderr.write("\nCancelado. Nada foi alterado.\n");
          process.exit(130);
        }
        if (c === "\u007f" || c === "\b") valor = valor.slice(0, -1);
        else if (c >= " ") valor += c;
      }
    };
    entrada.on("data", aoDigitar);
  });
}

/** Pede a senha duas vezes no terminal; fora dele, usa as duas primeiras linhas da entrada. */
async function pedirSenha(): Promise<string> {
  if (!process.stdin.isTTY) {
    const [senha = "", confirma] = (await lerOculto("")).split(/\r?\n/);
    if (confirma && confirma !== senha) {
      throw new ErroCli("As senhas não conferem. Nada foi alterado.");
    }
    return senha;
  }
  const senha = await lerOculto("Senha nova: ");
  const confirma = await lerOculto("Repita a senha: ");
  if (senha !== confirma) throw new ErroCli("As senhas não conferem. Nada foi alterado.");
  return senha;
}

async function confirmar(pergunta: string, palavra: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  process.stderr.write(`${pergunta}\nDigite "${palavra}" para continuar: `);
  const resposta = await new Promise<string>((resolve) => {
    process.stdin.setEncoding("utf8");
    process.stdin.once("data", (d) => resolve(String(d)));
  });
  process.stdin.pause();
  return resposta.trim() === palavra;
}

const COMANDOS = new Set([
  "senha definir",
  "usuario desbloquear",
  "usuario ativar",
  "usuario desativar",
  "sessoes encerrar",
]);

export async function executar(argv: string[], ctx: Contexto): Promise<string> {
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const [grupo, acao, alvo] = argv.filter((a) => !a.startsWith("--"));
  const chave = `${grupo ?? ""} ${acao ?? ""}`.trim();

  if (!grupo || grupo === "ajuda" || flags.has("--help") || flags.has("--ajuda")) return AJUDA;
  if (!COMANDOS.has(chave)) throw new ErroCli(`Comando desconhecido: "${chave}". Veja: wf ajuda`);
  if (!alvo) throw new ErroCli(`Falta o e-mail ou RA. Veja: wf ajuda`);

  switch (chave) {
    case "senha definir": {
      const u = await localizarUsuario(prisma, alvo);
      process.stderr.write(`Usuário: ${descrever(u)}\n`);
      const senha = await pedirSenha();
      return definirSenha(prisma, ctx, u, senha, { trocarNoLogin: flags.has("--trocar-no-login") });
    }
    case "usuario desbloquear":
      return desbloquear(prisma, ctx, await localizarUsuario(prisma, alvo));
    case "usuario ativar":
      return alterarAtivo(prisma, ctx, await localizarUsuario(prisma, alvo), true);
    case "usuario desativar":
      return alterarAtivo(prisma, ctx, await localizarUsuario(prisma, alvo), false);
    case "sessoes encerrar": {
      if (alvo !== "todos") return encerrarSessoes(prisma, ctx, await localizarUsuario(prisma, alvo));
      const ok = flags.has("--sim") || (await confirmar("Isto desconecta TODOS os usuários.", "todos"));
      if (!ok) throw new ErroCli("Cancelado. Para rodar sem terminal, use --sim.");
      return encerrarTodasSessoes(prisma, ctx);
    }
    default:
      throw new ErroCli(`Comando desconhecido: "${chave}". Veja: wf ajuda`);
  }
}

if (require.main === module) {
  const ctx: Contexto = { operador: process.env.WF_OPERADOR || process.env.USER || "desconhecido" };
  executar(process.argv.slice(2), ctx)
    .then((msg) => {
      process.stdout.write(`${msg}\n`);
      process.exitCode = 0;
    })
    .catch((e: unknown) => {
      const detalhe = e instanceof Error ? e.message : String(e);
      const texto = e instanceof ErroCli ? detalhe : "Erro inesperado: " + detalhe;
      process.stderr.write(texto + "\n");
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
