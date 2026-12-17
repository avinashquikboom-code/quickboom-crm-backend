import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Request, Response } from 'express';
import { existsSync } from 'fs';
import { join } from 'path';
import { appLogger } from '../logger/app-logger.service';
import { getRequestContext } from '../logger/request-context';

const PRISMA_ERROR_DESCRIPTIONS: Record<string, { status: number; label: string }> = {
  P2002: { status: HttpStatus.CONFLICT, label: 'Unique constraint violation' },
  P2003: { status: HttpStatus.BAD_REQUEST, label: 'Foreign key constraint failed' },
  P2010: { status: HttpStatus.INTERNAL_SERVER_ERROR, label: 'Raw query execution failed' },
  P2022: { status: HttpStatus.INTERNAL_SERVER_ERROR, label: 'Database column missing' },
  P2025: { status: HttpStatus.NOT_FOUND, label: 'Record not found' },
};

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const reqCtx = getRequestContext();

    let status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const exceptionResponse: any =
      exception instanceof HttpException ? exception.getResponse() : null;

    let message: any =
      typeof exceptionResponse === 'object' && exceptionResponse?.message
        ? exceptionResponse.message
        : exception instanceof Error
        ? exception.message
        : 'Internal server error';

    const errorDetails =
      typeof exceptionResponse === 'object' && exceptionResponse?.error
        ? exceptionResponse.error
        : null;

    let code =
      typeof exceptionResponse === 'object' && exceptionResponse?.code
        ? exceptionResponse.code
        : undefined;

    // Handle Prisma errors cleanly without leaking connection strings or query parameters
    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      const mapped = PRISMA_ERROR_DESCRIPTIONS[exception.code];
      code = exception.code;
      if (mapped && !(exception instanceof HttpException)) {
        status = mapped.status;
        if (process.env.NODE_ENV === 'production' && status >= 500) {
          message = 'Database operation failed';
        } else {
          message = mapped.label;
        }
      }
      appLogger.event(
        'error',
        'Prisma',
        `PRISMA_${exception.code}`,
        `${mapped?.label || 'Prisma known error'} (${exception.code}) on ${request.method} ${request.url}`,
        {
          prismaCode: exception.code,
          model: exception.meta?.modelName,
          target: exception.meta?.target,
          fieldName: exception.meta?.field_name,
        },
        {
          requestId: reqCtx?.requestId,
          method: request.method,
          path: request.url,
          statusCode: status,
          stack: exception.stack,
        },
      );
    } else if (exception instanceof Prisma.PrismaClientValidationError) {
      status = HttpStatus.INTERNAL_SERVER_ERROR;
      code = 'INTERNAL_SERVER_ERROR';
      message = "We're experiencing a temporary issue. Please try again shortly.";
      appLogger.event(
        'error',
        'Prisma',
        'PRISMA_VALIDATION_ERROR',
        `Prisma validation error on ${request.method} ${request.url}: ${exception.message}`,
        undefined,
        {
          requestId: reqCtx?.requestId,
          method: request.method,
          path: request.url,
          statusCode: status,
          stack: exception.stack,
        },
      );
    }

    // Check if this is an expected favicon request
    const isFavicon =
      request.url?.includes('favicon.ico') || request.url?.includes('favicon.png');

    if (isFavicon) {
      if (status === HttpStatus.NOT_FOUND) {
        const filename = request.url.includes('.png') ? 'favicon.png' : 'favicon.ico';
        const possiblePaths = [
          join(process.cwd(), 'public', filename),
          join(process.cwd(), 'assets', filename),
          join(process.cwd(), 'uploads', filename),
          join(process.cwd(), filename),
          join(__dirname, '..', '..', 'public', filename),
          join(__dirname, '..', '..', 'assets', filename),
        ];
        for (const filePath of possiblePaths) {
          if (existsSync(filePath)) {
            return response.sendFile(filePath);
          }
        }
        return response.status(HttpStatus.NO_CONTENT).end();
      }
      appLogger.warn(
        `[${request.method}] ${request.url} - Status: ${status} - Error: ${JSON.stringify(message)}`,
        GlobalExceptionFilter.name,
      );
      return response.status(status).end();
    }

    if (!(exception instanceof Prisma.PrismaClientKnownRequestError) && !(exception instanceof Prisma.PrismaClientValidationError)) {
      appLogger.event(
        status >= 500 ? 'error' : 'warn',
        'ExceptionFilter',
        status >= 500 ? 'UNHANDLED_EXCEPTION' : 'HTTP_EXCEPTION',
        `${request.method} ${request.url} - Status: ${status} - ${JSON.stringify(message)}`,
        undefined,
        {
          requestId: reqCtx?.requestId,
          method: request.method,
          path: request.url,
          statusCode: status,
          stack: exception instanceof Error ? exception.stack : undefined,
        },
      );
    }

    // Never expose internal 500 stack traces or raw error details in production
    const safeMessage =
      process.env.NODE_ENV === 'production' && status >= 500
        ? 'Internal server error'
        : Array.isArray(message)
        ? message[0]
        : message;

    response.status(status).json({
      statusCode: status,
      success: false,
      message: safeMessage,
      ...(code ? { code } : {}),
      errors: Array.isArray(message) ? message : safeMessage ? [safeMessage] : [],
      errorDetails: process.env.NODE_ENV === 'production' && status >= 500 ? null : errorDetails,
      requestId: reqCtx?.requestId,
      timestamp: new Date().toISOString(),
      path: request.url,
    });
  }
}
