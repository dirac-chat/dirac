/** What a canceled sign-in request ends as. */
export class CanceledSignIn extends Error {
  constructor() {
    super('This sign-in was canceled.');
    this.name = 'CanceledSignIn';
  }
}
