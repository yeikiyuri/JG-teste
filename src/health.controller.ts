import {
  Controller,
  Get,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EntityManager } from '@mikro-orm/core';
import { InjectEntityManager } from '@mikro-orm/nestjs';
import { SqsMessagingService } from './messaging/messaging.module.js';

@Injectable()
@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    @InjectEntityManager('default')
    private readonly entityManager: EntityManager,
    private readonly sqs: SqsMessagingService,
  ) {}

  @Get('live')
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready() {
    try {
      await this.entityManager.getConnection().execute('select 1');
      await this.sqs.checkHealth();
      return { status: 'ready' };
    } catch (error) {
      this.logger.error(
        JSON.stringify({
          event: 'readiness_check_failed',
          error: error instanceof Error ? error.name : 'UnknownError',
        }),
      );
      throw new ServiceUnavailableException('A required dependency is unavailable');
    }
  }
}
