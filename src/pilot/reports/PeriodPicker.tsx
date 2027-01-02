import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { calendarWeekRange, rangeLabel, shiftDateKey } from "./reportDateRange";

export type ReportPeriod = "day" | "week";

const EARLIEST = "2000-01-01";

/** A real calendar date between 2000-01-01 and today, otherwise null. */
export function validPastDate(value: string | null, today: string) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < EARLIEST || value > today) return null;
  const parsed = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? value : null;
}

/** The selected date from the URL: future dates clamp to today, anything unreadable also means today. */
export function selectedBusinessDate(value: string | null, today: string) {
  return validPastDate(value, today) ?? today;
}

const longDate = new Intl.DateTimeFormat("en-CA", { weekday: "long", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

export function periodLabel(period: ReportPeriod, date: string) {
  return period === "day" ? longDate.format(new Date(`${date}T12:00:00Z`)) : `Week of ${rangeLabel(calendarWeekRange(date))}`;
}

/** One business date, or the Monday–Sunday week containing it. There is deliberately no range input. */
export function PeriodPicker({ period, date, today, onChange }: { period: ReportPeriod; date: string; today: string; onChange: (date: string) => void }) {
  // A typed year passes through values like 0002, so the input keeps its own draft until the date is usable.
  const [draft, setDraft] = useState(date);
  useEffect(() => { setDraft(date); }, [date]);
  const step = period === "day" ? 1 : 7;
  const unit = period === "day" ? "day" : "week";
  const atLatest = period === "day" ? date >= today : calendarWeekRange(date).startDate >= calendarWeekRange(today).startDate;
  const commit = (next: string) => {
    setDraft(next);
    // No clamping here: a half-typed date can be in the future, and replacing it would lose what is being typed.
    const usable = validPastDate(next, today);
    if (usable && usable !== date) onChange(usable);
  };
  const button = "inline-flex h-11 w-11 items-center justify-center rounded-lg border border-line bg-white text-ink disabled:cursor-not-allowed disabled:opacity-40";
  return (
    <div className="flex items-end gap-2">
      <button type="button" className={button} aria-label={`Previous ${unit}`} onClick={() => onChange(shiftDateKey(date, -step))} disabled={shiftDateKey(date, -step) < EARLIEST}><ChevronLeft className="h-4 w-4" /></button>
      <label className="text-xs font-semibold text-muted">
        {period === "day" ? "Business date" : "Any day in the week"}
        <input className="input mt-1 h-11" type="date" min={EARLIEST} max={today} value={draft} onChange={(event) => commit(event.target.value)} onBlur={() => setDraft(date)} />
      </label>
      <button type="button" className={button} aria-label={`Next ${unit}`} disabled={atLatest} onClick={() => { const next = shiftDateKey(date, step); onChange(next > today ? today : next); }}><ChevronRight className="h-4 w-4" /></button>
    </div>
  );
}
