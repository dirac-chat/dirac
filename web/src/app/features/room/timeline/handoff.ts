export type TimelineLiveHandoff = {
  highlight?: { eventId: string; until: number };
  /**
   * Where the newest message ended, from the top of the view, if room was left
   * below it: it stays there, and with it the message a link led to.
   */
  newest?: { eventId: string; bottom: number; until: number };
};
