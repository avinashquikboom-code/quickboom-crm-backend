import { TaskStatus, WorkStatus } from '@prisma/client';
import { ActivityPermission } from './work-permission.service';
import { OpenStepRow, applyRoleStepFixes, planRoleStepFixes } from './role-step-cleanup';

const perm = (types: string[], isFullAccess = false): ActivityPermission => ({
  isFullAccess,
  allowedTypes: new Set(types),
});

const POSTER = perm(['REEL_POST', 'STORY_POST', 'UPLOADING']);
const EDITOR = perm(['REEL_EDIT', 'VIDEO_EDITING']);
const SHOOTER = perm(['REEL_SHOOT', 'SHOOT']);
const DESIGNER = perm(['POST_DESIGN', 'GRAPHIC_DESIGN']);

const roles: Record<number, ActivityPermission> = { 5: POSTER, 7: EDITOR, 8: DESIGNER, 9: SHOOTER };
const lookup = jest.fn(async (employeeId: number) => roles[employeeId] ?? null);

type StepOverrides = Omit<Partial<OpenStepRow>, 'work'> & { work?: Partial<OpenStepRow['work']> };

const step = (over: StepOverrides = {}): OpenStepRow => {
  const { work: workOver, ...rest } = over;
  return {
    id: 1,
    title: 'Reels Video Shoot',
    status: TaskStatus.PENDING,
    assignedToId: 5,
    ...rest,
    work: {
      id: 100,
      status: WorkStatus.ASSIGNED,
      customerId: 1,
      assignedToId: 5,
      editorId: null,
      ...workOver,
    },
  };
};

beforeEach(() => lookup.mockClear());

describe('planRoleStepFixes', () => {
  it('opens a shoot step held by a poster when nobody on the work shoots', async () => {
    const { fixes, skipped } = await planRoleStepFixes([step()], lookup);
    expect(skipped).toEqual([]);
    expect(fixes).toEqual([
      expect.objectContaining({ stepId: 1, workId: 100, from: 5, to: null, activityType: 'REEL_SHOOT' }),
    ]);
  });

  it('moves an editing step held by a poster to the editor on the work', async () => {
    const row = step({
      id: 2,
      title: 'Video Editing & Color Grading',
      work: { editorId: 7, assignedToId: 5 },
    });
    const { fixes } = await planRoleStepFixes([row], lookup);
    expect(fixes).toEqual([expect.objectContaining({ stepId: 2, from: 5, to: 7, activityType: 'REEL_EDIT' })]);
  });

  it('leaves a step alone when its assignee has the role', async () => {
    const { fixes } = await planRoleStepFixes([step({ id: 3, title: 'Social Media Feed Upload', assignedToId: 5 })], lookup);
    expect(fixes).toEqual([]);
  });

  it('never moves steps that need no role (reviews, captions, rework)', async () => {
    const rows = [
      step({ id: 4, title: 'Customer Review & Approval', assignedToId: 5 }),
      step({ id: 5, title: 'Captions & Hashtags', assignedToId: 5 }),
      step({ id: 6, title: '2. Execute Rework / Re-edit / Redesign', assignedToId: 5 }),
    ];
    const { fixes } = await planRoleStepFixes(rows, lookup);
    expect(fixes).toEqual([]);
  });

  it('leaves a full-access assignee on any step', async () => {
    roles[11] = perm([], true);
    const row = step({ id: 7, title: 'Video Editing & Color Grading', assignedToId: 11, work: { assignedToId: 11 } });
    const { fixes } = await planRoleStepFixes([row], lookup);
    expect(fixes).toEqual([]);
    delete roles[11];
  });

  it('does not touch a step that has started, or any step on work that has started', async () => {
    const rows = [
      step({ id: 8, status: TaskStatus.IN_PROGRESS }),
      step({ id: 9, work: { status: WorkStatus.IN_PROGRESS } }),
      step({ id: 10, work: { status: WorkStatus.COMPLETED } }),
    ];
    const { fixes, skipped } = await planRoleStepFixes(rows, lookup);
    expect(fixes).toEqual([]);
    expect(skipped.map((s) => s.stepId)).toEqual([8, 9, 10]);
  });

  it('skips a step when the assignee role cannot be read, rather than guessing', async () => {
    const row = step({ id: 11, assignedToId: 404 });
    const { fixes, skipped } = await planRoleStepFixes([row], lookup);
    expect(fixes).toEqual([]);
    expect(skipped).toEqual([{ stepId: 11, reason: 'role could not be read' }]);
  });

  it('reads each employee role once, however many steps they hold', async () => {
    const rows = [step({ id: 12 }), step({ id: 13 }), step({ id: 14 })];
    await planRoleStepFixes(rows, lookup);
    expect(lookup.mock.calls.filter(([id]) => id === 5)).toHaveLength(1);
  });
});

describe('applyRoleStepFixes', () => {
  it('updates only steps that still match the plan, and counts the rest as conflicts', async () => {
    const prisma = {
      workTask: {
        updateMany: jest.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }),
      },
    };
    const result = await applyRoleStepFixes(prisma, [
      { stepId: 1, workId: 100, customerId: 1, title: 'x', activityType: 'REEL_SHOOT', from: 5, to: null },
      { stepId: 2, workId: 100, customerId: 1, title: 'y', activityType: 'REEL_EDIT', from: 5, to: 7 },
    ]);
    expect(result).toEqual({ updated: 1, conflicts: 1 });
    expect(prisma.workTask.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: 1, assignedToId: 5, status: TaskStatus.PENDING, work: { status: { in: [WorkStatus.SCHEDULED, WorkStatus.ASSIGNED] } } },
      data: { assignedToId: null },
    });
  });
});
