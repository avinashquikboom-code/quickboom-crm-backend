export type IntegrationField = {
  key: string;
  label: string;
  secret?: boolean;
  required?: boolean;
  group?: "credentials" | "config" | "environment";
  type?: "text" | "password" | "number" | "select" | "boolean";
  options?: string[];
  placeholder?: string;
  min?: number;
  max?: number;
  step?: number;
};

export type IntegrationDefinition = {
  provider: string;
  displayName: string;
  category: string;
  fields: IntegrationField[];
};

export const INTEGRATION_REGISTRY: IntegrationDefinition[] = [
  {
    provider: "GOOGLE_BUSINESS_GROWTH",
    displayName: "Google Business Growth",
    category: "Maps & Location",
    fields: [
      { key: "clientId", label: "GOOGLE_CLIENT_ID" },
      { key: "clientSecret", label: "GOOGLE_CLIENT_SECRET", secret: true },
      { key: "refreshToken", label: "Google OAuth refresh token", secret: true },
      { key: "redirectUri", label: "GOOGLE_REDIRECT_URI", group: "config" },
      { key: "developerToken", label: "GOOGLE_ADS_DEVELOPER_TOKEN", secret: true },
      { key: "apiVersion", label: "GOOGLE_ADS_API_VERSION", group: "config", placeholder: "v26" },
      { key: "loginCustomerId", label: "GOOGLE_ADS_LOGIN_CUSTOMER_ID", group: "config" },
    ],
  },
  {
    provider: "GOOGLE_MAPS",
    displayName: "Google Maps",
    category: "Maps",
    fields: [
      { key: "apiKey", label: "API Key", secret: true, required: true },
      {
        key: "mapId",
        label: "Map ID",
        group: "config",
        placeholder: "Optional",
      },
      {
        key: "mapsJs",
        label: "Maps JavaScript API",
        type: "boolean",
        group: "config",
      },
      { key: "places", label: "Places API", type: "boolean", group: "config" },
      {
        key: "geocoding",
        label: "Geocoding API",
        type: "boolean",
        group: "config",
      },
      {
        key: "directions",
        label: "Directions API",
        type: "boolean",
        group: "config",
      },
    ],
  },
  {
    provider: "RAZORPAY",
    displayName: "Razorpay",
    category: "Payments",
    fields: [
      {
        key: "environment",
        label: "Environment",
        group: "environment",
        type: "select",
        options: ["TEST", "LIVE"],
        required: true,
      },
      { key: "keyId", label: "Key ID", required: true },
      { key: "keySecret", label: "Key Secret", secret: true, required: true },
      { key: "webhookSecret", label: "Webhook Secret", secret: true },
    ],
  },
  {
    provider: "WHATSAPP",
    displayName: "WhatsApp Business",
    category: "Messaging",
    fields: [
      {
        key: "accessToken",
        label: "Access Token",
        secret: true,
        required: true,
      },
      { key: "phoneNumberId", label: "Phone Number ID", required: true },
      { key: "businessAccountId", label: "Business Account ID", required: true },
      { key: "appId", label: "App ID" },
      { key: "appSecret", label: "App Secret", secret: true },
      { key: "verifyToken", label: "Webhook Verify Token", secret: true },
      { key: "apiVersion", label: "API Version", placeholder: "v21.0" },
      { key: "defaultLanguage", label: "Default Message Language", group: "config", placeholder: "en_US" },
    ],
  },
  {
    provider: "AWS",
    displayName: "AWS S3",
    category: "Storage",
    fields: [
      { key: "accessKeyId", label: "Access Key ID", required: true },
      {
        key: "secretAccessKey",
        label: "Secret Access Key",
        secret: true,
        required: true,
      },
      {
        key: "region",
        label: "Region",
        required: true,
        placeholder: "ap-south-1",
      },
      { key: "bucket", label: "Bucket Name", required: true },
      { key: "cloudFrontUrl", label: "CloudFront URL (Optional)", group: "config", placeholder: "https://cdn.example.com" },
    ],
  },
  {
    provider: "MSG91",
    displayName: "MSG91",
    category: "Messaging",
    fields: [
      { key: "authKey", label: "API Key", secret: true, required: true },
      { key: "senderId", label: "Sender ID" },
      { key: "templateId", label: "Template ID" },
      { key: "dltEntityId", label: "DLT Entity ID", group: "config" },
      { key: "otpTemplateId", label: "OTP Template ID" },
      { key: "smsTemplateId", label: "SMS Template ID" },
      {
        key: "otpExpiry",
        label: "OTP expiry seconds",
        type: "number",
        group: "config",
      },
    ],
  },
  {
    provider: "OPENAI",
    displayName: "OpenAI",
    category: "AI",
    fields: [
      { key: "apiKey", label: "API Key", secret: true, required: true },
      {
        key: "imageModel",
        label: "Image Generation Model",
        group: "config",
        type: "select",
        options: [
          "gpt-image-2.6-sunburst",
          "gpt-image-2.6-flare",
          "gpt-image-2.5-sunburst",
          "gpt-image-2.5-flare",
          "gpt-image-2",
          "gpt-image-1.5",
        ],
        placeholder: "gpt-image-2.6-flare",
      },
      { key: "isDefault", label: "Default AI Provider", type: "boolean", group: "config" },
    ],
  },
  {
    provider: "GEMINI",
    displayName: "Google Gemini",
    category: "AI",
    fields: [
      { key: "apiKey", label: "API Key", secret: true, required: true },
      {
        key: "model",
        label: "Model",
        group: "config",
        placeholder: "gemini-2.0-flash",
      },
      { key: "isDefault", label: "Default AI Provider", type: "boolean", group: "config" },
    ],
  },
  {
    provider: "ANTHROPIC",
    displayName: "Anthropic Claude",
    category: "AI",
    fields: [
      { key: "apiKey", label: "API Key", secret: true, required: true },
      { key: "model", label: "Model", group: "config", placeholder: "claude-sonnet-5-5" },
      { key: "maxTokens", label: "Max Tokens", group: "config", type: "number", min: 1, max: 64000, placeholder: "1024" },
      { key: "isDefault", label: "Default AI Provider", type: "boolean", group: "config" },
    ],
  },
  {
    provider: "ELEVENLABS",
    displayName: "ElevenLabs",
    category: "AI",
    fields: [
      {
        key: "apiKey",
        label: "ELEVENLABS_API_KEY",
        secret: true,
        required: true,
      },
      {
        key: "speechEngineId",
        label: "ELEVENLABS_SPEECH_ENGINE_ID",
        group: "config",
        required: true,
        placeholder: "Speech Engine / Agent ID",
      },
      {
        key: "voiceId",
        label: "ELEVENLABS_VOICE_ID",
        group: "config",
        placeholder: "Optional",
      },
      {
        key: "speechEnginePort",
        label: "ELEVENLABS_SPEECH_ENGINE_PORT",
        group: "config",
        type: "number",
        min: 1024,
        max: 65535,
        placeholder: "3101",
      },
    ],
  },
  {
    provider: "SMTP",
    displayName: "SMTP Email",
    category: "Email",
    fields: [
      { key: "host", label: "Host", group: "config", required: true },
      {
        key: "port",
        label: "Port",
        type: "number",
        group: "config",
        required: true,
      },
      { key: "username", label: "Username", required: true },
      { key: "password", label: "Password", secret: true, required: true },
      {
        key: "security",
        label: "Encryption",
        type: "select",
        group: "config",
        options: ["TLS", "SSL", "NONE"],
        required: true,
      },
      {
        key: "fromEmail",
        label: "From Email",
        group: "config",
        required: true,
      },
      { key: "fromName", label: "From Name", group: "config" },
      { key: "replyToEmail", label: "Reply-To Email", group: "config" },
    ],
  },
  {
    provider: "FIREBASE",
    displayName: "Firebase",
    category: "Messaging",
    fields: [
      { key: "projectId", label: "Project ID", required: true },
      { key: "clientEmail", label: "Client Email", required: true },
      { key: "privateKey", label: "Private Key", secret: true, required: true },
      { key: "messagingSenderId", label: "Messaging Sender ID" },
    ],
  },
  {
    provider: "GSTN",
    displayName: "GSTN API Integration",
    category: "Tax & Compliance",
    fields: [
      {
        key: "environment",
        label: "Environment",
        group: "environment",
        type: "select",
        options: ["SANDBOX", "PRODUCTION"],
        required: true,
      },
      { key: "providerCode", label: "Authorized GSP", group: "config" },
      { key: "businessGstin", label: "Business GSTIN", group: "config" },
      { key: "clientId", label: "Client ID", required: true },
      { key: "clientSecret", label: "Client Secret", secret: true, required: true },
    ],
  },
  {
    provider: "GSTINAPI",
    displayName: "GSTINAPI Verification",
    category: "Tax & Compliance",
    fields: [
      {
        key: "environment",
        label: "Environment",
        group: "environment",
        type: "select",
        options: ["SANDBOX", "LIVE"],
        required: true,
      },
      { key: "apiKey", label: "GSTINAPI Key", secret: true, required: true },
      { key: "cacheTtlHours", label: "Cache Validity (Hours)", group: "config" },
    ],
  },
];

export function integrationDefinition(provider: string) {
  return (
    INTEGRATION_REGISTRY.find((item) => item.provider === provider) || null
  );
}
