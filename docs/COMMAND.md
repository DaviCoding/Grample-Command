# Grample Command: serviço web (fase 3)

O Command agora é um serviço Next.js que fica no ar, mantém os `watch` do modo dev vivos, executa o backup agendado e expõe o motor por uma API com eventos em tempo real. O motor (`src/engine`) é o mesmo do CLI; a camada web fica em `src/server` e `src/app`.

## Rodar

```bash
pnpm install
pnpm dev
```

Abre em `http://127.0.0.1:4000`. Produção: `pnpm build` e depois `pnpm start`. Os dois scripts escutam só em `127.0.0.1`; para expor em outra interface é preciso mudar o `-H` de propósito e colocar TLS na frente.

Requer Node 22.13 ou superior. O Command executa `docker` e `docker compose` do mesmo ambiente em que roda, então o Docker precisa estar acessível a quem iniciou o processo.

## Primeiro acesso

1. Na primeira inicialização o servidor imprime `Token de setup: ...` no terminal e grava o mesmo valor em `data/setup-token`.
2. Abra `/setup`. Qualquer outra página redireciona para lá enquanto não houver administrador.
3. Etapas: administrador (token + senha de 12 caracteres ou mais), ambiente (detecção de SO, Docker, rede `grample_net` com botão para criar, papel dev ou servidor), pastas (detecção automática de stacks, com aviso para layout antigo), backup (estado das credenciais) e conclusão.
4. Ao salvar, o Command grava `command.config.json`, recarrega o motor e abre o painel. O token é apagado assim que o administrador é criado.

Linux fora do WSL é tratado como servidor, que só aceita produção. Em uma máquina Linux de desenvolvimento escolha o papel dev na etapa de ambiente.

## Segurança

O Command controla o Docker, o que equivale a acesso de administrador à máquina. Por isso:

- Escuta só em `127.0.0.1` por padrão. Para uso remoto, use túnel SSH ou um proxy com TLS e restrição de IP.
- Senha com scrypt, sessão em cookie assinado (HMAC-SHA256), `HttpOnly`, `SameSite=Strict` e `Secure` quando a requisição é HTTPS (ou `COMMAND_COOKIE_SECURE=1`). A sessão dura 12 horas e perde a validade se a senha for trocada.
- Dados do Redis exigem reautenticação: cookie `command_redis` assinado (HMAC), `HttpOnly`, `SameSite=Strict`, restrito a `/api/redis`, validade de 5 minutos e invalidado se a senha mudar. As tentativas de senha dividem o limite de 5 a cada 15 minutos. Toda leitura e exclusão vai para a auditoria (`data/command.db`) com o nome das chaves, nunca com os valores.
- Toda requisição que altera estado exige `Origin` igual ao `Host` (ou `Sec-Fetch-Site: same-origin`) e corpo `application/json`.
- Login e token de setup têm limite de 5 tentativas a cada 15 minutos por IP.
- Segredos e estado ficam em `data/` (`auth.json`, `session-secret`, `command.db`) com permissão 600. Mantenha essa pasta fora do git e fora de qualquer imagem Docker.
- O build do Next não usa `output: "standalone"`: o rastreamento de arquivos copiaria `data/` e o `.env` para o pacote. A imagem do Command deve copiar só o necessário (`.next`, `node_modules` de produção, `package.json`, `grample.manifest.json`).

## Variáveis e arquivos

| Item | Uso |
|---|---|
| `COMMAND_HOME` | pasta do Command (manifesto, config e `data/`); padrão: diretório atual |
| `GRAMPLE_DATA_DIR` | pasta de dados; padrão `data` |
| `COMMAND_SESSION_SECRET` | segredo da sessão; se ausente, é gerado em `data/session-secret` |
| `COMMAND_COOKIE_SECURE` | `1` força o atributo `Secure` no cookie |
| `GRAMPLE_ROOT`, `GRAMPLE_ROLE` | sobrescrevem `root` e `role` do `command.config.json` |
| `BACKUP_*` | credenciais do R2 e chave de criptografia (veja `BACKUP.md`) |

O `.env` do Command é carregado na inicialização. O CLI (`pnpm cli`) usa os mesmos arquivos.

## Interface

- `/login`: senha do administrador.
- `/setup`: assistente descrito acima; pode ser reaberto depois para trocar pastas ou papel.
- `/`: painel com uma carta por stack (estado, modo, containers, dependências), modo dev ou prod, inclusão de dependências e derrubada em cascata, botões subir, deploy (prod), reiniciar, trocar de modo e derrubar. Toda ação mostra primeiro o plano e as verificações; ações bloqueadas não podem ser executadas. A execução mostra os passos e o log ao vivo. O painel também mostra os watches ativos e o estado do backup, com execução manual e simulação de poda.

