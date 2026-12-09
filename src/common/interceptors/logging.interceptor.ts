import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { Request } from 'express';
import { appLogger } from '../logger/app-logger.service';
import { redactSensitiveData } from '../logger/redactor.util';
import { getRequestContext, updateRequestContext } from '../logger/request-context';

@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const request = context.switchToHttp().getRequest<Request>();
    const response = context.switchToHttp().getResponse();
    const { method, url, query, params, body, headers } = request;
    const startTime = Date.now();

    const user = (request as any).user;
    const customerId = headers['x-customer-id'] || user?.customerId;
    const userId = user?.id;
    const userRole = user?.role || user?.roleType;

    updateRequestContext({
      userId,
      userRole,
      customerId: customerId as any,
      method,
      path: url,
    });

    const httpLoggingEnabled = process.env.LOG_HTTP_REQUESTS !== 'false';
    const reqId = getRequestContext()?.requestId;

    if (httpLoggingEnabled) {
      const meta: Record<string, any> = {};
      if (query && Object.keys(query).length > 0) meta.query = redactSensitiveData(query);
      if (params && Object.keys(params).length > 0) meta.params = redactSensitiveData(params);
      if (body && typeof body === 'object' && Object.keys(body).length > 0) {
        meta.body = redactSensitiveData(body);
      }

      appLogger.event(
        'info',
        'API',
        'HTTP_REQUEST',
        `${method} ${url}`,
        Object.keys(meta).length > 0 ? meta : undefined,
        { requestId: reqId, userId, userRole, customerId: customerId as any, method, path: url },
      );
    }

    return next.handle().pipe(
      tap({
        next: () => {
          if (!httpLoggingEnabled) return;
          const durationMs = Date.now() - startTime;
          appLogger.event(
            'info',
            'API',
            'HTTP_RESPONSE',
            `${method} ${url}`,
            undefined,
            {
              requestId: reqId,
              userId,
              userRole,
              customerId: customerId as any,
              method,
              path: url,
              statusCode: response.statusCode,
              durationMs,
            },
          );
        },
        error: (err: any) => {
          const durationMs = Date.now() - startTime;
          const statusCode = err?.status || response.statusCode || 500;
          appLogger.event(
            'error',
            'API',
            'HTTP_ERROR',
            `${method} ${url} -> ${err?.message || 'Request failed'}`,
            undefined,
            {
              requestId: reqId,
              userId,
              userRole,
              customerId: customerId as any,
              method,
              path: url,
              statusCode,
              durationMs,
              error: err?.message,
              stack: err?.stack,
            },
          );
        },
      }),
    );
  }
}
