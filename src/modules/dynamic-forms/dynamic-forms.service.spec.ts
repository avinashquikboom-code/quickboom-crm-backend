import { BadRequestException } from '@nestjs/common';
import { DynamicFormsService } from './dynamic-forms.service';
import {
  evaluateConditionalGroup,
  validateDynamicSubmission,
} from './dynamic-forms.evaluator';
import { KIDS_AUDITION_TEMPLATE_SEED } from './dynamic-forms.constants';

describe('DynamicForms Evaluator & Service', () => {
  describe('evaluateConditionalGroup', () => {
    it('supports equals, not_equals, contains, is_empty, is_not_empty, gt, lt with AND/OR', () => {
      expect(
        evaluateConditionalGroup(
          {
            logic: 'AND',
            rules: [
              { fieldKey: 'has_exp', operator: 'equals', value: 'Yes' },
              { fieldKey: 'age', operator: 'gt', value: 5 },
              { fieldKey: 'age', operator: 'lt', value: 15 },
            ],
          },
          { has_exp: 'Yes', age: 8 },
        ),
      ).toBe(true);

      expect(
        evaluateConditionalGroup(
          {
            logic: 'OR',
            rules: [
              { fieldKey: 'city', operator: 'contains', value: 'Mum' },
              { fieldKey: 'notes', operator: 'is_not_empty' },
            ],
          },
          { city: 'Mumbai', notes: '' },
        ),
      ).toBe(true);

      expect(
        evaluateConditionalGroup(
          {
            logic: 'AND',
            rules: [
              { fieldKey: 'city', operator: 'not_equals', value: 'Delhi' },
              { fieldKey: 'extra', operator: 'is_empty' },
            ],
          },
          { city: 'Delhi', extra: '' },
        ),
      ).toBe(false);
    });
  });

  describe('validateDynamicSubmission', () => {
    const sections = [
      { id: 1, sectionKey: 'sec1', title: 'Basic', isVisible: true },
    ];
    const fields = [
      {
        id: 1,
        sectionId: 1,
        fieldKey: 'parent_name',
        fieldType: 'short_text',
        label: 'Parent Name',
        isRequired: true,
      },
      {
        id: 2,
        sectionId: 1,
        fieldKey: 'parent_email',
        fieldType: 'email',
        label: 'Parent Email',
        isRequired: true,
      },
      {
        id: 3,
        sectionId: 1,
        fieldKey: 'has_exp',
        fieldType: 'yes_no',
        label: 'Has Experience',
        isRequired: true,
      },
      {
        id: 4,
        sectionId: 1,
        fieldKey: 'exp_details',
        fieldType: 'long_text',
        label: 'Experience Details',
        isRequired: true,
        conditionalLogic: {
          logic: 'AND' as const,
          rules: [{ fieldKey: 'has_exp', operator: 'equals' as const, value: 'Yes' }],
        },
      },
      {
        id: 5,
        sectionId: 1,
        fieldKey: 'consent_required',
        fieldType: 'consent_checkbox',
        label: 'Participation Consent',
        isRequired: true,
      },
      {
        id: 6,
        sectionId: 1,
        fieldKey: 'consent_marketing',
        fieldType: 'consent_checkbox',
        label: 'Marketing Updates',
        isRequired: false,
      },
    ];

    it('skips required validation for conditionally hidden fields and enforces required consents', () => {
      const ok = validateDynamicSubmission(sections, fields, {
        parent_name: 'Riya Sharma',
        parent_email: 'riya@example.com',
        has_exp: 'No',
        consent_required: true,
        consent_marketing: false,
      });

      expect(ok.valid).toBe(true);
      expect(ok.submittedByName).toBe('Riya Sharma');
      expect(ok.submittedByEmail).toBe('riya@example.com');
      expect(ok.consentRecords.consent_required.accepted).toBe(true);
      expect(ok.consentRecords.consent_marketing.accepted).toBe(false);

      const missingConsent = validateDynamicSubmission(sections, fields, {
        parent_name: 'Riya Sharma',
        parent_email: 'riya@example.com',
        has_exp: 'Yes',
        exp_details: '',
        consent_required: false,
      });

      expect(missingConsent.valid).toBe(false);
      expect(missingConsent.errors.map((e) => e.fieldKey)).toEqual([
        'exp_details',
        'consent_required',
      ]);
    });
  });

  describe('DynamicFormsService', () => {
    function createMockPrisma() {
      const state = {
        forms: [] as any[],
        versions: [] as any[],
        sections: [] as any[],
        fields: [] as any[],
        submissions: [] as any[],
        templates: [] as any[],
      };

      let ids = { form: 1, version: 1, section: 1, field: 1, submission: 1, template: 1 };

      const prisma: any = {
        $transaction: async (cb: any) => cb(prisma),
        dynamicForm: {
          findUnique: jest.fn(async ({ where }: any) =>
            state.forms.find((f) => (where.slug ? f.slug === where.slug : f.id === where.id)) || null,
          ),
          findFirst: jest.fn(async ({ where }: any) =>
            state.forms.find((f) => {
              if (where.id && f.id !== where.id) return false;
              if (where.customerId && f.customerId !== where.customerId) return false;
              if (where.slug && f.slug !== where.slug) return false;
              return true;
            }) || null,
          ),
          findMany: jest.fn(async () => state.forms),
          count: jest.fn(async () => state.forms.length),
          create: jest.fn(async ({ data }: any) => {
            const row = {
              id: ids.form++,
              submissionCount: 0,
              viewCount: 0,
              createdAt: new Date(),
              updatedAt: new Date(),
              ...data,
            };
            state.forms.push(row);
            return row;
          }),
          update: jest.fn(async ({ where, data }: any) => {
            const row = state.forms.find((f) => f.id === where.id);
            if (!row) return null;
            Object.entries(data).forEach(([k, v]: any) => {
              if (v && typeof v === 'object' && 'increment' in v) {
                row[k] = (row[k] || 0) + v.increment;
              } else {
                row[k] = v;
              }
            });
            row.updatedAt = new Date();
            return row;
          }),
          delete: jest.fn(async ({ where }: any) => {
            state.forms = state.forms.filter((f) => f.id !== where.id);
            return { id: where.id };
          }),
        },
        dynamicFormVersion: {
          create: jest.fn(async ({ data }: any) => {
            const row = { id: ids.version++, createdAt: new Date(), ...data };
            state.versions.push(row);
            return row;
          }),
          findFirst: jest.fn(async ({ where }: any) => {
            const list = state.versions.filter((v) => v.formId === where.formId);
            return list[list.length - 1] || null;
          }),
          findUnique: jest.fn(async ({ where }: any) => {
            const ver = state.versions.find((v) => v.id === where.id);
            if (!ver) return null;
            const secs = state.sections
              .filter((s) => s.versionId === ver.id)
              .map((s) => ({
                ...s,
                fields: state.fields.filter((f) => f.sectionId === s.id),
              }));
            const flds = state.fields.filter((f) => f.versionId === ver.id);
            return { ...ver, sections: secs, fields: flds };
          }),
          update: jest.fn(async ({ where, data }: any) => {
            const ver = state.versions.find((v) => v.id === where.id);
            if (ver) Object.assign(ver, data);
            return ver;
          }),
          delete: jest.fn(async ({ where }: any) => {
            state.versions = state.versions.filter((v) => v.id !== where.id);
          }),
        },
        dynamicFormSection: {
          create: jest.fn(async ({ data }: any) => {
            const row = { id: ids.section++, ...data };
            state.sections.push(row);
            return row;
          }),
          deleteMany: jest.fn(async ({ where }: any) => {
            state.sections = state.sections.filter((s) => s.versionId !== where.versionId);
          }),
        },
        dynamicFormField: {
          create: jest.fn(async ({ data }: any) => {
            const row = { id: ids.field++, ...data };
            state.fields.push(row);
            return row;
          }),
          deleteMany: jest.fn(async ({ where }: any) => {
            state.fields = state.fields.filter((f) => f.versionId !== where.versionId);
          }),
        },
        dynamicFormSubmission: {
          create: jest.fn(async ({ data }: any) => {
            const row = {
              id: ids.submission++,
              submittedAt: new Date(),
              updatedAt: new Date(),
              ...data,
            };
            state.submissions.push(row);
            return row;
          }),
          findMany: jest.fn(async ({ where }: any) =>
            state.submissions.filter((s) => s.formId === where.formId),
          ),
          count: jest.fn(async ({ where }: any) =>
            state.submissions.filter((s) => s.formId === where.formId).length,
          ),
        },
        dynamicFormSubmissionFile: {
          createMany: jest.fn(async () => ({ count: 0 })),
        },
        dynamicFormTemplate: {
          findUnique: jest.fn(async ({ where }: any) =>
            state.templates.find((t) => t.slug === where.slug) || null,
          ),
          findFirst: jest.fn(async ({ where }: any) =>
            state.templates.find((t) =>
              where.id ? t.id === where.id : t.slug === where.slug,
            ) || null,
          ),
          findMany: jest.fn(async () => state.templates),
          create: jest.fn(async ({ data }: any) => {
            const row = { id: ids.template++, ...data };
            state.templates.push(row);
            return row;
          }),
        },
      };

      return { prisma, state };
    }

    it('creates form from Kids Audition template, publishes it, accepts valid submission, and exports CSV', async () => {
      const { prisma } = createMockPrisma();
      const mockS3: any = {
        uploadBuffer: jest.fn(),
        getPresignedUrl: jest.fn(),
      };
      const service = new DynamicFormsService(prisma, mockS3);

      const templates = await service.listTemplates(1);
      expect(templates.some((t: any) => t.slug === KIDS_AUDITION_TEMPLATE_SEED.slug)).toBe(true);

      const created = await service.createFormFromTemplate(1, 99, {
        templateSlug: KIDS_AUDITION_TEMPLATE_SEED.slug,
        name: 'Summer Kids Audition 2026',
      });
      expect(created.status).toBe('DRAFT');
      expect(created.currentVersion.sections.length).toBe(5);

      const published = await service.publishForm(1, 99, created.id);
      expect(published.status).toBe('PUBLISHED');

      const publicSchema = await service.getPublicFormBySlug(published.slug);
      expect(publicSchema.sections.length).toBe(5);

      const submitRes = await service.submitPublicForm(
        published.slug,
        {
          answers: {
            child_full_name: 'Aarav Patel',
            child_dob: '2018-05-10',
            child_age: 8,
            child_gender: 'Boy',
            child_city: 'Mumbai',
            child_state: 'Maharashtra',
            spoken_languages: ['English', 'Hindi'],
            parent_full_name: 'Neha Patel',
            guardian_relationship: 'Mother',
            parent_phone: '+91 9876543210',
            parent_email: 'neha@example.com',
            parent_pincode: '400001',
            residential_address: 'Bandra West, Mumbai',
            talent_categories: ['Kids Modeling & Print Shoots'],
            has_previous_experience: 'No',
            preferred_audition_city: 'Mumbai',
            closeup_photo: 'https://s3.example.com/closeup.jpg',
            full_length_photo: 'https://s3.example.com/full.jpg',
            consent_parent_participation: true,
            consent_media_review: true,
            consent_marketing_updates: false,
            parent_signature: 'data:image/png;base64,AAA',
          },
        },
        '127.0.0.1',
        'JestTestAgent',
      );

      expect(submitRes.submissionCode).toMatch(/^SUB-/);

      const exported = await service.exportSubmissionsCsv(1, created.id, {});
      expect(exported.csv).toContain('Aarav Patel');
      expect(exported.csv).toContain('Neha Patel');

      await service.closeForm(1, 99, created.id);
      await expect(service.getPublicFormBySlug(published.slug)).rejects.toThrow(
        BadRequestException,
      );
    });
  });
});
