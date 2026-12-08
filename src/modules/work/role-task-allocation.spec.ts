import { Test, TestingModule } from '@nestjs/testing';
import { TaskStatus, WorkStatus, WorkType } from '@prisma/client';
import { WorkService } from './work.service';
import {
  WorkPermissionService,
  activityTypeForStep,
  normalizeActivityType,
  pickStepOwner,
  pickTeamMemberForType,
} from './work-permission.service';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * Tasks (pipeline steps) and activities must go to people whose role does them.
 */

const perm = (types: string[], isFullAccess = false) => ({
  role: isFullAccess ? 'ADMIN' : 'EMPLOYEE',
  allowedTypes: new Set(types),
  isFullAccess,
  isProductionManager: false,
  workPermissions: [] as string[],
});

const EDITOR = perm(['REEL_EDIT', 'VIDEO_EDITING']);
const POSTER = perm(['REEL_POST', 'STORY_POST', 'UPLOADING']);
const SHOOTER = perm(['REEL_SHOOT', 'SHOOT']);
const DESIGNER = perm(['POST_DESIGN', 'GRAPHIC_DESIGN']);

describe('normalizeActivityType: creative post stages', () => {
  it('classifies a creative post titled as its design stage as POST_DESIGN', () => {
    expect(normalizeActivityType({ workType: 'CREATIVE_POST', title: 'Creative Post #2: Design' })).toBe('POST_DESIGN');
  });

  it('keeps a creative post titled as its publish stage as REEL_POST', () => {
    expect(normalizeActivityType({ workType: 'CREATIVE_POST', title: 'Creative Post #2: Publish' })).toBe('REEL_POST');
  });

  it('leaves reel stages unchanged', () => {
    expect(normalizeActivityType({ workType: 'REEL', title: 'Reel #2: Post' })).toBe('REEL_POST');
    expect(normalizeActivityType({ workType: 'REEL', title: 'Reel #2: Edit' })).toBe('REEL_EDIT');
  });
});

describe('activityTypeForStep', () => {
  it.each([
    ['Reels Video Shoot', 'REEL_SHOOT'],
    ['Video Editing & Color Grading', 'REEL_EDIT'],
    ['Creative Post Design', 'POST_DESIGN'],
    ['Social Media Feed Upload', 'REEL_POST'],
    ['Publishing & Boosting', 'REEL_POST'],
    ['Customer Review & Approval', null],
    ['Captions & Hashtags', null],
    ['1. Asset & Content Preparation', null],
    ['2. Execute Rework / Re-edit / Redesign', null],
  ])('maps "%s" to %s', (title, expected) => {
    expect(activityTypeForStep(title)).toBe(expected);
  });
});

describe('pickStepOwner', () => {
  const shooterWorkAssignedPoster = [
    { id: 5, perm: POSTER }, // work assignee: a poster
    { id: 7, perm: EDITOR }, // editor
  ];

  it('does not give a shoot step to a poster', () => {
    expect(pickStepOwner('Reels Video Shoot', shooterWorkAssignedPoster)).toBeNull();
  });

  it('gives the editing step to the editor, never to the poster who holds the work', () => {
    expect(pickStepOwner('Video Editing & Color Grading', shooterWorkAssignedPoster)).toBe(7);
  });

  it('gives the design step to the work assignee when they design', () => {
    expect(pickStepOwner('Creative Post Design', [{ id: 8, perm: DESIGNER }, { id: 7, perm: EDITOR }])).toBe(8);
  });

  it('does not give the design step to an editor', () => {
    expect(pickStepOwner('Creative Post Design', [{ id: 7, perm: EDITOR }])).toBeNull();
  });

  it('leaves a step with no candidate unassigned rather than using the first person', () => {
    expect(pickStepOwner('Video Editing & Color Grading', [{ id: 5, perm: SHOOTER }, { id: null, perm: null }])).toBeNull();
  });

  it('leaves steps that need no role unassigned', () => {
    expect(pickStepOwner('Customer Review & Approval', [{ id: 8, perm: DESIGNER }])).toBeNull();
  });

  it('lets a full-access manager take any step', () => {
    expect(pickStepOwner('Video Editing & Color Grading', [{ id: 9, perm: perm([], true) }])).toBe(9);
  });
});

