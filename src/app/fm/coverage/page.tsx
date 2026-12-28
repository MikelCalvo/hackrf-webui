import { CommandPaletteTrigger } from "@/components/command-palette";
import { CoverageStatusPanel } from "@/components/coverage-status-panel";
import { ReturnToModuleLink } from "@/components/runtime-diagnostics-panel";
import manifest from "@/data/catalog/manifest.json";
import type { CatalogManifest } from "@/lib/types";

export default function FmCoveragePage() {
  return (
    <main className="min-h-screen bg-[radial-gradient(circle_at_top,rgba(43,67,111,0.24),transparent_34%),linear-gradient(180deg,#05080f,#0a1220_55%,#05080f)] px-4 py-8 text-[var(--foreground)] sm:px-6 lg:px-8">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6">
        <header className="space-y-3 rounded-[28px] border border-white/8 bg-[linear-gradient(180deg,rgba(10,15,25,0.96),rgba(7,11,19,0.92))] p-4 shadow-[0_24px_80px_rgba(0,0,0,0.45)] sm:p-6">
          <div className="flex items-center justify-between gap-3"><ReturnToModuleLink fmOnly /><CommandPaletteTrigger /></div>
          <div className="max-w-3xl">
            <h1 className="text-2xl font-semibold tracking-tight text-white sm:text-3xl">Global catalog coverage</h1>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-[var(--muted)]">FM quality, sources and coverage notes by country.</p>
          </div>
        </header>

        <CoverageStatusPanel manifest={manifest as CatalogManifest} />
      </div>
    </main>
  );
}
