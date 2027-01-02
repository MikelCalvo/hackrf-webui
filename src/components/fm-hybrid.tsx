import { useId, type ReactNode } from "react";
import { CLS_INPUT } from "@/components/module-ui";
import { FM_HYBRID_FILTERS, possibleFmMismatch, type FmHybridFilter, type FmHybridRow } from "@/lib/fm-hybrid";
import type { FmRds } from "@/lib/fm-rds";
import { FM_HISTORY_MIN_SNR_DB, type FmIdentity, type FmSite } from "@/lib/fm-survey";
import "./fm-hybrid.css";

export function FmHybridFilterSelect({ value, onChange, site, unavailable }: {
  value: FmHybridFilter; onChange: (value: FmHybridFilter) => void; site: FmSite; unavailable: boolean;
}) {
  const id = useId();
  return <div>
    <label htmlFor={id} className="font-mono text-[10px] text-[var(--muted-strong)]">Reception filter</label>
    <select id={id} className={CLS_INPUT} value={value} onChange={(event) => onChange(event.target.value as FmHybridFilter)}>
      {Object.entries(FM_HYBRID_FILTERS).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
    </select>
    <p className="mt-1 break-words font-mono text-[10px] text-[var(--muted-strong)]">
      {unavailable ? "History unavailable" : `Reception site: ${site.label}`}
    </p>
  </div>;
}

export function FmHybridBadges({ row }: { row: FmHybridRow }) {
  const { reception, origin, favorite } = row;
  if (!reception && !favorite) return null;
  return <span className="fm-hybrid-badges">
    {origin === "discovered" && <span className="fm-hybrid-badge" title="Observed frequency, not a catalog station">Discovered</span>}
    {reception && <span className="fm-hybrid-badge" title="Previous reception at the configured listening site">Received</span>}
    {!!reception?.identities.length && <span className="fm-hybrid-badge" title="RDS previously observed at this frequency">RDS</span>}
    {reception && possibleFmMismatch(reception.identities) && <span className="fm-hybrid-badge fm-hybrid-badge--caution" title="Multiple RDS PI codes observed at this frequency">Possible mismatch</span>}
    {favorite && <span className="fm-hybrid-badge" title="Frequency in favorites">Favorite</span>}
  </span>;
}

const dateFormat = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" });
function Timestamp({ at }: { at: number | string }) {
  const date = new Date(at);
  return Number.isFinite(date.getTime()) ? <time dateTime={date.toISOString()}>{dateFormat.format(date)} UTC</time> : "Unknown";
}

function Field({ name, children }: { name: string; children: ReactNode }) {
  return <div><dt>{name}</dt><dd>{children}</dd></div>;
}

function AlternativeFrequencies({ frequencies }: { frequencies: number[] }) {
  return frequencies.length > 0 ? frequencies.map((hz) => `${hz / 1e6} MHz`).join(", ") : "Not decoded";
}

function HistoricalIdentity({ identity }: { identity: FmIdentity }) {
  return <div className="fm-hybrid-identity" role="group" aria-label={`PI ${identity.pi}`}>
    <p className="fm-hybrid-pi">PI <b>{identity.pi}</b></p>
    <dl className="fm-hybrid-fields">
      <Field name="Observed PS values">{identity.names.length ? identity.names.map((name) => <span className="fm-hybrid-ps" key={name}>{name}</span>) : "Not decoded"}</Field>
      <Field name="AF · Alternative frequencies"><AlternativeFrequencies frequencies={identity.alternativeFrequenciesHz} /></Field>
      <Field name="First seen"><Timestamp at={identity.firstAt} /></Field>
      <Field name="Last seen"><Timestamp at={identity.lastAt} /></Field>
    </dl>
  </div>;
}

export function FmHybridDetails({ row, site, simulated, unavailable, live, current, currentSnr }: {
  row: FmHybridRow | undefined; site: FmSite; simulated: boolean; unavailable: boolean;
  live: boolean; current: FmRds | null; currentSnr: number | null;
}) {
  const reception = row?.reception;
  return <div className="fm-hybrid-detail border-b border-white/8 p-5">
    {/* A weak signal loses its estimate between frames. Keep the block while
        this station is tuned, so the rest of the panel does not jump. */}
    {live && <section aria-label="Current RDS">
      <p className="fm-hybrid-section-title">Current reception</p>
      <dl className="fm-hybrid-fields">
        {current && <>
          <Field name="PS · Service name">{current.ps?.trim() || "Not decoded"}</Field>
          <Field name="PI · Programme ID">{current.pi}</Field>
          <Field name="AF · Alternative frequencies"><AlternativeFrequencies frequencies={current.alternativeFrequenciesHz} /></Field>
          <Field name="Decoded at"><Timestamp at={current.updatedAt} /></Field>
        </>}
        <Field name="Current est. SNR">
          {currentSnr !== null ? `${currentSnr.toFixed(1)} dB` : <span title="Not enough signal to estimate">—</span>}
        </Field>
      </dl>
    </section>}
    <section aria-label="Reception history">
      <p className="fm-hybrid-section-title">Reception history</p>
      <p>{site.label}{simulated ? " · Simulated" : ""}</p>
      {unavailable && <p>Reception history unavailable</p>}
      {reception ? <>
        <p>Observations at this frequency do not verify a catalog identity or transmitter location.</p>
        {possibleFmMismatch(reception.identities, current?.pi) && <p className="fm-hybrid-caution">
          Possible mismatch: more than one programme ID at this frequency.
        </p>}
        <dl className="fm-hybrid-fields">
          <Field name="First received"><Timestamp at={reception.firstAt} /></Field>
          <Field name="Last received"><Timestamp at={reception.lastAt} /></Field>
          <Field name="Best est. SNR">{reception.bestSnrDb !== null ? `${reception.bestSnrDb} dB` : "Not measured"}</Field>
        </dl>
        {reception.identities.map((identity) => <HistoricalIdentity key={identity.pi} identity={identity} />)}
      </> : !unavailable && (row?.inSite ? <>
        <p>No reception saved at this frequency.</p>
        <p>Listening or a band scan saves it only when a signal centered here holds an est. SNR of at least {FM_HISTORY_MIN_SNR_DB} dB.</p>
      </> : <p>No reception history linked to this entry.</p>)}
    </section>
  </div>;
}
