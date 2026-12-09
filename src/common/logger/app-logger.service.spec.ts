import { ArgumentsHost, HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppLoggerService } from './app-logger.service';
import { maskIdentifier, redactSensitiveData } from './redactor.util';
import { generateCorrelationId, runWithRequestContext } from './request-context';
import { GlobalExceptionFilter } from '../filters/global-exception.filter';

describe('Centralized Logging & Error Handling', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('redacts sensitive fields, bearer tokens, presigned signatures, and DB connection strings', () => {
    const redacted = redactSensitiveData({
      email: 'admin@qbapp.online',
      password: 'MySecretPassword123',
      accessToken: 'jwt.token.here',
      otp: '123456',
      razorpay_signature: 'sig_abc',
      nested: {
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
        s3Url: 'https://bucket.s3.amazonaws.com/key?X-Amz-Signature=deadbeef123',
        dbUrl: 'postgresql://postgres:supersecret@localhost:5432/db',
      },
    });

    expect(redacted.email).toBe('admin@qbapp.online');
    expect(redacted.password).toBe('***REDACTED***');
    expect(redacted.accessToken).toBe('***REDACTED***');
    expect(redacted.otp).toBe('***REDACTED***');
    expect(redacted.razorpay_signature).toBe('***REDACTED***');
    expect(redacted.nested.authorization).toBe('***REDACTED***');
    expect(redacted.nested.s3Url).toContain('X-Amz-Signature=***REDACTED***');
    expect(redacted.nested.dbUrl).toBe('postgresql://postgres:***REDACTED***@localhost:5432/db');
  });

  it('masks phone numbers and email addresses safely', () => {
    expect(maskIdentifier('+919876543210')).toBe('+9****3210');
    expect(maskIdentifier('srwebbusiness@gmail.com')).toBe('sr***@gmail.com');
  });

  it('emits structured JSON logs with correlation ID from AsyncLocalStorage', () => {
    process.env.LOG_FORMAT = 'json';
    process.env.LOG_LEVEL = 'debug';
    const logger = new AppLoggerService();
    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const reqId = generateCorrelationId('req');
    runWithRequestContext({ requestId: reqId, userId: 'admin_123', method: 'POST', path: '/api/v1/admin/customers' }, () => {
      logger.event('info', 'Customer', 'CUSTOMER_CREATED', 'Customer created', { customerId: 42 }, { statusCode: 201, durationMs: 145 });
    });

    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    const line = String(stdoutSpy.mock.calls[0][0]);
    const parsed = JSON.parse(line);
    expect(parsed.level).toBe('INFO');
    expect(parsed.module).toBe('Customer');
    expect(parsed.action).toBe('CUSTOMER_CREATED');
    expect(parsed.requestId).toBe(reqId);
    expect(parsed.userId).toBe('admin_123');
    expect(parsed.statusCode).toBe(201);
    expect(parsed.durationMs).toBe(145);
    stdoutSpy.mockRestore();
  });

  it('respects LOG_LEVEL filtering', () => {
    process.env.LOG_LEVEL = 'warn';
    process.env.LOG_FORMAT = 'json';
    const logger = new AppLoggerService();
    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);

    logger.debug('debug msg', 'Test');
    logger.log('info msg', 'Test');
    logger.warn('warn msg', 'Test');

    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    expect(String(stdoutSpy.mock.calls[0][0])).toContain('"level":"WARN"');
    stdoutSpy.mockRestore();
  });

  it('handles Prisma P2002 errors cleanly in GlobalExceptionFilter without leaking stacks in production', () => {
    process.env.NODE_ENV = 'production';
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const filter = new GlobalExceptionFilter();

    const jsonMock = jest.fn();
    const statusMock = jest.fn().mockReturnValue({ json: jsonMock });
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status: statusMock }),
        getRequest: () => ({ method: 'POST', url: '/api/v1/hrm/projects' }),
      }),
    } as unknown as ArgumentsHost;

    const prismaErr = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: '5.19.0',
      meta: { modelName: 'HrmProject', target: ['customerId', 'code'] },
    });

    filter.catch(prismaErr, host);

    expect(statusMock).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: HttpStatus.CONFLICT,
        success: false,
        code: 'P2002',
      }),
    );
    expect(stderrSpy).toHaveBeenCalled();
    stderrSpy.mockRestore();
  });
});
