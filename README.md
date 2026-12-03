# Jungle Wagering Processor

Serviço financeiro para processar operações de provedores de jogos (`BET`,
`WIN`, `LOSS`, `REFUND` e `ROLLBACK`) com PostgreSQL, NestJS, Bun, MikroORM e
AWS SQS.

## Requisitos

- Bun 1.x
- Docker Compose

## Executar localmente

```powershell
Copy-Item .env.example .env
bun install
docker compose up -d postgres localstack localstack-init
bun run start:dev
```

As migrations versionadas são aplicadas automaticamente durante a inicialização.
O arquivo `.env.example` aponta o processo local para PostgreSQL e LocalStack.
`SQS_WORKERS_ENABLED=false` pode ser definido para executar apenas a API.

## API

| Método | Endpoint | Descrição |
|---|---|---|
| `POST` | `/wallets` | Cria wallet e lançamento `OPENING` opcional |
| `GET` | `/wallets/:walletId` | Consulta saldo e versão |
| `GET` | `/wallets/:walletId/ledger?cursor=&limit=50` | Ledger paginado |
| `POST` | `/wallets/:walletId/reconciliation` | Compara saldo armazenado ao ledger |
| `POST` | `/wagering/transactions` | Submete uma operação; exige `Idempotency-Key` |
| `GET` | `/wagering/transactions/:transactionId` | Consulta por ID interno |
| `GET` | `/providers/:providerId/wagering/transactions/:externalTransactionId` | Consulta por ID externo |
| `GET` | `/health/live` | Liveness |
| `GET` | `/health/ready` | PostgreSQL e SQS |
| `GET` | `/metrics` | Métricas Prometheus por instância |

O dinheiro é recebido como decimal string, por exemplo
`{ "amount": "25.00", "currency": "BRL" }`. A API responde com:

- `400` para entrada inválida;
- `404` para wallet ou transação inexistente;
- `409` para conflito de idempotência ou wallet duplicada;
- `422` para rejeição de regra de negócio, com `failureCode`;
- `202` enquanto uma operação aguarda sua referência;
- `503` para indisponibilidade de dependências identificada no readiness.

## Testes e validação

```powershell
bun run test
bun run build
bun run lint
```

Os testes que dependem de PostgreSQL real são opt-in:

```powershell
$env:RUN_INTEGRATION_TESTS = "1"
$env:SQS_WORKERS_ENABLED = "false"
bun run test:e2e
```

Antes, inicie `postgres`, `localstack` e `localstack-init` com Docker Compose.
Os testes de integração exercitam 50 submissões idempotentes paralelas e duas
apostas concorrentes disputando o mesmo saldo.

## Decisões e limitações

Consulte [ARCHITECTURE.md](./ARCHITECTURE.md) para locks, idempotência,
inbox/outbox, retry de referências, autenticação e limitações conhecidas.
