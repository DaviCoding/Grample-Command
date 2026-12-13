# Backup para o Cloudflare R2

O Command faz backup do Postgres e do Redis, envia para o bucket `database-backups` e aplica a retenção apagando o que sair da janela. O motor, o CLI e a verificação em produção usam o mesmo código.

## O que é salvo

Cada execução gera um conjunto com a mesma data/hora (UTC) no nome:

| Arquivo | Conteúdo |
|---|---|
| `postgres.dump` | `pg_dump -Fc` do banco (formato custom, já comprimido) |
| `globals.sql` | `pg_dumpall --globals-only`: roles e senhas (hashes), necessárias para restaurar com as permissões |
| `redis.rdb` | snapshot do Redis (roteamento de domínios e certificados do SSL automático) |
| `manifest.json` | tamanhos, `sha256` de cada arquivo, host e se está criptografado |

O `manifest.json` é enviado por último. Conjunto sem manifesto é considerado incompleto, nunca é usado em verificação e é apagado pela retenção depois de 24 h. Para não salvar o Redis, use `"redisContainer": null` na configuração.

Os dumps rodam dentro dos containers (`docker exec`), usando as variáveis que já existem neles (`POSTGRESQL_*`, `REDIS_PASSWORD`). Nenhuma senha passa pelo host ou pela linha de comando.

## Estrutura no bucket

```
daily/20261204T060000Z/{postgres.dump,globals.sql,redis.rdb,manifest.json}
weekly/20261130T060000Z/...
monthly/20261101T060000Z/...
```

O Command só lê e apaga chaves nesse formato; qualquer outro objeto do bucket é ignorado.

## Ambientes separados

Tudo fica sob um prefixo que depende do papel do ambiente: `prod/` no servidor e `dev/` em máquina de desenvolvimento (por exemplo `prod/daily/20261204T060000Z/...`). Assim um backup feito na sua máquina nunca entra na retenção do servidor nem ocupa o lugar do semanal ou do mensal de produção. Para usar outro prefixo, defina `backup.prefix` no `command.config.json` (`""` usa a raiz do bucket).

O agendador diário só liga sozinho no servidor. Em desenvolvimento ele fica desligado, a menos que `backup.scheduleOnDev` seja `true`; o `backup run` manual continua disponível.

Conjuntos enviados antes dessa separação, na raiz do bucket (`daily/`, `weekly/`, `monthly/`), não são vistos pela ferramenta. Exclua-os pelo painel do R2.

## Retenção

| Camada | Frequência | Retenção | Como é criada |
|---|---|---|---|
| Diário | 1 por dia | 7 dias | todo backup vai para `daily/` |
| Semanal | 1 por semana | 4 semanas | o primeiro backup bem-sucedido de cada semana ISO (segunda a domingo) é copiado para `weekly/` |
| Mensal | 1 por mês | 12 meses | o primeiro backup bem-sucedido de cada mês é copiado para `monthly/` |

As cópias são feitas no próprio R2 (`CopyObject`), sem novo envio. Dia, semana e mês seguem o fuso configurado (`America/Recife` por padrão).

Regras de exclusão, aplicadas após cada backup bem-sucedido:

- Só apaga depois de um envio completo. Se o backup falhar, nada é apagado.
- A retenção conta períodos que têm backup (7 dias, 4 semanas, 12 meses mais recentes), não a idade em calendário. Se o servidor ficar parado por semanas, o histórico existente não é apagado.
- Vários backups no mesmo dia: fica só o mais recente daquele dia.
- O backup completo mais recente nunca é apagado.
- Chaves fora do padrão do Command nunca são tocadas.

## Configuração do R2

1. No painel da Cloudflare, vá em R2 e crie o bucket `database-backups`.
2. Em "Manage R2 API Tokens", crie um token com permissão **Object Read & Write** restrita a esse bucket. Use um token só para backup, separado do que o backend usa para uploads.
3. Copie o Account ID, o Access Key ID e o Secret Access Key (o secret aparece uma única vez).
4. Preencha no `.env` do Command (modelo em `.env.example`):

