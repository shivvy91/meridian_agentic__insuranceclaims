import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { ShowcaseNotice } from "@/components/ShowcaseNotice";
import { Sidebar } from "@/components/Sidebar";
import { loadConfig } from "@/core/config";
import "./globals.css";

const TITLE = "Meridian — Agentic claims orchestration";
const DESCRIPTION =
  "Meridian is a proof-of-concept agentic claims adjudication platform: AI and integration agents execute a governed Process Charter, the Assayer grades every run, people decide at the review gate, and every action lands in a hash-chained audit ledger.";

export const metadata: Metadata = {
  title: { default: TITLE, template: "%s · Meridian" },
  description: DESCRIPTION,
  applicationName: "Meridian",
  robots: { index: false, follow: false },
  // Link unfurlers (chat, email, social posts) ignore noindex and read these.
  openGraph: { type: "website", siteName: "Meridian", title: TITLE, description: DESCRIPTION },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#1a1108" },
  ],
};

export default function RootLayout({ children }: { children: ReactNode }) {
  const insurerName = loadConfig().insurer.name;
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        <div className="app-shell">
          <Sidebar insurerName={insurerName} />
          <div className="app-column">
            <p className="poc-banner" role="note">
              <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="M8 1.5 15 14H1z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
                <path d="M8 6v3.6M8 11.6v.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
              Proof of concept — synthetic data. Not legal advice.
            </p>
            <main className="main" id="main" tabIndex={-1}>
              <ShowcaseNotice />
              {children}
            </main>
          </div>
        </div>
      </body>
    </html>
  );
}
