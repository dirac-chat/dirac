import messageOgg from '../../../public/sound/notification.ogg';
import messageMp3 from '../../../public/sound/notification.mp3';
import inviteOgg from '../../../public/sound/invite.ogg';
import inviteMp3 from '../../../public/sound/invite.mp3';

export type NoticeSound = 'message' | 'invite';

/** Each in two formats: Safari plays the first only in its newest versions. */
const SOURCES: Record<NoticeSound, [src: string, type: string][]> = {
  message: [
    [messageOgg, 'audio/ogg; codecs=vorbis'],
    [messageMp3, 'audio/mpeg'],
  ],
  invite: [
    [inviteOgg, 'audio/ogg; codecs=vorbis'],
    [inviteMp3, 'audio/mpeg'],
  ],
};

const players = new Map<NoticeSound, HTMLAudioElement>();

const playerOf = (sound: NoticeSound): HTMLAudioElement => {
  let player = players.get(sound);
  if (!player) {
    player = document.createElement('audio');
    player.preload = 'auto';
    player.append(
      ...SOURCES[sound].map(([src, type]) => {
        const source = document.createElement('source');
        source.src = src;
        source.type = type;
        return source;
      })
    );
    players.set(sound, player);
  }
  return player;
};

/** Has the sounds at hand, also once an update took their files from the server. */
export const loadNoticeSounds = (): void => {
  playerOf('message');
  playerOf('invite');
};

/** Plays a sound from its start. Says whether the browser let it. */
export const playNoticeSound = (sound: NoticeSound): Promise<boolean> => {
  const player = playerOf(sound);
  player.currentTime = 0;
  return player.play().then(
    () => true,
    () => false
  );
};
