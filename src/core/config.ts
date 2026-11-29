/**
 * Runtime configuration, resolved from environment variables (see .env.example).
 *
 * Safety model: every external integration defaults to MOCK. A live adapter is used only when BOTH
 *   (a) its credentials are present, AND
 *   (b) it is listed in MERIDIAN_LIVE_INTEGRATIONS (comma-separated: stripe,salesforce,email,vercel).
 * The LLM runs in "llm" mode when ANTHROPIC_API_KEY is set (or MERIDIAN_LLM_MODE=llm), else "simulated".
 */
import { join } from "node:path";

export interface InsurerProfile {
  name: string;
  naicCompanyCode: string;
  claimsEmail: string;
  claimsPhone: string;
  mailingAddress: string;
  website: string;
  fromEmail: string;
  /** Hours the claims line is staffed — shown in letters. */
  claimsHours: string;
}

export interface AppConfig {
  dataDir: string;
  publicBaseUrl: string;
  llm: {
    mode: "llm" | "simulated";
    /** Explicit model id from ANTHROPIC_MODEL; when unset the client discovers the newest available model. */
    model?: string;
    serverFallback: boolean;
  };
  routing: {
    mode: "always_human" | "risk_based";
    /** Straight-through processing ceiling (cents). Above this → human review. */
    autoApproveLimitCents: number;
    /** Minimum assayer pre-decision score for straight-through. */
    minGradeScore: number;
    /** Maximum fraud score for straight-through. */
    maxFraudScore: number;
  };
  insurer: InsurerProfile;
  stripe: {
    live: boolean;
    secretKey?: string;
    apiVersion?: string;
    financialAccountId?: string;
    defaultRecipientId?: string;
    defaultPayoutMethodId?: string;
    webhookSecret?: string;
  };
  salesforce: {
    live: boolean;
    instanceUrl?: string;
    clientId?: string;
    clientSecret?: string;
    apiVersion: string;
    /** External-id custom field used for idempotent upserts. */
    externalIdField: string;
  };
  email: {
    live: boolean;
    resendApiKey?: string;
    from: string;
    /** If set, every live email is redirected here (safe demos). */
    redirectAllTo?: string;
  };
  vercel: {
    live: boolean;
    token?: string;
    projectId?: string;
    projectName?: string;
    teamId?: string;
    gitRepo?: string; // "owner/repo"
    gitRef: string;
  };
  security: {
    cronSecret?: string;
    /** If set, mutating API routes require `Authorization: Bearer <adminToken>` or the `meridian_admin` cookie. */
    adminToken?: string;
  };
}

function env(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v.trim() === "" ? undefined : v.trim();
}

function int(name: string, fallback: number): number {
  const v = env(name);
  if (v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function loadConfig(): AppConfig {
  const liveSet = new Set(
    (env("MERIDIAN_LIVE_INTEGRATIONS") ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );

  const llmModeEnv = env("MERIDIAN_LLM_MODE");
  const llmMode: "llm" | "simulated" =
    llmModeEnv === "simulated" ? "simulated" : llmModeEnv === "llm" || env("ANTHROPIC_API_KEY") ? "llm" : "simulated";

  const dataDir = env("MERIDIAN_DATA_DIR") ?? (process.env.VERCEL ? "/tmp/meridian" : join(process.cwd(), ".data"));

  const stripeKey = env("STRIPE_SECRET_KEY");
  const sfClientId = env("SALESFORCE_CLIENT_ID");
  const sfSecret = env("SALESFORCE_CLIENT_SECRET");
  const sfUrl = env("SALESFORCE_INSTANCE_URL");
  const resendKey = env("RESEND_API_KEY");
  const vercelToken = env("VERCEL_TOKEN");

  const fromEmail = env("MERIDIAN_FROM_EMAIL") ?? "Meridian Mutual Claims <claims@meridian-mutual.example>";

  return {
    dataDir,
    publicBaseUrl: env("MERIDIAN_PUBLIC_BASE_URL") ?? (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "http://localhost:3000"),
    llm: {
      mode: llmMode,
      model: env("ANTHROPIC_MODEL"),
      serverFallback: (env("ANTHROPIC_SERVER_FALLBACK") ?? "true") !== "false",
    },
    routing: {
      mode: env("MERIDIAN_ROUTING_MODE") === "always_human" ? "always_human" : "risk_based",
      autoApproveLimitCents: int("MERIDIAN_AUTO_APPROVE_LIMIT_CENTS", 500_000),
      minGradeScore: int("MERIDIAN_MIN_GRADE_SCORE", 85),
      maxFraudScore: Number(env("MERIDIAN_MAX_FRAUD_SCORE") ?? 0.25),
    },
    insurer: {
      name: env("MERIDIAN_INSURER_NAME") ?? "Meridian Mutual Insurance Company (fictitious)",
      naicCompanyCode: env("MERIDIAN_NAIC_CODE") ?? "00000",
      claimsEmail: env("MERIDIAN_CLAIMS_EMAIL") ?? "claims@meridian-mutual.example",
      claimsPhone: env("MERIDIAN_CLAIMS_PHONE") ?? "1-800-555-0142",
      mailingAddress: env("MERIDIAN_MAILING_ADDRESS") ?? "PO Box 0000, Austin, TX 78701",
      website: env("MERIDIAN_WEBSITE") ?? "https://meridian-mutual.example",
      fromEmail,
      claimsHours: env("MERIDIAN_CLAIMS_HOURS") ?? "Mon–Fri 8am–6pm CT",
    },
    stripe: {
      live: liveSet.has("stripe") && !!stripeKey,
      secretKey: stripeKey,
      apiVersion: env("STRIPE_API_VERSION"),
      financialAccountId: env("STRIPE_FINANCIAL_ACCOUNT_ID"),
      defaultRecipientId: env("STRIPE_DEFAULT_RECIPIENT_ID"),
      defaultPayoutMethodId: env("STRIPE_DEFAULT_PAYOUT_METHOD_ID"),
      webhookSecret: env("STRIPE_WEBHOOK_SECRET"),
    },
    salesforce: {
      live: liveSet.has("salesforce") && !!sfClientId && !!sfSecret && !!sfUrl,
      instanceUrl: sfUrl,
      clientId: sfClientId,
      clientSecret: sfSecret,
      apiVersion: env("SALESFORCE_API_VERSION") ?? "v62.0",
      externalIdField: env("SALESFORCE_EXTERNAL_ID_FIELD") ?? "Meridian_External_Id__c",
    },
    email: {
      live: liveSet.has("email") && !!resendKey,
      resendApiKey: resendKey,
      from: fromEmail,
      redirectAllTo: env("MERIDIAN_EMAIL_REDIRECT_TO"),
    },
    vercel: {
      live: liveSet.has("vercel") && !!vercelToken,
      token: vercelToken,
      projectId: env("VERCEL_PROJECT_ID"),
      projectName: env("VERCEL_PROJECT_NAME") ?? "meridian-claims",
      teamId: env("VERCEL_TEAM_ID"),
      gitRepo: env("VERCEL_GIT_REPO"),
      gitRef: env("VERCEL_GIT_REF") ?? "main",
    },
    security: {
      cronSecret: env("CRON_SECRET"),
      adminToken: env("MERIDIAN_ADMIN_TOKEN"),
    },
  };
}
