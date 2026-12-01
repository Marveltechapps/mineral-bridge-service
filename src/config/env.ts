import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

loadDotenv();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5001),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.string().default('info'),

  MONGODB_URI: z.string().min(1),

  JWT_ACCESS_SECRET: z.string().default(''),
  JWT_REFRESH_SECRET: z.string().default(''),
  ADMIN_SESSION_SECRET: z.string().default(''),
  WS_TOKEN_SECRET: z.string().default(''),

  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  MOBILE_REFRESH_TTL_SECONDS: z.coerce.number().int().positive().default(5_184_000),
  WEB_REFRESH_TTL_SECONDS: z.coerce.number().int().positive().default(2_592_000),
  ADMIN_IDLE_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(1800),
  ADMIN_ABSOLUTE_TTL_SECONDS: z.coerce.number().int().positive().default(43_200),
  REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().nonnegative().default(10),

  CORS_WEB_ORIGINS: z.string().default('http://localhost:5173'),
  CORS_ADMIN_ORIGINS: z.string().default('http://localhost:5174,http://localhost:5190'),
  CORS_MOBILE_ORIGINS: z.string().default(''),

  COOKIE_SECURE: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  WEB_REFRESH_COOKIE_NAME: z.string().default('mb_refresh'),
  ADMIN_SESSION_COOKIE_NAME: z.string().default('mb_admin_session'),

  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_ROOT: z.string().default('./uploads'),
  STORAGE_SIGNED_URL_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  /** Legacy single-bucket name. Used only as a fallback for S3_BUCKET_USER. */
  S3_BUCKET: z.string().optional(),
  S3_BUCKET_USER: z.string().optional(),
  S3_BUCKET_ADMIN: z.string().optional(),
  S3_REGION: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_ENDPOINT: z.string().optional(),

  OTP_PROVIDER: z.enum(['fake', 'twilio', 'africastalking', 'spearuc']).default('fake'),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_FROM_NUMBER: z.string().optional(),
  /** Existing deployments name the SMS and WhatsApp senders separately. */
  TWILIO_SMS_FROM: z.string().optional(),
  TWILIO_WHATSAPP_FROM: z.string().optional(),
  /**
   * Full vendor URL including its own query credentials. Never log this value.
   * Used only when OTP_PROVIDER=spearuc.
   */
  SMS_VENDOR_URL: z.string().optional(),
  /**
   * Approved SMS text. `{otp}` is replaced with the code at send time.
   * The filled message is never logged.
   */
  OTP_SMS_MESSAGE: z.string().optional(),
  /**
   * When "1" or "true", a SpearUC body of "Campaign successfully Sent" is acceptance
   * even if the gateway also marks the payload as an error.
   */
  SMS_GATEWAY_ACCEPT_CAMPAIGN: z
    .string()
    .optional()
    .transform((v) => v === '1' || v === 'true'),
  OTP_TTL_SECONDS: z.coerce.number().int().positive().default(60),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  OTP_MAX_PER_PHONE_15MIN: z.coerce.number().int().positive().default(3),
  OTP_MAX_PER_IP_15MIN: z.coerce.number().int().positive().default(20),

  EMAIL_PROVIDER: z.enum(['fake', 'smtp', 'resend']).default('fake'),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  EMAIL_FROM: z.string().default('noreply@mineralbridge.com'),
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM: z.string().optional(),

  PAYMENT_PROVIDER: z.string().optional(),
  IDENTITY_PROVIDER: z.string().optional(),
  BLOCKCHAIN_PROVIDER: z.string().optional(),
  RATE_FEED_PROVIDER: z.string().optional(),
  ESIGN_PROVIDER: z.string().optional(),

  /**
   * Optional Redis URL for multi-instance realtime fan-out (WS/SSE hubs).
   * When unset, the realtime hub is single-process only.
   * Example: redis://127.0.0.1:6379/0
   */
  REDIS_URL: z.string().optional(),

  // Staff SSO (OIDC-style). Unset => /auth/sso/* return 503 auth/sso-unconfigured.
  SSO_AUTHORIZE_URL: z.string().optional(),
  SSO_TOKEN_URL: z.string().optional(),
  SSO_USERINFO_URL: z.string().optional(),
  SSO_CLIENT_ID: z.string().optional(),
  SSO_CLIENT_SECRET: z.string().optional(),
  SSO_REDIRECT_URI: z.string().optional(),
  STAFF_EMAIL_DOMAINS: z.string().default('mineralbridge.co.ke,mineralbridge.com'),

  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(600),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),

  /**
   * Development-only login. Off unless this is exactly "true" or "1" AND NODE_ENV=development.
   * Production ignores the flag. Credentials and the optional fixed OTP live here, never in source.
   */
  DEV_LOGIN_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  DEV_LOGIN_EMAIL: z.string().optional(),
  DEV_LOGIN_PASSWORD: z.string().optional(),
  /** Optional fixed local code. Empty means a code is generated per challenge. Rejected when weak. */
  DEV_LOGIN_OTP: z.string().optional(),
  DEV_ADMIN_LOGIN_EMAIL: z.string().optional(),
  DEV_ADMIN_LOGIN_PASSWORD: z.string().optional(),
  DEV_ADMIN_LOGIN_OTP: z.string().optional(),
  /** Explicit grants, for example `orders:view,vault:view`. Unlisted modules stay `none`. */
  DEV_ADMIN_PERMISSIONS: z.string().optional(),
  DEV_LOGIN_OTP_TTL_SECONDS: z.coerce.number().int().positive().default(120),
  DEV_LOGIN_MAX_CREDENTIAL_ATTEMPTS: z.coerce.number().int().positive().default(5),
  /**
   * Local signup/login OTP display. Separate from DEV_LOGIN_*.
   * Active only when this is "true" or "1" AND NODE_ENV=development.
   * Production never returns a code, even if this flag is set.
   */
  DEV_OTP_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),

  PUBLIC_API_BASE_URL: z.string().url().default('http://localhost:5001'),

  /** Google Sheets mineral catalog. Leave unset until the sheet is shared with the server. */
  CATALOG_SHEET_ID: z.string().optional(),
  /** SKU tab of the Mineral Bridge master sheet. The index tab is not the catalog. */
  CATALOG_SHEET_GID: z.string().default('1332939829'),
  CATALOG_SHEET_CSV_URL: z.string().optional(),
  /** Set to "true" to publish Swagger UI in production. Off by default. */
  ENABLE_API_DOCS: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
});

