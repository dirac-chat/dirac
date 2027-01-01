/**
 * The longest time, in ms, for which the app's log has somebody's picture there, the line to the
 * media server up, and the picture not asked for, `from` a time on `until` another. Whenever their
 * picture goes, or the line, it begins anew: what is not there cannot be asked for. Undefined where
 * the picture never was there.
 *
 * @param {{ at: number, line: string }[]} lines
 * @param {number} from
 * @param {number} until
 */
export const unaskedFor = (lines, from, until) => {
  let [there, up, asked] = [false, true, false];
  let wasThere = false;
  let since;
  let longest = 0;
  const look = (now) => {
    wasThere ||= there;
    const open = there && up && !asked;
    if (since !== undefined) longest = Math.max(longest, now - since);
    if (!open) since = undefined;
    else since ??= now;
  };
  lines
    .filter(({ at }) => at <= until)
    .forEach(({ at, line }, i, all) => {
      if (line.includes('told of a camera: ')) there = line.endsWith('a picture is there');
      else if (line.includes('a picture of somebody is ')) asked = line.endsWith('asked for');
      else if (line.endsWith('can be told things')) up = true;
      else if (line.endsWith('cannot be told anything')) up = false;
      // Who is out again is told of no more.
      else if (line.endsWith('names that count in the call: 0')) there = false;
      else if (!line.includes('names that count in the call: ')) return;
      // What was before only says how it was then.
      if (at >= from) look(at);
      else if (!(all[i + 1]?.at < from)) look(from);
    });
  look(until);
  return wasThere ? longest : undefined;
};
