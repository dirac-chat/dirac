import React, { ReactNode, RefCallback } from 'react';
import { CompactPlaceholder, DefaultPlaceholder, MessageBase } from '../../../components/message';
import type { SettingValue } from '../../../state/preferences';
import * as css from './timelineParts.css';

type Layout = SettingValue<'messageLayout'>;

/** The place of one message that is still to come. */
function MessageToCome({ messageLayout }: { messageLayout: Layout }) {
  return (
    <MessageBase>
      {messageLayout === 'compact' ? <CompactPlaceholder /> : <DefaultPlaceholder />}
    </MessageBase>
  );
}

type PlaceholdersProps = {
  messageLayout: Layout;
  /** Watches them, so that more is asked for as they near the view. */
  observe?: RefCallback<HTMLElement>;
};

/** Fills about as much of the view in either layout. */
const PLACES = { compact: [1, 2, 3, 4, 5], modern: [1, 2, 3] };

/** Stands for the older messages, above those that are loaded. */
export function OlderPlaceholders({ messageLayout, observe }: PlaceholdersProps) {
  return (
    <div ref={observe} className={css.Around} data-older-placeholders>
      {PLACES[messageLayout === 'compact' ? 'compact' : 'modern'].map((place) => (
        <MessageToCome key={place} messageLayout={messageLayout} />
      ))}
    </div>
  );
}

/** Stands for the newer messages, below those that are loaded. */
export function NewerPlaceholder({
  messageLayout,
  observe,
  children,
}: PlaceholdersProps & { children?: ReactNode }) {
  return (
    <div ref={observe} className={css.Around} data-newer-placeholder>
      <MessageToCome messageLayout={messageLayout} />
      {children}
    </div>
  );
}
