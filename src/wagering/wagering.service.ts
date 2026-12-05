import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EntityManager } from '@mikro-orm/core';
import { InjectEntityManager } from '@mikro-orm/nestjs';
import { Money, MoneyProps } from '../domain/money.js';
import { Wallet as WalletAggregate } from '../domain/wallet.js';
import {
  LedgerDirection,
  WalletLedgerEntry,
} from '../domain/wallet-ledger-entry.js';
import {
  FailureCode,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../domain/wager-transaction.js';
import {
  WagerEventData,
  WalletBalanceChanged,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
} from '../events/wager-events.js';
import { IntegrationEvent } from '../events/integration-event.js';
import { MetricsService } from '../observability/metrics.service.js';

export interface SubmitWagerInput {
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
  correlationId?: string;
  causationId?: string;
  inbox?: {
    consumerName: string;
    messageId: string;
  };
}

export interface SubmissionResult {
  transactionId: string;
  status: WagerTransactionStatus;
  balance: MoneyProps;
  idempotentReplay: boolean;
  failureCode?: string;
}

interface WalletRow {
  id: string;
  player_id: string;
  currency: string;
  balance: string;
  version: number;
  created_at: Date;
  updated_at: Date;
}

interface TransactionRow {
  id: string;
  provider_id: string;
  external_transaction_id: string;
  wallet_id: string;
  player_id: string;
  round_id: string;
  game_id: string;
  kind: WagerTransactionKind;
  amount: string;
  currency: string;
  status: WagerTransactionStatus;
  failure_code: string | null;
  reference_transaction_id: string | null;
  balance_after: string;
}

interface ReferenceRow extends TransactionRow {
  reference_external_transaction_id: string | null;
  payload_hash: string;
}

interface PendingTransactionRow extends TransactionRow {
  idempotency_key: string;
  reference_external_transaction_id: string | null;
  reference_attempts: number;
}

@Injectable()
export class WageringService {
  private readonly logger = new Logger(WageringService.name);

  constructor(
    @InjectEntityManager('default')
    private readonly entityManager: EntityManager,
    private readonly metrics: MetricsService,
  ) {}

  async createWallet(playerId: string, initialBalanceProps: MoneyProps) {
    const initialBalance = Money.from(initialBalanceProps);
    if (
      !playerId ||
      playerId.length > 100 ||
      initialBalance.isNegative()
    ) {
      throw new BadRequestException('Invalid wallet properties');
    }

    const walletId = randomUUID();
    const now = new Date();
    const walletAggregate = WalletAggregate.open({
      id: walletId,
      playerId,
      initialBalance,
      at: now,
    });
    try {
      return await this.transactional(async (em) => {
        await this.execute(
          em,
          `insert into wallets (id, player_id, currency, balance, version, created_at, updated_at)
           values (?, ?, ?, ?, 1, ?, ?)`,
          [
            walletAggregate.id,
            walletAggregate.playerId,
            walletAggregate.currency,
            walletAggregate.balance.toString(),
            walletAggregate.createdAt,
            walletAggregate.updatedAt,
          ],
        );

        if (initialBalance.isPositive()) {
          const transactionId = randomUUID();
          const idempotencyKey = `opening:${walletId}`;
          const payloadHash = this.hash({
            playerId,
            walletId,
            money: initialBalance.toJSON(),
          });
          await this.execute(
            em,
            `insert into wager_transactions (
               id, provider_id, external_transaction_id, idempotency_key, payload_hash,
               wallet_id, player_id, round_id, game_id, kind, amount, currency,
               status, balance_after, created_at, processed_at
             ) values (?, 'internal', ?, ?, ?, ?, ?, 'opening', 'internal',
                       'OPENING', ?, ?, 'PROCESSED', ?, ?, ?)`,
            [
              transactionId,
              `opening:${walletId}`,
              idempotencyKey,
              payloadHash,
              walletId,
              playerId,
              initialBalance.toString(),
              initialBalance.currency,
              initialBalance.toString(),
              now,
              now,
            ],
          );
          await this.persistLedgerEntry(
            em,
            WalletLedgerEntry.create({
              walletId,
              transactionId,
              direction: LedgerDirection.Credit,
              money: initialBalance,
              balanceBefore: Money.zero(initialBalance.currency),
              balanceAfter: initialBalance,
              createdAt: now,
            }),
          );
          await this.enqueueTransactionEvent(em, {
            id: transactionId,
            providerId: 'internal',
            externalTransactionId: `opening:${walletId}`,
            walletId,
            playerId,
            roundId: 'opening',
            gameId: 'internal',
            kind: WagerTransactionKind.Opening,
            money: initialBalance.toJSON(),
          }, WagerTransactionStatus.Processed, idempotencyKey);
          await this.enqueueBalanceEvent(em, {
            walletId,
            transactionId,
            direction: LedgerDirection.Credit,
            money: initialBalance.toJSON(),
            balanceBefore: Money.zero(initialBalance.currency).toJSON(),
            balanceAfter: initialBalance.toJSON(),
            walletVersion: 1,
          }, idempotencyKey);
        }

        return {
          id: walletId,
          playerId,
          balance: initialBalance.toJSON(),
          version: 1,
        };
      });
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        throw new ConflictException('Wallet already exists for player and currency');
      }
      throw error;
    }
  }

  async submit(input: SubmitWagerInput): Promise<SubmissionResult> {
    const startedAt = performance.now();
    this.validateInput(input);
    const money = Money.from(input.money);
    const payloadHash = this.hash({
      providerId: input.providerId,
      externalTransactionId: input.externalTransactionId,
      playerId: input.playerId,
      walletId: input.walletId,
      roundId: input.roundId,
      gameId: input.gameId,
      kind: input.kind,
      money: money.toJSON(),
      referenceExternalTransactionId:
        input.referenceExternalTransactionId ?? null,
    });

    try {
      const result = await this.transactional(async (em) => {
        await this.execute(
          em,
          'select pg_advisory_xact_lock(hashtextextended(?, 0))',
          [input.idempotencyKey],
        );

        if (input.inbox) {
          const insertedInbox = await this.one<{ message_id: string }>(
            em,
            `insert into inbox_messages (
               consumer_name, message_id, payload_hash, processed_at
             ) values (?, ?, ?, ?)
             on conflict (consumer_name, message_id) do nothing
             returning message_id`,
            [
              input.inbox.consumerName,
              input.inbox.messageId,
              payloadHash,
              new Date(),
            ],
          );
          if (!insertedInbox) {
            const existingInbox = await this.one<{ payload_hash: string }>(
              em,
              `select payload_hash from inbox_messages
               where consumer_name = ? and message_id = ?`,
              [input.inbox.consumerName, input.inbox.messageId],
            );
            if (existingInbox?.payload_hash !== payloadHash) {
              throw new ConflictException(
                'SQS message identifier was reused with a different payload',
              );
            }
            const inboxReplay = await this.one<TransactionRow & {
              idempotency_key: string;
              payload_hash: string;
              failure_code: string | null;
            }>(
              em,
              `select id, idempotency_key, payload_hash, status, failure_code, balance_after,
                      currency, provider_id, external_transaction_id, wallet_id, player_id,
                      round_id, game_id, kind, amount, reference_transaction_id
               from wager_transactions where idempotency_key = ?`,
              [input.idempotencyKey],
            );
            if (!inboxReplay) {
              throw new Error('Inbox record exists without its wager transaction');
            }
            if (inboxReplay.payload_hash !== payloadHash) {
              throw new ConflictException(
                'Idempotency key was already used with a different payload',
              );
            }
            return this.toResult(inboxReplay, true);
          }
        }

        const replay = await this.one<TransactionRow & {
          idempotency_key: string;
          payload_hash: string;
          failure_code: string | null;
        }>(
          em,
          `select id, idempotency_key, payload_hash, status, failure_code, balance_after,
                  currency, provider_id, external_transaction_id, wallet_id, player_id,
                  round_id, game_id, kind, amount, reference_transaction_id
           from wager_transactions where idempotency_key = ?`,
          [input.idempotencyKey],
        );
        if (replay) {
          if (replay.payload_hash !== payloadHash) {
            throw new ConflictException(
              'Idempotency key was already used with a different payload',
            );
          }
          return this.toResult(replay, true);
        }

        const wallet = await this.one<WalletRow>(
          em,
          'select * from wallets where id = ? for update',
          [input.walletId],
        );
        if (!wallet) {
          throw new NotFoundException('Wallet not found');
        }

        const transactionId = randomUUID();
        const now = new Date();
        await this.execute(
          em,
          `insert into wager_transactions (
             id, provider_id, external_transaction_id, idempotency_key, payload_hash,
             wallet_id, player_id, round_id, game_id, kind, amount, currency,
             reference_external_transaction_id, status, balance_after, created_at
           ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
          [
            transactionId,
            input.providerId,
            input.externalTransactionId,
            input.idempotencyKey,
            payloadHash,
            input.walletId,
            input.playerId,
            input.roundId,
            input.gameId,
            input.kind,
            money.toString(),
            money.currency,
            input.referenceExternalTransactionId ?? null,
            wallet.balance,
            now,
          ],
        );

        const transaction: TransactionRow = {
          id: transactionId,
          provider_id: input.providerId,
          external_transaction_id: input.externalTransactionId,
          wallet_id: input.walletId,
          player_id: input.playerId,
          round_id: input.roundId,
          game_id: input.gameId,
          kind: input.kind,
          amount: money.toString(),
          currency: money.currency,
          status: WagerTransactionStatus.Pending,
          failure_code: null,
          reference_transaction_id: null,
          balance_after: wallet.balance,
        };

        if (wallet.player_id !== input.playerId) {
          return this.reject(
            em,
            transaction,
            FailureCode.WalletPlayerMismatch,
            input,
          );
        }
        if (wallet.currency !== money.currency) {
          return this.reject(
            em,
            transaction,
            FailureCode.CurrencyMismatch,
            input,
          );
        }

        let reference: ReferenceRow | undefined;
        if (input.referenceExternalTransactionId) {
          reference = await this.one<ReferenceRow>(
            em,
            `select * from wager_transactions
             where provider_id = ? and external_transaction_id = ?`,
            [input.providerId, input.referenceExternalTransactionId],
          );
          if (!reference || this.isReferenceWaiting(reference)) {
            await this.markPendingReference(em, transaction, input);
            return this.toResult({
              ...transaction,
              status: WagerTransactionStatus.PendingReference,
              balance_after: wallet.balance,
            }, false);
          }
          const referenceFailure = this.validateReference(
            input,
            money,
            reference,
          );
          if (referenceFailure) {
            return this.reject(em, transaction, referenceFailure, input);
          }
          const alreadyReversed = await this.one<{ id: string }>(
            em,
            `select id from wager_transactions
             where reference_transaction_id = ? and kind = ?`,
            [reference.id, input.kind],
          );
          if (alreadyReversed) {
            return this.reject(
              em,
              transaction,
              FailureCode.ReferenceAlreadyReversed,
              input,
            );
          }
        }

        const walletAggregate = WalletAggregate.rehydrate({
          id: wallet.id,
          playerId: wallet.player_id,
          currency: wallet.currency,
          balance: Money.from({
            amount: wallet.balance,
            currency: wallet.currency,
          }),
          version: wallet.version,
          createdAt: wallet.created_at,
          updatedAt: wallet.updated_at,
        });
        const direction = this.directionFor(input.kind, reference?.kind);
        const before = walletAggregate.balance;
        let after = before;
        if (direction === LedgerDirection.Debit) {
          if (money.isGreaterThan(before)) {
            return this.reject(
              em,
              transaction,
              input.kind === WagerTransactionKind.Rollback
                ? FailureCode.ReversalInsufficientFunds
                : FailureCode.InsufficientFunds,
              input,
            );
          }
          walletAggregate.debit(money, now);
          after = walletAggregate.balance;
        } else if (direction === LedgerDirection.Credit) {
          walletAggregate.credit(money, now);
          after = walletAggregate.balance;
        }

        if (direction) {
          await this.execute(
            em,
            `update wallets
             set balance = ?, version = ?, updated_at = ?
             where id = ?`,
            [after.toString(), walletAggregate.version, now, wallet.id],
          );
          await this.persistLedgerEntry(
            em,
            WalletLedgerEntry.create({
              walletId: wallet.id,
              transactionId,
              direction,
              money,
              balanceBefore: before,
              balanceAfter: after,
              createdAt: now,
            }),
          );
        }

        await this.execute(
          em,
          `update wager_transactions
           set status = 'PROCESSED', reference_transaction_id = ?,
               balance_after = ?, processed_at = ?
           where id = ?`,
          [reference?.id ?? null, after.toString(), now, transactionId],
        );
        const eventInput = {
          ...input,
          id: transactionId,
          money: money.toJSON(),
          walletId: input.walletId,
        };
        await this.enqueueTransactionEvent(
          em,
          eventInput,
          WagerTransactionStatus.Processed,
          input.correlationId ?? input.idempotencyKey,
          input.causationId,
        );
        if (direction) {
          await this.enqueueBalanceEvent(em, {
            walletId: wallet.id,
            transactionId,
            direction,
            money: money.toJSON(),
            balanceBefore: before.toJSON(),
            balanceAfter: after.toJSON(),
            walletVersion: walletAggregate.version,
          }, input.correlationId ?? input.idempotencyKey, input.causationId);
        }

        return {
          transactionId,
          status: WagerTransactionStatus.Processed,
          balance: after.toJSON(),
          idempotentReplay: false,
        };
      });
      this.metrics.recordTransaction(result.status);
      if (result.idempotentReplay) {
        this.metrics.recordDuplicate();
      }
      return result;
    } catch (error) {
      if (this.isLockConflict(error)) {
        this.metrics.recordLockConflict();
      }
      if (this.isUniqueViolation(error)) {
        throw new ConflictException(
          'Transaction identifier or idempotency key already exists',
        );
      }
      throw error;
    } finally {
      this.metrics.observeProcessingDuration(performance.now() - startedAt);
    }
  }

  async getWallet(walletId: string) {
    const wallet = await this.one<WalletRow>(
      this.entityManager,
      'select * from wallets where id = ?',
      [walletId],
    );
    if (!wallet) {
      throw new NotFoundException('Wallet not found');
    }
    return {
      id: wallet.id,
      playerId: wallet.player_id,
      balance: { amount: wallet.balance, currency: wallet.currency },
      version: wallet.version,
      createdAt: wallet.created_at,
      updatedAt: wallet.updated_at,
    };
  }

  async retryPendingReferences(): Promise<number> {
    const candidates = await this.all<{ id: string }>(
      this.entityManager,
      `select id from wager_transactions
       where status = 'PENDING_REFERENCE'
         and next_reference_attempt_at <= now()
       order by next_reference_attempt_at
       limit 100`,
    );
    let attempted = 0;
    for (const candidate of candidates) {
      const didAttempt = await this.transactional(async (em) => {
        const transaction = await this.one<PendingTransactionRow>(
          em,
          `select * from wager_transactions
           where id = ? and status = 'PENDING_REFERENCE'
             and next_reference_attempt_at <= now()
           for update skip locked`,
          [candidate.id],
        );
        if (!transaction) {
          return false;
        }
        const wallet = await this.one<WalletRow>(
          em,
          'select * from wallets where id = ? for update',
          [transaction.wallet_id],
        );
        if (!wallet) {
          throw new Error('Pending wager references a missing wallet');
        }
        const input: SubmitWagerInput = {
          providerId: transaction.provider_id,
          externalTransactionId: transaction.external_transaction_id,
          idempotencyKey: transaction.idempotency_key,
          playerId: transaction.player_id,
          walletId: transaction.wallet_id,
          roundId: transaction.round_id,
          gameId: transaction.game_id,
          kind: transaction.kind,
          money: {
            amount: transaction.amount,
            currency: transaction.currency,
          },
          referenceExternalTransactionId:
            transaction.reference_external_transaction_id ?? undefined,
        };
        const reference = transaction.reference_external_transaction_id
          ? await this.one<ReferenceRow>(
              em,
              `select * from wager_transactions
               where provider_id = ? and external_transaction_id = ?`,
              [
                transaction.provider_id,
                transaction.reference_external_transaction_id,
              ],
            )
          : undefined;
        const attempts = transaction.reference_attempts + 1;
        if (!reference || this.isReferenceWaiting(reference)) {
          if (attempts >= 10) {
            await this.reject(
              em,
              transaction,
              FailureCode.ReferenceNotFound,
              input,
            );
            return true;
          }
          const delaySeconds = Math.min(2 ** attempts, 3600);
          await this.execute(
            em,
            `update wager_transactions
             set reference_attempts = ?, next_reference_attempt_at = ?
             where id = ?`,
            [
              attempts,
              new Date(Date.now() + delaySeconds * 1000),
              transaction.id,
            ],
          );
          return true;
        }

        const money = Money.from(input.money);
        const referenceFailure = this.validateReference(
          input,
          money,
          reference,
        );
        if (referenceFailure) {
          await this.reject(em, transaction, referenceFailure, input);
          return true;
        }
        const alreadyReversed = await this.one<{ id: string }>(
          em,
          `select id from wager_transactions
           where reference_transaction_id = ? and kind = ?`,
          [reference.id, transaction.kind],
        );
        if (alreadyReversed) {
          await this.reject(
            em,
            transaction,
            FailureCode.ReferenceAlreadyReversed,
            input,
          );
          return true;
        }

        const walletAggregate = WalletAggregate.rehydrate({
          id: wallet.id,
          playerId: wallet.player_id,
          currency: wallet.currency,
          balance: Money.from({
            amount: wallet.balance,
            currency: wallet.currency,
          }),
          version: wallet.version,
          createdAt: wallet.created_at,
          updatedAt: wallet.updated_at,
        });
        const now = new Date();
        const direction = this.directionFor(transaction.kind, reference.kind);
        const before = walletAggregate.balance;
        let after = before;
        if (direction === LedgerDirection.Debit) {
          if (money.isGreaterThan(before)) {
            await this.reject(
              em,
              transaction,
              transaction.kind === WagerTransactionKind.Rollback
                ? FailureCode.ReversalInsufficientFunds
                : FailureCode.InsufficientFunds,
              input,
            );
            return true;
          }
          walletAggregate.debit(money, now);
          after = walletAggregate.balance;
        } else if (direction === LedgerDirection.Credit) {
          walletAggregate.credit(money, now);
          after = walletAggregate.balance;
        }

        if (direction) {
          await this.execute(
            em,
            `update wallets
             set balance = ?, version = ?, updated_at = ?
             where id = ?`,
            [after.toString(), walletAggregate.version, now, wallet.id],
          );
          await this.persistLedgerEntry(
            em,
            WalletLedgerEntry.create({
              walletId: wallet.id,
              transactionId: transaction.id,
              direction,
              money,
              balanceBefore: before,
              balanceAfter: after,
              createdAt: now,
            }),
          );
        }
        await this.execute(
          em,
          `update wager_transactions
           set status = 'PROCESSED', reference_transaction_id = ?,
               balance_after = ?, processed_at = ?, next_reference_attempt_at = null
           where id = ?`,
          [reference.id, after.toString(), now, transaction.id],
        );
        await this.enqueueTransactionEvent(
          em,
          {
            ...input,
            id: transaction.id,
            money: money.toJSON(),
          },
          WagerTransactionStatus.Processed,
          transaction.idempotency_key,
        );
        if (direction) {
          await this.enqueueBalanceEvent(
            em,
            {
              walletId: wallet.id,
              transactionId: transaction.id,
              direction,
              money: money.toJSON(),
              balanceBefore: before.toJSON(),
              balanceAfter: after.toJSON(),
              walletVersion: walletAggregate.version,
            },
            transaction.idempotency_key,
          );
        }
        return true;
      });
      if (didAttempt) {
        attempted += 1;
        this.metrics.recordRetry('reference');
      }
    }
    return attempted;
  }

  async getLedger(walletId: string, cursor?: string, limit = 50) {
    await this.getWallet(walletId);
    const pageSize = Math.min(Math.max(limit, 1), 100);
    const decoded = cursor ? this.decodeCursor(cursor) : undefined;
    const rows = decoded
      ? await this.all<Record<string, unknown>>(
          this.entityManager,
          `select id, transaction_id, direction, amount, currency,
                  balance_before, balance_after, created_at
           from wallet_ledger_entries
           where wallet_id = ? and (created_at, id) < (?, ?)
           order by created_at desc, id desc limit ?`,
          [walletId, decoded.createdAt, decoded.id, pageSize + 1],
        )
      : await this.all<Record<string, unknown>>(
          this.entityManager,
          `select id, transaction_id, direction, amount, currency,
                  balance_before, balance_after, created_at
           from wallet_ledger_entries
           where wallet_id = ?
           order by created_at desc, id desc limit ?`,
          [walletId, pageSize + 1],
        );
    const hasMore = rows.length > pageSize;
    const entries = rows.slice(0, pageSize).map((row) => ({
      id: row.id,
      transactionId: row.transaction_id,
      direction: row.direction,
      money: { amount: row.amount, currency: row.currency },
      balanceBefore: { amount: row.balance_before, currency: row.currency },
      balanceAfter: { amount: row.balance_after, currency: row.currency },
      createdAt: row.created_at,
    }));
    const last = rows[pageSize - 1];
    return {
      entries,
      nextCursor:
        hasMore && last
          ? this.encodeCursor(last.created_at as Date, String(last.id))
          : null,
    };
  }

  async getTransaction(transactionId: string) {
    const row = await this.one<Record<string, unknown>>(
      this.entityManager,
      'select * from wager_transactions where id = ?',
      [transactionId],
    );
    if (!row) {
      throw new NotFoundException('Transaction not found');
    }
    return this.mapTransaction(row);
  }

  async getTransactionByExternalId(
    providerId: string,
    externalTransactionId: string,
  ) {
    const row = await this.one<Record<string, unknown>>(
      this.entityManager,
      `select * from wager_transactions
       where provider_id = ? and external_transaction_id = ?`,
      [providerId, externalTransactionId],
    );
    if (!row) {
      throw new NotFoundException('Transaction not found');
    }
    return this.mapTransaction(row);
  }

  async reconcile(walletId: string) {
    const wallet = await this.getWallet(walletId);
    const summary = await this.one<{
      calculated_balance: string;
      checked_entries: string;
    }>(
      this.entityManager,
      `select coalesce(sum(case when direction = 'CREDIT' then amount else -amount end), 0)::numeric(20,2)
                as calculated_balance,
              count(*)::text as checked_entries
       from wallet_ledger_entries where wallet_id = ?`,
      [walletId],
    );
    if (!summary) {
      throw new Error('Reconciliation query returned no result');
    }
    const storedBalance = Money.from(wallet.balance);
    const calculatedBalance = Money.from({
      amount: summary.calculated_balance,
      currency: wallet.balance.currency,
    });
    const difference = calculatedBalance.subtract(storedBalance);
    const consistent = difference.isZero();
    if (!consistent) {
      this.logger.error(
        JSON.stringify({
          event: 'wallet_reconciliation_mismatch',
          walletId,
          checkedEntries: Number(summary.checked_entries),
        }),
      );
    }
    return {
      walletId,
      storedBalance: storedBalance.toJSON(),
      calculatedBalance: calculatedBalance.toJSON(),
      difference: difference.toJSON(),
      consistent,
      checkedEntries: Number(summary.checked_entries),
    };
  }

  private async reject(
    em: EntityManager,
    transaction: TransactionRow,
    failureCode: FailureCode,
    input: SubmitWagerInput,
  ): Promise<SubmissionResult> {
    await this.execute(
      em,
      `update wager_transactions
       set status = 'REJECTED', failure_code = ?, processed_at = ?
       where id = ?`,
      [failureCode, new Date(), transaction.id],
    );
    await this.enqueueTransactionEvent(
      em,
      {
        ...input,
        id: transaction.id,
        money: Money.from(input.money).toJSON(),
      },
      WagerTransactionStatus.Rejected,
      input.correlationId ?? input.idempotencyKey,
      input.causationId,
      failureCode,
    );
    return {
      transactionId: transaction.id,
      status: WagerTransactionStatus.Rejected,
      balance: {
        amount: transaction.balance_after,
        currency: transaction.currency,
      },
      idempotentReplay: false,
      failureCode,
    };
  }

  private async markPendingReference(
    em: EntityManager,
    transaction: TransactionRow,
    input: SubmitWagerInput,
  ): Promise<void> {
    const nextAttempt = new Date(Date.now() + 2_000);
    await this.execute(
      em,
      `update wager_transactions
       set status = 'PENDING_REFERENCE', reference_attempts = 1,
           next_reference_attempt_at = ?
       where id = ?`,
      [nextAttempt, transaction.id],
    );
    await this.enqueueTransactionEvent(
      em,
      {
        ...input,
        id: transaction.id,
        money: Money.from(input.money).toJSON(),
      },
      WagerTransactionStatus.PendingReference,
      input.correlationId ?? input.idempotencyKey,
      input.causationId,
    );
  }

  private validateReference(
    input: SubmitWagerInput,
    money: Money,
    reference: ReferenceRow,
  ): FailureCode | undefined {
    if (reference.status !== WagerTransactionStatus.Processed) {
      return FailureCode.ReferenceNotProcessed;
    }
    if (
      reference.provider_id !== input.providerId ||
      reference.player_id !== input.playerId ||
      reference.wallet_id !== input.walletId ||
      reference.currency !== money.currency ||
      reference.round_id !== input.roundId
    ) {
      return FailureCode.ReferenceContextMismatch;
    }
    if (
      input.kind === WagerTransactionKind.Refund &&
      reference.kind !== WagerTransactionKind.Bet
    ) {
      return FailureCode.InvalidReferenceKind;
    }
    if (
      input.kind === WagerTransactionKind.Win &&
      reference.kind !== WagerTransactionKind.Bet
    ) {
      return FailureCode.InvalidReferenceKind;
    }
    if (
      input.kind === WagerTransactionKind.Rollback &&
      ![
        WagerTransactionKind.Bet,
        WagerTransactionKind.Win,
        WagerTransactionKind.Refund,
      ].includes(reference.kind)
    ) {
      return FailureCode.InvalidReferenceKind;
    }
    if (
      (input.kind === WagerTransactionKind.Refund ||
        input.kind === WagerTransactionKind.Rollback) &&
      !money.equals(
        Money.from({ amount: reference.amount, currency: reference.currency }),
      )
    ) {
      return FailureCode.ReferenceAmountMismatch;
    }
    return undefined;
  }

  private validateInput(input: SubmitWagerInput): void {
    const required = [
      input.providerId,
      input.externalTransactionId,
      input.idempotencyKey,
      input.playerId,
      input.walletId,
      input.roundId,
      input.gameId,
    ];
    if (
      required.some(
        (value) => typeof value !== 'string' || value.trim().length === 0,
      )
    ) {
      throw new BadRequestException('Wager transaction fields are required');
    }
    const fieldLimits: Array<[string, number]> = [
      [input.providerId, 100],
      [input.externalTransactionId, 200],
      [input.idempotencyKey, 255],
      [input.playerId, 100],
      [input.roundId, 200],
      [input.gameId, 200],
    ];
    if (fieldLimits.some(([value, max]) => value.length > max)) {
      throw new BadRequestException('Wager transaction field is too long');
    }
    if (!isUuid(input.walletId)) {
      throw new BadRequestException('walletId must be a UUID');
    }
    if (
      input.referenceExternalTransactionId !== undefined &&
      (typeof input.referenceExternalTransactionId !== 'string' ||
        input.referenceExternalTransactionId.length === 0 ||
        input.referenceExternalTransactionId.length > 200)
    ) {
      throw new BadRequestException('Invalid reference transaction identifier');
    }
    if (
      ![
        WagerTransactionKind.Bet,
        WagerTransactionKind.Win,
        WagerTransactionKind.Loss,
        WagerTransactionKind.Refund,
        WagerTransactionKind.Rollback,
      ].includes(input.kind)
    ) {
      throw new BadRequestException('Unsupported wager transaction kind');
    }

    if (
      (input.kind === WagerTransactionKind.Refund ||
        input.kind === WagerTransactionKind.Rollback) &&
      !input.referenceExternalTransactionId
    ) {
      throw new BadRequestException(
        'Reference transaction is required for reversals',
      );
    }
    let money: Money;
    try {
      money = Money.from(input.money);
    } catch (error) {
      if (error instanceof Error) {
        throw new BadRequestException('Invalid money value');
      }
      throw error;
    }
    if (!money.isPositive()) {
      throw new BadRequestException('Transaction amount must be positive');
    }
  }

  private directionFor(
    kind: WagerTransactionKind,
    referenceKind?: WagerTransactionKind,
  ): LedgerDirection | undefined {
    switch (kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Rollback:
        return referenceKind === WagerTransactionKind.Win ||
          referenceKind === WagerTransactionKind.Refund
          ? LedgerDirection.Debit
          : LedgerDirection.Credit;
      case WagerTransactionKind.Loss:
        return undefined;
      case WagerTransactionKind.Opening:
        throw new Error('OPENING cannot be submitted by a provider');
    }
  }

  private isReferenceWaiting(reference: ReferenceRow): boolean {
    return (
      reference.status === WagerTransactionStatus.Pending ||
      reference.status === WagerTransactionStatus.PendingReference
    );
  }

  private async enqueueTransactionEvent(
    em: EntityManager,
    transaction: {
      id: string;
      providerId: string;
      externalTransactionId: string;
      walletId: string;
      playerId: string;
      roundId: string;
      gameId: string;
      kind: WagerTransactionKind;
      money: MoneyProps;
    },
    status: WagerTransactionStatus,
    correlationId: string,
    causationId?: string,
    failureCode?: string,
  ): Promise<void> {
    const data: WagerEventData = {
      transactionId: transaction.id,
      providerId: transaction.providerId,
      externalTransactionId: transaction.externalTransactionId,
      walletId: transaction.walletId,
      playerId: transaction.playerId,
      roundId: transaction.roundId,
      gameId: transaction.gameId,
      kind: transaction.kind,
      money: transaction.money,
      status,
      ...(failureCode ? { failureCode } : {}),
    };
    const common = {
      aggregateId: transaction.id,
      correlationId,
      causationId,
      data,
    };
    const event =
      status === WagerTransactionStatus.Processed
        ? WagerTransactionProcessed.from(common)
        : status === WagerTransactionStatus.Rejected
          ? WagerTransactionRejected.from(common)
          : WagerTransactionPendingReference.from(common);
    await this.enqueue(em, event);
  }

  private async enqueueBalanceEvent(
    em: EntityManager,
    data: {
      walletId: string;
      transactionId: string;
      direction: LedgerDirection;
      money: MoneyProps;
      balanceBefore: MoneyProps;
      balanceAfter: MoneyProps;
      walletVersion: number;
    },
    correlationId: string,
    causationId?: string,
  ): Promise<void> {
    await this.enqueue(
      em,
      WalletBalanceChanged.from({
        aggregateId: data.walletId,
        correlationId,
        causationId,
        data,
      }),
    );
  }

  private async enqueue(
    em: EntityManager,
    event: IntegrationEvent<unknown>,
  ): Promise<void> {
    const envelope = event.toJSON();
    await this.execute(
      em,
      `insert into outbox_messages (
         id, event_id, aggregate_id, event_type, payload, occurred_at
       ) values (?, ?, ?, ?, ?::jsonb, ?)`,
      [
        randomUUID(),
        event.eventId,
        event.aggregateId,
        event.eventType,
        JSON.stringify(envelope),
        event.occurredAt,
      ],
    );
  }

  private async persistLedgerEntry(
    em: EntityManager,
    entry: WalletLedgerEntry,
  ): Promise<void> {
    await this.execute(
      em,
      `insert into wallet_ledger_entries (
         id, wallet_id, transaction_id, direction, amount, currency,
         balance_before, balance_after, created_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.id,
        entry.walletId,
        entry.transactionId,
        entry.direction,
        entry.money.toString(),
        entry.money.currency,
        entry.balanceBefore.toString(),
        entry.balanceAfter.toString(),
        entry.createdAt,
      ],
    );
  }

  private toResult(
    row: {
      id: string;
      status: WagerTransactionStatus;
      failure_code: string | null;
      balance_after: string;
      currency: string;
    },
    idempotentReplay: boolean,
  ): SubmissionResult {
    return {
      transactionId: row.id,
      status: row.status,
      balance: { amount: row.balance_after, currency: row.currency },
      idempotentReplay,
      ...(row.failure_code ? { failureCode: row.failure_code } : {}),
    };
  }

  private mapTransaction(row: Record<string, unknown>) {
    return {
      transactionId: row.id,
      providerId: row.provider_id,
      externalTransactionId: row.external_transaction_id,
      idempotencyKey: row.idempotency_key,
      walletId: row.wallet_id,
      playerId: row.player_id,
      roundId: row.round_id,
      gameId: row.game_id,
      kind: row.kind,
      money: { amount: row.amount, currency: row.currency },
      referenceExternalTransactionId:
        row.reference_external_transaction_id ?? undefined,
      referenceTransactionId: row.reference_transaction_id ?? undefined,
      status: row.status,
      failureCode: row.failure_code ?? undefined,
      balance: { amount: row.balance_after, currency: row.currency },
      createdAt: row.created_at,
      processedAt: row.processed_at ?? undefined,
    };
  }

  private hash(value: Record<string, unknown>): string {
    const ordered = Object.fromEntries(
      Object.entries(value).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    );
    return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
  }

  private encodeCursor(createdAt: Date, id: string): string {
    return Buffer.from(`${createdAt.toISOString()}|${id}`).toString('base64url');
  }

  private decodeCursor(cursor: string): { createdAt: string; id: string } {
    try {
      const [createdAt, id] = Buffer.from(cursor, 'base64url')
        .toString('utf8')
        .split('|');
      if (!createdAt || !id || Number.isNaN(Date.parse(createdAt))) {
        throw new Error('invalid cursor');
      }
      return { createdAt, id };
    } catch {
      throw new ConflictException('Invalid ledger cursor');
    }
  }

  private async all<T extends object>(
    em: EntityManager,
    query: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const rows = await em
      .getConnection()
      .execute<T[]>(query, params, 'all', em.getTransactionContext());
    if (!Array.isArray(rows)) {
      throw new Error('Database query did not return rows');
    }
    return rows;
  }

  private async one<T extends object>(
    em: EntityManager,
    query: string,
    params: unknown[] = [],
  ): Promise<T | undefined> {
    const rows = await this.all<T>(em, query, params);
    return rows[0];
  }

  private async execute(
    em: EntityManager,
    query: string,
    params: unknown[] = [],
  ): Promise<void> {
    await em
      .getConnection()
      .execute(query, params, 'run', em.getTransactionContext());
  }

  private async transactional<T>(
    work: (em: EntityManager) => Promise<T>,
  ): Promise<T> {
    const em = this.entityManager.fork();
    try {
      return await em.transactional(work);
    } finally {
      em.clear();
    }
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: string }).code === '23505'
    );
  }

  private isLockConflict(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      ['40P01', '55P03', '40001'].includes(
        (error as { code?: string }).code ?? '',
      )
    );
  }
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}
