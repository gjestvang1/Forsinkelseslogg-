import { openStore, listAll, entriesOf } from "./snap.mjs";
import webpush from "web-push";
import { createHash } from "node:crypto";

// Shared by the betting and log functions: data, settlement and push notifications.
const store = () => openStore("betting");
const logStore = () => openStore("forsinkelser");
const START = 100;
// G3: the bank lends LOAN once a month to a nearly broke player; REPAY is taken from next month's start.
const LOAN = 20, REPAY = 25, LOAN_BELOW = 10, GAVE = 10;
// Fixed price per bet type, so every bet in a pot weighs the same.
const STAKES = { yn: 5, min: 10, syk: 5 };
const PROFILES = ["p1", "p2", "p3"];
const DEFAULT_NAMES = { p1: "Spiller 1", p2: "Spiller 2", p3: "Spiller 3" };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const todayOslo = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" }).format(new Date());

const all = (s, prefix) => listAll(s, prefix);

// Result per date in minutes (0 = on time). A manual result wins; otherwise
// the day is settled by the delay log as soon as it has an entry.
// G5: a day marked sick (SYK) or taken off (FRI) in the shift plan, with bets on it and nothing
// registered, is void for the delay bets (yn/min): their stakes come back. Sickness bets (syk)
// are settled instead: SYK means «syk» won; a registered delay or «i tide» means she came.
// A day with bets that is still not settled EXPIRE_DAYS days after its date is void ("utlopt"):
// every stake comes back. A registration made later still settles the day as usual.
const EXPIRE_DAYS = 5;
const daysBetween = (a, b) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 864e5);
function results(rounds, log, plan, betDates) {
  const today = todayOslo();
  const r = {};
  for (const e of log) r[e.date] = { min: (r[e.date]?.min || 0) + e.min, source: "logg" };
  // A hand-set "on time" may carry the arrival time (kl) and minutes before shift start (tidlig).
  for (const x of rounds) r[x.date] = { min: x.min, source: "manuell", ...(x.tidlig ? { kl: x.kl, tidlig: x.tidlig } : {}) };
  for (const d of betDates) {
    const c = plan[d];
    if (!r[d] && (c === "SYK" || c === "FRI")) r[d] = { min: 0, source: "vakt", void: c === "SYK" ? "syk" : "fri" };
    else if (!r[d] && daysBetween(d, today) > EXPIRE_DAYS) r[d] = { min: 0, source: "utlopt", void: "utlopt" };
  }
  return r;
}
const voidTxt = (r) => (r.void === "syk" ? "hun er syk" : r.void === "utlopt" ? `ikke avgjort på ${EXPIRE_DAYS} dager` : "hun har fri");

// Pool betting: the losers' stakes are shared among the winners in proportion
// to what they staked. If nobody (or everybody) wins, stakes are returned.
function payPool(bets, isWinner) {
  const win = bets.filter(isWinner);
  if (!win.length || win.length === bets.length) return bets.forEach((b) => (b.payout = b.stake));
  const W = win.reduce((s, b) => s + b.stake, 0);
  const L = bets.reduce((s, b) => s + b.stake, 0) - W;
  bets.forEach((b) => (b.payout = isWinner(b) ? b.stake + (b.stake / W) * L : 0));
}

const monthOf = (d) => d.slice(0, 7);
const fresh = () => Object.fromEntries(PROFILES.map((p) => [p, START]));

