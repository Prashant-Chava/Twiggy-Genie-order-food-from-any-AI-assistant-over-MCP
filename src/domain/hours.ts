export type Clock = () => Date;

export const systemClock: Clock = () => new Date();

function parseHmToMinutes(hm: string): number {
  const parts = hm.trim().split(':');
  if (parts.length !== 2) {
    throw new Error(`Invalid time format: ${hm}`);
  }
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    throw new Error(`Invalid time values: ${hm}`);
  }
  return h * 60 + m;
}

export function getKolkataMinutesOfDay(date: Date): number {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit'
  });
  const parts = formatter.formatToParts(date);
  const hourPart = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minutePart = parts.find((p) => p.type === 'minute')?.value ?? '00';
  const hour = Number(hourPart) % 24;
  const minute = Number(minutePart);
  return hour * 60 + minute;
}

export function isWithinOpenHours(openHours: string, now: Date): boolean {
  const [startStr, endStr] = openHours.split('-');
  if (!startStr || !endStr) return false;
  const start = parseHmToMinutes(startStr);
  const end = parseHmToMinutes(endStr);
  const current = getKolkataMinutesOfDay(now);

  if (end > start) {
    return current >= start && current < end;
  }
  // Crosses midnight (e.g. 18:00-02:00)
  return current >= start || current < end;
}

export function isRestaurantOpen(
  isOpenFlag: boolean,
  openHours: string,
  clock: Clock = systemClock
): boolean {
  if (!isOpenFlag) return false;
  return isWithinOpenHours(openHours, clock());
}
