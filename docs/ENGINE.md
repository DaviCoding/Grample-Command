# Grample Command: motor (fase 2)

Motor sem interface: lê o manifesto das stacks, detecta o ambiente, valida tudo antes de agir, monta o plano de execução na ordem certa e executa com jobs, locks e auditoria. Hoje é usado pelo CLI. Nas fases 3 e 4 o Next.js usa o mesmo código (`src/engine`).

## Rodar

```bash
pnpm install
pnpm test
pnpm typecheck
pnpm cli doctor
```

Requer Node 22.13 ou superior (o armazenamento usa o `node:sqlite` embutido, sem dependência nativa).

## CLI

```bash
pnpm cli doctor
pnpm cli graph
pnpm cli status
pnpm cli plan up backend --with-deps --mode dev
pnpm cli up infra edge --mode dev
pnpm cli up backend frontend --with-deps --mode dev
pnpm cli deploy backend --with-deps --mode prod
pnpm cli down infra --with-dependents
pnpm cli switch backend --mode prod
pnpm cli up infra --profile admin
pnpm cli jobs
pnpm cli backup status
```

- `plan` mostra restrições e passos sem executar.
- Sem `--mode`, usa o modo usual do perfil: `prod` no servidor, `dev` em máquina de desenvolvimento.
- Com `--mode dev`, as stacks com `watch` sobem com `docker compose watch`. O CLI fica ligado até `Ctrl+C`, que encerra o watch (toda a árvore de processos) e mantém os containers. Veja "Watch em modo dev".
- Por padrão o progresso do BuildKit (`#7 ...`) é ocultado; erros e avisos aparecem. `--verbose` mostra tudo. Linhas de um watch que continuam chegando durante outro passo vêm com o prefixo `[stack]`.
- Códigos de saída: 0 ok, 1 falhou, 2 bloqueado ou uso inválido, 3 outra operação em andamento.

## Configuração (`command.config.json`)

| Campo | Uso |
|---|---|
| `root` | pasta que contém as stacks (também `GRAMPLE_ROOT` ou `--root`) |
| `dirs` | caminho de cada stack quando difere do manifesto (relativo a `root` ou absoluto) |
| `role` | `dev` ou `server` (também `GRAMPLE_ROLE` ou `--role`) |
| `allowDevOnServer` | libera modo dev no servidor, com aviso (também `GRAMPLE_ALLOW_DEV_ON_SERVER=1`) |
| `dataDir` | pasta do SQLite (`data/command.db`, também `GRAMPLE_DATA_DIR`) |

Modelo em `command.config.example.json`. Use barras normais nos caminhos, inclusive no Windows.

## Manifesto (`grample.manifest.json`)

| Campo da stack | Significado |
|---|---|
| `dir`, `project`, `files.dev/prod` | pasta, nome do projeto Compose e arquivos por modo |
| `containers` | containers que definem o estado e a saúde da stack |
| `oneShot` | serviços que rodam e terminam (ex.: `migrate`); seus logs são coletados se o `up` falhar |
| `optionalProfiles` | profiles do Compose que podem ser ligados (`--profile`) |
| `dependsOn` | `hard` bloqueia, `soft` só avisa; `containers` restringe a quais containers da dependência |
| `watch` | stack com `develop.watch` (usa `compose watch` em dev) |
| `stateful` | guarda dados: volumes externos obrigatórios em produção e remoção de volumes bloqueada |
| `requiredEnv` | chaves que precisam estar preenchidas no `.env` |
| `publicPorts` | portas que podem ser publicadas em todas as interfaces no servidor |
| `healthTimeoutSec` | prazo para a stack ficar saudável |
| `sharedEnv` (raiz) | chave que deve ser idêntica entre stacks, com tamanho mínimo opcional |

O manifesto é validado ao carregar: ids e containers únicos, dependências existentes, container citado pertencente à stack, ciclo de dependências duras e pasta fora de `root`.

## Perfis de ambiente

| Perfil | Quando | Modos |
|---|---|---|
| `linux-server` | Linux fora do WSL (papel detectado) | só `prod` |
| `linux-dev`, `wsl-dev`, `windows-dev`, `macos-dev` | papel `dev` | `dev`, e `prod` com aviso |

Linux sem WSL é tratado como servidor por segurança. Em uma máquina Linux de desenvolvimento, defina `role: "dev"`. O `doctor` mostra se o papel foi detectado ou definido.

## Verificações (guards)

Rodam antes de qualquer ação. Bloqueio impede a execução; aviso apenas informa.

| Guard | Ações | Resultado |
|---|---|---|
| `os-profile` | up, deploy, restart, switch | bloqueia modo não permitido; avisa modo incomum |
| `docker-available` | todas | bloqueia sem CLI, daemon ou Compose v2; exige 2.22 se houver watch em dev |
| `network-exists` | up, deploy, restart, switch | bloqueia se a rede não existe |
| `stack-files` | up, deploy, restart, switch, down | bloqueia pasta ou arquivo compose ausente (no `down`, só se a stack existe) |
| `compose-valid` | up, deploy, restart, switch | bloqueia se `docker compose config` falha |
| `env-required` | up, deploy, restart, switch | bloqueia `.env` ausente ou chave obrigatória vazia; avisa chaves do `.env.example` ausentes |
| `shared-env` | up, deploy, restart, switch | bloqueia token ausente nas stacks alvo, divergente ou curto (sem exibir valores) |
| `mode-exclusive` | up, deploy, restart | bloqueia subir em um modo com a stack rodando em outro |
| `deps-healthy` | up, deploy, restart, switch | bloqueia dependência dura fora do ar; avisa dependência mole |
| `dependents-stopped` | down | bloqueia derrubar com dependente duro rodando; avisa dependente mole |
| `ports-public` | up, deploy, restart, switch | no servidor em prod, bloqueia porta publicada em todas as interfaces fora de `publicPorts` |
| `volumes-external` | up, deploy, restart, switch | em prod, bloqueia volume externo inexistente; avisa volume de dados não externo |
| `destructive-volumes` | down | bloqueia `--volumes` em stack com dados e no servidor |
| `disk-space` | up, deploy, switch | bloqueia abaixo de 5 GB livres; avisa abaixo de 10 GB |
| `backup-recent` | up, deploy, switch | no servidor em prod, com stack que tem migração: bloqueia sem backup recente (veja `BACKUP.md`) |

