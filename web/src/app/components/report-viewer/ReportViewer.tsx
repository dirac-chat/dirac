import React, { useCallback } from 'react';
import { ReasonForm } from '../reason-form/ReasonForm';

type ReportViewerProps = {
  title: string;
  description: string;
  /** Sends the report with the reason the user gave. */
  send: (reason: string) => Promise<unknown>;
  /** Shown once the homeserver has taken the report. */
  done: string;
  /** Shown when the report failed: the error says why. */
  failed: (error: unknown) => string;
  requestClose: () => void;
};

/** The window of a report, which stays to say that it was sent. */
export function ReportViewer({ send, ...words }: ReportViewerProps) {
  const report = useCallback((reason: string) => send(reason || 'No reason provided'), [send]);

  return <ReasonForm {...words} action="Report" running="Reporting..." send={report} />;
}
