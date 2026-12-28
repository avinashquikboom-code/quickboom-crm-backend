import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { CrmAppContextInterceptor } from './common/interceptors/crm-app-context.interceptor';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './modules/auth/auth.module';
import { LeadModule } from './modules/lead/lead.module';
import { LeadLimitModule } from './modules/lead-limit/lead-limit.module';
import { ContactModule } from './modules/contact/contact.module';
import { DealModule } from './modules/deal/deal.module';
import { TaskModule } from './modules/task/task.module';
import { LocationModule } from './modules/location/location.module';
import { PayrollModule } from './modules/payroll/payroll.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { DataCaptureModule } from './modules/data-capture/data-capture.module';
import { DataManagementModule } from './modules/data-management/data-management.module';
import { SubscriptionModule } from './modules/subscription/subscription.module';
import { CustomerModule } from './modules/customer/customer.module';
import { AccountDeletionModule } from './modules/account-deletion/account-deletion.module';
import { WorkModule } from './modules/work/work.module';
import { EmployeeModule } from './modules/employee/employee.module';
import { TeamModule } from './modules/team/team.module';
import { VisitModule } from './modules/visit/visit.module';
import { InvoiceModule } from './modules/invoice/invoice.module';
import { GstIntegrationModule } from './modules/gst-integration/gst-integration.module';
import { ReceiptModule } from './modules/receipt/receipt.module';
import { ReportModule } from './modules/report/report.module';
import { ExportModule } from './modules/export/export.module';
import { PublicWebsiteModule } from './modules/public-website/public-website.module';
import { NotificationModule } from './modules/notification/notification.module';
import { AuditLogModule } from './modules/audit-log/audit-log.module';
import { DepartmentModule } from './modules/department/department.module';
import { DesignationModule } from './modules/designation/designation.module';
import { OfficeModule } from './modules/office/office.module';
import { AttendanceModule } from './modules/attendance/attendance.module';
import { LeaveModule } from './modules/leave/leave.module';
import { HrmReportsModule } from './modules/hrm-reports/hrm-reports.module';
import { TelecallerTargetsModule } from './modules/telecaller-targets/telecaller-targets.module';
import { HiringModule } from './modules/hiring/hiring.module';
import { RemoteWorkModule } from './modules/remote-work/remote-work.module';
import { CompanyModule } from './modules/company/company.module';
import { ShiftModule } from './modules/shift/shift.module';
import { LoanModule } from './modules/loan/loan.module';
import { ClaimModule } from './modules/claim/claim.module';
import { OvertimeModule } from './modules/overtime/overtime.module';
import { AnnouncementModule } from './modules/announcement/announcement.module';
import { ScheduleModule } from './modules/schedule/schedule.module';
import { PaymentModule } from './modules/payment/payment.module';
import { IntegrationSettingsModule } from './modules/integration-settings/integration-settings.module';
import { MetaBillingModule } from './modules/meta-billing/meta-billing.module';
import { GoogleMapsUsageModule } from './modules/google-maps-usage/google-maps-usage.module';
import { EmailModule } from './modules/email/email.module';
import { TrendingModule } from './modules/trending/trending.module';
import { MarketingModule } from './modules/marketing/marketing.module';
import { HopKidCouponsModule } from './modules/hopkid-coupons/hopkid-coupons.module';
import { OfficeExpensesModule } from './modules/office-expenses/office-expenses.module';
import { HrmProjectsModule } from './modules/hrm-projects/hrm-projects.module';
import { StorageManagementModule } from './modules/storage-management/storage-management.module';
import { TelephonyModule } from './modules/telephony/telephony.module';
import { S3Module } from './modules/s3/s3.module';
import { Msg91Module } from './modules/msg91/msg91.module';
import { WhatsappModule } from './modules/whatsapp/whatsapp.module';
import { SocialMediaHandlerModule } from './modules/social-media-handler/social-media-handler.module';
import { MarketplaceModule } from './modules/marketplace/marketplace.module';
import { InfluencerModule } from './modules/influencer/influencer.module';
import { AiStudioModule } from './modules/ai-studio/ai-studio.module';
import { SocialPublishingModule } from './modules/social-publishing/social-publishing.module';
import { MasterModule } from './modules/master/master.module';
import { PosModule } from './modules/pos/pos.module';
import { MetaTemplateModule } from './modules/meta-template/meta-template.module';
import { CommissionModule } from './modules/commission/commission.module';
import { GeneralSettingsModule } from './modules/general-settings/general-settings.module';
import { SendDetailsModule } from './modules/send-details/send-details.module';
import { BusinessGrowthModule } from './modules/business-growth/business-growth.module';
import { CompanyAdminModule } from './modules/company-admin/company-admin.module';
import { DynamicFormsModule } from './modules/dynamic-forms/dynamic-forms.module';
import { AppController } from './app.controller';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    PrismaModule,
    S3Module,
    Msg91Module,
    WhatsappModule,
    IntegrationSettingsModule,
    MetaBillingModule,
    GoogleMapsUsageModule,
    GeneralSettingsModule,
    EmailModule,
    AuthModule,
    // Register before CustomerModule so /customer/influencers is not captured by GET /customer/:id
    InfluencerModule,
    CustomerModule,
    AccountDeletionModule,
    SubscriptionModule,
    PaymentModule,
    ScheduleModule,
    WorkModule,
    EmployeeModule,
    DepartmentModule,
    DesignationModule,
    OfficeModule,
    AttendanceModule,
    LeaveModule,
    HrmReportsModule,
    TelecallerTargetsModule,
    HiringModule,
    RemoteWorkModule,
    TeamModule,
    VisitModule,
    InvoiceModule,
    GstIntegrationModule,
    ReceiptModule,
    ReportModule,
    ExportModule,
    PublicWebsiteModule,
    NotificationModule,
    AuditLogModule,
    LeadModule,
    LeadLimitModule,
    CompanyModule,
    ContactModule,
    DealModule,
    TaskModule,
    LocationModule,
    PayrollModule,
    DashboardModule,
    DataCaptureModule,
    DataManagementModule,
    ShiftModule,
    LoanModule,
    ClaimModule,
    OvertimeModule,
    AnnouncementModule,
    TrendingModule,
    MarketingModule,
    HopKidCouponsModule,
    OfficeExpensesModule,
    HrmProjectsModule,
    StorageManagementModule,
    TelephonyModule,
    SocialMediaHandlerModule,
    MarketplaceModule,
    AiStudioModule,
    SocialPublishingModule,
    MasterModule,
    PosModule,
    MetaTemplateModule,
    CommissionModule,
    GeneralSettingsModule,
    SendDetailsModule,
    BusinessGrowthModule,
    CompanyAdminModule,
    DynamicFormsModule,
  ],
  controllers: [AppController],
  providers: [
    {
      provide: APP_INTERCEPTOR,
      useClass: CrmAppContextInterceptor,
    },
  ],
})
export class AppModule {}


