import PDFDocument = require('pdfkit');
import { drawPdfHeaderLogo } from './report-branding.util';
import * as path from 'path';
import * as fs from 'fs';

export interface CalendarAppointmentData {
  appointmentNo?: string;
  customerName: string;
  companyName?: string;
  eventTitle: string;
  date: string | Date;
  time?: string;
  duration?: string;
  location?: string;
  assignedEmployeeName?: string;
  assignedEmployeeEmail?: string;
  assignedEmployeePhone?: string;
  customerEmail?: string;
  customerPhone?: string;
  notes?: string;
  agenda?: string;
}

function resolveFontPaths(): { regular: string; bold: string } | null {
  const candidateDirs = [
    path.join(__dirname, '../../../assets/fonts'),
    path.join(process.cwd(), 'assets/fonts'),
  ];

  for (const dir of candidateDirs) {
    const regular = path.join(dir, 'Roboto-Regular.ttf');
    const bold = path.join(dir, 'Roboto-Bold.ttf');
    if (fs.existsSync(regular) && fs.existsSync(bold)) {
      return { regular, bold };
    }
  }
  return null;
}

export async function generateCalendarAppointmentPdfBuffer(
  data: CalendarAppointmentData,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 40, size: 'A4' });
      const chunks: Buffer[] = [];

      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => {
        const pdfBuffer = Buffer.concat(chunks);
        resolve(pdfBuffer);
      });
      doc.on('error', (err) => {
        reject(err);
      });

      const fontPaths = resolveFontPaths();
      let regularFont = 'Helvetica';
      let boldFont = 'Helvetica-Bold';

      if (fontPaths) {
        doc.registerFont('CalFont', fontPaths.regular);
        doc.registerFont('CalFont-Bold', fontPaths.bold);
        regularFont = 'CalFont';
        boldFont = 'CalFont-Bold';
      }

      const primaryColor = '#0284C7'; // Sky Blue / Cyan
      const darkColor = '#0F172A';
      const grayColor = '#64748B';
      const borderCol = '#E2E8F0';
      const lightBg = '#F8FAFC';

      const apptNo = data.appointmentNo || `APT-${Date.now().toString(36).toUpperCase()}`;
      const company = data.companyName || 'QUIKBOOM Digital Marketing Agency';

      // Header & Branding
      const { textStartX } = drawPdfHeaderLogo(doc, { x: 40, y: 40, maxWidth: 40, maxHeight: 40 });
      doc.fillColor(primaryColor).fontSize(20).font(boldFont).text('QB Suite CRM', textStartX, 40);
      doc.fillColor(grayColor).fontSize(8.5).font(regularFont)
        .text(company, textStartX, 62)
        .text('Customer Calendar & Appointment Scheduling', textStartX, 74);

      doc.fillColor(darkColor).fontSize(16).font(boldFont).text('MEETING CONFIRMATION', 300, 40, { width: 255, align: 'right' });
      doc.fillColor(primaryColor).fontSize(10).font(boldFont).text(apptNo, 300, 60, { width: 255, align: 'right' });
      doc.fillColor(grayColor).fontSize(8.5).font(regularFont)
        .text(`Issued: ${new Date().toLocaleDateString('en-IN')}`, 300, 74, { width: 255, align: 'right' });

      doc.moveTo(40, 95).lineTo(555, 95).strokeColor(borderCol).lineWidth(1).stroke();

      // Meeting Details Card (Background box)
      const cardTop = 110;
      doc.rect(40, cardTop, 515, 110).fillAndStroke(lightBg, borderCol);

      doc.fillColor(primaryColor).fontSize(12).font(boldFont)
        .text(data.eventTitle || 'Scheduled Business Meeting', 55, cardTop + 14);

      const dateStr = data.date instanceof Date ? data.date.toLocaleDateString('en-IN') : String(data.date);
      const timeStr = data.time || '10:00 AM';
      const locationStr = data.location || 'Online Video Meeting / Office';

      doc.fillColor(darkColor).fontSize(9.5).font(regularFont);
      doc.text(`📅 Date: ${dateStr}`, 55, cardTop + 38);
      doc.text(`⏰ Time: ${timeStr} (IST)`, 55, cardTop + 56);
      doc.text(`📍 Location / Link: ${locationStr}`, 55, cardTop + 74);

      // Attendees Section (2 Columns: Customer on Left, Representative on Right)
      const attendeeTop = 240;

      // Left Column - Client
      doc.rect(40, attendeeTop, 245, 120).fillAndStroke('#FFFFFF', borderCol);
      doc.fillColor(grayColor).fontSize(9).font(boldFont).text('CLIENT / ATTENDEE', 55, attendeeTop + 12);
      doc.fillColor(darkColor).fontSize(11).font(boldFont).text(data.customerName || 'Valued Client', 55, attendeeTop + 28);
      doc.fillColor(grayColor).fontSize(8.5).font(regularFont)
        .text(`Email: ${data.customerEmail || 'Registered Email'}`, 55, attendeeTop + 48)
        .text(`Phone: ${data.customerPhone || 'Registered Phone'}`, 55, attendeeTop + 62);

      // Right Column - Assigned Representative
      doc.rect(310, attendeeTop, 245, 120).fillAndStroke('#FFFFFF', borderCol);
      doc.fillColor(grayColor).fontSize(9).font(boldFont).text('ASSIGNED REPRESENTATIVE', 325, attendeeTop + 12);
      doc.fillColor(darkColor).fontSize(11).font(boldFont).text(data.assignedEmployeeName || 'QuickBoom Representative', 325, attendeeTop + 28);
      doc.fillColor(grayColor).fontSize(8.5).font(regularFont)
        .text(`Email: ${data.assignedEmployeeEmail || 'team@quikboom.com'}`, 325, attendeeTop + 48)
        .text(`Phone: ${data.assignedEmployeePhone || 'Support Desk'}`, 325, attendeeTop + 62);

      // Agenda & Notes Section
      const notesTop = 380;
      doc.rect(40, notesTop, 515, 80).fillAndStroke('#FFFFFF', borderCol);
      doc.fillColor(grayColor).fontSize(9).font(boldFont).text('MEETING NOTES & AGENDA', 55, notesTop + 12);
      doc.fillColor(darkColor).fontSize(8.5).font(regularFont)
        .text(data.notes || data.agenda || 'Discussion of digital marketing scope, project milestones, and business deliverables.', 55, notesTop + 28, { width: 485 });

      // Footer
      doc.moveTo(40, 720).lineTo(555, 720).strokeColor(borderCol).lineWidth(1).stroke();
      doc.fillColor(grayColor).fontSize(8).font(regularFont)
        .text('This is a system-generated appointment confirmation from QuickBoom CRM.', 40, 730, { align: 'center', width: 515 })
        .text('For rescheduling or inquiries, please contact your assigned representative.', 40, 742, { align: 'center', width: 515 });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