- **Saúde**: botão "Analisar agora" verifica Docker, stacks, cada container (healthcheck, reinícios, OOM, loop de reinício), memória e CPU, disco livre, Redis (memória, evictions, último BGSAVE), Postgres (conexões, transação longa, tamanho) e idade do último backup. Mostra primeiro o que está ruim e uma dica de correção.
- **Métricas**: gráficos de CPU e memória por container (5, 15 ou 30 min) e tabela com rede, disco e PIDs. Vêm de `docker stats`, coletado só enquanto o painel está aberto. O histórico fica na memória do servidor e some ao reiniciá-lo. 100% de CPU = um núcleo.
- **Ferramentas (pgAdmin)**: sobe e para só o serviço do profile `admin` da stack `infra`, sem mexer no resto. O serviço, o container e o endereço (porta publicada) são descobertos por `docker compose config`. Exige a stack `infra` no ar e, no servidor em produção, recusa porta publicada em todas as interfaces. "Derrubar infra" agora também remove os serviços dos profiles opcionais, para o pgAdmin não ficar órfão.
- **Redis**: começa bloqueado. A senha do administrador libera a leitura por 5 minutos; apagar pede a senha de novo. Busca por padrão (SCAN, nunca KEYS), mostra tipo, TTL e valor, e apaga só as chaves marcadas (UNLINK). Não existe FLUSHDB/FLUSHALL nem apagar por padrão.

O visual atual é funcional e neutro (claro e escuro, responsivo). Grafo de dependências e linha do tempo ficam para a fase 4.

## API

Todas as rotas (exceto as públicas) exigem a sessão. Rotas que alteram estado exigem `Origin` e JSON.

| Rota | Método | Descrição |
|---|---|---|
| `/api/auth/session` | GET | estado da sessão e da configuração (pública) |
| `/api/auth/login`, `/api/auth/logout` | POST | entrar e sair (públicas) |
| `/api/setup/admin` | POST | cria o administrador com o token de setup (pública, uma vez) |
| `/api/setup/report` | GET | diagnóstico do ambiente, Docker, rede, pastas e backup |
| `/api/setup/discover` | POST | procura stacks dentro de uma pasta |
| `/api/setup/config` | POST | grava `command.config.json` e recarrega o motor |
| `/api/setup/network` | POST | cria a rede compartilhada |
| `/api/doctor` | GET | perfil, Docker, estados e restrições |
| `/api/status` | GET | stacks com estado, watches ativos e últimos jobs |
| `/api/plan` | POST | plano e verificações de uma ação, sem executar |
| `/api/jobs` | GET, POST | histórico; iniciar uma ação (responde 202 com `jobId`) |
| `/api/jobs/{id}` | GET | job com passos e logs (`pending` logo após criar) |
| `/api/events` | GET | eventos em tempo real (SSE); aceita `?jobId=` e `Last-Event-ID` |
| `/api/backup/status`, `/sets` | GET | estado, agenda, retenção e conjuntos |
| `/api/backup/run`, `/prune` | POST | executar agora (202); simular ou aplicar a poda |
| `/api/watches` | GET | watches supervisionados e as últimas linhas |
| `/api/health` | GET | análise de saúde; `?fresh=1` ignora o cache de 10 s |
| `/api/metrics` | GET | amostras de CPU, memória, rede e disco; `?since=<ms>&limit=` |
| `/api/tools` | GET, POST | estado das ferramentas; `{ id, action: "start" \| "stop" }` (202) |
| `/api/redis/session` | GET | estado do acesso ao Redis (bloqueado ou não) |
| `/api/redis/unlock`, `/lock` | POST | `{ password }` libera por 5 min; bloqueia agora |
| `/api/redis/keys` | GET | `?pattern=&cursor=&limit=` (exige desbloqueio) |
| `/api/redis/key` | GET | `?name=` valor e TTL (exige desbloqueio) |
| `/api/redis/delete` | POST | `{ keys, password }` (exige desbloqueio e a senha de novo) |

Corpo de `/api/plan` e `/api/jobs`: `{ kind: "up" | "deploy" | "down" | "restart" | "switch-mode", stacks: "all" | string[], mode: "dev" | "prod", withDeps?, withDependents?, profiles?, removeVolumes? }`.

## Manutenção

Duas versões, acionadas em **Operações → Manutenção** (pedem a senha do administrador):

- **Frontend** (`frontend`): o serviço do frontend é trocado por uma página estática na mesma porta, com `compose.maintenance.yml`. Backend, gl, Postgres e Redis continuam no ar. Como o backend não é publicado fora da rede interna, não há acesso direto a ele.
- **Completa** (`full`): antes de qualquer parada, roda um backup (no servidor, sem backup configurado a ação é recusada). Depois troca o frontend pela página "sem conexão" (`compose.offline.yml`), derruba gl, backend e a stack `infra` (Postgres, PgBouncer, Redis, pgAdmin). O OpenResty continua no ar e, quando o upstream falha, mostra a página padrão de indisponível (já configurada no edge: `openresty/offline/` e o `include` nos blocos públicos).

