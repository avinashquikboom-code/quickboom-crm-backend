export interface StageVariableFieldOption {
  key: string;
  label: string;
  group: 'CRM / Lead Fields' | 'Follow-up / Scheduling Fields' | 'POS / Proposal Fields';
  sample: string;
}

export const CRM_EMAIL_FIELD_OPTIONS: StageVariableFieldOption[] = [
  { key: 'leadName', label: 'Lead name', group: 'CRM / Lead Fields', sample: 'Sample Lead' },
  { key: 'companyName', label: 'Company name', group: 'CRM / Lead Fields', sample: 'Sample Company Pvt Ltd' },
  { key: 'leadPhone', label: 'Customer phone', group: 'CRM / Lead Fields', sample: '919876543210' },
  { key: 'customerEmail', label: 'Customer email', group: 'CRM / Lead Fields', sample: 'lead@example.com' },
  { key: 'assignedEmployeeName', label: 'Assigned employee name', group: 'CRM / Lead Fields', sample: 'CRM Executive' },
  { key: 'stage', label: 'Lead stage', group: 'CRM / Lead Fields', sample: 'Current stage' },
];

export const CRM_WHATSAPP_FIELD_OPTIONS: StageVariableFieldOption[] = [
  { key: 'leadName', label: 'Lead name', group: 'CRM / Lead Fields', sample: 'Sample Lead' },
  { key: 'businessName', label: 'Business name', group: 'CRM / Lead Fields', sample: 'Sample Company Pvt Ltd' },
  { key: 'phone', label: 'Customer phone', group: 'CRM / Lead Fields', sample: '919876543210' },
  { key: 'assignedEmployeeName', label: 'Assigned employee name', group: 'CRM / Lead Fields', sample: 'CRM Executive' },
  { key: 'assignedEmployeePhone', label: 'Assigned employee phone', group: 'CRM / Lead Fields', sample: '919876543210' },
  { key: 'companyName', label: 'Company name', group: 'CRM / Lead Fields', sample: 'Sample Company Pvt Ltd' },
  { key: 'stage', label: 'Lead stage', group: 'CRM / Lead Fields', sample: 'Current stage' },
];

export const FOLLOW_UP_FIELD_OPTIONS: StageVariableFieldOption[] = [
  { key: 'follow_up_date', label: 'Follow-up Date', group: 'Follow-up / Scheduling Fields', sample: '07 Dec 2026' },
  { key: 'follow_up_time', label: 'Follow-up Time', group: 'Follow-up / Scheduling Fields', sample: '03:30 PM' },
  { key: 'follow_up_datetime', label: 'Follow-up Date & Time', group: 'Follow-up / Scheduling Fields', sample: '07 Dec 2026, 03:30 PM' },
  { key: 'follow_up_notes', label: 'Follow-up Notes', group: 'Follow-up / Scheduling Fields', sample: 'Follow-up scheduled with client' },
  { key: 'assigned_employee_name', label: 'Assigned Executive Name', group: 'Follow-up / Scheduling Fields', sample: 'Assigned Executive' },
  { key: 'assigned_employee_phone', label: 'Assigned Executive Phone', group: 'Follow-up / Scheduling Fields', sample: '+91 9811122233' },
];

export const POS_PROPOSAL_FIELD_OPTIONS: StageVariableFieldOption[] = [
  { key: 'proposal_number', label: 'Proposal Number', group: 'POS / Proposal Fields', sample: 'POS-20261206-4255' },
  { key: 'customer_name', label: 'Customer Name', group: 'POS / Proposal Fields', sample: 'Aarav Sharma' },
  { key: 'proposal_date', label: 'Proposal Date', group: 'POS / Proposal Fields', sample: '06 Dec 2026' },
  { key: 'package_name', label: 'Package Name', group: 'POS / Proposal Fields', sample: 'QB Growth Plan' },
  { key: 'package_start_date', label: 'Package Start Date', group: 'POS / Proposal Fields', sample: '07 Dec 2026' },
  { key: 'package_end_date', label: 'Package End Date', group: 'POS / Proposal Fields', sample: '06 Jan 2027' },
  { key: 'subtotal', label: 'Subtotal', group: 'POS / Proposal Fields', sample: '₹15,000.00' },
  { key: 'discount', label: 'Discount', group: 'POS / Proposal Fields', sample: '₹1,500.00' },
  { key: 'net_total', label: 'Net Total', group: 'POS / Proposal Fields', sample: '₹13,500.00' },
  { key: 'valid_until', label: 'Valid Until', group: 'POS / Proposal Fields', sample: '13 Dec 2026' },
];

export function getStageVariableFieldRegistry() {
  return {
    whatsapp: [
      ...CRM_WHATSAPP_FIELD_OPTIONS,
      ...FOLLOW_UP_FIELD_OPTIONS,
      ...POS_PROPOSAL_FIELD_OPTIONS,
    ],
    email: [
      ...CRM_EMAIL_FIELD_OPTIONS,
      ...FOLLOW_UP_FIELD_OPTIONS,
      ...POS_PROPOSAL_FIELD_OPTIONS,
    ],
  };
}
