export const DYNAMIC_FIELD_TYPES = [
  // Basic fields
  'short_text',
  'long_text',
  'email',
  'phone',
  'number',
  'date',
  'time',
  'dob',
  'age',
  'url',
  'address',
  'city',
  'state',
  'country',
  'pincode',
  // Selection fields
  'single_select',
  'multi_select',
  'dropdown',
  'radio',
  'checkbox',
  'yes_no',
  'rating',
  'linear_scale',
  // Advanced fields
  'file_upload',
  'image_upload',
  'video_upload',
  'audio_upload',
  'signature',
  'consent_checkbox',
  'terms',
  'section_heading',
  'description',
  'divider',
  'hidden',
  'repeater',
] as const;

export type DynamicFieldType = (typeof DYNAMIC_FIELD_TYPES)[number];

export const LAYOUT_ONLY_FIELD_TYPES = new Set<string>([
  'section_heading',
  'description',
  'divider',
]);

export const FILE_FIELD_TYPES = new Set<string>([
  'file_upload',
  'image_upload',
  'video_upload',
  'audio_upload',
]);

export interface ConditionalRule {
  fieldKey: string;
  operator:
    | 'equals'
    | 'not_equals'
    | 'contains'
    | 'is_empty'
    | 'is_not_empty'
    | 'gt'
    | 'lt';
  value?: any;
}

export interface ConditionalLogicGroup {
  logic?: 'AND' | 'OR';
  rules?: ConditionalRule[];
}

export const KIDS_AUDITION_TEMPLATE_SLUG = 'kids-audition-model-registration';

