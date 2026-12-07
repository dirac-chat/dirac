import React from 'react';

type VersionLabelProps = {
  version: string;
  commit: string;
  sourceUrl: string;
};

export function VersionLabel({ version, commit, sourceUrl }: VersionLabelProps) {
  return (
    <>
      {`v${version}`}
      {commit && (
        <>
          {' ('}
          <a href={`${sourceUrl}/commit/${commit}`} rel="noreferrer noopener" target="_blank">
            {commit.slice(0, 7)}
          </a>
          {')'}
        </>
      )}
    </>
  );
}
