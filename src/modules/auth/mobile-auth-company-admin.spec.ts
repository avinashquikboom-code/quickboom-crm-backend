import { MobileAuthController } from './mobile-auth.controller';

describe('MobileAuthController company admin login route', () => {
  function build() {
    const authService = {
      login: jest.fn().mockResolvedValue({ user: { role: 'TENANT_ADMIN' }, tokens: {} }),
    };
    const controller = new MobileAuthController(authService as any);
    return { authService, controller };
  }

  it('is mapped to POST login/company-admin and is public', () => {
    const handler = MobileAuthController.prototype.loginCompanyAdmin;
    expect(Reflect.getMetadata('path', handler)).toBe('login/company-admin');
    expect(Reflect.getMetadata('method', handler)).toBe(1); // RequestMethod.POST
    expect(Reflect.getMetadata('isPublic', handler)).toBe(true);
  });

  it('logs in through the TENANT_ADMIN gate and sets the crm flag from x-app', async () => {
    const { authService, controller } = build();

    await controller.loginCompanyAdmin({ email: 'admin@example.com', password: 'pw' } as any, 'CRM');

    expect(authService.login).toHaveBeenCalledWith('admin@example.com', 'pw', 'TENANT_ADMIN', true, false);
  });

  it('does not set the crm flag when x-app is missing or different', async () => {
    const { authService, controller } = build();

    await controller.loginCompanyAdmin({ email: 'admin@example.com', password: 'pw' } as any, undefined);

    expect(authService.login).toHaveBeenCalledWith('admin@example.com', 'pw', 'TENANT_ADMIN', false, false);
  });
});
