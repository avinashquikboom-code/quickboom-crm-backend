import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { PrismaService } from '../../prisma/prisma.service';
import {
  assertCompanyAdminAppAccess,
  isCompanyAdminAppHeader,
  COMPANY_ADMIN_ACCESS_RESTRICTED_MESSAGE,
} from '../company-admin/company-admin-app-access';

@Injectable()
export class CompanyAdminAppContextInterceptor implements NestInterceptor {
  constructor(private readonly prisma: PrismaService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<any>> {
    const request = context.switchToHttp().getRequest();
    if (!isCompanyAdminAppHeader(request?.headers?.['x-app']) || !request?.user) {
      return next.handle();
    }
    try {
      await assertCompanyAdminAppAccess(this.prisma, request.user);
    } catch (error) {
      if (error instanceof ForbiddenException) throw error;
      throw new ForbiddenException(COMPANY_ADMIN_ACCESS_RESTRICTED_MESSAGE);
    }
    return next.handle();
  }
}
