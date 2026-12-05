// Salary from attendance — one set of rules for the preview, the slips and the tests.
//
//   FIXED 30-DAY MONTH (company policy): per day = monthly salary ÷ 30, whatever the calendar month has (28, 29, 30 or 31 days).
//   A person with no loss of pay gets exactly the monthly salary; every deduction is counted in days of that 30.
//
//   Deduction for a working day (nobody waived it):
//     full day present  → none                       (hours ≥ ATT_FULL_HOURS)
//     half day          → half a day's salary        (hours ≥ ATT_HALF_HOURS)
//     absent            → one full day's salary
//     PAY_PRORATE = Y   → instead of the flat half / full: the share of the full-day hours that was NOT worked (3 of 6 hours = half a day …)
//   Weekly offs, holidays, paid (approved) leave and days still to come are paid days.
//   SUNDAY (weekly off) IS NOT PAID when the week was not really worked:
//     • week rule   — fewer than PAY_MIN_WORK_DAYS (3) days worked in that Monday-to-Sunday week (a half day counts ½; approved leave and days payroll waived count as worked;
//                     a week with holidays needs only as many days as it has working days);
//     • streak rule — PAY_SUNDAY_STREAK (4) or more absent working days in a row with the Sunday inside the run (Fri + Sat + Mon + Tue absent → that Sunday).
//     Each such Sunday costs one day's salary. Payroll can waive it with a reason. Both rules are off when set to 0.
//   Late marks: with a limit set (PAY_LATE_MARKS = n) every n late arrivals that were not waived cost half a day.
//   "Waived off": payroll can waive a single absent / half / late day with a reason — it is paid, and the slip says so.
//
//   Hours: required hours = working days × PAY_REQ_HOURS (default ATT_STD_HOURS); worked hours = everything punched.
//   Overtime: the hours beyond the required hours of a working day, and all hours worked on a weekly off / holiday — only when the extra is at least
//   PAY_OT_MIN_MINUTES. Overtime pay = overtime hours × hourly rate (per-day salary ÷ required hours per day) × PAY_OT_MULTIPLIER (0 = tracked, not paid).
import { addDays } from "../server/domain/time.ts";
import { hoursSummary, type DayInfo } from "./attendance.ts";

/** The salary month of this company is always 30 days. */
export const PAY_MONTH_DAYS = 30;

export interface PayWaiver { date: string; kind: "absent" | "late" | "sunday"; reason: string }
/** A weekly off that is not paid, and why. */
export interface SundayCut { date: string; why: string }
export interface PayRules {
  /** one in this many late arrivals = half a day (0 = late arrivals never cost pay) */
  lateMarksPerHalf: number;
  /** required working hours of one working day */
  reqHours: number;
  /** hours of work that make a full day (ATT_FULL_HOURS) — used by the proportional rule */
  fullHours: number;
  /** deduct in proportion to the hours NOT worked instead of a flat half / full day */
  prorate: boolean;
  /** overtime pay = hourly rate × this (0 = overtime is tracked but not paid) */
  otMultiplier: number;
  /** extra time shorter than this is not overtime */
  otMinMinutes: number;
  /** a week with fewer worked days than this costs its Sunday (0 = rule off) */
  minWorkDays: number;
  /** this many absent working days in a row around a Sunday cost that Sunday (0 = rule off) */
  sundayStreak: number;
}
export const DEFAULT_RULES: PayRules = { lateMarksPerHalf: 0, reqHours: 9, fullHours: 6, prorate: false, otMultiplier: 1, otMinMinutes: 30, minWorkDays: 3, sundayStreak: 4 };

