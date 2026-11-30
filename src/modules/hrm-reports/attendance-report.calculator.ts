import { getBusinessDate } from '../../common/utils/timezone.util';
import {
  countPayableAttendance,
  dateToMinutesInIST,
  isScheduledWorkday,
  isUnpaidLeaveType,
  parseTimeStringToMinutes,
} from '../payroll/salary-calculation';
import type { LeaveLine } from './leave-report.calculator';

/**
 * Monthly attendance report.
 *
 * Totals come from payroll's countPayableAttendance with the same inputs payroll uses, so the
 * attendance report and the salary slip can never disagree on present / absent / leave / holiday
 * days. The day-wise rows add the detail payroll does not store (punches, late and early minutes,
 * overtime, leave type). All dates are IST calendar dates, independent of the server timezone.
 */

export type AttendanceDay = {
  date: string;
  day: string;
  status: string;
  checkIn: string;
  checkOut: string;
  workingHours: number;
  lateMinutes: number;
  earlyMinutes: number;
  overtimeHours: number;
  leaveType: string;
  remarks: string;
};

export type AttendanceSummary = {
  calendarDays: number;
  inServiceDays: number;
  scheduledWorkingDays: number;
  presentDays: number;
  absentDays: number;
  halfDays: number;
  paidLeaveDays: number;
  unpaidLeaveDays: number;
  halfDayLeaves: number;
  weeklyOffs: number;
  publicHolidays: number;
  lateMarks: number;
  totalLateMinutes: number;
  earlyDepartures: number;
  totalEarlyMinutes: number;
  totalWorkingHours: number;
  overtimeHours: number;
  missingPunchOuts: number;
  attendancePercentage: number;
};

export type LeaveTypeUsage = { leaveType: string; paid: boolean; days: number };

export type AttendanceReport = {
  summary: AttendanceSummary;
  days: AttendanceDay[];
  leaveByType: LeaveTypeUsage[];
  leaveBalances: LeaveLine[];
  pendingCorrections: string[];
};

type Row = {
  date: Date;
  punchIn?: Date | null;
  punchOut?: Date | null;
  workingHours?: number | null;
  isLate?: boolean | null;
  lateMinutes?: number | null;
  status?: string | null;
};

type Leave = {
  fromDate: Date;
  toDate: Date;
  days?: number | null;
  durationType?: string | null;
  halfDaySession?: string | null;
  leaveType?: { name?: string | null; code?: string | null } | null;
};

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const round2 = (value: number) => Math.round(value * 100) / 100;
/** Date-only fields are keyed exactly as payroll keys them (UTC calendar date). */
const utcKey = (value: Date) => new Date(value).toISOString().slice(0, 10);

function hhmm(value?: Date | null) {
  if (!value) return '—';
  return dateToMinutesInIST(value).timeStr.slice(0, 5) || '—';
}

