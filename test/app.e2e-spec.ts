import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AppModule } from './../src/app.module.js';

interface ApiResponse {
  status: number;
  body: Record<string, unknown>;
}

const integration = process.env.RUN_INTEGRATION_TESTS === '1' ? describe : describe.skip;

integration('Wagering API (PostgreSQL integration)', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    process.env.SQS_WORKERS_ENABLED = 'false';
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    if (address === null || typeof address === 'string') {
      throw new Error('Test HTTP server did not bind to a TCP port');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('deduplicates 50 simultaneous submissions and keeps ledger reconciliation exact', async () => {
    const health = await send('GET', '/health/live');
    expect(health.status).toBe(200);

    const playerId = randomUUID();
    const wallet = await send('POST', '/wallets', {
      playerId,
      initialBalance: { amount: '100.00', currency: 'BRL' },
    });
    expect(wallet.status).toBe(201);
    const walletId = String(wallet.body.id);

    const key = `${randomUUID()}:bet-1`;
    const wager = {
      providerId: 'integration-provider',
      externalTransactionId: `bet-${randomUUID()}`,
      playerId,
      walletId,
      roundId: 'round-1',
      gameId: 'integration-game',
      kind: 'BET',
      money: { amount: '20.00', currency: 'BRL' },
    };
    const submissions = await Promise.all(
      Array.from({ length: 50 }, () =>
        send('POST', '/wagering/transactions', wager, key),
      ),
    );

    expect(submissions.every((response) => response.status === 201)).toBe(true);
    expect(
      submissions.filter((response) => response.body.idempotentReplay === true)
        .length,
    ).toBe(49);
    expect(
      new Set(submissions.map((response) => response.body.transactionId)).size,
    ).toBe(1);

    const [currentWallet, ledger, reconciliation] = await Promise.all([
      send('GET', `/wallets/${walletId}`),
      send('GET', `/wallets/${walletId}/ledger`),
      send('POST', `/wallets/${walletId}/reconciliation`),
    ]);
    expect(
      (currentWallet.body.balance as { amount: string }).amount,
    ).toBe('80.00');
    expect(ledger.body.entries).toHaveLength(2);
    expect(reconciliation.body.consistent).toBe(true);
  });

  it('allows only one of two simultaneous wagers that compete for the same balance', async () => {
    const playerId = randomUUID();
    const wallet = await send('POST', '/wallets', {
      playerId,
      initialBalance: { amount: '100.00', currency: 'BRL' },
    });
    expect(wallet.status).toBe(201);
    const walletId = String(wallet.body.id);
    const makeWager = (externalTransactionId: string) => ({
      providerId: 'integration-provider',
      externalTransactionId,
      playerId,
      walletId,
      roundId: 'round-2',
      gameId: 'integration-game',
      kind: 'BET',
      money: { amount: '80.00', currency: 'BRL' },
    });

    const results = await Promise.all([
      send(
        'POST',
        '/wagering/transactions',
        makeWager(`bet-${randomUUID()}`),
        randomUUID(),
      ),
      send(
        'POST',
        '/wagering/transactions',
        makeWager(`bet-${randomUUID()}`),
        randomUUID(),
      ),
    ]);

    expect(results.map((result) => result.status).sort((a, b) => a - b)).toEqual([
      201,
      422,
    ]);
    expect(
      results.filter((result) => result.body.status === 'PROCESSED'),
    ).toHaveLength(1);
    expect(
      results.find((result) => result.status === 422)?.body.failureCode,
    ).toBe('INSUFFICIENT_FUNDS');

    const [currentWallet, ledger, reconciliation] = await Promise.all([
      send('GET', `/wallets/${walletId}`),
      send('GET', `/wallets/${walletId}/ledger`),
      send('POST', `/wallets/${walletId}/reconciliation`),
    ]);
    expect(
      (currentWallet.body.balance as { amount: string }).amount,
    ).toBe('20.00');
    expect(ledger.body.entries).toHaveLength(2);
    expect(reconciliation.body.consistent).toBe(true);
  });

  async function send(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<ApiResponse> {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const responseBody = await response.json();
    return {
      status: response.status,
      body: responseBody as Record<string, unknown>,
    };
  }
});