// Every month is its own season: everyone starts on START and only that
// month's bets count. Returns balances per month ("YYYY-MM").
function compute(bets, res) {
  const months = { [monthOf(todayOslo())]: fresh() };
  const byKey = {};
  for (const b of bets) (byKey[b.date + "|" + b.type] ||= []).push(b);
  for (const [k, group] of Object.entries(byKey)) {
    const date = k.split("|")[0], r = res[date];
    const balances = (months[monthOf(date)] ||= fresh());
    if (!r) { group.forEach((b) => { b.payout = null; balances[b.profile] -= b.stake; }); continue; }
    if (group[0].type === "syk") {
      // Sickness bet: FRI or expired refunds; SYK in the plan = sick; any other result = she came to work.
      if (r.void === "fri" || r.void === "utlopt") group.forEach((b) => (b.payout = b.stake));
      else payPool(group, (b) => b.sick === (r.void === "syk"));
    } else if (r.void) { group.forEach((b) => (b.payout = b.stake)); continue; }
    else if (group[0].type === "yn") payPool(group, (b) => b.late === (r.min > 0));
    else if (r.min === 0) {
      // On time: only a guess of 0 wins. Everyone who guessed minutes bet wrong and
      // loses the stake, also when nobody guessed 0 (no refund, no "closest" winner).
      const win = (b) => Number(b.guess) === 0;
      if (group.some(win)) payPool(group, win);
      else group.forEach((b) => (b.payout = 0));
    } else {
      // Late: closest guess wins. A guess of 0 («i tide») is simply wrong here.
      const cand = group.filter((b) => Number(b.guess) > 0);
      if (!cand.length) group.forEach((b) => (b.payout = 0));
      else {
        const best = Math.min(...cand.map((b) => Math.abs(b.guess - r.min)));
        payPool(group, (b) => Number(b.guess) > 0 && Math.abs(b.guess - r.min) === best);
      }
    }
    group.forEach((b) => (balances[b.profile] += b.payout - b.stake));
  }
  return months;
}