export const KIDS_AUDITION_TEMPLATE_SEED = {
  slug: KIDS_AUDITION_TEMPLATE_SLUG,
  name: 'HOPKID – Kids Audition & Model Registration Form',
  category: 'Kids Audition',
  formType: 'Registration & Audition',
  description:
    'Parent/guardian-submitted registration and audition form for HOPKID kids talent, modeling, commercial shoots, and fashion shows.',
  isSystem: true,
  designJson: {
    themeColor: '#04913c',
    accentColor: '#0b1547',
    backgroundColor: '#f8fafc',
    cardStyle: 'elevated',
    buttonText: 'Submit Audition Registration',
    headerBadge: 'HOPKID Official Audition',
  },
  settingsJson: {
    layoutMode: 'MULTI_STEP',
    childSafetyMode: true,
    parentGuardianOnly: true,
    requireExplicitConsent: true,
    allowPublicSubmissions: true,
    thankYouTitle: 'Audition Registration Received!',
    thankYouMessage:
      'Thank you for registering with HOPKID. Our casting & talent team will review the submission and contact the parent/guardian on the registered phone or email.',
  },
  schemaJson: {
    sections: [
      {
        sectionKey: 'child_basic_info',
        title: '1. Child Basic Information',
        description: 'Enter accurate details of the child applicant (submitted by parent or legal guardian).',
        orderIndex: 0,
        fields: [
          {
            fieldKey: 'child_full_name',
            fieldType: 'short_text',
            label: 'Child Full Name',
            placeholder: 'Enter child full name',
            isRequired: true,
            width: 'half',
            orderIndex: 0,
            validationJson: { minLength: 2, maxLength: 100 },
          },
          {
            fieldKey: 'child_dob',
            fieldType: 'dob',
            label: 'Date of Birth',
            isRequired: true,
            width: 'half',
            orderIndex: 1,
          },
          {
            fieldKey: 'child_age',
            fieldType: 'age',
            label: 'Age (Years)',
            placeholder: 'e.g. 7',
            isRequired: true,
            width: 'third',
            orderIndex: 2,
            validationJson: { min: 1, max: 17 },
          },
          {
            fieldKey: 'child_gender',
            fieldType: 'dropdown',
            label: 'Gender',
            isRequired: true,
            width: 'third',
            orderIndex: 3,
            optionsJson: ['Boy', 'Girl', 'Prefer not to say'],
          },
          {
            fieldKey: 'child_city',
            fieldType: 'city',
            label: 'City',
            placeholder: 'e.g. Mumbai',
            isRequired: true,
            width: 'third',
            orderIndex: 4,
          },
          {
            fieldKey: 'child_state',
            fieldType: 'state',
            label: 'State',
            placeholder: 'e.g. Maharashtra',
            isRequired: true,
            width: 'half',
            orderIndex: 5,
          },
          {
            fieldKey: 'spoken_languages',
            fieldType: 'multi_select',
            label: 'Spoken Languages',
            isRequired: true,
            width: 'half',
            orderIndex: 6,
            optionsJson: ['English', 'Hindi', 'Marathi', 'Tamil', 'Telugu', 'Gujarati', 'Other'],
          },
        ],
      },
      {
        sectionKey: 'parent_guardian_info',
        title: '2. Parent / Guardian Information',
        description:
          'Child safety policy: Only a parent or legal guardian may submit this form. No independent child account is created.',
        orderIndex: 1,
        fields: [
          {
            fieldKey: 'parent_full_name',
            fieldType: 'short_text',
            label: 'Parent / Legal Guardian Full Name',
            placeholder: 'Enter parent or guardian name',
            isRequired: true,
            width: 'half',
            orderIndex: 0,
            validationJson: { minLength: 2, maxLength: 100 },
          },
          {
            fieldKey: 'guardian_relationship',
            fieldType: 'dropdown',
            label: 'Relationship with Child',
            isRequired: true,
            width: 'half',
            orderIndex: 1,
            optionsJson: ['Mother', 'Father', 'Legal Guardian'],
          },
          {
            fieldKey: 'parent_phone',
            fieldType: 'phone',
            label: 'Parent Mobile Number',
            placeholder: '+91 9876543210',
            isRequired: true,
            width: 'half',
            orderIndex: 2,
          },
          {
            fieldKey: 'parent_whatsapp',
            fieldType: 'phone',
            label: 'WhatsApp Number',
            placeholder: '+91 9876543210',
            isRequired: false,
            width: 'half',
            orderIndex: 3,
          },
          {
            fieldKey: 'parent_email',
            fieldType: 'email',
            label: 'Parent Email Address',
            placeholder: 'parent@example.com',
            isRequired: true,
            width: 'half',
            orderIndex: 4,
          },
          {
            fieldKey: 'parent_pincode',
            fieldType: 'pincode',
            label: 'Pincode',
            placeholder: '400001',
            isRequired: true,
            width: 'half',
            orderIndex: 5,
            validationJson: { minLength: 4, maxLength: 10 },
          },
          {
            fieldKey: 'residential_address',
            fieldType: 'address',
            label: 'Residential Address',
            placeholder: 'House / Flat, Street, Landmark',
            isRequired: true,
            width: 'full',
            orderIndex: 6,
          },
        ],
      },
      {
        sectionKey: 'audition_talent_profile',
        title: '3. Audition & Talent Profile',
        description: 'Tell us about your child’s interests, skills, and availability.',
        orderIndex: 2,
        fields: [
          {
            fieldKey: 'talent_categories',
            fieldType: 'multi_select',
            label: 'Audition Categories',
            isRequired: true,
            width: 'full',
            orderIndex: 0,
            optionsJson: [
              'Kids Modeling & Print Shoots',
              'TV Commercials & Acting',
              'Fashion Runway',
              'Dance & Performing Arts',
              'Voiceover / Hosting',
            ],
          },
          {
            fieldKey: 'has_previous_experience',
            fieldType: 'yes_no',
            label: 'Has Previous Modeling or Acting Experience?',
            isRequired: true,
            width: 'half',
            orderIndex: 1,
            optionsJson: ['Yes', 'No'],
          },
          {
            fieldKey: 'preferred_audition_city',
            fieldType: 'dropdown',
            label: 'Preferred Audition Mode / City',
            isRequired: true,
            width: 'half',
            orderIndex: 2,
            optionsJson: ['Online Video Audition', 'Mumbai', 'Delhi NCR', 'Bengaluru', 'Pune', 'Hyderabad'],
          },
          {
            fieldKey: 'previous_experience_details',
            fieldType: 'long_text',
            label: 'Previous Experience / Brand Shoots Details',
            placeholder: 'Briefly describe past shoots, shows, or training...',
            isRequired: false,
            width: 'full',
            orderIndex: 3,
            conditionalLogic: {
              logic: 'AND',
              rules: [{ fieldKey: 'has_previous_experience', operator: 'equals', value: 'Yes' }],
            },
          },
          {
            fieldKey: 'portfolio_url',
            fieldType: 'url',
            label: 'Portfolio / Instagram / Showreel Link (Managed by Parent)',
            placeholder: 'https://...',
            isRequired: false,
            width: 'full',
            orderIndex: 4,
          },
        ],
      },
      {
        sectionKey: 'media_uploads',
        title: '4. Photos & Intro Video Upload',
        description:
          'Upload recent, clear natural photos and a short self-introduction video. All media is stored securely with restricted admin-only access.',
        orderIndex: 3,
        fields: [
          {
            fieldKey: 'closeup_photo',
            fieldType: 'image_upload',
            label: 'Close-Up Portrait Photo',
            helpText: 'Clear front-facing photo in natural light (JPG/PNG/WEBP, max 10MB).',
            isRequired: true,
            width: 'half',
            orderIndex: 0,
            validationJson: { maxSizeMb: 10, allowedTypes: ['image/jpeg', 'image/png', 'image/webp'] },
          },
          {
            fieldKey: 'full_length_photo',
            fieldType: 'image_upload',
            label: 'Full-Length Photo',
            helpText: 'Full standing photo (JPG/PNG/WEBP, max 10MB).',
            isRequired: true,
            width: 'half',
            orderIndex: 1,
            validationJson: { maxSizeMb: 10, allowedTypes: ['image/jpeg', 'image/png', 'image/webp'] },
          },
          {
            fieldKey: 'audition_intro_video',
            fieldType: 'video_upload',
            label: 'Short Introduction / Audition Video',
            helpText: '30–60 sec video introducing child name, age, city & talent (MP4/MOV/WEBM, max 50MB).',
            isRequired: false,
            width: 'full',
            orderIndex: 2,
            validationJson: { maxSizeMb: 50, allowedTypes: ['video/mp4', 'video/quicktime', 'video/webm'] },
          },
        ],
      },
      {
        sectionKey: 'parent_consent',
        title: '5. Parent / Guardian Consent & Declarations',
        description: 'Review and explicitly confirm the required parent/guardian consents.',
        orderIndex: 4,
        fields: [
          {
            fieldKey: 'audition_guidelines',
            fieldType: 'terms',
            label: 'HOPKID Child Safety & Audition Guidelines',
            description:
              '1. Only a parent or legal guardian may register a minor.\n2. Uploaded photos and audition videos are stored privately and accessed solely by authorized HOPKID casting reviewers.\n3. Participation is subject to shortlisting and parent verification.',
            isRequired: false,
            width: 'full',
            orderIndex: 0,
          },
          {
            fieldKey: 'consent_parent_participation',
            fieldType: 'consent_checkbox',
            label:
              'I confirm that I am the parent or legal guardian of the child and consent to their participation in the HOPKID audition & casting review.',
            isRequired: true,
            width: 'full',
            orderIndex: 1,
          },
          {
            fieldKey: 'consent_media_review',
            fieldType: 'consent_checkbox',
            label:
              'I consent to HOPKID securely storing and reviewing the uploaded photographs and audition video for casting evaluation.',
            isRequired: true,
            width: 'full',
            orderIndex: 2,
          },
          {
            fieldKey: 'consent_marketing_updates',
            fieldType: 'consent_checkbox',
            label:
              'Optional: I would like to receive updates about upcoming HOPKID auditions, workshops, and casting calls.',
            isRequired: false,
            defaultValue: 'false',
            width: 'full',
            orderIndex: 3,
          },
          {
            fieldKey: 'parent_signature',
            fieldType: 'signature',
            label: 'Parent / Legal Guardian Digital Signature',
            helpText: 'Sign above to confirm all information and consents are accurate.',
            isRequired: true,
            width: 'full',
            orderIndex: 4,
          },
        ],
      },
    ],
  },
};
