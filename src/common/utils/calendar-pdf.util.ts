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
  customerPhone: string;
  customerEmail: string;
  subscriptionId: number | string;
  companyName: string;
  planName: string;
  purchaseDate: string;
  planStartDate: string;
  planEndDate: string;
  workStartDate: string;
  timezone?: string;
  activities: CustomerCalendarScheduleActivity[];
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

      // Header
      const { textStartX } = drawPdfHeaderLogo(doc, { x: 36, y: 36, maxWidth: 38, maxHeight: 38 });
      doc.fillColor(greenPrimary).fontSize(18).font(boldFont).text('QB Suite CRM', textStartX, 36);
      doc.fillColor(mutedText).fontSize(8.5).font(regularFont)
        .text(data.companyName || 'QuickBoom CRM', textStartX, 57)
        .text(`Timezone: ${data.timezone || 'Asia/Kolkata'}`, textStartX, 69);

      doc.fillColor(greenDark).fontSize(14).font(boldFont)
        .text('WORK CALENDAR SCHEDULE', 300, 36, { width: 259, align: 'right' });
      doc.fillColor(greenPrimary).fontSize(9.5).font(boldFont)
        .text(`Subscription #${data.subscriptionId}`, 300, 55, { width: 259, align: 'right' });
      doc.fillColor(mutedText).fontSize(8.5).font(regularFont)
        .text(`Generated: ${data.purchaseDate}`, 300, 69, { width: 259, align: 'right' });

      doc.moveTo(36, 90).lineTo(559, 90).strokeColor(borderCol).lineWidth(1.2).stroke();

      // Customer & Plan Info Cards
      const infoTop = 102;
      doc.rect(36, infoTop, 254, 108).fillAndStroke(greenSoft, borderCol);
      doc.fillColor(greenDark).fontSize(9).font(boldFont).text('CUSTOMER INFORMATION', 48, infoTop + 10);
      doc.fillColor(darkText).fontSize(9).font(boldFont).text(data.customerName || 'Customer', 48, infoTop + 26, { width: 230 });
      doc.fillColor(mutedText).fontSize(8.5).font(regularFont)
        .text(`Phone: ${data.customerPhone || 'N/A'}`, 48, infoTop + 44, { width: 230 })
        .text(`Email: ${data.customerEmail || 'N/A'}`, 48, infoTop + 58, { width: 230 })
        .text(`Subscription ID: #${data.subscriptionId}`, 48, infoTop + 72, { width: 230 });

      doc.rect(305, infoTop, 254, 108).fillAndStroke('#FFFFFF', slateBorder);
      doc.fillColor(greenDark).fontSize(9).font(boldFont).text('PLAN INFORMATION', 317, infoTop + 10);
      doc.fillColor(darkText).fontSize(9).font(boldFont).text(data.planName || 'Subscription Plan', 317, infoTop + 26, { width: 230 });
      doc.fillColor(mutedText).fontSize(8.5).font(regularFont)
        .text(`Purchase Date: ${data.purchaseDate}`, 317, infoTop + 44, { width: 230 })
        .text(`Validity: ${data.planStartDate} to ${data.planEndDate}`, 317, infoTop + 58, { width: 230 })
        .text(`Work Start Date: ${data.workStartDate}`, 317, infoTop + 72, { width: 230 });

      // Calendar Schedule Table
      let y = 226;
      doc.fillColor(greenDark).fontSize(11).font(boldFont)
        .text(`SCHEDULED ACTIVITIES (${data.activities.length})`, 36, y);
      y += 18;

      const drawTableHeader = (topY: number) => {
        doc.rect(36, topY, 523, 22).fillAndStroke(greenPrimary, greenPrimary);
        doc.fillColor('#FFFFFF').fontSize(8).font(boldFont);
        doc.text('Date & Time', 42, topY + 7, { width: 92 });
        doc.text('Activity / Task', 138, topY + 7, { width: 120 });
        doc.text('Description & Instructions', 262, topY + 7, { width: 145 });
        doc.text('Assigned To', 411, topY + 7, { width: 82 });
        doc.text('Status', 497, topY + 7, { width: 58 });
        return topY + 22;
      };

      y = drawTableHeader(y);

      for (let i = 0; i < data.activities.length; i++) {
        const act = data.activities[i];
        const descText = [act.workDescription, act.instructions ? `Note: ${act.instructions}` : '']
          .filter(Boolean)
          .join('\n');
        const rowHeight = Math.max(
          34,
          Math.min(
            84,
            Math.max(
              doc.heightOfString(`${act.date}\n${act.startTime} - ${act.endTime}`, { width: 92 }),
              doc.heightOfString(act.activityName || 'Activity', { width: 120 }),
              doc.heightOfString(descText || '—', { width: 145 }),
            ) + 12,
          ),
        );

        if (y + rowHeight > 775) {
          doc.addPage();
          y = 36;
          y = drawTableHeader(y);
        }

        const rowBg = i % 2 === 0 ? '#FFFFFF' : greenSoft;
        doc.rect(36, y, 523, rowHeight).fillAndStroke(rowBg, slateBorder);

        doc.fillColor(darkText).fontSize(8).font(boldFont)
          .text(act.date, 42, y + 6, { width: 92 });
        doc.fillColor(mutedText).fontSize(7.5).font(regularFont)
          .text(`${act.startTime} - ${act.endTime}`, 42, y + 17, { width: 92 });

        doc.fillColor(darkText).fontSize(8).font(boldFont)
          .text(act.activityName || 'Scheduled Activity', 138, y + 6, { width: 120 });

        doc.fillColor(mutedText).fontSize(7.5).font(regularFont)
          .text(descText || '—', 262, y + 6, { width: 145 });

        doc.fillColor(darkText).fontSize(8).font(regularFont)
          .text(act.assignedEmployee || 'Assigned Team', 411, y + 6, { width: 82 });

        doc.fillColor(greenDark).fontSize(7.5).font(boldFont)
          .text(String(act.status || 'PLANNED').toUpperCase(), 497, y + 6, { width: 58 });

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