A saída restaura a ordem inversa (infra, backend, gl) e só depois troca a página do frontend. Enquanto a manutenção estiver ativa, as stacks envolvidas não podem ser subidas ou derrubadas por nenhuma ação do painel (o bloqueio aparece no plano). Falhas ficam registradas no estado; "Sair da manutenção" tenta restaurar de novo e é idempotente.

Configuração no `grample.manifest.json`:

```json
"maintenance": {
  "page": "frontend",
  "files": { "maintenance": ["compose.maintenance.yml"], "offline": ["compose.offline.yml"] },
  "fullStop": ["gl", "backend", "infra"]
}
```

`fullStop` é a ordem de parada: consumidores primeiro. Os arquivos de manutenção não devem incluir o `compose.base.yml`, para que a página não receba o `.env`.

Domínios personalizados (gl-server): com o Redis fora do ar, respondem 503 com a página de indisponível, e não 404 "domínio não configurado". O 404 continua valendo quando o domínio realmente não existe.

Limitações conhecidas: a manutenção não espera o gl-server esvaziar as filas no Redis (ele recebe SIGTERM e para, então um job em voo pode ficar pendente); o pgAdmin não volta sozinho na saída, precisa ser subido de novo pelo painel; e o trecho do edge também mostra a página para 502/503/504 vindos do próprio app.

Endpoints: `GET /api/maintenance` (estado e configuração) e `POST /api/maintenance` com `{ action: "on" | "off", scope?: "frontend" | "full", password }`, que responde 202 com o `jobId` e os passos.

## Redis, ferramentas e saúde: configuração

`command.config.json`:

```json
"redis": { "enabled": true, "db": 0, "protectedPrefixes": [], "maxDeleteKeys": 200 }
```

- `container`: padrão `backup.redisContainer` (`grample-redis`). A senha vem de `REDIS_PASSWORD` dentro do próprio container, como no backup, e nunca aparece na linha de comando.
- `protectedPrefixes`: chaves que começam com algum destes prefixos não podem ser apagadas pelo painel (e nada é apagado se uma delas estiver na seleção). Liste aqui o que o edge ou o backend precisam para funcionar.
- `maxDeleteKeys`: máximo por operação.

`grample.manifest.json`, na raiz: `"tools": [{ "id", "label", "stack", "profile", "service?", "url?" }]`. O `profile` precisa estar em `optionalProfiles` da stack. Se `service` for omitido, procura pelo `id` entre os serviços do profile.

O Postgres é sondado com as variáveis `POSTGRESQL_USERNAME`, `POSTGRESQL_PASSWORD` e `POSTGRESQL_DATABASE` do próprio container (as mesmas do backup).

## Eventos (SSE)

Evento `engine`, com `id` incremental e dados JSON: `job.started`, `step.started`, `step.log`, `step.finished` e `job.finished` (este traz `findings` quando o job é bloqueado). O servidor guarda os últimos 1000 eventos e reenvia o que faltou quando o navegador reconecta. Há um batimento a cada 15 segundos e o cabeçalho `X-Accel-Buffering: no` para proxies nginx e OpenResty.

## Operação

- Os `watch` iniciados pelo painel vivem no processo do servidor. Ao receber `SIGTERM` ou `SIGINT` o Command encerra os watches (os containers continuam). Se o servidor cair à força, a próxima subida reaproveita watches órfãos como descrito em `ENGINE.md`.
- O backup agendado liga sozinho no servidor (papel `server`) e, em desenvolvimento, só com `backup.scheduleOnDev`. O prefixo no bucket é `prod/` ou `dev/` conforme o papel.
- Jobs que estavam em execução quando o processo caiu aparecem como `interrupted`.

## Validação

- 239 testes automatizados, incluindo as rotas da API chamadas diretamente (autenticação, CSRF, limite de tentativas, setup, jobs, SSE, backup).
- `next build` e `next start` reais, com um `docker` simulado: setup com token, login, bloqueio de requisição sem `Origin`, relatório, descoberta de pastas, configuração, plano, job com eventos por SSE, páginas protegidas e reinício do servidor com a sessão e o histórico preservados.
- `next dev` real: a inicialização imprime o token e a página de login redireciona para `/setup`.
- Interface dirigida no Chromium (setup completo, painel, plano, execução de job, login com erro, tema escuro e celular) sem erros de console além do esperado.
- O build do Next emite avisos sobre acesso dinâmico a arquivos (rastreamento do Turbopack). São inofensivos sem `standalone`.

## Limitações e próximos passos

- Não foi testado contra um Docker real na interface web, nem no Windows. O primeiro teste real é `pnpm dev`, o `/setup` e um `Subir` com `--mode dev`.
- Fase 3b: Dockerfile e compose do próprio Command (com `docker.sock` e o mesmo caminho de `/apps` dentro e fora do container), guia de migração do Command na VPS e autoatualização sem derrubar o job em andamento.
- Fase 4: grafo de dependências ao vivo, métricas reais (CPU, memória, disco), linha do tempo de deploys, terminal de logs por container e a identidade visual definitiva.
- Um único administrador, sem 2FA. Troca de senha ainda não tem tela.
