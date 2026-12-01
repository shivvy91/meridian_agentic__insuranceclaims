/**
 * Read-only notice for the public showcase (ADR 0016). On a production deployment (the same test the admin guard
 * uses) every visitor without a valid admin session sees it: the site is a read-only demo on synthetic data, which
 * day the simulated clock calls "today" (so a claim received on day 0 reads "50 days ago"), that actions need an
 * admin session (or are switched off when no token is configured), and that running it locally is how to try
 * everything. Admin-session visitors do not see it. Buttons stay visible: a refused action explains itself (401
 * without a session, 503 when no token is configured; src/lib/api-client.ts words both for the visitor). On a
 * production deployment that 503 always carries reason "production", whose wording matches this notice. A server
 * outside production (a local run, or a preview deployment) refused for live integrations (reason "live_integrations")
 * is not the public demo, so it shows no notice.
 */
import Link from "next/link";
import { cookies } from "next/headers";
import type { ReactElement } from "react";
import { ADMIN_COOKIE, isProductionDeployment, verifyAdminSession } from "@/app/api/_lib/http";
import { loadConfig } from "@/core/config";
import { getMeridian } from "@/core/runtime";
import { insightsAsOf } from "@/insights/format";
import { formatDate } from "@/lib/format";

const FALLBACK_REPO_URL = "https://github.com/shivvy91/meridian_agentic__insuranceclaims";
const QUICK_START_ANCHOR = "#quick-start--fully-offline-no-keys";

export interface ShowcaseNoticeInput {
  env: Readonly<Record<string, string | undefined>>;
  adminToken: string | undefined;
  /** Raw value of the `meridian_admin` cookie, if any. */
  sessionCookie: string | undefined;
  nowMs?: number;
}

/** Anonymous visitor on a production deployment. Without a configured token nobody can hold a session. */
export function showcaseNoticeVisible(input: ShowcaseNoticeInput): boolean {
  if (!isProductionDeployment(input.env)) return false;
  if (!input.adminToken) return true;
  return !verifyAdminSession(input.sessionCookie, input.adminToken, input.nowMs);
}

/** The repository's README quick start: the Git repository Vercel built from, else the project's public repository. */
export function quickStartUrl(env: Readonly<Record<string, string | undefined>>): string {
  const owner = env.VERCEL_GIT_REPO_OWNER?.trim();
  const slug = env.VERCEL_GIT_REPO_SLUG?.trim();
  const fromVercel = env.VERCEL_GIT_PROVIDER === "github" && owner && slug && /^[\w.-]+$/.test(owner) && /^[\w.-]+$/.test(slug);
  return `${fromVercel ? `https://github.com/${owner}/${slug}` : FALLBACK_REPO_URL}${QUICK_START_ANCHOR}`;
}

export interface ShowcaseNoticeViewProps {
  quickStart: string;
  adminConfigured: boolean;
  /** The simulated clock's "today" (ISO instant, `insightsAsOf`) while a cohort is loaded. Without it the notice only says the clock runs ahead. */
  simulatedToday?: string;
}

export function ShowcaseNoticeView(props: ShowcaseNoticeViewProps): ReactElement {
  return (
    <aside className="callout callout-info showcase-notice" aria-label="Read-only public demo">
      <p>
        <strong>Read-only public demo.</strong> Every claim, letter and payout here is synthetic: a seeded cohort played through the real pipeline with
        a simulated model and sandbox integrations, on a simulated clock{" "}
        {props.simulatedToday ? (
          <>
            whose “today” is <time dateTime={props.simulatedToday}>{formatDate(props.simulatedToday)}</time>; ages and countdowns on these claims count from
            that day.
          </>
        ) : (
          "that runs ahead of today."
        )}{" "}
        {props.adminConfigured ? (
          <>
            Actions that change data need an admin session (owner: <Link href="/integrations">sign in on Integrations &amp; Ops</Link>), so here they answer
            with an explanation instead.
          </>
        ) : (
          "Actions that change data are switched off here, so they answer with an explanation instead."
        )}{" "}
        To try everything,{" "}
        <a href={props.quickStart} rel="noopener noreferrer">
          run it locally
        </a>{" "}
        with no keys.
      </p>
    </aside>
  );
}

/** The simulated clock's "today" while a cohort is loaded; undefined otherwise, or when the store cannot be read. */
async function simulatedToday(now: Date): Promise<string | undefined> {
  try {
    const cohort = await getMeridian().cohortStatus();
    return cohort.loaded ? insightsAsOf(now, cohort).toISOString() : undefined;
  } catch {
    return undefined;
  }
}

/** Server component for the root layout. Reads the admin cookie (and the cohort's clock) only on a production deployment. */
export async function ShowcaseNotice(): Promise<ReactElement | null> {
  if (!isProductionDeployment(process.env)) return null;
  const adminToken = loadConfig().security.adminToken;
  const sessionCookie = (await cookies()).get(ADMIN_COOKIE)?.value;
  if (!showcaseNoticeVisible({ env: process.env, adminToken, sessionCookie })) return null;
  return (
    <ShowcaseNoticeView quickStart={quickStartUrl(process.env)} adminConfigured={adminToken !== undefined} simulatedToday={await simulatedToday(new Date())} />
  );
}
