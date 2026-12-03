import {
  HttpException,
  Injectable,
  Logger,
  Module,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { EntityManager } from '@mikro-orm/core';
import { InjectEntityManager } from '@mikro-orm/nestjs';
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { Inject } from '@nestjs/common';
import { WagerTransactionKind } from '../domain/wager-transaction.js';
import { SubmitWagerInput, WageringService } from '../wagering/wagering.service.js';
import {
  MetricsModule,
  MetricsService,
} from '../observability/metrics.service.js';
import { WageringModule } from '../wagering/wagering.module.js';

const SQS_CLIENT = Symbol('SQS_CLIENT');
const CONSUMER_NAME = 'wager-transaction-consumer';

@Injectable()
export class SqsMessagingService {
  private readonly queueUrls = new Map<string, string>();

  constructor(@Inject(SQS_CLIENT) private readonly client: SQSClient) {}

  async receiveTransactions() {
    const result = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: await this.queueUrl(
          'wager-transactions.fifo',
          'SQS_TRANSACTIONS_QUEUE_URL',
        ),
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 20,
        VisibilityTimeout: 30,
        MessageSystemAttributeNames: ['ApproximateReceiveCount'],
      }),
    );
    return result.Messages ?? [];
  }

  async deleteTransaction(receiptHandle: string): Promise<void> {
    await this.client.send(
      new DeleteMessageCommand({
        QueueUrl: await this.queueUrl(
          'wager-transactions.fifo',
          'SQS_TRANSACTIONS_QUEUE_URL',
        ),
        ReceiptHandle: receiptHandle,
      }),
    );
  }

  async deferTransaction(receiptHandle: string, seconds: number): Promise<void> {
    await this.client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: await this.queueUrl(
          'wager-transactions.fifo',
          'SQS_TRANSACTIONS_QUEUE_URL',
        ),
        ReceiptHandle: receiptHandle,
        VisibilityTimeout: seconds,
      }),
    );
  }

  async sendToDeadLetter(body: string, messageId: string): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: await this.queueUrl(
          'wager-transactions-dlq.fifo',
          'SQS_TRANSACTIONS_DLQ_URL',
        ),
        MessageBody: body,
        MessageGroupId: 'invalid-wager',
        MessageDeduplicationId: messageId,
      }),
    );
  }

  async publishEvent(
    payload: Record<string, unknown>,
    aggregateId: string,
    eventId: string,
  ): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: await this.queueUrl(
          'wager-events.fifo',
          'SQS_EVENTS_QUEUE_URL',
        ),
        MessageBody: JSON.stringify(payload),
        MessageGroupId: aggregateId,
        MessageDeduplicationId: eventId,
      }),
    );
  }

  async checkHealth(): Promise<void> {
    for (const [name, envName] of [
      ['wager-transactions.fifo', 'SQS_TRANSACTIONS_QUEUE_URL'],
      ['wager-events.fifo', 'SQS_EVENTS_QUEUE_URL'],
    ]) {
      await this.client.send(
        new GetQueueAttributesCommand({
          QueueUrl: await this.queueUrl(name, envName),
          AttributeNames: ['ApproximateNumberOfMessages'],
        }),
      );
    }
  }

  private async queueUrl(name: string, envName: string): Promise<string> {
    const configuredUrl = process.env[envName];
    if (configuredUrl) {
      return configuredUrl;
    }
    const cached = this.queueUrls.get(name);
    if (cached) {
      return cached;
    }
    const result = await this.client.send(
      new GetQueueUrlCommand({ QueueName: name }),
    );
    if (!result.QueueUrl) {
      throw new Error(`SQS queue ${name} has no URL`);
    }
    const queueUrl = process.env.SQS_ENDPOINT
      ? `${process.env.SQS_ENDPOINT.replace(/\/$/, '')}${new URL(result.QueueUrl).pathname}`
      : result.QueueUrl;
    this.queueUrls.set(name, queueUrl);
    return queueUrl;
  }
}

interface OutboxRow {
  id: string;
  event_id: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
  attempts: number;
}