describe('pickTeamMemberForType', () => {
  const member = (employeeId: number, designation: string, department = 'Production') => ({
    employeeId,
    role: 'member',
    employee: { designation: { name: designation }, department: { name: department } },
  });

  it('returns null for an editing step when the team has only designers', () => {
    const members = [member(8, 'Graphic Designer'), member(9, 'Graphic Designer')];
    expect(pickTeamMemberForType('REEL_EDIT', members)).toBeNull();
  });

  it('does not treat a videographer as an editor', () => {
    const members = [member(4, 'Videographer'), member(7, 'Video Editor')];
    expect(pickTeamMemberForType('REEL_EDIT', members)).toBe(7);
    expect(pickTeamMemberForType('REEL_SHOOT', members)).toBe(4);
  });

  it('never hands a post to a sales or BPO executive', () => {
    const members = [member(6, 'Sales Executive', 'BPO'), member(5, 'Social Media Executive')];
    expect(pickTeamMemberForType('REEL_POST', members)).toBe(5);
    expect(pickTeamMemberForType('REEL_POST', [member(6, 'Sales Executive', 'BPO')])).toBeNull();
  });

  it('keeps the preferred member when they fit, otherwise round-robins among those who fit', () => {
    const members = [member(7, 'Video Editor'), member(10, 'Editor')];
    expect(pickTeamMemberForType('REEL_EDIT', members, 10)).toBe(10);
    expect(pickTeamMemberForType('REEL_EDIT', members, 8, 0)).toBe(7);
    expect(pickTeamMemberForType('REEL_EDIT', members, 8, 1)).toBe(10);
  });
});

describe('Employee calendar: activities follow roles', () => {
  let workService: WorkService;
  let prisma: any;
  let permissions: Record<number, ReturnType<typeof perm>>;

  // Work 201: a "Reel #2: Post" (post type) with its editing step given to editor 7.
  // Work 202: a creative post whose design step belongs to designer 8.
  const works = [
    {
      id: 201,
      customerId: 1,
      subscriptionId: null,
      assignedToId: 5,
      editorId: null,
      teamId: null,
      workType: WorkType.REEL,
      title: 'Reel #2: Post',
      description: null,
      scheduledDate: new Date('2026-12-10T10:00:00.000Z'),
      scheduledTime: '10:00 AM',
      status: WorkStatus.ASSIGNED,
      customer: { id: 1, name: 'Sibex Fitness', assignedEmployeeId: null, assignedEmployee: null, assignedTeamId: null, assignedTeam: null, socialMediaHandlers: [] },
      team: null,
      assignedTo: { id: 5, firstName: 'Pia', lastName: 'Poster' },
      editor: null,
      entitlement: null,
      subscription: null,
      tasks: [
        { id: 1, title: 'Reels Video Shoot', stepOrder: 1, status: 'PENDING', assignedToId: null },
        { id: 2, title: 'Video Editing & Color Grading', stepOrder: 2, status: 'PENDING', assignedToId: 7 },
        { id: 3, title: 'Social Media Feed Upload', stepOrder: 3, status: 'PENDING', assignedToId: 5 },
      ],
    },
    {
      id: 202,
      customerId: 1,
      subscriptionId: null,
      assignedToId: 8,
      editorId: null,
      teamId: null,
      workType: WorkType.CREATIVE_POST,
      title: 'Creative Post #2: Design',
      description: null,
      scheduledDate: new Date('2026-12-11T10:00:00.000Z'),
      scheduledTime: '11:00 AM',
      status: WorkStatus.ASSIGNED,
      customer: { id: 1, name: 'Sibex Fitness', assignedEmployeeId: null, assignedEmployee: null, assignedTeamId: null, assignedTeam: null, socialMediaHandlers: [] },
      team: null,
      assignedTo: { id: 8, firstName: 'Dev', lastName: 'Designer' },
      editor: null,
      entitlement: null,
      subscription: null,
      tasks: [{ id: 4, title: 'Creative Post Design', stepOrder: 1, status: 'PENDING', assignedToId: 8 }],
    },
  ];

  beforeEach(async () => {
    permissions = {
      5: perm(['REEL_POST', 'STORY_POST', 'UPLOADING']),
      7: perm(['REEL_EDIT', 'VIDEO_EDITING']),
      8: perm(['POST_DESIGN', 'GRAPHIC_DESIGN']),
    };
    prisma = {
      teamMember: { findMany: jest.fn().mockResolvedValue([]) },
      team: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn() },
      customer: { findMany: jest.fn().mockResolvedValue([]) },
      work: { findMany: jest.fn().mockResolvedValue(works), update: jest.fn() },
      workTask: { findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
      employee: {
        findUnique: jest.fn().mockImplementation(({ where }: any) =>
          where.id === 7 ? { id: 7, userId: 70, firstName: 'Eva', lastName: 'Editor', customerId: 1 } : null,
        ),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WorkService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: WorkPermissionService,
          useValue: {
            getAllowedActivityTypesForEmployee: jest.fn().mockImplementation(async (id: number) => permissions[id] ?? perm([])),
          },
        },
      ],
    }).compile();
    workService = module.get<WorkService>(WorkService);
  });

  it('shows an editor the post-typed work that holds their editing step', async () => {
    const calendar = await workService.getEmployeeCalendar(7);
    expect(calendar.map((c) => c.id)).toEqual(['201']);
  });

  it('shows the poster their post-typed work, but not the design work that is not theirs', async () => {
    const calendar = await workService.getEmployeeCalendar(5);
    // 201 is assigned to her and is a post; 202 is a design held by someone else.
    expect(calendar.map((c) => c.id)).toEqual(['201']);
  });

  it('shows a designer their design work and hides the post that is not theirs', async () => {
    const calendar = await workService.getEmployeeCalendar(8);
    expect(calendar.map((c) => c.id)).toEqual(['202']);
  });
});

