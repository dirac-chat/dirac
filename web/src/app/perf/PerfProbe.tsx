import React, { Profiler, ProfilerOnRenderCallback, ReactNode } from 'react';

const FLAG_KEY = 'dirac_perf';

export const isPerfFlagEnabled = (): boolean => {
  if (typeof window === 'undefined') return false;
  const { search, hash } = window.location;
  if (/[?&#]perf=1(&|$)/.test(search) || /[?&#]perf=1(&|$)/.test(hash)) return true;
  try {
    return window.localStorage.getItem(FLAG_KEY) === '1';
  } catch {
    return false;
  }
};

type PerfCommitFn = (id: string, phase: string, actualDuration: number) => void;
let commitFn: PerfCommitFn | undefined;
let loadingPerf = false;

const ensurePerfLoaded = (): void => {
  if (loadingPerf || commitFn) return;
  loadingPerf = true;
  import('./perf')
    .then((mod) => {
      commitFn = mod.perfCommit;
    })
    .catch(() => {
      loadingPerf = false;
    });
};

const onRender: ProfilerOnRenderCallback = (id, phase, actualDuration) => {
  commitFn?.(id, phase, actualDuration);
};

/** Wraps children in a React Profiler only when the perf flag is on. */
export function PerfProfiler({ id, children }: { id: string; children: ReactNode }) {
  if (!isPerfFlagEnabled()) {
    // eslint-disable-next-line react/jsx-no-useless-fragment
    return <>{children}</>;
  }
  ensurePerfLoaded();
  return (
    <Profiler id={id} onRender={onRender}>
      {children}
    </Profiler>
  );
}
