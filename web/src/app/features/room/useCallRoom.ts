import { CSSProperties, useLayoutEffect, useState } from 'react';
import { toRem } from 'folds';
import { calls } from '../call/build/element';

/** So much of the messages stays while a call above them gives way to what is written. */
const MESSAGES = 75;

/**
 * What a call `above` its chat has of the height, for `RoomView.tsx`. `views` holds both; `low`
 * says that their headers are away. Its buttons and what it has to say are always whole: the
 * people give way first, then the messages. With too little height left for the people it is
 * without them, and the chat has the rest.
 *
 * That goes by what the chat needs, not by what the call has: that would change with the answer.
 */
export const useCallRoom = (
  views: HTMLElement | null,
  above: boolean,
  low: boolean,
  scale: number
): CSSProperties | undefined => {
  const least = calls.useLeast();
  const [room, setRoom] = useState<{ height: number; alone: boolean; tight: boolean }>();
  useLayoutEffect(() => {
    if (!above || !least || !views) {
      setRoom(undefined);
      return undefined;
    }
    const composer = views.querySelector<HTMLElement>('[data-testid="room-composer"]');
    const messages = composer?.previousElementSibling as HTMLElement | null | undefined;
    const chat = composer?.parentElement;
    const measure = () => {
      const over = least.view.getBoundingClientRect().top - views.getBoundingClientRect().top;
      const height = Math.ceil(over + least.height);
      const whole = views.clientHeight - parseFloat(getComputedStyle(views).paddingBottom);
      const written = chat && messages ? chat.offsetHeight - messages.offsetHeight : 0;
      const left = whole - Math.max(whole / 2, written + MESSAGES * scale);
      const alone = least.people > 0 && left < height + least.people * scale;
      // A low room has no header there.
      const first = Array.from(chat?.children ?? []).find((one) => one.clientHeight > 0);
      const tight =
        !!chat &&
        !!first &&
        first.getBoundingClientRect().top < chat.getBoundingClientRect().top - 1;
      setRoom((now) =>
        now?.height === height && now.alone === alone && now.tight === tight
          ? now
          : { height, alone, tight }
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    [views, least.view, composer, messages, chat].forEach((one) => one && observer.observe(one));
    return () => observer.disconnect();
  }, [views, above, low, scale, least]);
  if (!room) return undefined;
  return {
    '--call-least': `${room.height}px`,
    ...(room.tight && { '--chat-overflow': 'hidden' }),
    // Two lines and a half of a notice, which is scrolled: the message box has room beside it.
    ...(low && { '--call-notice': toRem(50) }),
    ...(room.alone && { '--call-flex': `0 0 ${room.height}px` }),
  } as CSSProperties;
};
