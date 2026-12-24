"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { LayoutList, SlidersHorizontal, PackageCheck } from "lucide-react";

const NAV_ITEMS = [
  { href: "/", label: "NDR Queue", icon: LayoutList },
  { href: "/settings", label: "Brands & Evals", icon: SlidersHorizontal },
];

export function AppShell({
  title,
  subtitle,
  actions,
  children,
}: {
  title: string;
  subtitle?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  const pathname = usePathname();

  return (
    <div className="min-h-screen flex flex-col bg-[#f7f8fa] text-[#101828]">
      <header className="h-14 bg-white border-b border-[#e4e7ec] sticky top-0 z-20">
        <div className="max-w-[1440px] mx-auto h-full px-5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-6 min-w-0">
            <Link href="/" className="flex items-center gap-2.5 shrink-0">
              <div className="w-7 h-7 rounded bg-[#1e3a5f] flex items-center justify-center text-white">
                <PackageCheck className="w-4 h-4" />
              </div>
              <div className="leading-tight">
                <span className="text-sm font-semibold tracking-tight text-[#101828]">
                  Dellivery
                </span>
                <span className="text-sm font-normal text-[#667085] ml-1.5">
                  NDR Desk
                </span>
              </div>
            </Link>

            <nav className="flex items-center gap-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active =
                  item.href === "/"
                    ? pathname === "/" || pathname.startsWith("/conversations")
                    : pathname.startsWith(item.href);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition-colors ${
                      active
                        ? "bg-[#f0f4f8] text-[#1e3a5f]"
                        : "text-[#475467] hover:bg-[#f2f4f7] hover:text-[#101828]"
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    {item.label}
                  </Link>
                );
              })}
            </nav>
          </div>

          <div className="text-[11px] font-mono-data text-[#667085] hidden sm:block">
            IST (UTC+5:30) · Pilot v1.1
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-[1440px] w-full mx-auto px-5 py-6">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 mb-5">
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-[#101828]">{title}</h1>
            {subtitle ? <p className="text-xs text-[#667085] mt-0.5">{subtitle}</p> : null}
          </div>
          {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
        </div>
        {children}
      </main>
    </div>
  );
}
