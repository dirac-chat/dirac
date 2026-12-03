// Globals that development builds put on the page for the browser suites.
export {};

declare global {
  /** Each slot's index worker in this tab, for the suites to hold or break it. */
  // eslint-disable-next-line vars-on-top, no-var
  var diracIndexWorkers: Map<string, Worker> | undefined;
  /** Set by a suite: each new index worker breaks before it opens the index. */
  // eslint-disable-next-line vars-on-top, no-var
  var diracIndexBreakOnStart: boolean | undefined;
}
