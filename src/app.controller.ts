import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { Money } from './domain/money.js';
import {
  WagerTransactionKind,
  WagerTransactionStatus,
} from './domain/wager-transaction.js';
import { WageringService, SubmitWagerInput } from './wagering/wagering.service.js';

@Controller()
export class AppController {
  constructor(private readonly wagering: WageringService) {}

  @Post('wallets')
  createWallet(@Body() body: unknown) {
    const data = record(body);
    const playerId = requiredString(data.playerId, 'playerId');
    const initialBalance = moneyProps(data.initialBalance, 'initialBalance');
    try {
      if (Money.from(initialBalance).isNegative()) {
        throw new BadRequestException('initialBalance cannot be negative');
      }
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      throw new BadRequestException('Invalid initial balance');
    }
    return this.wagering.createWallet(playerId, initialBalance);
  }

  @Get('wallets/:walletId')
  getWallet(@Param('walletId') walletId: string) {
    return this.wagering.getWallet(walletId);
  }

  @Get('wallets/:walletId/ledger')
  getLedger(
    @Param('walletId') walletId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    if (limit !== undefined && !/^\d+$/.test(limit)) {
      throw new BadRequestException('limit must be a positive integer');
    }
    return this.wagering.getLedger(
      walletId,
      cursor,
      limit === undefined ? 50 : Number.parseInt(limit, 10),
    );
  }

  @Post('wallets/:walletId/reconciliation')
  reconcile(@Param('walletId') walletId: string) {
    return this.wagering.reconcile(walletId);
  }

  @Post('wagering/transactions')
  async submitTransaction(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (!idempotencyKey?.trim()) {
      throw new BadRequestException('Idempotency-Key header is required');
    }
    const input = transactionInput(body, idempotencyKey);
    const result = await this.wagering.submit(input);
    if (result.status === WagerTransactionStatus.PendingReference) {
      response.status(202);
    } else if (result.status === WagerTransactionStatus.Rejected) {
      response.status(422);
    }
    return result;
  }

  @Get('wagering/transactions/:transactionId')
  getTransaction(@Param('transactionId') transactionId: string) {
    return this.wagering.getTransaction(transactionId);
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  getTransactionByExternalId(
    @Param('providerId') providerId: string,
    @Param('externalTransactionId') externalTransactionId: string,
  ) {
    return this.wagering.getTransactionByExternalId(
      providerId,
      externalTransactionId,
    );
  }
}

function transactionInput(
  body: unknown,
  idempotencyKey: string,
): SubmitWagerInput {
  const data = record(body);
  const kind = requiredString(data.kind, 'kind') as WagerTransactionKind;
  if (
    ![
      WagerTransactionKind.Bet,
      WagerTransactionKind.Win,
      WagerTransactionKind.Loss,
      WagerTransactionKind.Refund,
      WagerTransactionKind.Rollback,
    ].includes(kind)
  ) {
    throw new BadRequestException('Unsupported wager transaction kind');
  }
  const money = moneyProps(data.money, 'money');
  try {
    if (!Money.from(money).isPositive()) {
      throw new BadRequestException('money.amount must be positive');
    }
  } catch (error) {
    if (error instanceof BadRequestException) {
      throw error;
    }
    throw new BadRequestException('Invalid money value');
  }

  const referenceExternalTransactionId =
    data.referenceExternalTransactionId === undefined
      ? undefined
      : requiredString(
          data.referenceExternalTransactionId,
          'referenceExternalTransactionId',
        );
  if (
    (kind === WagerTransactionKind.Refund ||
      kind === WagerTransactionKind.Rollback) &&
    !referenceExternalTransactionId
  ) {
    throw new BadRequestException(
      'referenceExternalTransactionId is required for reversals',
    );
  }

  return {
    providerId: requiredString(data.providerId, 'providerId'),
    externalTransactionId: requiredString(
      data.externalTransactionId,
      'externalTransactionId',
    ),
    idempotencyKey,
    playerId: requiredString(data.playerId, 'playerId'),
    walletId: requiredString(data.walletId, 'walletId'),
    roundId: requiredString(data.roundId, 'roundId'),
    gameId: requiredString(data.gameId, 'gameId'),
    kind,
    money,
    referenceExternalTransactionId,
  };
}

function moneyProps(value: unknown, field: string) {
  const data = record(value, field);
  return {
    amount: requiredString(data.amount, `${field}.amount`),
    currency: requiredString(data.currency, `${field}.currency`),
  };
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestException(`${field} must be a non-empty string`);
  }
  return value;
}

function record(value: unknown, field = 'body'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BadRequestException(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}
