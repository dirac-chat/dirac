import { useCallback, useSyncExternalStore } from 'react';
import { TimeZone, dateFor, getToday, inZone } from '../utils/time';

type Day = { start: number; end: number };

/** A timer waits no longer than this, so that a clock set anew is noticed. */
const LONGEST_WAIT = 60 * 60 * 1000;

const days = new Map<TimeZone, Day>();
const listeners = new Set<() => void>();
let timer: number | undefined;

/** The day it is in the zone, worked out once for as long as it lasts. */
const dayIn = (zone: TimeZone): Day => {
  const now = Date.now();
  const known = days.get(zone);
  if (known && now >= known.start && now < known.end) return known;
  const date = inZone(now, zone).add(1, 'day');
  const day = {
    start: getToday(zone),
    end: dateFor(date.year(), date.month() + 1, date.date(), zone),
  };
  days.set(zone, day);
  return day;
};

const look = () => {
  listeners.forEach((listener) => listener());
};

const wait = () => {
  window.clearTimeout(timer);
  const now = Date.now();
  const ends = Array.from(days.values(), ({ end }) => end - now).filter((left) => left > 0);
  timer = window.setTimeout(() => {
    look();
    wait();
  }, Math.min(LONGEST_WAIT, ...ends) + 1);
};

const subscribe = (listener: () => void) => {
  if (listeners.size === 0) {
    wait();
    // An app that slept over midnight looks when it comes back.
    document.addEventListener('visibilitychange', look);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    window.clearTimeout(timer);
    document.removeEventListener('visibilitychange', look);
  };
};

/**
 * When today started in the zone. What renders with it renders again when the
 * next day starts, so that what it calls today does not stay so.
 */
export const useToday = (zone: TimeZone): number =>
  useSyncExternalStore(
    subscribe,
    useCallback(() => dayIn(zone).start, [zone])
  );
