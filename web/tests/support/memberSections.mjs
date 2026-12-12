/**
 * The member list as it stands, read in the page: who is listed under which
 * heading, in order, with the presence each row's badge shows. It uses
 * nothing from outside itself, so that a browser or a WebDriver can run it.
 */
export const readMemberSections = () => {
  const drawer = document.querySelector('[data-testid="members-drawer"]');
  const rows = [...(drawer?.querySelectorAll('[data-index]') ?? [])].sort(
    (a, b) => Number(a.getAttribute('data-index')) - Number(b.getAttribute('data-index'))
  );
  const sections = [];
  rows.forEach((row) => {
    const member = row.querySelector('[data-user-id]');
    if (!member) {
      sections.push({ name: (row.textContent ?? '').split(' — ')[0], users: [] });
      return;
    }
    sections.at(-1)?.users.push({
      id: member.getAttribute('data-user-id'),
      badge: member.querySelector('[data-presence]')?.getAttribute('data-presence') ?? null,
    });
  });
  return sections;
};

/**
 * For an app suite with the member list open: waits until everyone in
 * `present` shows as online (or as `badges` has it), then looks for `ms` whether anyone of them
 * leaves that, or stands under "Offline" or "Status unknown". `read` returns
 * what [`readMemberSections`] does.
 */
export const checkListedAsHere = async (
  read,
  present,
  { timeout = 60_000, ms = 20_000, badges = ['online'] } = {}
) => {
  const away = async () => {
    const sections = await read();
    return present.flatMap((id) => {
      const section = sections.find(({ users }) => users.some((user) => user.id === id));
      const badge = section?.users.find((user) => user.id === id)?.badge;
      const apart = !section || section.name === 'Offline' || section.name === 'Status unknown';
      return apart || !badges.includes(badge) ? [`${id}: ${section?.name} (${badge})`] : [];
    });
  };
  const pause = () =>
    new Promise((resolve) => {
      setTimeout(resolve, 500);
    });
  const deadline = Date.now() + timeout;
  let seen = await away();
  while (seen.length > 0) {
    if (Date.now() > deadline) throw new Error(`not listed as here: ${seen.join(', ')}`);
    // eslint-disable-next-line no-await-in-loop
    await pause();
    // eslint-disable-next-line no-await-in-loop
    seen = await away();
  }
  const until = Date.now() + ms;
  let looks = 0;
  while (Date.now() < until) {
    // eslint-disable-next-line no-await-in-loop
    seen = await away();
    if (seen.length > 0) throw new Error(`no longer listed as here: ${seen.join(', ')}`);
    looks += 1;
    // eslint-disable-next-line no-await-in-loop
    await pause();
  }
  console.log(`member list: everyone listed as here in ${looks} looks`);
};
