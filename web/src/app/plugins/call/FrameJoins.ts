/**
 * What a join the widget sends means: nothing once the user hung up; a
 * Reconnect, for a new frame, once the frame joined before or showed its
 * error page (Element Call shows its Reconnect at once, before the frame is
 * known to have failed); else the call's join.
 */
export const joinMeaning = (frame: {
  hungUp: boolean;
  failed: boolean;
  joinedBefore: boolean;
}): 'ignore' | 'reconnect' | 'join' => {
  if (frame.hungUp) return 'ignore';
  if (frame.failed || frame.joinedBefore) return 'reconnect';
  return 'join';
};

/**
 * The joins of one frame. The call counts as joined only by a join the frame
 * took (`joinMeaning`), never by one it ignored or passed on as a Reconnect,
 * and only until the widget's hang up.
 */
export class FrameJoins {
  // The user hung up: no join of the widget changes anything after that.
  public hungUp = false;

  // EC showed its error page: a Reconnect from it is the host's, in a new frame.
  public failed = false;

  // The widget joined once: another join in this frame is a Reconnect.
  private joinedBefore = false;

  public joined = false;

  /** The widget joined: what that means, with `joined` as it now stands. */
  public join(): 'ignore' | 'reconnect' | 'join' {
    const meaning = joinMeaning({
      hungUp: this.hungUp,
      failed: this.failed,
      joinedBefore: this.joinedBefore,
    });
    if (meaning === 'join') {
      this.joinedBefore = true;
      this.joined = true;
    }
    return meaning;
  }

  /** The widget left the call. */
  public left(): void {
    this.joined = false;
  }
}
