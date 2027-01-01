// Judges a start of the app in which it was muted, unmuted and at once muted again, by the app's own log
// and by what was seen of it outside. What is not known is never right: it is `missing`.

import { looksIn, offTimes, offsIn, wordsIn } from './offLog.mjs';

/** What is missing where only the second person could have told it. */
export const UNHEARD = 'whether the second person still heard the app';

/**
 * `over` is what was wrong, `missing` what nothing tells of, `rows` the figures of each press, and
 * `last` the longest from a press to the last sound.
 *
 * @param {{ log: string, presses: { at: number, on?: number, shown?: number }[], still?: boolean,
 *   limit: number, shownBy: number, wanted?: number }} given `log` since the first press; `on` is when
 *   it was unmuted before that press, `shown` when the page showed it as muted, and `still` whether
 *   the second person heard the app a second after the last press
 */
export const judgeStart = ({ log, presses, still, limit, shownBy, wanted = 2 }) => {
  const offs = offsIn(log).filter(({ device }) => device === 'microphone');
  const looks = looksIn(log);
  const over = [];
  const missing = [];
  if (offs.some(({ none }) => none))
    over.push('NO SOUND WENT THROUGH THE GATE: nothing guards the microphone');
  /** @type {{ device: string, afterPress?: number }[]} */
  const timed = offTimes(
    offs,
    presses.map(({ at }) => ({ device: 'microphone', at }))
  ).slice(0, offs.length);
  const rows = Array.from({ length: wanted }, (_, i) => {
    const name = i === 0 ? 'the first mute' : 'the second';
    const press = presses[i];
    if (!press) {
      missing.push(`${name} was not pressed`);
      return undefined;
    }
    const found = timed.findIndex(
      ({ afterPress }, at) => offs[at].at !== undefined && offs[at].at - afterPress === press.at
    );
    const shown = press.shown === undefined ? undefined : press.shown - press.at;
    if (shown === undefined || shown >= shownBy) over.push(`${name} NOT SHOWN AS MUTED IN TIME`);
    if (found < 0) {
      missing.push(`the log has no line for ${name}`);
      return { shown };
    }
    const last = timed[found].afterPress;
    const late = looks.find(({ at }) => at === offs[found].at)?.late;
    if (last >= limit) over.push(`${name}: SOUND FOR ${last} ms AFTER THE PRESS`);
    if (shown < last) over.push(`${name} SHOWN AS MUTED BEFORE THE LAST SOUND`);
    if (late === undefined) missing.push(`how late the app was at ${name}`);
    else if (late >= limit) over.push(`THE APP WAS ${late} ms LATE at ${name}`);
    return { last, late, shown, nothing: press.on !== undefined && offs[found].at < press.on };
  });
  // Only a simulator's app says so. The one before the first press held that one up, which its own
  // figure has.
  const stood = Math.max(
    0,
    ...wordsIn(log)
      .slice(1)
      .map(({ longest }) => longest)
  );
  if (stood >= limit) over.push(`THE APP STOOD STILL FOR ${stood} ms`);
  if (still === undefined) missing.push(UNHEARD);
  else if (still) over.push('STILL HEARD BY THE SECOND PERSON');
  const lasts = rows.flatMap((row) => (row?.last === undefined ? [] : [row.last]));
  return { over, missing, rows, last: lasts.length > 0 ? Math.max(...lasts) : undefined };
};

/** The figures in words. */
export const startInWords = (rows) =>
  rows
    .map((row, i) => {
      const name = i === 0 ? 'press to last voice' : 'again';
      if (row?.last === undefined) return `${name}: no figure`;
      const { last, late, shown, nothing } = row;
      const what = nothing ? 'nothing had gone out in between' : `${last} ms`;
      return `${name} ${what}, shown after ${shown} ms, the app ${late} ms late`;
    })
    .join('; ');
