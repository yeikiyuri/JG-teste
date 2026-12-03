import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import { ConnectionException } from '@mikro-orm/core';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    if (exception instanceof HttpException) {
      response
        .status(exception.getStatus())
        .json(exception.getResponse());
      return;
    }

    const unavailable = isTransientDependencyFailure(exception);
    this.logger.error(
      JSON.stringify({
        event: 'unhandled_request_failure',
        error: exception instanceof Error ? exception.name : 'UnknownError',
        dependencyUnavailable: unavailable,
      }),
    );
    response.status(unavailable ? 503 : 500).json({
      statusCode: unavailable ? 503 : 500,
      message: unavailable
        ? 'A required dependency is temporarily unavailable'
        : 'Internal server error',
      error: unavailable ? 'Service Unavailable' : 'Internal Server Error',
    });
  }
}

function isTransientDependencyFailure(error: unknown): boolean {
  let current = error;
  while (typeof current === 'object' && current !== null) {
    if (current instanceof ConnectionException) {
      return true;
    }
    if ('code' in current && typeof current.code === 'string') {
      if (
        current.code.startsWith('08') ||
        ['40001', '40P01', '55P03', '57P01', 'ECONNREFUSED', 'ETIMEDOUT'].includes(
          current.code,
        )
      ) {
        return true;
      }
    }
    current =
      'cause' in current && typeof current.cause === 'object'
        ? current.cause
        : null;
  }
  return false;
}
