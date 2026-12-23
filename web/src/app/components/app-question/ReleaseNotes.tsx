import React, { useMemo } from 'react';
import { Text } from 'folds';
import { openExternalUrl } from '../../utils/desktop';
import { otherAddress } from '../../utils/linkWords';
import { NotePart, noteBlocks } from './noteBlocks';
import * as css from './appQuestion.css';

function Part({ part: { text, bold, code, href } }: { part: NotePart }) {
  if (bold) return <strong>{text}</strong>;
  if (code) return <code className={css.Code}>{text}</code>;
  if (!href) return text;
  const other = otherAddress(text, href);
  return (
    <a
      href={href}
      title={other}
      target="_blank"
      rel="noreferrer noopener"
      onClick={(evt) => {
        evt.preventDefault();
        openExternalUrl(href, !!other).catch(() => undefined);
      }}
    >
      {text}
    </a>
  );
}

function Parts({ parts }: { parts: NotePart[] }) {
  return parts.map((part, index) => (
    // The notes never change while they are shown.
    // eslint-disable-next-line react/no-array-index-key
    <Part key={index} part={part} />
  ));
}

/** What is new in a version, as its changelog says it. */
export function ReleaseNotes({ notes }: { notes: string }) {
  const blocks = useMemo(() => noteBlocks(notes), [notes]);
  return (
    // Reached with the keyboard, which then scrolls it.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <div className={css.Notes} role="region" aria-label="What is new" tabIndex={0}>
      {blocks.map((block, index) => {
        const key = index;
        if (block.kind === 'list') {
          return (
            <ul key={key} className={css.List}>
              {block.items.map((parts, at) => (
                // eslint-disable-next-line react/no-array-index-key
                <Text as="li" size="T300" key={at}>
                  <Parts parts={parts} />
                </Text>
              ))}
            </ul>
          );
        }
        return block.kind === 'title' ? (
          <Text as="h3" size="T300" className={css.NotesTitle} key={key}>
            <Parts parts={block.parts} />
          </Text>
        ) : (
          <Text as="p" size="T300" key={key}>
            <Parts parts={block.parts} />
          </Text>
        );
      })}
    </div>
  );
}
