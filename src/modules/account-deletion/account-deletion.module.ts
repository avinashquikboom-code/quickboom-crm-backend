import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { CustomerModule } from '../customer/customer.module';
import { NotificationModule } from '../notification/notification.module';
import { AccountDeletionService } from './account-deletion.service';
import { AccountDeletionWorker } from './account-deletion.worker';
import { AdminAccountDeletionController, MobileAccountDeletionController } from './account-deletion.controller';

@Module({
  imports: [PrismaModule, CustomerModule, NotificationModule],
  controllers: [MobileAccountDeletionController, AdminAccountDeletionController],
  providers: [AccountDeletionService, AccountDeletionWorker],
  exports: [AccountDeletionService],
})
export class AccountDeletionModule {}
