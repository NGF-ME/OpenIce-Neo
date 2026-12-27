// All day and clock text comes from here, in the user's time zone. Days are found by asking the calendar,
// never by adding fixed hours: a day with a summer-time change has 23 or 25 hours.
export function createLocalTime(timeZone) {
  const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false });
  const dayKey = iso => dayFormat.format(new Date(iso));
  const timeKey = iso => timeFormat.format(new Date(iso));

  // First instant whose local day is `date` or later.
  function firstInstant(date) {
    let low = Date.parse(`${date}T00:00:00Z`) - 26 * 3600_000, high = low + 52 * 3600_000;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (dayKey(middle) < date) low = middle; else high = middle;
    }
    return high;
  }
  // 'YYYY-MM-DD' -> { start, end } as ISO strings, or null when there is no such day.
  function dayRange(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))) return null;
    const start = firstInstant(date);
    if (dayKey(start) !== date) return null;
    const next = new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    return { start: new Date(start).toISOString(), end: new Date(firstInstant(next)).toISOString() };
  }
  // Rows with created_at -> [{ date, count }], newest day first.
  function countByDay(rows) {
    const counts = new Map();
    for (const { created_at: at } of rows) { const day = dayKey(at); counts.set(day, (counts.get(day) ?? 0) + 1); }
    return [...counts].sort(([a], [b]) => (a < b ? 1 : -1)).map(([date, count]) => ({ date, count }));
  }
  return { timeZone, dayKey, timeKey, dayRange, countByDay };
}
