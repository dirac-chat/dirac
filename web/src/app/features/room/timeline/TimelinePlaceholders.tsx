import React, { ReactNode, RefCallback } from 'react';
import { DefaultPlaceholder, CompactPlaceholder, MessageBase } from '../../../components/message';
import { type SettingValue } from '../../../state/preferences';

type PlaceholdersProps = {
  messageLayout: SettingValue<'messageLayout'>;
  /** Watches them, so that more is asked for as they near the view. */
  observe?: RefCallback<HTMLElement>;
};

/** Stand for the messages above the mounted rows. */
export function OlderPlaceholders({ messageLayout, observe }: PlaceholdersProps) {
  return (
    <div data-older-placeholders ref={observe}>
      {messageLayout === 'compact' ? (
        <>
          <MessageBase>
            <CompactPlaceholder />
          </MessageBase>
          <MessageBase>
            <CompactPlaceholder />
          </MessageBase>
          <MessageBase>
            <CompactPlaceholder />
          </MessageBase>
          <MessageBase>
            <CompactPlaceholder />
          </MessageBase>
          <MessageBase>
            <CompactPlaceholder />
          </MessageBase>
        </>
      ) : (
        <>
          <MessageBase>
            <DefaultPlaceholder />
          </MessageBase>
          <MessageBase>
            <DefaultPlaceholder />
          </MessageBase>
          <MessageBase>
            <DefaultPlaceholder />
          </MessageBase>
        </>
      )}
    </div>
  );
}

/** Stands for the messages below them. */
export function NewerPlaceholder({
  messageLayout,
  observe,
  children,
}: PlaceholdersProps & { children?: ReactNode }) {
  return (
    <div data-newer-placeholder ref={observe}>
      <MessageBase>
        {messageLayout === 'compact' ? <CompactPlaceholder /> : <DefaultPlaceholder />}
      </MessageBase>
      {children}
    </div>
  );
}
