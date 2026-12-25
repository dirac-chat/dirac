import React, { PointerEvent, useEffect, useRef, useState } from 'react';
import { Avatar, Icon, Icons, Text } from 'folds';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { useReducedMotion } from '../../hooks/useCachedMediaSrc';
import { nameInitials } from '../../utils/common';
import { getMxIdLocalPart } from '../../utils/matrix';
import { Act } from '../act';
import { useInDrawer } from '../drawer/Drawer';
import { DrawerOrModal } from '../drawer/DrawerOrModal';
import { UserAvatar } from '../user-avatar';
import { OpenPicture, cutPicture, openPicture } from './bannerFile';
import { Cut, MAX_ZOOM, START, moved, rectOf, settled } from './cut';
import { BannerUpload, useSaveBanner } from './useSaveBanner';
import * as css from './banner.css';

/** What an arrow key moves the picture by, in parts of the frame's width. */
const STEPS: Record<string, [number, number]> = {
  ArrowLeft: [-0.03, 0],
  ArrowRight: [0.03, 0],
  ArrowUp: [0, -0.03],
  ArrowDown: [0, 0.03],
};
const KEY_ZOOM = 1.1;
/** How far the wheel turns to come nearer by a factor of e. */
const WHEEL = 500;

const reasonOf = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : 'Something went wrong.';

type Point = { x: number; y: number };