export interface CustomerCalendarScheduleActivity {
  date: string;
  isoDate?: string;
  dayOfWeek?: string;
  monthLabel?: string;
  startTime: string;
  endTime: string;
  activityName: string;
  workDescription: string;
  assignedEmployee: string;
  status: string;
  instructions?: string;
}

export interface CustomerWorkCalendarPdfData {
  customerName: string;
  businessName?: string;
  customerPhone: string;
  customerEmail: string;
  subscriptionId: number | string;
  companyName: string;
  planName: string;
  purchaseDate: string;
  planStartDate: string;
  planEndDate: string;
  workStartDate: string;
  generatedDate?: string;
  timezone?: string;
  summary?: {
    total: number;
    completed: number;
    pending: number;
    assigned: number;
    cancelled: number;
    remaining: number;
    completionPct: number;
    firstScheduledDate: string;
    lastScheduledDate: string;
    nextScheduledActivity: string;
  };
  activities: CustomerCalendarScheduleActivity[];
}

function statusCategory(raw: string): 'COMPLETED' | 'CANCELLED' | 'ASSIGNED' | 'PENDING' {
  const s = String(raw || '').toUpperCase();
  if (s.includes('COMPLET') || s.includes('DONE') || s === 'APPROV' || s === 'APPROVED') return 'COMPLETED';
  if (s.includes('CANCEL') || s.includes('SKIP')) return 'CANCELLED';
  if (s.includes('ASSIGN') || s.includes('PROGRESS') || s.includes('SHOOT') || s.includes('REVIEW')) return 'ASSIGNED';
  return 'PENDING';
}

