/** Numeric five-field calendar schedule in the host's local timezone. */
function parseField(source: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  for (const part of source.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new Error('Invalid calendar field: ' + source);
    const range = match[1]!, step = Number(match[2] ?? 1);
    const bounds = range === '*' ? [min, max] : range.includes('-') ? range.split('-').map(Number)
      : [Number(range), match[2] ? max : Number(range)];
    const [first, last] = bounds as [number, number];
    if (first < min || last > max || first > last || step < 1 || step > max - min + 1)
      throw new Error('Calendar field out of range: ' + source);
    for (let value = first; value <= last; value += step) values.add(value);
  }
  return values;
}
export function nextCronRun(expression: string, after: number): number {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 || expression.length > 120 || !Number.isFinite(after))
    throw new Error('Expected minute, hour, day of month, month, day of week.');
  const minute = parseField(fields[0]!, 0, 59), hour = parseField(fields[1]!, 0, 23);
  const day = parseField(fields[2]!, 1, 31), month = parseField(fields[3]!, 1, 12);
  const week = parseField(fields[4]!, 0, 7);
  if (week.has(7)) week.add(0);
  const limit = after + 8 * 366 * 86400000;
  for (let at = Math.floor(after / 60000) * 60000 + 60000; at <= limit;) {
    const date = new Date(at);
    const dom = day.has(date.getDate()), dow = week.has(date.getDay());
    const dayMatches = fields[2]!.startsWith('*') || fields[4]!.startsWith('*') ? dom && dow : dom || dow;
    if (month.has(date.getMonth() + 1) && dayMatches && hour.has(date.getHours())) {
      if (minute.has(date.getMinutes())) return at;
      at += 60000;
    } else at += (60 - date.getMinutes()) * 60000;
  }
  throw new Error('No matching calendar time within eight years.');
}
