import React, { useMemo } from 'react';
import { useMembersOf } from '../../hooks/useMembers';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useRoomSummary } from '../../hooks/useRooms';
import { useCallControlState } from '../../plugins/call/hooks';
import type { Person } from '../../plugins/own-call/engine';
import type { OwnCall } from '../../plugins/own-call/OwnCall';
import { usePageCovered } from '../../utils/pageCover';
import { gridOf, largeOf, pairOf } from './layout';
import { PlacedPicture, usePictures } from './pictures';
import { useCallScreenSettings } from './settings';
import { Tile } from './Tile';
import { useSideways, useSize, useSpotlit, useStage } from './useStage';
import * as css from './ownCall.css';

type Shown = { person: Person; share: boolean };

/** What stands for somebody's picture where the pictures are (`OwnCall.kt`). */
const pictureOf = ({ person, share }: Shown) => {
  if (share) return `share:${person.id}`;
  return person.own ? 'me' : `camera:${person.id}`;
};

/** Somebody who is called has a tile already, which stays theirs as they come. */
const CALLED = 'called';
const calledPerson = (userId: string): Person => ({
  id: CALLED,
  userId,
  deviceId: '',
  own: false,
  camera: false,
  share: false,
  speaks: false,
});

/**
 * The people of a call and the screens they share. Everybody keeps their place
 * for as long as they are there: it goes by who came first.
 */
export function Stage({ call }: { call: OwnCall }) {
  const { people, reactions, awaited, ringing, answeredBy } = useStage(call);
  const settings = useCallScreenSettings();
  const { spotlight } = useCallControlState(call.control);
  const { ref, width, height } = useSize();
  const sideways = useSideways(width, height);
  const spotlit = useSpotlit(people, spotlight);
  const targets = useRoomSummary(call.roomId)?.directTargets;
  const called = awaited && targets?.length === 1 ? targets[0] : undefined;
  const everybody = useMemo(
    () => (called ? [...people, calledPerson(called)] : people),
    [people, called]
  );
  const lookup = useMembersOf(
    call.roomId,
    useMemo(() => everybody.map(({ userId }) => userId), [everybody])
  );
  const keyOf = ({ person: { id }, share }: Shown) =>
    `${share ? 'share' : 'person'}:${id === answeredBy ? CALLED : id}`;

  // Alone, one's own tile is all there is.
  const seen = everybody.filter(({ own }) => !own || settings.ownTile || everybody.length === 1);
  const shares = people.filter(({ share }) => share).map((person) => ({ person, share: true }));
  const faces = seen.map((person) => ({ person, share: false }));
  const large = shares.length > 0 || (spotlight && faces.length > 2);
  const pair = !large && faces.length === 2 && faces.some(({ person }) => person.own);
  let tiles: Shown[] = [...shares, ...faces];
  if (large && shares.length === 0) {
    const first = faces.filter(({ person }) => person.id === spotlit);
    tiles = [...first, ...faces.filter(({ person }) => person.id !== spotlit)];
  }
  if (pair) tiles = [...tiles].sort((a, b) => Number(a.person.own) - Number(b.person.own));

  const arrange = pair ? () => pairOf(width, height, sideways) : large ? largeOf : gridOf;
  const { rects, height: all } =
    width > 0 && height > 0 ? arrange(tiles.length, width, height) : { rects: [], height: 0 };

  const isSmall = ({ person }: Shown) => pair && person.own;
  const pictures: PlacedPicture[] = rects.flatMap((at, index) => {
    const tile = tiles[index];
    if (!tile.share && !tile.person.camera) return [];
    return {
      id: pictureOf(tile),
      at,
      radius: isSmall(tile) ? css.SMALL_RADIUS : css.TILE_RADIUS,
      whole: tile.share,
    };
  });
  const look = `${useScreenSizeContext() === ScreenSize.Mobile}`;
  const live = usePictures(ref, pictures, look, !usePageCovered());
  const there = new Set(pictures.map(({ id }) => id).filter((id) => live.has(id)));

  return (
    <div ref={ref} className={css.Stage} data-testid="call-stage">
      <div style={{ position: 'relative', height: all }}>
        {rects.map((at, index) => {
          const tile = tiles[index];
          const { person, share } = tile;
          return (
            <Tile
              key={keyOf(tile)}
              person={person}
              member={lookup(person.userId)}
              at={at}
              share={share}
              called={person.id === CALLED}
              rung={person.id === CALLED && ringing}
              small={isSmall(tile)}
              open={pair && !isSmall(tile) && there.has('me') ? rects[1] : undefined}
              live={there.has(pictureOf(tile))}
              reaction={settings.reactions ? reactions[person.id] : undefined}
              waitTimes={settings.waitTimes}
              onFlip={() => call.ask({ what: 'flip' })}
              onHear={(on, volume) => call.ask({ what: 'hear', person: person.id, on, volume })}
            />
          );
        })}
      </div>
    </div>
  );
}
