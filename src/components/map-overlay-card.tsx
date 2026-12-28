import type { ReactNode } from "react";

type MapOverlayCardProps = {
  badge?: ReactNode;
  children: ReactNode;
  eyebrow: string;
  footer?: ReactNode;
  hidden?: boolean;
  id: string;
  onClose?: () => void;
  subtitle?: ReactNode;
  title: ReactNode;
};

export function MapOverlayCard({
  badge,
  children,
  eyebrow,
  footer,
  hidden,
  id,
  onClose,
  subtitle,
  title,
}: MapOverlayCardProps) {
  return (
    <section aria-label={eyebrow} className="radio-workspace__map-detail" hidden={hidden} id={id}>
      <div className="border-b border-white/[0.08] px-4 py-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-[var(--accent)]">
              {eyebrow}
            </p>
            <p className="mt-1 truncate text-lg font-semibold text-[var(--foreground)]">
              {title}
            </p>
            {subtitle ? (
              <div className="mt-1 font-mono text-[11px] text-[var(--muted)]">
                {subtitle}
              </div>
            ) : null}
            {badge ? (
              <div className="mt-2">
                {badge}
              </div>
            ) : null}
          </div>
          {onClose ? (
            <button
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/12 bg-[rgba(255,255,255,0.04)] text-[var(--foreground)] shadow-[0_10px_24px_rgba(0,0,0,0.24)] transition hover:border-white/20 hover:bg-[rgba(255,255,255,0.08)]"
              aria-label="Clear selection"
              onClick={onClose}
              type="button"
            >
              <svg aria-hidden="true" className="h-4 w-4" fill="none" viewBox="0 0 24 24">
                <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" />
              </svg>
            </button>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 overflow-y-auto overscroll-contain px-4 py-3">
        {children}
      </div>

      {footer ? (
        <div className="border-t border-white/[0.08] px-4 py-3">
          {footer}
        </div>
      ) : null}
    </section>
  );
}
