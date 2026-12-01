import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate every test file: fresh data dir, all integrations in mock mode, LLM simulated.
process.env.MERIDIAN_DATA_DIR = mkdtempSync(join(tmpdir(), "meridian-test-"));
process.env.MERIDIAN_LLM_MODE = "simulated";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.STRIPE_SECRET_KEY;
delete process.env.SALESFORCE_CLIENT_ID;
delete process.env.RESEND_API_KEY;
delete process.env.VERCEL_TOKEN;
// A local `npm run vercel-build` leaves a showcase/ snapshot at the repo root; tests opt in to hydration explicitly.
process.env.MERIDIAN_SHOWCASE = "off";
