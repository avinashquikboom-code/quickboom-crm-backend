export type GstEnvironment = 'SANDBOX' | 'PRODUCTION';

export type GstProviderCode =
  | 'CLEARTAX_GSP'
  | 'MASTERS_INDIA_GSP'
  | 'NIC_IRP_GSP'
  | 'CUSTOM_GSP';

export interface TrustedGspProviderMeta {
  code: GstProviderCode;
  name: string;
  description: string;
  sandboxBaseUrl: string;
  productionBaseUrl: string;
  requiresUsernamePassword: boolean;
  supportedServices: {
    gstinVerification: boolean;
    taxpayerLookup: boolean;
    eInvoice: boolean;
    irnRetrieval: boolean;
    signedQr: boolean;
    eWayBill: boolean;
    gstReturns: boolean;
  };
}

export const TRUSTED_GSP_PROVIDERS: Record<GstProviderCode, TrustedGspProviderMeta> = {
  CLEARTAX_GSP: {
    code: 'CLEARTAX_GSP',
    name: 'ClearTax GSP (Authorized GSP)',
    description: 'ClearTax GST & E-Invoicing GSP APIs',
    sandboxBaseUrl: 'https://api-sandbox.clear.in',
    productionBaseUrl: 'https://api.clear.in',
    requiresUsernamePassword: false,
    supportedServices: {
      gstinVerification: true,
      taxpayerLookup: true,
      eInvoice: true,
      irnRetrieval: true,
      signedQr: true,
      eWayBill: true,
      gstReturns: true,
    },
  },
  MASTERS_INDIA_GSP: {
    code: 'MASTERS_INDIA_GSP',
    name: 'Masters India GSP',
    description: 'Masters India authorized GST Suvidha Provider APIs',
    sandboxBaseUrl: 'https://sandb-api.mastersindia.co',
    productionBaseUrl: 'https://api.mastersindia.co',
    requiresUsernamePassword: true,
    supportedServices: {
      gstinVerification: true,
      taxpayerLookup: true,
      eInvoice: true,
      irnRetrieval: true,
      signedQr: true,
      eWayBill: true,
      gstReturns: false,
    },
  },
  NIC_IRP_GSP: {
    code: 'NIC_IRP_GSP',
    name: 'NIC / GSTN IRP via GSP',
    description: 'NIC GST & E-Invoice Portal via authorized GSP gateway',
    sandboxBaseUrl: 'https://einv-apisandbox.nic.in',
    productionBaseUrl: 'https://einv-api.nic.in',
    requiresUsernamePassword: true,
    supportedServices: {
      gstinVerification: true,
      taxpayerLookup: true,
      eInvoice: true,
      irnRetrieval: true,
      signedQr: true,
      eWayBill: true,
      gstReturns: false,
    },
  },
  CUSTOM_GSP: {
    code: 'CUSTOM_GSP',
    name: 'Authorized GSP (Custom HTTPS)',
    description: 'Any licensed GST Suvidha Provider using HTTPS REST APIs',
    sandboxBaseUrl: 'https://sandbox-gsp.example.in',
    productionBaseUrl: 'https://api-gsp.example.in',
    requiresUsernamePassword: false,
    supportedServices: {
      gstinVerification: true,
      taxpayerLookup: true,
      eInvoice: false,
      irnRetrieval: false,
      signedQr: false,
      eWayBill: false,
      gstReturns: false,
    },
  },
};

export type GstinRegistrationStatus =
  | 'ACTIVE'
  | 'CANCELLED'
  | 'SUSPENDED'
  | 'INACTIVE'
  | 'INVALID'
  | 'UNVERIFIED';

export interface GstinVerificationResult {
  gstin: string;
  formatValid: boolean;
  checksumValid: boolean;
  officialVerified: boolean;
  status: GstinRegistrationStatus;
  legalName: string | null;
  tradeName: string | null;
  taxpayerType: string | null;
  address: string | null;
  stateCode: string;
  stateName: string | null;
  providerCode: GstProviderCode;
  providerReference: string | null;
  verifiedAt: string | null;
  message: string;
}
