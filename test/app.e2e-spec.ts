import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { randomUUID } from 'node:crypto';
import { AppModule } from './../src/app.module.js';

const integration = process.env.RUN_INTEGRATION_TESTS === '1' ? describe : describe.skip;

integration('Wagering API (PostgreSQL integration)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    process.env.SQS_WORKERS_ENABLED = 'false';
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.listen(0);
    console.log('e2e server', app.getHttpServer().listening, app.getHttpServer().address());
  });

  afterAll(async () => {
    await app?.close();
  });

  it('deduplicates 50 simultaneous submissions and keeps ledger reconciliation exact', async () => {
    console.log('before health');
    await request(app.getHttpServer())
      .get('/health/live')
      .timeout({ response: 3000 })
      .expect(200);
    console.log('after health');
    const playerId = randomUUID();
    const wallet = await request(app.getHttpServer())
      .post('/wallets')
      .timeout({ response: 3000 })
      .send({
        playerId,
        initialBalance: { amount: '100.00', currency: 'BRL' },
      })
      .expect(201);

    const key = `${randomUUID()}:bet-1`;
    const wager = {
      providerId: 'integration-provider',
      externalTransactionId: `bet-${randomUUID()}`,
      playerId,
      walletId: wallet.body.id,
      roundId: 'round-1',
      gameId: 'integration-game',
      kind: 'BET',
      money: { amount: '20.00', currency: 'BRL' },
    };
    const submissions = await Promise.all(
      Array.from({ length: 50 }, () =>
        request(app.getHttpServer())
          .post('/wagering/transactions')
          .set('Idempotency-Key', key)
          .send(wager),
      ),
    );

    expect(submissions.every((response) => response.status === 201)).toBe(true);
    expect(
      submissions.filter((response) => response.body.idempotentReplay).length,
    ).toBe(49);
    expect(
      new Set(submissions.map((response) => response.body.transactionId)).size,
    ).toBe(1);

    const [currentWallet, ledger, reconciliation] = await Promise.all([
      request(app.getHttpServer()).get(`/wallets/${wallet.body.id}`),
      request(app.getHttpServer()).get(`/wallets/${wallet.body.id}/ledger`),
      request(app.getHttpServer()).post(
        `/wallets/${wallet.body.id}/reconciliation`,
      ),
    ]);
    expect(currentWallet.body.balance.amount).toBe('80.00');
    expect(ledger.body.entries).toHaveLength(2);
    expect(reconciliation.body.consistent).toBe(true);
  });

  it('allows only one of two simultaneous wagers that compete for the same balance', async () => {
    const playerId = randomUUID();
    const wallet = await request(app.getHttpServer())
      .post('/wallets')
      .send({
        playerId,
        initialBalance: { amount: '100.00', currency: 'BRL' },
      })
      .expect(201);
    const makeWager = (externalTransactionId: string) => ({
      providerId: 'integration-provider',
      externalTransactionId,
      playerId,
      walletId: wallet.body.id,
      roundId: 'round-2',
      gameId: 'integration-game',
      kind: 'BET',
      money: { amount: '80.00', currency: 'BRL' },
    });

    const results = await Promise.all([
      request(app.getHttpServer())
        .post('/wagering/transactions')
        .timeout({ response: 3000 })
        .set('Idempotency-Key', randomUUID())
        .send(makeWager(`bet-${randomUUID()}`)),
      request(app.getHttpServer())
        .post('/wagering/transactions')
        .timeout({ response: 3000 })
        .set('Idempotency-Key', randomUUID())
        .send(makeWager(`bet-${randomUUID()}`)),
    ]);

    expect(results.map((result) => result.status).sort((a, b) => a - b)).toEqual([
      201,
      422,
    ]);
    expect(
      results.filter(
        (result) => result.body.status === 'PROCESSED',
      ),
    ).toHaveLength(1);
    expect(
      results.find((result) => result.status === 422)?.body.failureCode,
    ).toBe('INSUFFICIENT_FUNDS');

    const [currentWallet, ledger, reconciliation] = await Promise.all([
      request(app.getHttpServer()).get(`/wallets/${wallet.body.id}`),
      request(app.getHttpServer()).get(`/wallets/${wallet.body.id}/ledger`),
      request(app.getHttpServer()).post(
        `/wallets/${wallet.body.id}/reconciliation`,
      ),
    ]);
    expect(currentWallet.body.balance.amount).toBe('20.00');
    expect(ledger.body.entries).toHaveLength(2);
    expect(reconciliation.body.consistent).toBe(true);
  });
});
