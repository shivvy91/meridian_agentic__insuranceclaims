"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";

interface NavItem {
  href: string;
  label: string;
  icon: ReactNode;
}

const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round" } as const;

const Icon = ({ children }: { children: ReactNode }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <g {...stroke}>{children}</g>
  </svg>
);

const OPERATE: NavItem[] = [
  {
    href: "/",
    label: "Command Center",
    icon: (
      <Icon>
        <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
        <rect x="13.5" y="3.5" width="7" height="4.5" rx="1.5" />
        <rect x="13.5" y="11" width="7" height="9.5" rx="1.5" />
        <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
      </Icon>
    ),
  },
  {
    href: "/claims",
    label: "Claims",
    icon: (
      <Icon>
        <path d="M7 3.5h7l4.5 4.5v11.5a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z" />
        <path d="M14 3.5V8h4.5M9 12.5h6M9 16h4" />
      </Icon>
    ),
  },
  {
    href: "/review",
    label: "Review Queue",
    icon: (
      <Icon>
        <circle cx="9.5" cy="8" r="3.5" />
        <path d="M3.5 20c.6-3.4 3-5.5 6-5.5 1.4 0 2.7.4 3.7 1.2M15 18l2 2 4-4.5" />
      </Icon>
    ),
  },
];

const GOVERN: NavItem[] = [
  {
    href: "/charter",
    label: "Process Charter",
    icon: (
      <Icon>
        <path d="M3.5 6.5 9 4l6 2.5L20.5 4v13.5L15 20l-6-2.5L3.5 20z" />
        <path d="M9 4v13.5M15 6.5V20" />
      </Icon>
    ),
  },
  {
    href: "/insights",
    label: "Process Insights",
    icon: (
      <Icon>
        <circle cx="6" cy="17.5" r="2" />
        <circle cx="12" cy="8" r="2" />
        <circle cx="18" cy="14" r="2" />
        <path d="M7.1 15.8 10.9 9.7M13.7 9.1l2.9 3.5" />
      </Icon>
    ),
  },
  {
    href: "/audit",
    label: "Audit Ledger",
    icon: (
      <Icon>
        <path d="M10 14a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 0 0-5.7-5.7l-1 1" />
        <path d="M14 10a4 4 0 0 0-5.7 0l-2.8 2.8a4 4 0 0 0 5.7 5.7l1-1" />
      </Icon>
    ),
  },
  {
    href: "/regulatory",
    label: "Regulatory",
    icon: (
      <Icon>
        <path d="M12 4v16M8.5 20h7M5 7.5h14" />
        <path d="M5 7.5 2.5 13.5a2.5 2.5 0 0 0 5 0z" />
        <path d="M19 7.5l-2.5 6a2.5 2.5 0 0 0 5 0z" />
      </Icon>
    ),
  },
];

const PLATFORM: NavItem[] = [
  {
    href: "/integrations",
    label: "Integrations & Ops",
    icon: (
      <Icon>
        <path d="M9 3.5v4M15 3.5v4M7 7.5h10v3.5a5 5 0 0 1-10 0z" />
        <path d="M12 16v4.5" />
      </Icon>
    ),
  },
  {
    href: "/ai-ops",
    label: "AI Operations",
    icon: (
      <Icon>
        <path d="M4 19.5h16" />
        <path d="M6.5 16v-4M10.5 16V8M14.5 16v-6M18.5 16V5" />
      </Icon>
    ),
  },
];

export function isActivePath(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** The Meridian mark: a globe crossed by a single highlighted meridian. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="4" fill="#92795a" />
      <circle cx="16" cy="16" r="9" fill="none" stroke="#f4ebe0" strokeWidth="1.6" />
      <path d="M7 16h18M8.6 11.5h14.8M8.6 20.5h14.8" fill="none" stroke="#eadbc8" strokeWidth="1.1" opacity="0.7" />
      <ellipse cx="16" cy="16" rx="3.6" ry="9" fill="none" stroke="#ffffff" strokeWidth="1.9" />
      <circle cx="16" cy="7" r="1.6" fill="#ffffff" />
    </svg>
  );
}

function NavSection({ label, items, pathname, onNavigate }: { label: string; items: NavItem[]; pathname: string; onNavigate: () => void }) {
  return (
    <>
      <p className="nav-section-label">{label}</p>
      <ul className="nav-list">
        {items.map((item) => (
          <li key={item.href}>
            <Link href={item.href} className="nav-link" aria-current={isActivePath(pathname, item.href) ? "page" : undefined} onClick={onNavigate}>
              {item.icon}
              <span>{item.label}</span>
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}

export function Sidebar({ insurerName }: { insurerName: string }) {
  const pathname = usePathname() ?? "/";
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);

  return (
    <aside className="sidebar" data-open={open ? "true" : "false"} aria-label="Primary">
      <div className="sidebar-top">
        <Link href="/" className="brand" onClick={close}>
          <BrandMark className="brand-mark" />
          <span>
            <span className="brand-name">Meridian</span>
            <span className="brand-tagline">Agentic claims orchestration</span>
          </span>
        </Link>
        <button type="button" className="nav-toggle" aria-expanded={open} aria-controls="primary-nav" onClick={() => setOpen((v) => !v)}>
          <span className="sr-only">{open ? "Close navigation" : "Open navigation"}</span>
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <g {...stroke}>{open ? <path d="M6 6l12 12M18 6 6 18" /> : <path d="M4 7h16M4 12h16M4 17h16" />}</g>
          </svg>
        </button>
      </div>
      <nav className="sidebar-nav" id="primary-nav" aria-label="Main navigation">
        <NavSection label="Operate" items={OPERATE} pathname={pathname} onNavigate={close} />
        <NavSection label="Govern" items={GOVERN} pathname={pathname} onNavigate={close} />
        <NavSection label="Platform" items={PLATFORM} pathname={pathname} onNavigate={close} />
      </nav>
      <div className="sidebar-footer">
        <strong>{insurerName}</strong>
        <br />
        Synthetic policies and claimants. Integrations default to sandbox mocks.
      </div>
    </aside>
  );
}
