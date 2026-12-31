/**
 * When something happened, in words: "just now", "5 minutes ago", "3 hours ago", "on 2 Jan 2027".
 * A time that cannot be read is said as it came, never as "now".
 */
export const since = (iso: string, now: Date = new Date()): string => {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const s = Math.round((now.getTime() - t) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return m === 1 ? "a minute ago" : `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? "an hour ago" : `${h} hours ago`;
  const d = Math.round(h / 24);
  if (d < 7) return d === 1 ? "yesterday" : `${d} days ago`;
  return `on ${day(iso)}`;
};

/** A date as "2 Jan 2027", in UTC: the same for everyone who reads it. */
export const day = (iso: string): string => {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(t));
};
