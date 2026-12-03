import { Injectable, Module, OnModuleInit } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { InjectMikroORM, MikroOrmModule } from '@mikro-orm/nestjs';
import { MikroORM } from '@mikro-orm/core';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { resolve } from 'node:path';
import { AppController } from './app.controller.js';
import { HealthController } from './health.controller.js';
import { MessagingModule } from './messaging/messaging.module.js';
import { MetricsController } from './metrics.controller.js';
import { MetricsModule } from './observability/metrics.service.js';
import { Wallet } from './wallets/entities/wallet.entity.js';
import { WageringModule } from './wagering/wagering.module.js';

@Injectable()
class DatabaseMigrations implements OnModuleInit {
  constructor(
    @InjectMikroORM('default')
    private readonly orm: MikroORM,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.orm.migrator.up();
  }
}

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    MikroOrmModule.forRootAsync({
      contextName: 'default',
      driver: PostgreSqlDriver,
      useFactory: () => ({
        driver: PostgreSqlDriver,
        host: process.env.DATABASE_HOST ?? 'localhost',
        port: Number(process.env.DATABASE_PORT ?? 5432),
        user: process.env.DATABASE_USER ?? 'jungle',
        password: process.env.DATABASE_PASSWORD ?? 'jungle_dev_password',
        dbName: process.env.DATABASE_NAME ?? 'jungle_wagering',
        entities: [Wallet],
        registerRequestContext: false,
        migrations: {
          path: resolve(process.cwd(), 'dist', 'src', 'migrations'),
          pathTs: resolve(process.cwd(), 'src', 'migrations'),
          transactional: true,
          allOrNothing: true,
        },
      }),
    }),
    MessagingModule,
    WageringModule,
    MetricsModule,
  ],
  controllers: [AppController, HealthController, MetricsController],
  providers: [DatabaseMigrations],
})
export class AppModule {}