function statusColorHex(cat: 'COMPLETED' | 'CANCELLED' | 'ASSIGNED' | 'PENDING'): string {
  if (cat === 'COMPLETED') return '#16A34A';
  if (cat === 'ASSIGNED') return '#D97706';
  if (cat === 'CANCELLED') return '#64748B';
  return '#2563EB';
}

export async function generateCustomerWorkCalendarPdfBuffer(
  data: CustomerWorkCalendarPdfData,
): Promise<Buffer> {
  if (!Array.isArray(data.activities) || data.activities.length === 0) {
    throw new Error('Cannot generate Customer Calendar PDF without scheduled activities.');
  }
  return new Promise<Buffer>((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 36, size: 'A4', bufferPages: true });
      const chunks: Buffer[] = [];

      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', (err) => reject(err));

      const fontPaths = resolveFontPaths();
      let regularFont = 'Helvetica';
      let boldFont = 'Helvetica-Bold';
      if (fontPaths) {
        doc.registerFont('CalWorkFont', fontPaths.regular);
        doc.registerFont('CalWorkFont-Bold', fontPaths.bold);
        regularFont = 'CalWorkFont';
        boldFont = 'CalWorkFont-Bold';
      }

      const greenPrimary = '#16A34A';
      const greenDark = '#14532D';
      const greenSoft = '#F0FDF4';
      const borderCol = '#BBF7D0';
      const slateBorder = '#E2E8F0';
      const darkText = '#0F172A';
      const mutedText = '#64748B';

      const computedSummary = data.summary || (() => {
        let completed = 0;
        let pending = 0;
        let assigned = 0;
        let cancelled = 0;
        for (const a of data.activities) {
          const cat = statusCategory(a.status);
          if (cat === 'COMPLETED') completed++;
          else if (cat === 'CANCELLED') cancelled++;
          else if (cat === 'ASSIGNED') assigned++;
          else pending++;
        }
        const activeTotal = Math.max(0, data.activities.length - cancelled);
        const remaining = Math.max(0, activeTotal - completed);
        const completionPct = activeTotal > 0 ? Math.round((completed / activeTotal) * 100) : 0;
        const nextAct = data.activities.find((a) => {
          const cat = statusCategory(a.status);
          return cat === 'PENDING' || cat === 'ASSIGNED';
        });
        return {
          total: activeTotal,
          completed,
          pending,
          assigned,
          cancelled,
          remaining,
          completionPct,
          firstScheduledDate: data.activities[0]?.date || 'N/A',
          lastScheduledDate: data.activities[data.activities.length - 1]?.date || 'N/A',
          nextScheduledActivity: nextAct ? `${nextAct.activityName} (${nextAct.date})` : 'All completed',
        };
      })();

      const generatedStr = data.generatedDate || new Date().toLocaleDateString('en-IN', {
        timeZone: data.timezone || 'Asia/Kolkata',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });

      // Header
      const { textStartX } = drawPdfHeaderLogo(doc, { x: 36, y: 36, maxWidth: 38, maxHeight: 38 });
      doc.fillColor(greenPrimary).fontSize(18).font(boldFont).text('QB Suite CRM', textStartX, 36);
      doc.fillColor(mutedText).fontSize(8.5).font(regularFont)
        .text(data.companyName || 'QuickBoom CRM', textStartX, 57)
        .text(`Timezone: ${data.timezone || 'Asia/Kolkata'}`, textStartX, 69);

      doc.fillColor(greenDark).fontSize(14).font(boldFont)
        .text('CUSTOMER WORK CALENDAR', 280, 36, { width: 279, align: 'right' });
      doc.fillColor(greenPrimary).fontSize(9.5).font(boldFont)
        .text(`Subscription #${data.subscriptionId}`, 280, 55, { width: 279, align: 'right' });
      doc.fillColor(mutedText).fontSize(8.5).font(regularFont)
        .text(`Generated: ${generatedStr}`, 280, 69, { width: 279, align: 'right' });

      doc.moveTo(36, 90).lineTo(559, 90).strokeColor(borderCol).lineWidth(1.2).stroke();

      // Customer & Plan Info Cards
      const infoTop = 100;
      doc.rect(36, infoTop, 254, 114).fillAndStroke(greenSoft, borderCol);
      doc.fillColor(greenDark).fontSize(9).font(boldFont).text('CUSTOMER INFORMATION', 48, infoTop + 10);
      doc.fillColor(darkText).fontSize(9.5).font(boldFont)
        .text(data.customerName || 'Customer', 48, infoTop + 26, { width: 230 });
      doc.fillColor(mutedText).fontSize(8.2).font(regularFont)
        .text(`Business: ${data.businessName || data.customerName || 'N/A'}`, 48, infoTop + 42, { width: 230 })
        .text(`Phone: ${data.customerPhone || 'N/A'}`, 48, infoTop + 56, { width: 230 })
        .text(`Email: ${data.customerEmail || 'N/A'}`, 48, infoTop + 70, { width: 230 })
        .text(`Subscription ID: #${data.subscriptionId}`, 48, infoTop + 84, { width: 230 });

      doc.rect(305, infoTop, 254, 114).fillAndStroke('#FFFFFF', slateBorder);
      doc.fillColor(greenDark).fontSize(9).font(boldFont).text('PLAN & PROGRESS DETAILS', 317, infoTop + 10);
      doc.fillColor(darkText).fontSize(9.5).font(boldFont)
        .text(data.planName || 'Subscription Plan', 317, infoTop + 26, { width: 230 });
      doc.fillColor(mutedText).fontSize(8.2).font(regularFont)
        .text(`Purchase Date: ${data.purchaseDate}`, 317, infoTop + 42, { width: 230 })
        .text(`Validity: ${data.planStartDate} to ${data.planEndDate}`, 317, infoTop + 56, { width: 230 })
        .text(`Work Start Date: ${data.workStartDate}`, 317, infoTop + 70, { width: 230 })
        .text(
          `Progress: ${computedSummary.completed}/${computedSummary.total} (${computedSummary.completionPct}%) • Remaining: ${computedSummary.remaining}`,
          317,
          infoTop + 84,
          { width: 230 },
        );

      // Schedule Summary Bar
      const sumTop = 224;
      doc.rect(36, sumTop, 523, 56).fillAndStroke('#F8FAFC', slateBorder);
      doc.fillColor(greenDark).fontSize(8.5).font(boldFont).text('SCHEDULE SUMMARY', 48, sumTop + 8);
      doc.fillColor(darkText).fontSize(8).font(regularFont)
        .text(
          `Total Active: ${computedSummary.total}   |   Completed: ${computedSummary.completed}   |   Pending: ${computedSummary.pending}   |   Assigned: ${computedSummary.assigned}   |   Cancelled: ${computedSummary.cancelled}`,
          48,
          sumTop + 22,
          { width: 500 },
        );
      doc.fillColor(mutedText).fontSize(7.8).font(regularFont)
        .text(
          `First: ${computedSummary.firstScheduledDate}   •   Last: ${computedSummary.lastScheduledDate}   •   Next: ${computedSummary.nextScheduledActivity}`,
          48,
          sumTop + 37,
          { width: 500 },
        );

      // Monthly Calendar Overview (based on first activity ISO date or current month)
      let y = 292;
      const firstIso = data.activities.find((a) => a.isoDate)?.isoDate;
      const gridBaseDate = firstIso ? new Date(firstIso) : new Date();
      if (!Number.isNaN(gridBaseDate.getTime())) {
        const calYear = gridBaseDate.getUTCFullYear();
        const calMonth = gridBaseDate.getUTCMonth();
        const monthTitle = new Date(Date.UTC(calYear, calMonth, 1)).toLocaleDateString('en-IN', {
          month: 'long',
          year: 'numeric',
          timeZone: 'UTC',
        });

        const dayStatusMap = new Map<number, 'COMPLETED' | 'CANCELLED' | 'ASSIGNED' | 'PENDING'>();
        for (const act of data.activities) {
          if (!act.isoDate) continue;
          const d = new Date(act.isoDate);
          if (!Number.isNaN(d.getTime()) && d.getUTCFullYear() === calYear && d.getUTCMonth() === calMonth) {
            const cat = statusCategory(act.status);
            const cur = dayStatusMap.get(d.getUTCDate());
            if (!cur || cat === 'COMPLETED' || (cat === 'ASSIGNED' && cur === 'PENDING')) {
              dayStatusMap.set(d.getUTCDate(), cat);
            }
          }
        }

        doc.fillColor(greenDark).fontSize(9.5).font(boldFont)
          .text(`MONTHLY OVERVIEW — ${monthTitle.toUpperCase()}`, 36, y);
        // Legend on right
        doc.fontSize(7.5).font(regularFont);
        doc.fillColor('#16A34A').text('● Completed', 310, y + 1);
        doc.fillColor('#2563EB').text('● Pending', 378, y + 1);
        doc.fillColor('#D97706').text('● Assigned', 435, y + 1);
        doc.fillColor('#64748B').text('● Cancelled', 495, y + 1);
        y += 14;

        const daysInMonth = new Date(Date.UTC(calYear, calMonth + 1, 0)).getUTCDate();
        const firstDow = new Date(Date.UTC(calYear, calMonth, 1)).getUTCDay(); // 0=Sun
        const cellW = 523 / 7;
        const cellH = 18;
        const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        for (let c = 0; c < 7; c++) {
          doc.rect(36 + c * cellW, y, cellW, 15).fillAndStroke(greenSoft, borderCol);
          doc.fillColor(greenDark).fontSize(7.5).font(boldFont)
            .text(weekdays[c], 36 + c * cellW, y + 4, { width: cellW, align: 'center' });
        }
        y += 15;

        let col = firstDow;
        let rowY = y;
        for (let c = 0; c < firstDow; c++) {
          doc.rect(36 + c * cellW, rowY, cellW, cellH).fillAndStroke('#F8FAFC', slateBorder);
        }
        for (let day = 1; day <= daysInMonth; day++) {
          const x = 36 + col * cellW;
          const st = dayStatusMap.get(day);
          doc.rect(x, rowY, cellW, cellH).fillAndStroke('#FFFFFF', slateBorder);
          doc.fillColor(st ? statusColorHex(st) : darkText)
            .fontSize(7.5)
            .font(st ? boldFont : regularFont)
            .text(st ? `${day} •` : String(day), x, rowY + 5, { width: cellW, align: 'center' });
          col++;
          if (col === 7 && day < daysInMonth) {
            col = 0;
            rowY += cellH;
          }
        }
        while (col > 0 && col < 7) {
          doc.rect(36 + col * cellW, rowY, cellW, cellH).fillAndStroke('#F8FAFC', slateBorder);
          col++;
        }
        y = rowY + cellH + 14;
      }

      // Calendar Schedule Table
      if (y > 680) {
        doc.addPage();
        y = 36;
      }
      doc.fillColor(greenDark).fontSize(10.5).font(boldFont)
        .text(`COMPLETE SCHEDULE (${data.activities.length} ACTIVITIES)`, 36, y);
      y += 16;

      const drawTableHeader = (topY: number) => {
        doc.rect(36, topY, 523, 22).fillAndStroke(greenPrimary, greenPrimary);
        doc.fillColor('#FFFFFF').fontSize(7.8).font(boldFont);
        doc.text('Date & Day', 42, topY + 7, { width: 88 });
        doc.text('Time', 132, topY + 7, { width: 66 });
        doc.text('Activity / Task', 200, topY + 7, { width: 108 });
        doc.text('Description & Notes', 310, topY + 7, { width: 120 });
        doc.text('Assigned To', 432, topY + 7, { width: 70 });
        doc.text('Status', 504, topY + 7, { width: 52 });
        return topY + 22;
      };

      y = drawTableHeader(y);

      let lastMonthLabel = '';
      for (let i = 0; i < data.activities.length; i++) {
        const act = data.activities[i];
        if (act.monthLabel && act.monthLabel !== lastMonthLabel) {
          lastMonthLabel = act.monthLabel;
          if (y + 20 > 775) {
            doc.addPage();
            y = 36;
            y = drawTableHeader(y);
          }
          doc.rect(36, y, 523, 18).fillAndStroke(greenSoft, borderCol);
          doc.fillColor(greenDark).fontSize(8).font(boldFont).text(act.monthLabel, 42, y + 5);
          y += 18;
        }

        const descText = [act.workDescription, act.instructions ? `Note: ${act.instructions}` : '']
          .filter(Boolean)
          .join('\n');
        const dateLabel = act.dayOfWeek ? `${act.date}\n${act.dayOfWeek}` : act.date;
        const rowHeight = Math.max(
          34,
          Math.min(
            84,
            Math.max(
              doc.heightOfString(dateLabel, { width: 88 }),
              doc.heightOfString(act.activityName || 'Activity', { width: 108 }),
              doc.heightOfString(descText || '—', { width: 120 }),
            ) + 12,
          ),
        );

        if (y + rowHeight > 775) {
          doc.addPage();
          y = 36;
          y = drawTableHeader(y);
        }

        const rowBg = i % 2 === 0 ? '#FFFFFF' : '#F8FAFC';
        doc.rect(36, y, 523, rowHeight).fillAndStroke(rowBg, slateBorder);

        doc.fillColor(darkText).fontSize(7.8).font(boldFont)
          .text(act.date, 42, y + 6, { width: 88 });
        if (act.dayOfWeek) {
          doc.fillColor(mutedText).fontSize(7.2).font(regularFont)
            .text(act.dayOfWeek, 42, y + 17, { width: 88 });
        }

        doc.fillColor(mutedText).fontSize(7.4).font(regularFont)
          .text(`${act.startTime}\n${act.endTime}`, 132, y + 6, { width: 66 });

        doc.fillColor(darkText).fontSize(7.8).font(boldFont)
          .text(act.activityName || 'Scheduled Activity', 200, y + 6, { width: 108 });

        doc.fillColor(mutedText).fontSize(7.3).font(regularFont)
          .text(descText || '—', 310, y + 6, { width: 120 });

        doc.fillColor(darkText).fontSize(7.6).font(regularFont)
          .text(act.assignedEmployee || 'Assigned Team', 432, y + 6, { width: 70 });

        const cat = statusCategory(act.status);
        doc.fillColor(statusColorHex(cat)).fontSize(7.2).font(boldFont)
          .text(String(act.status || 'PENDING').toUpperCase(), 504, y + 6, { width: 52 });

        y += rowHeight;
      }

      const range = doc.bufferedPageRange();
      for (let p = 0; p < range.count; p++) {
        doc.switchToPage(p);
        doc.fillColor(mutedText).fontSize(7.5).font(regularFont).text(
          `${data.companyName || 'QB Suite CRM'} • Subscription #${data.subscriptionId} • Page ${p + 1} of ${range.count}`,
          36,
          800,
          { width: 523, align: 'center' },
        );
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
