import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppController } from './app.controller.js';
import { WagerTransactionStatus } from './domain/wager-transaction.js';
import { WageringService } from './wagering/wagering.service.js';

describe('AppController', () => {
  let controller: AppController;
  const wagering = {
    createWallet: vi.fn(),
    getWallet: vi.fn(),
    getLedger: vi.fn(),
    reconcile: vi.fn(),
    submit: vi.fn(),
    getTransaction: vi.fn(),
    getTransactionByExternalId: vi.fn(),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [{ provide: WageringService, useValue: wagering }],
    }).compile();

    controller = module.get<AppController>(AppController);
  });

  it('requires an idempotency key before submitting a wager', async () => {
    await expect(
      controller.submitTransaction(undefined, {}, { status: vi.fn() } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(wagering.submit).not.toHaveBeenCalled();
  });

  it('returns accepted status for a transaction waiting on a reference', async () => {
    wagering.submit.mockResolvedValue({
      transactionId: 'transaction-1',
      status: WagerTransactionStatus.PendingReference,
      balance: { amount: '100.00', currency: 'BRL' },
      idempotentReplay: false,
    });
    const response = { status: vi.fn() };

    const result = await controller.submitTransaction(
      'provider:external-1',
      {
        providerId: 'provider',
        externalTransactionId: 'external-1',
        playerId: 'player-1',
        walletId: 'wallet-1',
        roundId: 'round-1',
        gameId: 'game-1',
        kind: 'ROLLBACK',
        money: { amount: '5.00', currency: 'BRL' },
        referenceExternalTransactionId: 'bet-1',
      },
      response as never,
    );

    expect(response.status).toHaveBeenCalledWith(202);
    expect(result.status).toBe(WagerTransactionStatus.PendingReference);
    expect(wagering.submit).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'provider:external-1' }),
    );
  });
});