describe('Team sync: steps follow roles', () => {
  let workService: WorkService;
  let prisma: any;

  const team = {
    id: 9,
    name: 'Content Team',
    leaderId: 11,
    leader: { id: 11, firstName: 'Lead', lastName: 'Person' },
    members: [
      { employeeId: 7, role: 'member', employee: { id: 7, firstName: 'Eva', lastName: 'Editor', designation: { name: 'Video Editor' }, department: { name: 'Production' } } },
      { employeeId: 8, role: 'member', employee: { id: 8, firstName: 'Dev', lastName: 'Designer', designation: { name: 'Graphic Designer' }, department: { name: 'Production' } } },
      { employeeId: 5, role: 'member', employee: { id: 5, firstName: 'Pia', lastName: 'Poster', designation: { name: 'Social Media Executive' }, department: { name: 'Production' } } },
      { employeeId: 6, role: 'member', employee: { id: 6, firstName: 'Sam', lastName: 'Seller', designation: { name: 'Sales Executive' }, department: { name: 'BPO' } } },
    ],
  };

  beforeEach(async () => {
    prisma = {
      team: { findUnique: jest.fn().mockResolvedValue(team) },
      work: {
        // Work 301 is a reel post that is held by the poster but has no team yet.
        findMany: jest.fn().mockResolvedValue([
          {
            id: 301,
            customerId: 1,
            assignedToId: 5,
            teamId: null,
            status: WorkStatus.ASSIGNED,
            workType: WorkType.REEL,
            title: 'Reel #2: Post',
            description: null,
            assignedTo: { id: 5, department: { name: 'Production' }, designation: { name: 'Social Media Executive' }, user: { userRoles: [] } },
          },
        ]),
        update: jest.fn().mockResolvedValue({}),
      },
      workTask: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, title: 'Reels Video Shoot', assignedToId: null },
          { id: 2, title: 'Video Editing & Color Grading', assignedToId: null },
          { id: 3, title: 'Social Media Feed Upload', assignedToId: null },
        ]),
        update: jest.fn().mockResolvedValue({}),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WorkService,
        { provide: PrismaService, useValue: prisma },
        { provide: WorkPermissionService, useValue: { getAllowedActivityTypesForEmployee: jest.fn() } },
      ],
    }).compile();
    workService = module.get<WorkService>(WorkService);
  });

  it('assigns each open step to a team member with the matching role', async () => {
    await workService.syncCustomerTeamWorkAssignments(1, 9);

    const stepUpdates = prisma.workTask.update.mock.calls.map(([args]: any) => args);
    // Editing goes to the editor, upload to the social executive; no shooter on the team, so the shoot step stays open.
    expect(stepUpdates).toEqual(
      expect.arrayContaining([
        { where: { id: 2 }, data: { assignedToId: 7 } },
        { where: { id: 3 }, data: { assignedToId: 5 } },
      ]),
    );
    expect(stepUpdates.find((a: any) => a.where.id === 1)).toBeUndefined();
  });

  it('never gives an open editing step to a designer on the team', async () => {
    await workService.syncCustomerTeamWorkAssignments(1, 9);
    const editUpdate = prisma.workTask.update.mock.calls.find(([a]: any) => a.where.id === 2);
    expect(editUpdate?.[0].data.assignedToId).not.toBe(8);
    expect(editUpdate?.[0].data.assignedToId).not.toBe(6);
  });

  it('leaves a role step unassigned when no team member has the role (no fallback to another member)', () => {
    const designersOnly = { ...team, members: team.members.filter((m) => m.employeeId === 8) };
    expect(
      workService.resolveTeamMemberForActivity({ workType: 'REEL', title: 'Reel #2: Edit' }, designersOnly.members, designersOnly.leaderId),
    ).toBeNull();
  });

  it('still uses the leader only when a team has no members at all', () => {
    expect(workService.resolveTeamMemberForActivity({ workType: 'REEL', title: 'Reel #2: Edit' }, [], 11)).toBe(11);
  });
});
