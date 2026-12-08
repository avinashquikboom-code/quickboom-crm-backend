import { ForbiddenException } from '@nestjs/common';
import { AttendanceService } from './attendance.service';

function makeIstWeekdayKey(offsetDays = 0): string {
  const now = new Date(Date.now() + offsetDays * 86400000);
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  return ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'][ist.getUTCDay()];
}

describe('AttendanceService WorkMode & Dynamic Geo-fence', () => {
  const office = {
    id: 10,
    customerId: 1,
    name: 'Mumbai HQ',
    city: 'Mumbai',
    latitude: 19.076,
    longitude: 72.8777,
    radiusMeters: 200,
    isActive: true,
  };

  function createService(employeeOverrides: Record<string, any> = {}) {
    const employee = {
      id: 5,
      customerId: 1,
      userId: 50,
      employeeCode: 'EMP-005',
      firstName: 'Asha',
      lastName: 'Rao',
      officeId: 10,
      office,
      shiftId: null,
      shift: null,
      workMode: 'IN_OFFICE',
      hybridOfficeDays: [],
      ...employeeOverrides,
    };

    const createdAttendances: any[] = [];
    const prisma: any = {
      employee: {
        findFirst: jest.fn().mockResolvedValue(employee),
      },
      branchGeofence: {
        findFirst: jest.fn().mockResolvedValue(employee.officeId ? office : null),
      },
      attendancePolicy: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      remoteRequest: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      leaveRequest: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      attendance: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }) => {
          const rec = { id: 101, ...data };
          createdAttendances.push(rec);
          return rec;
        }),
        update: jest.fn().mockImplementation(async ({ data }) => ({ id: 101, ...data })),
      },
      shiftAssignmentHistory: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn().mockImplementation(async (fn: any) => fn(prisma)),
    };

    const notificationService: any = {
      sendPushNotification: jest.fn().mockResolvedValue(undefined),
    };

    const service = new AttendanceService(prisma, notificationService);
    return { service, prisma, employee, createdAttendances };
  }

  it('rejects IN_OFFICE punch-in outside allowed office radius', async () => {
    const { service } = createService({ workMode: 'IN_OFFICE' });
    // Pune coordinates (~120km away from Mumbai HQ)
    await expect(
      service.checkIn({ id: 50, customerId: 1 }, 1, {
        latitude: 18.5204,
        longitude: 73.8567,
        accuracy: 10,
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('allows FULLY_REMOTE punch-in from any location even without an office branch and records real GPS', async () => {
    const { service, createdAttendances } = createService({
      workMode: 'FULLY_REMOTE',
      officeId: null,
      office: null,
    });

    const res = await service.checkIn({ id: 50, customerId: 1 }, 1, {
      latitude: 18.5204,
      longitude: 73.8567,
      accuracy: 12,
    });

    expect(res.success).toBe(true);
    expect(res.data.workMode).toBe('FULLY_REMOTE');
    expect(res.data.locationStatus).toBe('REMOTE');
    expect(createdAttendances[0].latitude).toBe(18.5204);
    expect(createdAttendances[0].longitude).toBe(73.8567);
    expect(createdAttendances[0].workMode).toBe('FULLY_REMOTE');
  });

  it('enforces geo-fence on HYBRID office days and allows remote on HYBRID non-office days', async () => {
    const todayKey = makeIstWeekdayKey(0);
    const tomorrowKey = makeIstWeekdayKey(1);

    // Today IS an office day -> outside radius must fail
    const officeDaySvc = createService({
      workMode: 'HYBRID',
      hybridOfficeDays: [todayKey],
    });
    await expect(
      officeDaySvc.service.checkIn({ id: 50, customerId: 1 }, 1, {
        latitude: 18.5204,
        longitude: 73.8567,
        accuracy: 10,
      }),
    ).rejects.toThrow(ForbiddenException);

    // Today is NOT in hybridOfficeDays -> remote day -> outside radius succeeds
    const remoteDaySvc = createService({
      workMode: 'HYBRID',
      hybridOfficeDays: [tomorrowKey],
    });
    const res = await remoteDaySvc.service.checkIn({ id: 50, customerId: 1 }, 1, {
      latitude: 18.5204,
      longitude: 73.8567,
      accuracy: 10,
    });
    expect(res.success).toBe(true);
    expect(res.data.workMode).toBe('HYBRID');
    expect(res.data.locationStatus).toBe('REMOTE');
  });

  it('returns employeeWorkMode and geoFenceRequired=false in getMyAttendanceStatus for FULLY_REMOTE', async () => {
    const { service } = createService({ workMode: 'FULLY_REMOTE' });
    const status = await service.getMyAttendanceStatus({ id: 50, customerId: 1 }, 1);
    expect(status.employeeWorkMode).toBe('FULLY_REMOTE');
    expect(status.geoFenceRequired).toBe(false);
    expect(status.isRemoteWorkActive).toBe(true);
  });
});