@Injectable()
class MessagingWorkers
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(MessagingWorkers.name);
  private stopping = false;
  private readonly workers: Promise<void>[] = [];

  constructor(
    private readonly sqs: SqsMessagingService,
    private readonly wagering: WageringService,
    @InjectEntityManager('default')
    private readonly entityManager: EntityManager,
    private readonly metrics: MetricsService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.SQS_WORKERS_ENABLED === 'false') {
      return;
    }
    this.workers.push(
      this.pollLoop('sqs-consumer', () => this.consumeBatch()),
      this.pollLoop('outbox-publisher', () => this.publishBatch()),
      this.pollLoop('reference-retry', () =>
        this.wagering.retryPendingReferences(),
      ),
    );
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    await Promise.all(this.workers);
  }

  private async pollLoop(
    workerName: string,
    action: () => Promise<unknown>,
  ): Promise<void> {
    while (!this.stopping) {
      try {
        const result = await action();
        if (result === 0 || result === undefined) {
          await this.delay(workerName === 'sqs-consumer' ? 100 : 1000);
        }
      } catch (error) {
        this.logger.error(
          JSON.stringify({
            event: 'background_worker_failure',
            worker: workerName,
            error: error instanceof Error ? error.name : 'UnknownError',
          }),
        );
        await this.delay(2000);
      }
    }
  }

  private async consumeBatch(): Promise<number> {
    const messages = await this.sqs.receiveTransactions();
    for (const message of messages) {
      if (!message.ReceiptHandle || !message.Body || !message.MessageId) {
        continue;
      }
      try {
        const input = this.parseMessage(message.Body, message.MessageId);
        await this.wagering.submit(input);
        await this.sqs.deleteTransaction(message.ReceiptHandle);
      } catch (error) {
        const receiveCount = Number(
          message.Attributes?.ApproximateReceiveCount ?? '1',
        );
        if (this.isPermanent(error) || receiveCount >= 5) {
          await this.sqs.sendToDeadLetter(message.Body, message.MessageId);
          await this.sqs.deleteTransaction(message.ReceiptHandle);
          this.metrics.recordDeadLetter();
          this.logger.warn(
            JSON.stringify({
              event: 'sqs_message_sent_to_dlq',
              messageId: message.MessageId,
              error:
                error instanceof Error ? error.name : 'InvalidMessage',
            }),
          );
          continue;
        }
        await this.sqs.deferTransaction(message.ReceiptHandle, 5);
        this.metrics.recordRetry('sqs');
        this.logger.warn(
          JSON.stringify({
            event: 'sqs_message_retry_scheduled',
            messageId: message.MessageId,
            error: error instanceof Error ? error.name : 'UnknownError',
          }),
        );
      }
    }
    return messages.length;
  }

  private parseMessage(body: string, sqsMessageId: string): SubmitWagerInput {
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      throw new HttpException('Invalid SQS message JSON', 400);
    }
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      !('data' in value) ||
      !('type' in value) ||
      value.type !== 'WagerTransactionRequested'
    ) {
      throw new HttpException('Invalid SQS message envelope', 400);
    }
    const data = value.data;
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new HttpException('Invalid SQS wager data', 400);
    }
    const message = value as {
      messageId?: unknown;
      data: Record<string, unknown>;
    };
    const wager = message.data;
    if (typeof message.messageId !== 'string' || !message.messageId) {
      throw new HttpException('messageId is required', 400);
    }
    const moneyValue = wager.money;
    if (
      typeof moneyValue !== 'object' ||
      moneyValue === null ||
      Array.isArray(moneyValue)
    ) {
      throw new HttpException('Invalid wager money', 400);
    }
    const money = moneyValue as Record<string, unknown>;
    if (
      typeof money.amount !== 'string' ||
      typeof money.currency !== 'string'
    ) {
      throw new HttpException('Invalid wager money', 400);
    }
    const required = [
      'providerId',
      'externalTransactionId',
      'idempotencyKey',
      'playerId',
      'walletId',
      'roundId',
      'gameId',
    ] as const;
    for (const name of required) {
      if (typeof wager[name] !== 'string' || !wager[name]) {
        throw new HttpException(`${name} is required`, 400);
      }
    }
    if (
      typeof wager.kind !== 'string' ||
      ![
        WagerTransactionKind.Bet,
        WagerTransactionKind.Win,
        WagerTransactionKind.Loss,
        WagerTransactionKind.Refund,
        WagerTransactionKind.Rollback,
      ].includes(wager.kind as WagerTransactionKind)
    ) {
      throw new HttpException('Unsupported wager transaction kind', 400);
    }
    return {
      providerId: wager.providerId as string,
      externalTransactionId: wager.externalTransactionId as string,
      idempotencyKey: wager.idempotencyKey as string,
      playerId: wager.playerId as string,
      walletId: wager.walletId as string,
      roundId: wager.roundId as string,
      gameId: wager.gameId as string,
      kind: wager.kind as WagerTransactionKind,
      money: { amount: money.amount, currency: money.currency },
      referenceExternalTransactionId:
        typeof wager.referenceExternalTransactionId === 'string'
          ? wager.referenceExternalTransactionId
          : undefined,
      correlationId:
        typeof message.messageId === 'string'
          ? message.messageId
          : sqsMessageId,
      causationId: message.messageId,
      inbox: {
        consumerName: CONSUMER_NAME,
        messageId: message.messageId,
      },
    };
  }

  private async publishBatch(): Promise<number> {
    const outbox = await this.entityManager.transactional(async (em) => {
      const lagRows = await em.getConnection().execute<
        { lag_seconds: string | null }[]
      >(
        `select extract(epoch from (now() - min(occurred_at)))::text as lag_seconds
         from outbox_messages where published_at is null`,
        [],
        'all',
      );
      if (!Array.isArray(lagRows)) {
        throw new Error('Outbox lag query did not return rows');
      }
      this.metrics.setOutboxLag(
        Number(lagRows[0]?.lag_seconds ?? 0),
      );
      const rows = await em.getConnection().execute<OutboxRow[]>(
        `select id, event_id, aggregate_id, payload, attempts
         from outbox_messages
         where published_at is null and available_at <= now()
           and (lease_until is null or lease_until < now())
         order by occurred_at
         for update skip locked
         limit 10`,
        [],
        'all',
      );
      if (!Array.isArray(rows)) {
        throw new Error('Outbox claim query did not return rows');
      }
      for (const row of rows) {
        await em.getConnection().execute(
          `update outbox_messages
           set lease_until = ?, attempts = attempts + 1
           where id = ?`,
          [new Date(Date.now() + 30_000), row.id],
          'run',
        );
        row.attempts += 1;
      }
      return rows;
    });

    for (const row of outbox) {
      try {
        await this.sqs.publishEvent(
          row.payload,
          row.aggregate_id,
          row.event_id,
        );
        await this.entityManager.getConnection().execute(
          `update outbox_messages
           set published_at = ?, lease_until = null
           where id = ? and published_at is null`,
          [new Date(), row.id],
          'run',
        );
      } catch (error) {
        this.metrics.recordRetry('outbox');
        const delaySeconds = Math.min(2 ** row.attempts, 3600);
        await this.entityManager.getConnection().execute(
          `update outbox_messages
           set available_at = ?, lease_until = null
           where id = ? and published_at is null`,
          [new Date(Date.now() + delaySeconds * 1000), row.id],
          'run',
        );
        this.logger.warn(
          JSON.stringify({
            event: 'outbox_publish_retry_scheduled',
            eventId: row.event_id,
            attempts: row.attempts,
            error: error instanceof Error ? error.name : 'UnknownError',
          }),
        );
      }
    }
    return outbox.length;
  }

  private isPermanent(error: unknown): boolean {
    return error instanceof HttpException && error.getStatus() < 500;
  }

  private delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }
}

@Module({
  imports: [MetricsModule, WageringModule],
  providers: [
    {
      provide: SQS_CLIENT,
      useFactory: () => {
        const endpoint = process.env.SQS_ENDPOINT;
        return new SQSClient({
          region: process.env.AWS_REGION ?? 'us-east-1',
          ...(endpoint ? { endpoint } : {}),
          ...(endpoint
            ? {
                credentials: {
                  accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
                  secretAccessKey:
                    process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
                },
              }
            : {}),
        });
      },
    },
    SqsMessagingService,
    MessagingWorkers,
  ],
  exports: [SqsMessagingService],
})
export class MessagingModule {}