export function buildMonthlyAttendanceReport(input: {
  year: number;
  month: number;
  joiningDate?: Date | null;
  exitDate?: Date | null;
  shift?: { startTime?: string | null; endTime?: string | null; workingDays?: string[] | null; isNightShift?: boolean | null } | null;
  workingDaysPerWeek: number;
  halfDayDeductionPct?: number;
  holidays: Array<{ date: Date; name: string }>;
  attendance: Row[];
  /** APPROVED leave requests overlapping the month. */
  leaves: Leave[];
  /** APPROVED overtime requests in the month. */
  overtime: Array<{ overtimeDate: Date; approvedMinutes?: number | null; totalMinutes?: number | null }>;
  pending?: { leaveRequests?: number; overtimeRequests?: number };
  leaveBalances?: LeaveLine[];
}): AttendanceReport {
  const shiftDays = input.shift?.workingDays?.length ? input.shift.workingDays : undefined;
  const holidayByKey = new Map(input.holidays.map((holiday) => [getBusinessDate(new Date(holiday.date)), holiday.name]));
  const leaveMarks = input.leaves.map((leave) => ({
    from: leave.fromDate,
    to: leave.toDate,
    unpaid: isUnpaidLeaveType(leave.leaveType?.code, leave.leaveType?.name),
    durationType: leave.durationType,
    halfDaySession: leave.halfDaySession,
    days: leave.days ?? null,
  }));

  const totals = countPayableAttendance({
    year: input.year,
    month: input.month,
    joiningDate: input.joiningDate,
    exitDate: input.exitDate,
    shiftDays,
    workingDaysPerWeek: input.workingDaysPerWeek,
    halfDayDeductionPct: input.halfDayDeductionPct,
    attendance: input.attendance.map((row) => ({ date: row.date, status: row.status })),
    leaves: leaveMarks,
    holidays: input.holidays.map((holiday) => holiday.date),
  });

  const rowByKey = new Map<string, Row>();
  for (const row of input.attendance) rowByKey.set(getBusinessDate(new Date(row.date)), row);
  const overtimeByKey = new Map<string, number>();
  for (const request of input.overtime) {
    const key = getBusinessDate(new Date(request.overtimeDate));
    overtimeByKey.set(key, (overtimeByKey.get(key) || 0) + Number(request.approvedMinutes ?? request.totalMinutes ?? 0));
  }
  const shiftStart = parseTimeStringToMinutes(input.shift?.startTime);
  const shiftEndRaw = parseTimeStringToMinutes(input.shift?.endTime);
  const overnight = Boolean(input.shift?.isNightShift) || (shiftStart != null && shiftEndRaw != null && shiftEndRaw <= shiftStart);
  const shiftEnd = shiftEndRaw == null ? null : shiftEndRaw + (overnight ? 1440 : 0);

  const joiningKey = input.joiningDate ? utcKey(input.joiningDate) : null;
  const exitKey = input.exitDate ? utcKey(input.exitDate) : null;
  const daysInMonth = new Date(Date.UTC(input.year, input.month, 0)).getUTCDate();
  const usage = new Map<string, LeaveTypeUsage>();
  const days: AttendanceDay[] = [];
  let lateMarks = 0;
  let totalLateMinutes = 0;
  let earlyDepartures = 0;
  let totalEarlyMinutes = 0;
  let totalWorkingHours = 0;
  let overtimeMinutes = 0;
  let missingPunchOuts = 0;
  let halfDayLeaves = 0;

  for (let d = 1; d <= daysInMonth; d += 1) {
    const date = new Date(Date.UTC(input.year, input.month - 1, d));
    const key = utcKey(date);
    const row = rowByKey.get(key);
    const status = String(row?.status || '').toUpperCase();
    const worked = Number(row?.workingHours || 0);
    const otMinutes = overtimeByKey.get(key) || 0;
    const base = { date: key, day: DAY_NAMES[date.getUTCDay()], checkIn: hhmm(row?.punchIn), checkOut: hhmm(row?.punchOut), workingHours: round2(worked), lateMinutes: 0, earlyMinutes: 0, overtimeHours: round2(otMinutes / 60), leaveType: '', remarks: '' };

    if (joiningKey && key < joiningKey) { days.push({ ...base, status: 'NOT JOINED', remarks: 'Before joining date' }); continue; }
    if (exitKey && key > exitKey) { days.push({ ...base, status: 'EXITED', remarks: 'After last working day' }); continue; }

    const scheduled = isScheduledWorkday(date, shiftDays, input.workingDaysPerWeek);
    const holiday = holidayByKey.get(key);
    const dayLeaves = input.leaves.filter((leave) => key >= utcKey(leave.fromDate) && key <= utcKey(leave.toDate));
    const fullLeave = dayLeaves.find((leave) => !(String(leave.durationType || '').toUpperCase() === 'HALF_DAY' || Number(leave.days) === 0.5));
    const halfLeaves = dayLeaves.filter((leave) => leave !== fullLeave && (String(leave.durationType || '').toUpperCase() === 'HALF_DAY' || Number(leave.days) === 0.5));
    const addUsage = (leave: Leave, amount: number) => {
      const name = leave.leaveType?.name || 'Leave';
      const paid = !isUnpaidLeaveType(leave.leaveType?.code, leave.leaveType?.name);
      const current = usage.get(name) || { leaveType: name, paid, days: 0 };
      current.days = round2(current.days + amount);
      usage.set(name, current);
    };

    // Same precedence as payroll: weekly off > holiday > full-day leave > half-day leave > attendance.
    let dayStatus: string;
    let leaveType = '';
    let remarks = '';
    if (!scheduled) {
      dayStatus = 'WEEKLY OFF';
      if (row?.punchIn) remarks = 'Worked on weekly off';
    } else if (holiday) {
      dayStatus = 'HOLIDAY';
      remarks = holiday;
    } else if (fullLeave) {
      const unpaid = isUnpaidLeaveType(fullLeave.leaveType?.code, fullLeave.leaveType?.name);
      dayStatus = unpaid ? 'UNPAID LEAVE' : 'PAID LEAVE';
      leaveType = fullLeave.leaveType?.name || 'Leave';
      addUsage(fullLeave, 1);
    } else if (halfLeaves.length) {
      halfDayLeaves += 1;
      halfLeaves.forEach((leave) => addUsage(leave, 0.5));
      leaveType = halfLeaves.map((leave) => `${leave.leaveType?.name || 'Leave'} (${leave.halfDaySession === 'SECOND_HALF' ? '2nd' : '1st'} half)`).join(', ');
      dayStatus = ['PRESENT', 'LATE', 'REMOTE', 'WFH', 'HALF_DAY'].includes(status) ? 'HALF-DAY LEAVE + PRESENT' : 'HALF-DAY LEAVE + ABSENT';
    } else if (status === 'HALF_DAY') {
      dayStatus = 'HALF DAY';
    } else if (['PRESENT', 'LATE', 'REMOTE', 'WFH'].includes(status)) {
      dayStatus = status === 'LATE' || row?.isLate ? 'LATE' : status === 'PRESENT' ? 'PRESENT' : status;
    } else {
      dayStatus = 'ABSENT';
    }

    let lateMinutes = 0;
    let earlyMinutes = 0;
    const counted = scheduled && !holiday && !fullLeave;
    if (counted && row?.punchIn) {
      if (row.isLate || status === 'LATE') {
        lateMinutes = Math.max(0, Number(row.lateMinutes || 0));
        lateMarks += 1;
        totalLateMinutes += lateMinutes;
      }
      if (!row.punchOut) {
        missingPunchOuts += 1;
        remarks = remarks || 'Missing check-out';
      } else if (shiftEnd != null && !halfLeaves.length && status !== 'HALF_DAY') {
        const outIst = dateToMinutesInIST(row.punchOut);
        const out = outIst.minutes + (outIst.dateStr > key ? 1440 : 0);
        if (out < shiftEnd) {
          earlyMinutes = shiftEnd - out;
          earlyDepartures += 1;
          totalEarlyMinutes += earlyMinutes;
        }
      }
    }
    if (row?.punchIn) totalWorkingHours += worked;
    overtimeMinutes += otMinutes;
    days.push({ ...base, status: dayStatus, lateMinutes, earlyMinutes, leaveType, remarks });
  }

  const scheduledWorkingDays = totals.workingDays - totals.holidayDays;
  const attendanceBase = scheduledWorkingDays - totals.paidLeaveDays - totals.unpaidLeaveDays;
  const attended = totals.presentDays + totals.halfDays * 0.5;
  const pendingCorrections: string[] = [];
  if (missingPunchOuts) pendingCorrections.push(`${missingPunchOuts} day(s) with a missing check-out (incomplete shift).`);
  if (input.pending?.leaveRequests) pendingCorrections.push(`${input.pending.leaveRequests} leave request(s) still pending approval; not counted as leave.`);
  if (input.pending?.overtimeRequests) pendingCorrections.push(`${input.pending.overtimeRequests} overtime request(s) still pending approval; not counted as overtime.`);

  return {
    summary: {
      calendarDays: totals.calendarDays,
      inServiceDays: totals.calendarDays - totals.nonServiceDays,
      scheduledWorkingDays,
      presentDays: round2(totals.presentDays),
      absentDays: round2(totals.absentDays),
      halfDays: totals.halfDays,
      paidLeaveDays: round2(totals.paidLeaveDays),
      unpaidLeaveDays: round2(totals.unpaidLeaveDays),
      halfDayLeaves,
      weeklyOffs: totals.weeklyOffDays,
      publicHolidays: totals.holidayDays,
      lateMarks,
      totalLateMinutes,
      earlyDepartures,
      totalEarlyMinutes,
      totalWorkingHours: round2(totalWorkingHours),
      overtimeHours: round2(overtimeMinutes / 60),
      missingPunchOuts,
      attendancePercentage: attendanceBase > 0 ? Math.round((attended / attendanceBase) * 1000) / 10 : 0,
    },
    days,
    leaveByType: [...usage.values()].sort((a, b) => b.days - a.days),
    leaveBalances: input.leaveBalances || [],
    pendingCorrections,
  };
}
