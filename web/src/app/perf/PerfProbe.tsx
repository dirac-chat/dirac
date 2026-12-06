import React, { Profiler, ProfilerOnRenderCallback, ReactNode } from 'react';
import { perfCommit, perfEnabled } from './perf';

const onRender: ProfilerOnRenderCallback = (id, phase, actualDuration) => {
  perfCommit(id, phase, actualDuration);
};

/** Wraps children in a React Profiler only when the perf flag is on. */
export function PerfProfiler({ id, children }: { id: string; children: ReactNode }) {
  // eslint-disable-next-line react/jsx-no-useless-fragment
  if (!perfEnabled()) return <>{children}</>;
  return (
    <Profiler id={id} onRender={onRender}>
      {children}
    </Profiler>
  );
}
