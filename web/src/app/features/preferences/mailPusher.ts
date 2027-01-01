/** What the homeserver is told, to mail to the address what was missed, or to stop. */
export const mailPusher = (address: string, on: boolean): Record<string, unknown> => {
  const pusher = { app_id: 'm.email', pushkey: address };
  if (!on) return { ...pusher, kind: null };
  return {
    ...pusher,
    kind: 'email',
    app_display_name: 'Email Notifications',
    device_display_name: address,
    lang: 'en',
    data: { brand: 'Dirac' },
    // Other accounts with this address keep theirs.
    append: true,
  };
};
