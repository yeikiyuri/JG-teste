import { Module } from '@nestjs/common';
import { MetricsModule } from '../observability/metrics.service.js';
import { WageringService } from './wagering.service.js';

@Module({
  imports: [MetricsModule],
  providers: [WageringService],
  exports: [WageringService],
})
export class WageringModule {}
