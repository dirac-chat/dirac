import { isKnownTimeZone, utcOffsetLabel, zoneOffsetMinutes } from './time';

/**
 * Zones offered where the engine cannot list its own (`Intl.supportedValuesOf`
 * is missing from older web views): one or more for every offset in use.
 */
const FALLBACK_ZONES = [
  'Africa/Abidjan',
  'Africa/Cairo',
  'Africa/Casablanca',
  'Africa/Johannesburg',
  'Africa/Lagos',
  'Africa/Nairobi',
  'America/Adak',
  'America/Anchorage',
  'America/Argentina/Buenos_Aires',
  'America/Bogota',
  'America/Caracas',
  'America/Chicago',
  'America/Denver',
  'America/Halifax',
  'America/Havana',
  'America/Lima',
  'America/Los_Angeles',
  'America/Mexico_City',
  'America/New_York',
  'America/Noronha',
  'America/Phoenix',
  'America/Santiago',
  'America/Sao_Paulo',
  'America/St_Johns',
  'America/Toronto',
  'America/Vancouver',
  'Asia/Almaty',
  'Asia/Bangkok',
  'Asia/Colombo',
  'Asia/Dhaka',
  'Asia/Dubai',
  'Asia/Hong_Kong',
  'Asia/Jakarta',
  'Asia/Jerusalem',
  'Asia/Kabul',
  'Asia/Karachi',
  'Asia/Kathmandu',
  'Asia/Kolkata',
  'Asia/Manila',
  'Asia/Riyadh',
  'Asia/Seoul',
  'Asia/Shanghai',
  'Asia/Singapore',
  'Asia/Taipei',
  'Asia/Tashkent',
  'Asia/Tehran',
  'Asia/Tokyo',
  'Asia/Yangon',
  'Asia/Yekaterinburg',
  'Atlantic/Azores',
  'Atlantic/Cape_Verde',
  'Atlantic/Reykjavik',
  'Australia/Adelaide',
  'Australia/Brisbane',
  'Australia/Darwin',
  'Australia/Eucla',
  'Australia/Lord_Howe',
  'Australia/Perth',
  'Australia/Sydney',
  'Europe/Amsterdam',
  'Europe/Athens',
  'Europe/Berlin',
  'Europe/Helsinki',
  'Europe/Istanbul',
  'Europe/Kyiv',
  'Europe/Lisbon',
  'Europe/London',
  'Europe/Madrid',
  'Europe/Moscow',
  'Europe/Paris',
  'Europe/Rome',
  'Europe/Stockholm',
  'Europe/Warsaw',
  'Pacific/Apia',
  'Pacific/Auckland',
  'Pacific/Chatham',
  'Pacific/Fiji',
  'Pacific/Guam',
  'Pacific/Honolulu',
  'Pacific/Kiritimati',
  'Pacific/Marquesas',
  'Pacific/Noumea',
  'Pacific/Pago_Pago',
  'Pacific/Tongatapu',
  'UTC',
];

/**
 * Older names some engines still list (from CLDR) for zones IANA has renamed:
 * offered by the current name, which every engine also knows.
 */
const RENAMED: Record<string, string> = {
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
};

const currentName = (zone: string): string => {
  const renamed = RENAMED[zone];
  return renamed && isKnownTimeZone(renamed) ? renamed : zone;
};

type IntlWithValues = typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] };

/** The IANA zones this engine knows, by name. */
export const listTimeZones = (): string[] => {
  let zones: string[] = [];
  try {
    zones = (Intl as IntlWithValues).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    zones = [];
  }
  if (zones.length === 0) zones = FALLBACK_ZONES;
  // Some engines leave UTC itself out of their list.
  const all = new Set([...zones.map(currentName), 'UTC']);
  return [...all].filter(isKnownTimeZone).sort((a, b) => a.localeCompare(b));
};

export type TimeZoneOption = {
  zone: string;
  /** "UTC+05:30" now: daylight saving can change it. */
  offset: string;
  offsetMinutes: number;
};

/** The zones with their offsets at a moment, for the picker. */
export const timeZoneOptions = (now: number): TimeZoneOption[] =>
  listTimeZones().map((zone) => ({
    zone,
    offset: utcOffsetLabel(now, zone),
    offsetMinutes: zoneOffsetMinutes(now, zone),
  }));

/** The words a zone is found by: its name in parts, spaces for underscores. */
export const matchesTimeZone = (option: TimeZoneOption, query: string): boolean => {
  const wanted = query.trim().toLowerCase().replace(/_/g, ' ');
  if (!wanted) return true;
  const offset = option.offset.replace('−', '-');
  const haystack = `${option.zone.replace(/_/g, ' ')} ${offset}`.toLowerCase();
  return wanted.split(/\s+/).every((word) => haystack.includes(word));
};

/** The system's own zone, as the engine names it. */
export const systemTimeZone = (): string | undefined => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
};