/** The picture below the frame, held by a pointer or two, or by the keys. */
function Stage({
  picture,
  account,
  cut,
  fixed,
  onCut,
}: {
  /** Undefined until it is read. */
  picture: OpenPicture | undefined;
  /** Whose picture will stand on the banner. */
  account: AccountSummary;
  cut: Cut;
  /** Whether it cannot be moved now. */
  fixed: boolean;
  onCut: (change: (cut: Cut) => Cut) => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const fingers = useRef(new Map<number, Point>());
  const size = picture?.size;
  const zoomBy = (factor: number) => {
    if (size && !fixed) onCut((now) => settled(size, { ...now, zoom: now.zoom * factor }));
  };

  const turned = useRef(zoomBy);
  turned.current = zoomBy;
  useEffect(() => {
    const element = stage.current;
    if (!element) return undefined;
    // React's own listener could not keep what is behind from scrolling.
    const turn = (evt: WheelEvent) => {
      evt.preventDefault();
      turned.current(Math.exp(-evt.deltaY / WHEEL));
    };
    element.addEventListener('wheel', turn, { passive: false });
    return () => element.removeEventListener('wheel', turn);
  }, []);

  const hold = (evt: PointerEvent<HTMLDivElement>) => {
    evt.currentTarget.setPointerCapture(evt.pointerId);
    fingers.current.set(evt.pointerId, { x: evt.clientX, y: evt.clientY });
  };
  const move = (evt: PointerEvent<HTMLDivElement>) => {
    const last = fingers.current.get(evt.pointerId);
    if (!last || !size || fixed) return;
    const now = { x: evt.clientX, y: evt.clientY };
    const other = [...fingers.current].find(([id]) => id !== evt.pointerId)?.[1];
    fingers.current.set(evt.pointerId, now);
    const frame = (evt.currentTarget.clientWidth * css.FRAME.width) / 100;
    // Of two fingers each moves the picture by half of its way.
    const part = other ? 2 : 1;
    const apart = (one: Point) => (other ? Math.hypot(one.x - other.x, one.y - other.y) : 1);
    const nearer = apart(now) / Math.max(1, apart(last));
    onCut((before) =>
      moved(
        size,
        settled(size, { ...before, zoom: before.zoom * nearer }),
        (now.x - last.x) / frame / part,
        (now.y - last.y) / frame / part
      )
    );
  };
  const release = (evt: PointerEvent) => {
    fingers.current.delete(evt.pointerId);
  };

  const place = () => {
    if (!size) return undefined;
    const from = rectOf(size, cut);
    // One pixel of the picture in percent of the stage's width.
    const pixel = css.FRAME.width / from.width;
    return {
      width: `${size.width * pixel}%`,
      left: `${css.FRAME.left - from.left * pixel}%`,
      top: `${((css.FRAME.top - from.top * pixel) / css.FRAME.stage) * 100}%`,
    };
  };
  return (
    /* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex -- the keys and the pointer move what is in it */
    <div
      ref={stage}
      className={css.Stage}
      data-fixed={fixed}
      role="group"
      aria-label="Banner, moved with the arrow keys"
      tabIndex={0}
      data-vaul-no-drag
      data-testid="banner-stage"
      onPointerDown={hold}
      onPointerMove={move}
      onPointerUp={release}
      onPointerCancel={release}
      onKeyDown={(evt) => {
        const step = STEPS[evt.key];
        if (step && size && !fixed) onCut((now) => moved(size, now, ...step));
        else if (evt.key === '+' || evt.key === '=') zoomBy(KEY_ZOOM);
        else if (evt.key === '-') zoomBy(1 / KEY_ZOOM);
        else return;
        evt.preventDefault();
      }}
    >
      {/* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */}
      {picture && (
        <img
          className={css.Photo}
          src={picture.image.src}
          alt=""
          draggable={false}
          style={place()}
        />
      )}
      <div className={css.Frame} data-testid="banner-frame">
        <Avatar className={css.Person}>
          <UserAvatar
            userId={account.account}
            src={account.avatarUrl}
            alt=""
            renderFallback={() => (
              <span className={css.Initial}>
                {nameInitials(account.displayName ?? getMxIdLocalPart(account.account))}
              </span>
            )}
          />
        </Avatar>
      </div>
    </div>
  );
}

type BannerBoxProps = {
  /** The account whose banner it becomes: the one this is rendered for. */
  account: AccountSummary;
  /** The picture chosen for it. */
  file: File;
  /** Once it is saved or given up. */
  onClose: () => void;
};

function Box({ account, file, onClose }: BannerBoxProps) {
  const [picture, setPicture] = useState<OpenPicture>();
  const [cut, setCut] = useState(START);
  const [step, setStep] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const save = useSaveBanner();
  const still = useReducedMotion();
  /** What goes up of the cut as it is, once it was tried. */
  const upload = useRef<BannerUpload>(undefined);
  const running = useRef<AbortController>(undefined);
  useEffect(() => () => running.current?.abort(), []);
  useEffect(() => {
    let gone = false;
    let opened: OpenPicture | undefined;
    openPicture(file, still).then(
      (now) => {
        if (gone) now.close();
        else {
          opened = now;
          setPicture(now);
        }
      },
      (error) => !gone && setProblem(reasonOf(error))
    );
    return () => {
      gone = true;
      opened?.close();
    };
  }, [file, still]);

  const busy = step !== undefined;
  const change = (next: (cut: Cut) => Cut) => {
    upload.current = undefined;
    setCut(next);
  };
  const go = async () => {
    if (!picture) return;
    const controller = new AbortController();
    running.current = controller;
    setProblem(undefined);
    setStep('Preparing the picture…');
    try {
      upload.current ??= {
        file: await cutPicture(picture, cut, file, controller.signal, (part) =>
          setStep(`Preparing the picture, ${Math.floor(part * 100)}%`)
        ),
        moving: picture.moving !== undefined,
      };
      await save(upload.current, controller.signal, setStep);
      if (!controller.signal.aborted) onClose();
    } catch (error) {
      if (controller.signal.aborted) return;
      setStep(undefined);
      setProblem(reasonOf(error));
    }
  };
  return (
    <div className={css.Box} data-sheet={useInDrawer()} data-testid="banner-box">
      <h2 className={css.Title}>Banner</h2>
      <Stage picture={picture} account={account} cut={cut} fixed={busy} onCut={change} />
      <div className={css.Zoom}>
        <Icon src={Icons.Photo} size="50" />
        <input
          className={css.Slider}
          type="range"
          aria-label="Zoom"
          min={0}
          max={1}
          step={0.01}
          disabled={busy || !picture}
          value={Math.log(cut.zoom) / Math.log(MAX_ZOOM)}
          onChange={(evt) => {
            const zoom = MAX_ZOOM ** Number(evt.target.value);
            if (picture) change((now) => settled(picture.size, { ...now, zoom }));
          }}
        />
        <Icon src={Icons.Photo} size="200" />
      </div>
      {problem && (
        <Text size="T300" className={css.Problem} role="alert">
          {problem}
        </Text>
      )}
      <div className={css.Foot}>
        <Text as="span" size="T200" role="status" className={css.Step}>
          {step}
        </Text>
        <Act className={css.FootAct} onClick={onClose}>
          Cancel
        </Act>
        {(picture || !problem) && (
          <Act className={css.FootAct} tone="Primary" busy={busy} disabled={!picture} onClick={go}>
            {problem ? 'Try again' : 'Save'}
          </Act>
        )}
      </div>
    </div>
  );
}

/**
 * Asks which part of a picture is the account's banner, and stays until that
 * is saved: closing what lies behind it cannot stop the upload unseen.
 */
export function BannerBox(props: BannerBoxProps) {
  const { onClose } = props;
  return (
    <DrawerOrModal
      open
      dialog
      scope="banner"
      label="Banner"
      requestClose={onClose}
      focusTrapOptions={{
        initialFocus: '[data-testid="banner-stage"]',
        returnFocusOnDeactivate: true,
      }}
    >
      <Box {...props} />
    </DrawerOrModal>
  );
}
