import { ChevronLeft, ChevronRight } from "lucide-react";
import type { PilotDailyCloseSession } from "../pilotApi";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function monthOf(date: string) {
  return date.slice(0, 7);
}

function shiftMonth(month: string, delta: number) {
  const [year, mon] = month.split("-").map(Number);
  const d = new Date(Date.UTC(year, mon - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function monthLabel(month: string) {
  const [year, mon] = month.split("-").map(Number);
  return new Intl.DateTimeFormat("en-CA", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, mon - 1, 1)));
}

function dayLabel(date: string) {
  const [y, m, d] = date.split("-").map(Number);
  return new Intl.DateTimeFormat("en-CA", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, d)));
}

type DayStatus = "completed" | "draft" | "none";

/**
 * Month view of close status per business date. Status comes only from the location's saved closes
 * (history): a day with no saved close is "Not started", never assumed to be closed or balanced.
 */
export function DailyCloseCalendar({
  month,
  sessions,
  selectedDate,
  today,
  onSelectDate,
  onMonthChange,
  disabled = false,
}: {
  month: string;
  sessions: Array<Pick<PilotDailyCloseSession, "businessDate" | "status">>;
  selectedDate: string;
  today: string;
  onSelectDate: (date: string) => void;
  onMonthChange: (month: string) => void;
  disabled?: boolean;
}) {
  const statusByDate = new Map<string, DayStatus>();
  for (const session of sessions) {
    const status: DayStatus = session.status === "COMPLETED" ? "completed" : "draft";
    // A completed close wins if (unexpectedly) two records share a date.
    if (statusByDate.get(session.businessDate) !== "completed") statusByDate.set(session.businessDate, status);
  }
  const [year, mon] = month.split("-").map(Number);
  const leading = new Date(Date.UTC(year, mon - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const cells: Array<string | null> = [...Array(leading).fill(null)];
  for (let day = 1; day <= daysInMonth; day += 1) cells.push(`${month}-${String(day).padStart(2, "0")}`);
  const nextDisabled = shiftMonth(month, 1) > monthOf(today);

  return (
    <div data-testid="daily-close-calendar">
      <div className="flex items-center justify-between gap-2">
        <button type="button" className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl border border-line bg-white" aria-label="Previous month" disabled={disabled} onClick={() => onMonthChange(shiftMonth(month, -1))}>
          <ChevronLeft className="h-4 w-4" />
        </button>
        <p className="text-sm font-bold text-ink" aria-live="polite">{monthLabel(month)}</p>
        <button type="button" className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl border border-line bg-white disabled:opacity-40" aria-label="Next month" disabled={disabled || nextDisabled} onClick={() => onMonthChange(shiftMonth(month, 1))}>
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
      <div className="mt-3 grid grid-cols-7 gap-1 text-center text-[11px] font-bold uppercase tracking-wide text-muted" aria-hidden="true">
        {WEEKDAYS.map((name) => <span key={name}>{name}</span>)}
      </div>
      <div className="mt-1 grid grid-cols-7 gap-1" role="group" aria-label={`Daily close status for ${monthLabel(month)}`}>
        {cells.map((date, index) => {
          if (!date) return <span key={`blank-${index}`} />;
          const status = statusByDate.get(date) ?? "none";
          const future = date > today;
          const selected = date === selectedDate;
          const statusText = future ? "Not yet open" : status === "completed" ? "Completed" : status === "draft" ? "Draft in progress" : "Not started";
          const tone = status === "completed" ? "border-emerald-300 bg-emerald-50 text-emerald-900" : status === "draft" ? "border-amber-300 bg-amber-50 text-amber-900" : "border-line bg-white text-ink";
          return (
            <button
              key={date}
              type="button"
              data-date={date}
              data-status={future ? "future" : status}
              aria-label={`${dayLabel(date)}: ${statusText}`}
              aria-pressed={selected}
              aria-current={date === today ? "date" : undefined}
              disabled={disabled || future}
              onClick={() => onSelectDate(date)}
              className={`flex min-h-11 flex-col items-center justify-center rounded-xl border text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-40 ${tone} ${selected ? "ring-2 ring-ink" : ""}`}
            >
              <span>{Number(date.slice(8))}</span>
              <span className="text-[10px] font-medium leading-none" aria-hidden="true">{status === "completed" ? "Done" : status === "draft" ? "Draft" : ""}</span>
            </button>
          );
        })}
      </div>
      <p className="mt-2 text-xs text-muted">Done = completed close · Draft = started, not completed · blank = no close saved for that day.</p>
    </div>
  );
}
