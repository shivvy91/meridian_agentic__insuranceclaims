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
  // /ai-ops reads the offline evaluation report from disk at request time; ship it with the server trace.
  outputFileTracingIncludes: {
    "/ai-ops": ["./evals/reports/**"],
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