export type Env = z.infer<typeof envSchema> & {
  corsWebOrigins: string[];
  corsAdminOrigins: string[];
  corsMobileOrigins: string[];
};

function splitOrigins(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function uniqueOrigins(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * Customer and admin browsers do not share one allow-list.
 * ALLOWED_ORIGINS used to be appended to both, which granted the customer web
 * origin credentialed CORS on /v2/admin in any deployment that still set it.
 * Production ignores it. Development uses it only to fill a list that was left empty.
 */
export function resolveCorsOriginLists(input: {
  nodeEnv: string;
  web: string;
  admin: string;
  allowed: string;
}): { corsWebOrigins: string[]; corsAdminOrigins: string[] } {
  const web = uniqueOrigins(splitOrigins(input.web));
  const admin = uniqueOrigins(splitOrigins(input.admin));
  if (input.nodeEnv === 'production') {
    return { corsWebOrigins: web, corsAdminOrigins: admin };
  }
  const allowed = uniqueOrigins(splitOrigins(input.allowed));
  return {
    corsWebOrigins: web.length > 0 ? web : allowed,
    corsAdminOrigins: admin.length > 0 ? admin : allowed,
  };
}

const OTP_PROVIDER_NAMES = ['fake', 'twilio', 'africastalking', 'spearuc'] as const;
const EMAIL_PROVIDER_NAMES = ['fake', 'smtp', 'resend'] as const;
type OtpProviderName = (typeof OTP_PROVIDER_NAMES)[number];
type EmailProviderName = (typeof EMAIL_PROVIDER_NAMES)[number];

/**
 * An explicit OTP_PROVIDER wins. When it is unset, credentials already in the
 * environment select the provider. Fake is only the result when nothing is configured.
 */
export function resolveOtpProviderName(raw: NodeJS.ProcessEnv): OtpProviderName {
  const explicit = raw.OTP_PROVIDER?.trim();
  if (explicit && (OTP_PROVIDER_NAMES as readonly string[]).includes(explicit)) {
    return explicit as OtpProviderName;
  }
  if (raw.SMS_VENDOR_URL?.trim()) return 'spearuc';
  if (
    raw.TWILIO_ACCOUNT_SID?.trim() &&
    raw.TWILIO_AUTH_TOKEN?.trim() &&
    (raw.TWILIO_FROM_NUMBER?.trim() || raw.TWILIO_SMS_FROM?.trim())
  ) {
    return 'twilio';
  }
  return 'fake';
}

/** An explicit EMAIL_PROVIDER wins. Otherwise Resend, then SMTP, then fake. */
export function resolveEmailProviderName(raw: NodeJS.ProcessEnv): EmailProviderName {
  const explicit = raw.EMAIL_PROVIDER?.trim();
  if (explicit && (EMAIL_PROVIDER_NAMES as readonly string[]).includes(explicit)) {
    return explicit as EmailProviderName;
  }
  if (raw.RESEND_API_KEY?.trim()) return 'resend';
  if (raw.SMTP_HOST?.trim()) return 'smtp';
  return 'fake';
}

const DEV_SECRET_NAMES = [
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'ADMIN_SESSION_SECRET',
  'WS_TOKEN_SECRET',
] as const;

let cached: Env | null = null;

/**
 * A missing development secret used to be minted in memory, so every restart
 * changed the CSRF key while the session cookie (a hash lookup) stayed valid.
 * Persist the first values into `.env` and reuse them. Production must set its own.
 */
function persistMissingDevSecrets(): void {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
  if ((process.env.NODE_ENV ?? 'development') !== 'development') return;
  const missing = DEV_SECRET_NAMES.filter((name) => (process.env[name] ?? '').trim().length < 32);
  if (missing.length === 0) return;
  const file = path.resolve(process.cwd(), '.env');
  if (!existsSync(file)) return;

  const generated = missing.map((name) => {
    const value = randomBytes(32).toString('hex');
    process.env[name] = value;
    return `${name}=${value}`;
  });
  try {
    const current = readFileSync(file, 'utf8');
    const newline = current.includes('\r\n') ? '\r\n' : '\n';
    const prefix = current.length === 0 || current.endsWith('\n') ? '' : newline;
    appendFileSync(
      file,
      `${prefix}# Stable local secrets. A restart keeps the same session and CSRF keys.${newline}${generated.join(newline)}${newline}`,
      'utf8',
    );
  } catch {
    for (const name of missing) delete process.env[name];
  }
}

export function loadEnv(): Env {
  if (cached) return cached;

  if (!process.env.MONGODB_URI && process.env.MONGO_URI) {
    process.env.MONGODB_URI = process.env.MONGO_URI;
  }
  // Accept the AWS SDK's own variable names. Values already set as S3_* win.
  if (!process.env.S3_REGION && process.env.AWS_REGION) process.env.S3_REGION = process.env.AWS_REGION;
  if (!process.env.S3_ACCESS_KEY_ID && process.env.AWS_ACCESS_KEY_ID) {
    process.env.S3_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID;
  }
  if (!process.env.S3_SECRET_ACCESS_KEY && process.env.AWS_SECRET_ACCESS_KEY) {
    process.env.S3_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY;
  }
  if (!process.env.S3_BUCKET_USER && process.env.S3_BUCKET) process.env.S3_BUCKET_USER = process.env.S3_BUCKET;
  // Signed file URLs must hit the process that is actually listening. An unset
  // public origin follows PORT. The default port is 5001, the same origin the
  // dashboard probes (API_BASE_URL, default http://127.0.0.1:5001).
  if (!process.env.PUBLIC_API_BASE_URL) {
    const port = process.env.PORT && /^\d+$/.test(process.env.PORT) ? process.env.PORT : '5001';
    process.env.PUBLIC_API_BASE_URL = `http://localhost:${port}`;
  }
  persistMissingDevSecrets();

  const defaultsForTest: Record<string, string> = {};
  if (process.env.NODE_ENV === 'test') {
    defaultsForTest.MONGODB_URI =
      process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/mineralbridge_test';
    defaultsForTest.JWT_ACCESS_SECRET =
      process.env.JWT_ACCESS_SECRET ?? 'test-access-secret-min-32-characters!!';
    defaultsForTest.JWT_REFRESH_SECRET =
      process.env.JWT_REFRESH_SECRET ?? 'test-refresh-secret-min-32-characters!';
    defaultsForTest.ADMIN_SESSION_SECRET =
      process.env.ADMIN_SESSION_SECRET ?? 'test-admin-session-secret-min-32!!';
    defaultsForTest.WS_TOKEN_SECRET =
      process.env.WS_TOKEN_SECRET ?? 'test-ws-token-secret-min-32-chars!!!!';
  }

  const parsed = envSchema.safeParse({ ...defaultsForTest, ...process.env });
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }

  const data = parsed.data;
  const otpProvider = resolveOtpProviderName(process.env);
  const emailProvider = resolveEmailProviderName(process.env);
  if (data.NODE_ENV === 'development') {
    const filled: string[] = [];
    for (const name of DEV_SECRET_NAMES) {
      const value = data[name];
      if (!value || value.length < 32) {
        data[name] = randomBytes(32).toString('hex');
        filled.push(name);
      }
    }
    if (filled.length > 0) {
      console.warn(
        `Development secrets were missing (${filled.join(', ')}). Using ephemeral process secrets that change on restart. Set them before production.`,
      );
    }
  }
  const lists = resolveCorsOriginLists({
    nodeEnv: data.NODE_ENV,
    web: data.CORS_WEB_ORIGINS,
    admin: data.CORS_ADMIN_ORIGINS,
    allowed: process.env.ALLOWED_ORIGINS ?? '',
  });
  cached = {
    ...data,
    OTP_PROVIDER: otpProvider,
    EMAIL_PROVIDER: emailProvider,
    COOKIE_SECURE: Boolean(data.COOKIE_SECURE),
    corsWebOrigins: lists.corsWebOrigins,
    corsAdminOrigins: lists.corsAdminOrigins,
    corsMobileOrigins: splitOrigins(data.CORS_MOBILE_ORIGINS),
  };
  return cached;
}

export function resetEnvCache(): void {
  cached = null;
}