```
BACKUP_R2_ACCOUNT_ID=
BACKUP_R2_ACCESS_KEY_ID=
BACKUP_R2_SECRET_ACCESS_KEY=
BACKUP_R2_BUCKET=database-backups
BACKUP_ENCRYPTION_KEY=
```

O bloco `backup` do `command.config.json` controla agenda, retenção e containers (modelo em `command.config.example.json`). Os valores padrão já são os combinados: 03:00, 7/4/12.

## Criptografia (opcional)

Com `BACKUP_ENCRYPTION_KEY` definida, cada arquivo é criptografado com AES-256-GCM antes de sair da máquina e vai para o bucket como `*.enc`. Quem obtiver o token do R2 não consegue ler os dados.

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Guarde essa chave em um gerenciador de senhas **fora da VPS**. Sem ela os backups criptografados não podem ser recuperados. O `download` e o `verify` descriptografam automaticamente quando a chave está definida.

## Comandos

```bash
pnpm cli backup status
pnpm cli backup run
pnpm cli backup run --no-prune
pnpm cli backup list
pnpm cli backup prune --dry-run
pnpm cli backup prune
pnpm cli backup verify
pnpm cli backup verify weekly/20261130T060000Z
pnpm cli backup download latest --out ./restore
pnpm cli backup daemon
```

- `verify` baixa o conjunto, confere o `sha256` de cada arquivo contra o manifesto e lista o índice do dump com `pg_restore -l` dentro do container do Postgres. Não restaura nada.
- `daemon` mantém o agendador em primeiro plano. Se o processo estiver desligado no horário, o backup roda assim que ele voltar. Após uma falha, tenta de novo a cada `retryMinutes` (15).
- Alternativa com cron do servidor: uma linha diária chamando `pnpm cli backup run` no horário desejado, ajustado ao fuso do servidor.
- Códigos de saída do `run`: 0 ok, 1 falhou, 3 já havia um backup em andamento.

## Trava antes de migrar em produção

No servidor, em modo `prod`, qualquer `up`, `deploy` ou `switch` que inclua uma stack com migração (`oneShot`, hoje o backend) exige um backup bem-sucedido nas últimas `requireRecentHours` (26 h). Sem backup recente a execução é bloqueada com a dica `pnpm cli backup run`. `requireRecentHours: 0` desliga a trava. Se o backup estiver habilitado mas sem credenciais, aparece só um aviso.

## Restaurar

Sempre ensaie primeiro em um Postgres descartável (veja o runbook de migração). Para produção, em janela de manutenção e com o backend parado:

```bash
pnpm cli backup download latest --out ./restore

docker exec -i grample-postgres sh -c 'PGPASSWORD="$POSTGRESQL_PASSWORD" psql -h 127.0.0.1 -U "$POSTGRESQL_USERNAME" -d postgres' < restore/globals.sql

docker exec -i grample-postgres sh -c 'PGPASSWORD="$POSTGRESQL_PASSWORD" pg_restore -h 127.0.0.1 -U "$POSTGRESQL_USERNAME" -d "$POSTGRESQL_DATABASE" --clean --if-exists' < restore/postgres.dump
```

- Erros "already exists" do `globals.sql` para a role `postgres` são esperados.
- Em um banco descartável sem as roles, use `--no-owner --no-privileges` no `pg_restore`.
- Redis: pare o container, apague `/data/appendonlydir` no volume, copie `redis.rdb` para `/data/dump.rdb` e suba de novo. Com `appendonly yes`, o Redis ignora o RDB se os arquivos AOF ainda existirem.

## Limites conhecidos

- Cada arquivo é enviado em uma única requisição (limite de 5 GB do `PutObject`). Para bancos maiores será preciso envio em partes.
- O backup é lógico (`pg_dump`), não incremental: cada execução envia o banco inteiro.
- O Command (servidor web) liga o agendador sozinho quando o papel é servidor. O `daemon` do CLI e o cron continuam disponíveis para quem não roda o Command como serviço.
- Testado contra um servidor S3 simulado (assinatura, envio, listagem paginada, cópia, exclusão e download pelo SDK da AWS) e contra um Docker simulado. Ainda não foi testado contra o R2 real: a primeira execução deve ser `backup run`, seguida de `backup list` e `backup verify`.