## Plano e execução

- A ordem usa as dependências duras como obrigatórias e as moles quando não geram ciclo. O `down` usa a ordem inversa.
- Passos: `compose-up`, `compose-watch`, `compose-down`, `compose-restart`, `wait-healthy`, `stop-watch`. O `switch-mode` derruba no modo atual (em ordem inversa) e sobe no novo.
- `wait-healthy` lê `docker inspect`. Falha na hora se o container não existe, encerrou, está `unhealthy` ou reinicia em loop; falha no prazo se continua `starting`.
- Falhou um passo: os seguintes ficam `skipped` e o job termina como `failed`.
- Um job por stack: um segundo pedido recebe `locked`.
- Cada job grava passos, logs (últimos 20 mil caracteres por passo) e auditoria em `data/command.db`. Jobs que estavam rodando quando o processo caiu são marcados como `interrupted` na próxima abertura.
- Eventos em tempo real (`EventBus`): `job.started`, `step.started`, `step.log`, `step.finished`, `job.finished`. A interface da fase 4 consumirá esses eventos por SSE.
- Comandos externos rodam sem shell (`spawn` com argumentos separados), então caminhos com espaços e caracteres especiais não são interpretados.

## Validação

- 194 testes automatizados com Docker, sistema de arquivos e R2 simulados: grafo, manifesto, detecção de SO (Windows, macOS, Linux, container, WSL), os 15 guards, planejador, executor (sucesso, falha, timeout, unhealthy, loop de reinício, lock, watch, troca de modo), store, shell e todo o módulo de backup (fuso, retenção, criptografia, R2, serviço, agendador).
- Teste ponta a ponta do CLI contra um `docker` simulado: `plan`, `up`, `status`, bloqueio por dependente, `down --with-dependents`, bloqueio de dev no servidor e `switch`.
- Não testado contra Docker real nem no Windows. O primeiro uso real é o `pnpm cli doctor`, seguido de `plan` e só depois `up`.

## Watch em modo dev

- O watch é um processo supervisionado pelo CLI. `Ctrl+C` e `down` encerram a árvore inteira: `taskkill /T /F` no Windows e o grupo de processos no Linux e macOS. Isso importa porque no Windows o `docker.exe` cria o `docker-compose.exe` como filho, e matar só o pai deixa o plugin vivo segurando o bloqueio do projeto.
- Se o Compose responder "cannot take exclusive lock … is still running", o Command procura processos do Docker (executável `docker`, `docker-compose` ou `com.docker.cli`) com `compose -p <projeto> … watch`. Os que não têm processo pai vivo são considerados órfãos de uma execução anterior: são encerrados e o watch é iniciado de novo, uma vez. O watch que o próprio Command acabou de iniciar é ignorado na busca.
- Se o watch encontrado tem processo pai vivo (por exemplo, outro terminal do Command), nada é encerrado e a mensagem informa o PID e o comando `pnpm cli down <stack>`.
- A recuperação vale tanto na hora de iniciar quanto durante a espera de saúde, porque o Compose pode demorar para acusar o lock em uma máquina ocupada. Ela é tentada uma vez por espera.
- O CLI encerra os watches que iniciou quando o comando falha, quando o `Ctrl+C` chega durante a execução e ao sair. Os watches só vivem enquanto o CLI vive; por isso suba todos os serviços com watch em um único comando (por exemplo `up backend frontend renderer --with-deps --mode dev`). Um serviço de longa duração que mantém os watches é o objetivo da fase 3.
- `down` encerra todos os watches do projeto, inclusive órfãos, e só os do projeto.
- Em modo dev a espera de saúde tolera container antigo parado ou ausente enquanto o watch está construindo a imagem. Ela falha na hora se o watch encerra, e ao estourar o prazo mostra as últimas linhas do watch. O prazo mínimo é de 10 minutos, para cobrir o primeiro build.

## Backup

Backup do Postgres e do Redis para o Cloudflare R2, com retenção diária, semanal e mensal e exclusão automática do que expira. Detalhes, configuração do bucket e restauração em `docs/BACKUP.md`.

## Limitações e próximos passos

- O watch é supervisionado pelo CLI. Se o terminal for fechado à força, o watch pode ficar órfão. Na próxima execução o Command o reaproveita (veja "Watch em modo dev").
- O encerramento por `taskkill` no Windows está coberto por teste de montagem do comando, mas ainda não foi exercitado em um Windows real.
- `node:sqlite` ainda é marcado como experimental no Node. O script `pnpm cli` já oculta esse aviso.
- Guards ainda não implementados: Redis vazio com domínios ativos, `NODE_ENV` do `.env` coerente com o modo.
- Fase 3: `/setup` (detecção, criação da rede, adoção das stacks existentes), integração com o Next.js (`instrumentation.ts`, rotas SSE) e autoatualização do Command.
