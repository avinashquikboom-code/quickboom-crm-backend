import { BadRequestException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { LeadController } from "./lead.controller";
import { LeadRepository } from "./lead.repository";
import { LeadService } from "./lead.service";

describe("follow-up lead access", () => {
  const dto = { outcome: "Scheduled", schedule: true };
  const rescheduleDto = {
    nextFollowUpTime: "04:00 PM",
    scheduledAt: "2027-01-01T10:30:00.000Z",
    reason: "Customer requested",
  };
  const owner = { id: 21, employeeId: 31, role: "EMPLOYEE", customerId: 7 };
  const other = { id: 22, employeeId: 32, role: "EMPLOYEE", customerId: 7 };
  const lead = {
    id: 1,
    customerId: 7,
    employeeId: 31,
    assignedToId: 21,
    visits: [],
  };
  let repository: any;
  let service: LeadService;

  beforeEach(() => {
    repository = {
      findOne: jest.fn(async (tenant: number) => (tenant === 7 ? lead : null)),
      isVisitorUser: jest.fn().mockResolvedValue(false),
      logFollowUp: jest.fn().mockResolvedValue(lead),
      rescheduleFollowUp: jest.fn().mockResolvedValue(lead),
    };
    service = new LeadService(repository, {} as any);
  });

  it("passes the authenticated actor from the controller to the service", async () => {
    const mockService = { logFollowUp: jest.fn().mockResolvedValue(lead) };
    const controller = new LeadController(mockService as any);
    await controller.logFollowUp("7", "1", "21", dto, owner);
    expect(mockService.logFollowUp).toHaveBeenCalledWith(
      "7",
      "1",
      "21",
      dto,
      owner,
    );
  });

  it("allows an owner and denies an unassigned employee before any write", async () => {
    await expect(service.logFollowUp(7, 1, 21, dto, owner)).resolves.toEqual(
      lead,
    );
    expect(repository.logFollowUp).toHaveBeenCalledTimes(1);
    repository.logFollowUp.mockClear();
    await expect(service.logFollowUp(7, 1, 22, dto, other)).rejects.toThrow(
      ForbiddenException,
    );
    expect(repository.logFollowUp).not.toHaveBeenCalled();
  });

  it("denies a different tenant and a missing actor before any write", async () => {
    await expect(service.logFollowUp(8, 1, 21, dto, owner)).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.logFollowUp(7, 1, 21, dto, null)).rejects.toThrow(
      ForbiddenException,
    );
    expect(repository.logFollowUp).not.toHaveBeenCalled();
  });

  it("reschedules only for the assigned employee and records their employee id", async () => {
    await expect(
      service.rescheduleFollowUp(7, 1, 21, rescheduleDto, owner),
    ).resolves.toEqual(lead);
    expect(repository.rescheduleFollowUp).toHaveBeenCalledWith(
      7,
      1,
      21,
      31,
      rescheduleDto,
    );
    repository.rescheduleFollowUp.mockClear();
    await expect(
      service.rescheduleFollowUp(7, 1, 22, rescheduleDto, other),
    ).rejects.toThrow(ForbiddenException);
    expect(repository.rescheduleFollowUp).not.toHaveBeenCalled();
  });

  it("denies cross-tenant rescheduling and missing actors before any write", async () => {
    await expect(
      service.rescheduleFollowUp(8, 1, 21, rescheduleDto, owner),
    ).rejects.toThrow(NotFoundException);
    await expect(
      service.rescheduleFollowUp(7, 1, 21, rescheduleDto, null),
    ).rejects.toThrow(ForbiddenException);
    expect(repository.rescheduleFollowUp).not.toHaveBeenCalled();
  });

  it("repository rescheduleFollowUp updates existing lead in place and records audit metadata", async () => {
    const timelineCreates: any[] = [];
    const leadUpdates: any[] = [];
    const mockTx: any = {
      lead: {
        findFirst: jest.fn(async () => ({
          id: 1,
          nextFollowUpDate: new Date("2027-01-01T00:00:00.000Z"),
          nextFollowUpTime: "10:00 AM",
        })),
        update: jest.fn(async ({ data }: any) => {
          leadUpdates.push(data);
          return { id: 1, ...data };
        }),
      },
      leadActivityTimeline: {
        create: jest.fn(async ({ data }: any) => {
          timelineCreates.push(data);
          return data;
        }),
      },
    };
    const mockPrisma: any = {
      $transaction: jest.fn(async (cb: any) => cb(mockTx)),
    };
    const repo = new LeadRepository(mockPrisma);
    repo.findOne = jest.fn(async () => ({
      id: 1,
      nextFollowUpDate: new Date("2027-01-05T00:00:00.000Z"),
      nextFollowUpTime: "04:00 PM",
    })) as any;

    await repo.rescheduleFollowUp(7, 1, 21, 31, {
      nextFollowUpDate: "2027-01-05",
      nextFollowUpTime: "04:00 PM",
      scheduledAt: "2027-01-05T10:30:00.000Z",
      reason: "Client asked for evening slot",
    });

    expect(leadUpdates).toHaveLength(1);
    expect(leadUpdates[0].nextFollowUpDate.toISOString()).toBe(
      "2027-01-05T00:00:00.000Z",
    );
    expect(leadUpdates[0].nextFollowUpTime).toBe("04:00 PM");
    expect(timelineCreates).toHaveLength(1);
    expect(timelineCreates[0]).toMatchObject({
      leadId: 1,
      action: "FOLLOW_UP_RESCHEDULED",
      metadata: {
        rescheduledByUserId: 21,
        rescheduledByEmployeeId: 31,
        previousDate: "2027-01-01",
        previousTime: "10:00 AM",
        nextFollowUpDate: "2027-01-05",
        nextFollowUpTime: "04:00 PM",
        reason: "Client asked for evening slot",
      },
    });

    await expect(
      repo.rescheduleFollowUp(7, 1, 21, 31, {
        nextFollowUpDate: "2020-01-01",
        scheduledAt: "2020-01-01T10:00:00.000Z",
      }),
    ).rejects.toThrow(BadRequestException);
  });
});