const nextMonth = (m) => { const [y, mo] = m.split("-").map(Number); return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`; };

async function state() {
  const s = store();
  const [stored, rounds, names, log, resetList, loans, plan, gaver] = await Promise.all([
    all(s, "bet/"),
    all(s, "round/"),
    s.get("profiles", { type: "json" }),
    entriesOf(logStore()).then((x) => x.all),
    all(s, "reset/"),
    all(s, "loan/"),
    openStore("vakter").get("plan", { type: "json" }).then((p) => p || {}).catch(() => ({})),
    all(s, "gave/"),
  ]);
  // A reset voids that month's bets placed before it; they are kept, just no longer counted.
  const resets = Object.fromEntries(resetList.map((x) => [x.month, x.ts]));
  const bets = stored.filter((b) => !(resets[monthOf(b.date)] >= b.ts));
  const res = results(rounds, log, plan, new Set(bets.map((b) => b.date)));
  const months = compute(bets, res);
  // Loans: +LOAN in the month taken, −REPAY from the next month's start.
  for (const l of loans) {
    (months[l.month] ||= fresh())[l.profile] += l.amount || LOAN;
    (months[nextMonth(l.month)] ||= fresh())[l.profile] -= l.repay || REPAY;
  }
  // December welcome gift (julhilsen.js): +GAVE once per profile, in the month it was taken.
  for (const g of gaver) (months[g.month] ||= fresh())[g.profile] += g.amount || GAVE;
  const balances = months[monthOf(todayOslo())];
  return { bets, res, months, balances, resets, loans, gaver, plan, names: { ...DEFAULT_NAMES, ...(names || {}) } };
}

// Push keys are made on first use and kept in the store, so no setup is needed in Netlify.
async function vapid(s) {
  let k = await s.get("vapid", { type: "json" });
  if (!k) {
    await s.setJSON("vapid", webpush.generateVAPIDKeys());
    k = await s.get("vapid", { type: "json" }); // re-read so two first visitors agree on one key
  }
  return k;
}

const subKey = (endpoint) => "sub/" + createHash("sha256").update(endpoint).digest("hex").slice(0, 32);

const dayLabel = (d) => (d === todayOslo() ? "i dag" : d.split("-").reverse().slice(0, 2).join("."));

// What each device can be notified about, and the default for devices that never chose.
const KINDS = { bet: true, result: true, rekord: true, sent: false, lunsj: false };
const kinds = (t) => Object.fromEntries(Object.entries(KINDS).map(([k, d]) => [k, typeof t?.[k] === "boolean" ? t[k] : d]));

// Send to every subscribed device that wants this kind (msg.kind), optionally skipping one
// profile. Dead subscriptions are dropped.
async function push(s, msg, exceptProfile) {
  const subs = (await all(s, "sub/")).filter((x) => x.profile !== exceptProfile && (!msg.kind || kinds(x.types)[msg.kind]));
  if (!subs.length) return;
  const k = await vapid(s);
  const payload = JSON.stringify({ url: "/#betting", ...msg });
  await Promise.allSettled(
    subs.map((x) =>
      webpush
        .sendNotification(x.sub, payload, { vapidDetails: { subject: "https://forsinkelseslogg.netlify.app", ...k }, TTL: 3600 })
        .catch((e) => (e.statusCode === 404 || e.statusCode === 410 ? s.delete(subKey(x.sub.endpoint)) : null))
    )
  );
}

function notifyBet(s, rec, names, changed) {
  const what = rec.type === "yn" ? (rec.late ? "for sent" : "i tide") : rec.type === "syk" ? (rec.sick ? "syk" : "ikke syk") : "antall minutter";
  return push(s, {
    title: "Bet placed",
    body: `${names[rec.profile]}${changed ? " endret bettet" : ""}: ${what} (${dayLabel(rec.date)}), ${rec.stake} ${todayOslo().slice(5, 7) === "12" ? "pepperkaker" : "credits"}`,
    tag: "bet",
    kind: "bet",
  }, rec.profile);
}

// Tell everyone the outcome of a day once it is settled, with each player's net result.
async function notifyResult(s, date) {
  const { bets, res, names } = await state();
  const r = res[date];
  const day = bets.filter((b) => b.date === date);
  if (!r || !day.length) return;
  const net = {};
  for (const b of day) net[b.profile] = (net[b.profile] || 0) + b.payout - b.stake;
  const parts = PROFILES.filter((p) => p in net).map((p) => {
    const n = Math.round(net[p]);
    return `${names[p]} ${n > 0 ? "+" + n : n < 0 ? "−" + -n : "±0"}`;
  });
  return push(s, {
    title: `Resultat ${dayLabel(date)}: ${r.void ? voidTxt(r) : r.min > 0 ? r.min + " min for sent" : "i tide"}`,
    body: day.every((b) => b.payout === b.stake) ? "Alle får innsatsen tilbake." : parts.join(" · ") + (r.void === "syk" && day.some((b) => b.type !== "syk") ? " (forsinkelsesbets tilbake)" : ""),
    tag: "result-" + date,
    kind: "result",
  });
}

// A result was taken back (a log entry deleted or moved, or «i tide» undone): the day is open again
// and every bet on it counts as before the result. `before` is state() from before the change.
// A day that is still settled but with a different result gets the new result instead.
async function notifyChanged(s, before, dates) {
  const after = await state();
  for (const date of new Set(dates)) {
    const was = before.res[date], now = after.res[date];
    if (!was || !after.bets.some((b) => b.date === date)) continue;
    if (!now) {
      await push(s, { title: `Resultat trukket tilbake (${dayLabel(date)})`, body: "Registreringen ble fjernet. Dagen er åpen igjen og alle har innsatsene sine som før.", tag: "result-" + date, kind: "result" });
    } else if (now.min !== was.min || now.void !== was.void) await notifyResult(s, date);
  }
}

export { EXPIRE_DAYS, notifyChanged, LOAN, REPAY, LOAN_BELOW, GAVE, KINDS, kinds, dayLabel, push, store, monthOf, fresh, START, STAKES, PROFILES, DATE, todayOslo, all, state, vapid, subKey, notifyBet, notifyResult };
