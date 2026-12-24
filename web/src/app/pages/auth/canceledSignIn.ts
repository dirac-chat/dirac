/** What a canceled sign-in request ends as. */
export class CanceledSignIn extends Error {
  /** `replaced`: one of a sign-in page, given up for another that was sent after it. */
  constructor(readonly replaced = false) {
    super('This sign-in was canceled.');
    this.name = 'CanceledSignIn';
  }
}