export interface PayCalc {
  daysInMonth: number; payDays: number; present: number; half: number; leave: number; offDays: number; absentDates: string[]; halfDates: string[]; lateDates: string[];
  waived: PayWaiver[]; lopDays: number; lateDeductDays: number; paidDays: number; perDay: number; lopAmount: number; lateAmount: number;
  /** hours */
  reqHoursPerDay: number; reqHours: number; workedHours: number; overtimeHours: number; hourlyRate: number; otMultiplier: number; overtimeAmount: number; prorate: boolean;
  /** weekly offs that are not paid: every one the rules found, and the ones that really cost a day (not waived) */
  sundayAll: SundayCut[]; sundayDates: SundayCut[]; sundayDays: number; sundayAmount: number;
}

export const daysInMonthOf = (period: string) => new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0)).getUTCDate();
const round2 = (n: number) => Math.round(n * 100) / 100;

const WORKING = new Set(["present", "half", "absent", "leave"]);
const dowOf = (date: string) => new Date(date + "T00:00:00Z").getUTCDay();
const fmtN = (n: number) => String(Math.round(n * 10) / 10);

/**
 * The weekly offs (Sundays) that are not paid. `all` = a contiguous run of days that reaches 6 days before `from` and 6 days after `to`, so a week that crosses a month end is judged whole.
 * `covered` = absent days payroll waived (they count as worked). `since` = the day the person first appeared in attendance: weeks that began before it are not judged (a new joiner is not cut for the days before they joined).
 * Only Sundays inside from..to are returned.
 */
export function sundayCandidates(all: DayInfo[], rules: Pick<PayRules, "minWorkDays" | "sundayStreak">, from: string, to: string, covered: Set<string> = new Set(), since = ""): SundayCut[] {
  if (rules.minWorkDays <= 0 && rules.sundayStreak <= 0) return [];
  const at = new Map(all.map((d, i) => [d.date, i]));
  const absent = (d: DayInfo) => d.status === "absent" && !covered.has(d.date);
  const out: SundayCut[] = [];
  for (const d of all) {
    if (d.status !== "off" || d.date < from || d.date > to) continue;
    const back = (dowOf(d.date) + 6) % 7; // days since Monday
    const week: DayInfo[] = [];
    for (let k = 0; k < 7; k++) { const i = at.get(addDays(d.date, k - back)); if (i === undefined) break; week.push(all[i]); }
    if (since && week[0] && week[0].date < since) continue;
    if (week.length < 7 || week.some((x) => x.status === "future" || x.status === "pending")) continue; // the week is not over: nothing to judge yet
    const avail = week.filter((x) => WORKING.has(x.status)).length;
    if (!avail) continue; // holidays and offs only
    const worked = week.reduce((a, x) => a + (x.status === "present" ? 1 : x.status === "half" ? 0.5 : x.status === "leave" ? 1 : x.status === "absent" && covered.has(x.date) ? 1 : 0), 0);
    const need = Math.min(rules.minWorkDays, avail);
    if (rules.minWorkDays > 0 && worked < need) { out.push({ date: d.date, why: `worked ${fmtN(worked)} of the ${need} days needed that week` }); continue; }
    if (rules.sundayStreak > 0) {
      const run = (step: number) => { let n = 0; for (let i = (at.get(d.date) ?? 0) + step; i >= 0 && i < all.length; i += step) { const x = all[i]; if (x.status === "off" || x.status === "holiday") continue; if (absent(x)) n++; else break; } return n; };
      const b = run(-1), f = run(1);
      if (b >= 1 && f >= 1 && b + f >= rules.sundayStreak) out.push({ date: d.date, why: `${b + f} absent days in a row around it` });
    }
  }
  return out;
}

