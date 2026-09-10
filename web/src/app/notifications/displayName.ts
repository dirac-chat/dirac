import { MatrixClient, Room, RoomEvent, RoomStateEvent, UserEvent } from 'matrix-js-sdk';

const observers = new WeakMap<object, { callbacks: Set<() => void>; stop: () => void }>();

// Timeline rows share SDK listeners; mounting a long timeline must not add a
// listener per highlighted message to the room or client emitter.
const observe = (
  source: object,
  listen: (notify: () => void) => () => void,
  changed: () => void
) => {
  let entry = observers.get(source);
  if (!entry) {
    const callbacks = new Set<() => void>();
    entry = { callbacks, stop: listen(() => callbacks.forEach((callback) => callback())) };
    observers.set(source, entry);
  }
  const subscription = entry;
  subscription.callbacks.add(changed);
  return () => {
    subscription.callbacks.delete(changed);
    if (subscription.callbacks.size === 0) {
      subscription.stop();
      observers.delete(source);
    }
  };
};

export const subscribeNotificationDisplayName = (
  mx: MatrixClient,
  room: Room | null | undefined,
  changed: () => void
) => {
  const stopRoom =
    room &&
    observe(
      room,
      (notify) => {
        room.on(RoomStateEvent.Members, notify);
        room.on(RoomEvent.CurrentStateUpdated, notify);
        return () => {
          room.removeListener(RoomStateEvent.Members, notify);
          room.removeListener(RoomEvent.CurrentStateUpdated, notify);
        };
      },
      changed
    );
  const stopUser = observe(
    mx,
    (notify) => {
      mx.on(UserEvent.DisplayName, notify);
      return () => {
        mx.removeListener(UserEvent.DisplayName, notify);
      };
    },
    changed
  );
  return () => {
    stopRoom?.();
    stopUser();
  };
};

/** Match the room profile, without the SDK's disambiguation suffix. */
export const getNotificationDisplayName = (
  mx: MatrixClient,
  room: Room | null | undefined,
  userId = mx.getUserId()
): string | undefined => {
  if (!userId) return undefined;
  const name = room?.getMember(userId)?.rawDisplayName;
  return name?.trim() && name !== userId ? name : mx.getUser(userId)?.displayName;
};
