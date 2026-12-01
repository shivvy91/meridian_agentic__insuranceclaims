/**
 * Read-only notice for the public showcase (ADR 0016). On a production deployment (the same test the admin guard
 * uses) every visitor without a valid admin session sees it: the site is a read-only demo on synthetic data, actions
 * need an admin session, and running it locally is how to try everything. Admin-session visitors do not see it.
 * Buttons stay visible: a refused action explains itself (401 without a session, 503 when no token is configured).
 */
import Link from "next/link";
import { cookies } from "next/headers";
import type { ReactElement } from "react";
import { ADMIN_COOKIE, isProductionDeployment, verifyAdminSession } from "@/app/api/_lib/http";
import { loadConfig } from "@/core/config";

const FALLBACK_REPO_URL = "https://github.com/shivvy91/meridian_insuranceclaims__agenticmapmaker";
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

export function ShowcaseNoticeView(props: { quickStart: string; adminConfigured: boolean }): ReactElement {
  return (
    <aside className="callout callout-info showcase-notice" aria-label="Read-only public demo">
      <p>
        <strong>Read-only public demo.</strong> Every claim, letter and payout here is synthetic: a seeded cohort played through the real pipeline with
        a simulated model and sandbox integrations, on a simulated clock that runs ahead of today. Actions that change data need an admin session
        {props.adminConfigured ? (
          <>
            {" "}
            (owner: <Link href="/integrations">sign in on Integrations &amp; Ops</Link>)
          </>
        ) : null}
        , so here they answer with an explanation instead. To try everything,{" "}
        <a href={props.quickStart} rel="noopener noreferrer">
          run it locally
        </a>{" "}
        with no keys.
      </p>
    </aside>
  );
}

/** Server component for the root layout. Reads the admin cookie only on a production deployment. */
export async function ShowcaseNotice(): Promise<ReactElement | null> {
  if (!isProductionDeployment(process.env)) return null;
  const adminToken = loadConfig().security.adminToken;
  const sessionCookie = (await cookies()).get(ADMIN_COOKIE)?.value;
  if (!showcaseNoticeVisible({ env: process.env, adminToken, sessionCookie })) return null;
  return <ShowcaseNoticeView quickStart={quickStartUrl(process.env)} adminConfigured={adminToken !== undefined} />;
}