export function calcPay(args: { period: string; days: DayInfo[]; /** the same days with the week before and after the month, for the weekly-off rules */ weekDays?: DayInfo[]; /** the day this person first appears in attendance (new joiners are not judged for the week they joined) */ activeSince?: string; gross: number; waivers: PayWaiver[]; rules?: Partial<PayRules>; lateMarksPerHalf?: number }): PayCalc {
  const { period, days, gross, waivers } = args;
  const rules: PayRules = { ...DEFAULT_RULES, ...(args.rules ?? {}) };
  if (args.lateMarksPerHalf !== undefined) rules.lateMarksPerHalf = args.lateMarksPerHalf;
  const wAbsent = new Map(waivers.filter((w) => w.kind === "absent").map((w) => [w.date, w]));
  const wLate = new Map(waivers.filter((w) => w.kind === "late").map((w) => [w.date, w]));
  const absentDates = days.filter((d) => d.status === "absent").map((d) => d.date);
  const halfDates = days.filter((d) => d.status === "half").map((d) => d.date);
  const lateDates = days.filter((d) => (d.status === "present" || d.status === "half") && d.late).map((d) => d.date);
  const hoursOf = new Map(days.map((d) => [d.date, d.hours]));

  // loss of pay, in days of the 30-day month
  const lossOf = (date: string, flat: number) => {
    if (!rules.prorate) return flat;
    const h = hoursOf.get(date) ?? 0;
    return rules.fullHours > 0 ? Math.min(1, Math.max(0, 1 - h / rules.fullHours)) : flat;
  };
  const lopDays = round2(absentDates.filter((d) => !wAbsent.has(d)).reduce((a, d) => a + lossOf(d, 1), 0) + halfDates.filter((d) => !wAbsent.has(d)).reduce((a, d) => a + lossOf(d, 0.5), 0));
  const lateCounted = lateDates.filter((d) => !wLate.has(d)).length;
  const lateDeductDays = rules.lateMarksPerHalf > 0 ? Math.floor(lateCounted / rules.lateMarksPerHalf) * 0.5 : 0;
  // weekly offs that are not paid
  const wSunday = new Map(waivers.filter((w) => w.kind === "sunday").map((w) => [w.date, w]));
  const sundayAll = sundayCandidates(args.weekDays ?? days, rules, `${period}-01`, `${period}-${String(daysInMonthOf(period)).padStart(2, "0")}`, new Set(wAbsent.keys()), args.activeSince ?? "");
  const sundayDates = sundayAll.filter((c) => !wSunday.has(c.date));
  const perDay = gross / PAY_MONTH_DAYS;
  const hourly = rules.reqHours > 0 ? perDay / rules.reqHours : 0;

  // hours: what was required, what was worked, what was beyond it (the same rule as the monthly report)
  const hrs = hoursSummary(days, rules.reqHours, rules.otMinMinutes);
  const reqHours = hrs.reqHours, worked = hrs.workedHours, overtime = hrs.overtimeHours;

  const used = [...absentDates, ...halfDates].filter((d) => wAbsent.has(d)).map((d) => wAbsent.get(d)!).concat(lateDates.filter((d) => wLate.has(d)).map((d) => wLate.get(d)!), sundayAll.filter((c) => wSunday.has(c.date)).map((c) => wSunday.get(c.date)!));
  return {
    daysInMonth: daysInMonthOf(period), payDays: PAY_MONTH_DAYS, present: days.filter((d) => d.status === "present").length, half: halfDates.length, leave: days.filter((d) => d.status === "leave").length,
    offDays: days.filter((d) => d.status === "off" || d.status === "holiday").length, absentDates, halfDates, lateDates, waived: used,
    lopDays, lateDeductDays, paidDays: round2(PAY_MONTH_DAYS - lopDays - lateDeductDays - sundayDates.length), perDay: round2(perDay), lopAmount: round2(perDay * lopDays), lateAmount: round2(perDay * lateDeductDays),
    reqHoursPerDay: rules.reqHours, reqHours: round2(reqHours), workedHours: round2(worked), overtimeHours: overtime, hourlyRate: round2(hourly), otMultiplier: rules.otMultiplier,
    overtimeAmount: round2(overtime * hourly * rules.otMultiplier), prorate: rules.prorate,
    sundayAll, sundayDates, sundayDays: sundayDates.length, sundayAmount: round2(perDay * sundayDates.length),
  };
}
