import type { NextConfig } from "next";

/**
 * Baseline security headers for every response. A full script CSP is intentionally omitted (Next.js injects
 * inline bootstrap scripts); framing is denied, MIME sniffing is off, and powerful browser features are disabled.
 * Claimant letters are rendered in `<iframe sandbox="" srcDoc>` — srcDoc frames are same-document and unaffected.
 */
const securityHeaders = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
];

const nextConfig: NextConfig = {
  // The orchestration engine runs server-side only (route handlers / server components).
  serverExternalPackages: [],
  poweredByHeader: false,
  // Files read from disk at request time, shipped with the server traces. Keys are picomatch route globs (matched with
  // `contains`); values are globs from the project root (node_modules/next/dist/docs/.../next-config-js/output.md).
  //  - /ai-ops reads the offline evaluation report.
  //  - Every server route can be the first to open the store, so every one ships the public showcase snapshot that
  //    hydrates an empty store (`npm run vercel-build` writes showcase/; ADR 0016). "/**" also matches "/", which
  //    "/*" does not. No match, no cost: a plain `npm run build` has no showcase/ directory.
  outputFileTracingIncludes: {
    "/ai-ops": ["./evals/reports/**"],
    "/**": ["./showcase/**"],
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
