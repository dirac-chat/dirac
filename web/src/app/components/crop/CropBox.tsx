import React, { KeyboardEvent, PointerEvent, ReactNode, useEffect, useRef, useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import { useReducedMotion } from '../../hooks/useCachedMediaSrc';
import { DIALOG_START, returnPlace } from '../../utils/dialogFocus';
import { Act } from '../act';
import { useInDrawer } from '../drawer/Drawer';
import { DrawerOrModal } from '../drawer/DrawerOrModal';
import { CANNOT_CUT } from './cutMoving';
import { Cut, Frame, MAX_ZOOM, START, moved, rectOf, settled } from './cut';
import { swallowHeldEnter } from './heldEnter';
import { OpenPicture, cutPicture, openPicture } from './pictureFile';
import * as css from './crop.css';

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

/** What was cut out, and whether it moves. */
export type CutOut = { file: File; moving: boolean };

/** The picture below the frame, held by a pointer or two, or by the keys. */
function Stage({
  frame,
  label,
  first,
  over,
  picture,
  cut,
  fixed,
  onCut,
}: {
  frame: Frame;
  /** What it is, for a screen reader. */
  label: string;
  /** Whether it takes the focus in a narrow window too, as it does in a wide one. */
  first: boolean;
  /** Stands in the frame, over the picture. */
  over?: ReactNode;
  /** Undefined until it is read. */
  picture: OpenPicture | undefined;
  cut: Cut;
  /** Whether it cannot be moved now. */
  fixed: boolean;
  onCut: (change: (cut: Cut) => Cut) => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const fingers = useRef(new Map<number, Point>());
  const size = picture?.size;
  const place = css.PLACES[frame.name];
  const zoomBy = (factor: number) => {
    if (size && !fixed) onCut((now) => settled(frame, size, { ...now, zoom: now.zoom * factor }));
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
    const wide = (evt.currentTarget.clientWidth * place.width) / 100;
    // Of two fingers each moves the picture by half of its way.
    const part = other ? 2 : 1;
    const apart = (one: Point) => (other ? Math.hypot(one.x - other.x, one.y - other.y) : 1);
    const nearer = apart(now) / Math.max(1, apart(last));
    onCut((before) =>
      moved(
        frame,
        size,
        settled(frame, size, { ...before, zoom: before.zoom * nearer }),
        (now.x - last.x) / wide / part,
        (now.y - last.y) / wide / part
      )
    );
  };
  const release = (evt: PointerEvent) => {
    fingers.current.delete(evt.pointerId);
  };

  const lies = () => {
    if (!size) return undefined;
    const from = rectOf(frame, size, cut);
    // One pixel of the picture in percent of the stage's width.
    const pixel = place.width / from.width;
    return {
      width: `${size.width * pixel}%`,
      left: `${place.left - from.left * pixel}%`,
      top: `${((place.top - from.top * pixel) / place.stage) * 100}%`,
    };
  };
  return (
    /* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex -- the keys and the pointer move what is in it */
    <div
      ref={stage}
      className={css.Stages[frame.name]}
      data-fixed={fixed}
      role="group"
      aria-label={label}
      tabIndex={0}
      data-vaul-no-drag
      {...(first && DIALOG_START)}
      data-testid={`${frame.name}-stage`}
      onPointerDown={hold}
      onPointerMove={move}
      onPointerUp={release}
      onPointerCancel={release}
      onKeyDown={(evt) => {
        const step = STEPS[evt.key];
        if (step && size && !fixed) onCut((now) => moved(frame, size, now, ...step));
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
          style={lies()}
        />
      )}
      <div className={css.Frames[frame.name]} data-testid={`${frame.name}-frame`}>
        {over}
      </div>
    </div>
  );
}

type CropBoxProps = {
  frame: Frame;
  /** The picture chosen. */
  file: File;
  title: string;
  /** What the picture in the frame is, for a screen reader. */
  stageLabel: string;
  over?: ReactNode;
  /** What the button that takes the cut says. */
  accept: string;
  /** Whether Enter takes it too. */
  enter?: boolean;
  /** Whether a moving picture that cannot be cut is offered whole. */
  orWhole?: boolean;
  /**
   * Takes the cut, and may say how far it is. After a failure it gets the same
   * object again, unless the cut has changed.
   */
  onAccept: (cut: CutOut, signal: AbortSignal, say: (step: string) => void) => Promise<void> | void;
  /** Once it is taken or given up. */
  onClose: () => void;
};

function Box({
  frame,
  file,
  title,
  stageLabel,
  over,
  accept,
  enter = false,
  orWhole = false,
  onAccept,
  onClose,
}: CropBoxProps) {
  const [picture, setPicture] = useState<OpenPicture>();
  const [cut, setCut] = useState(START);
  const [step, setStep] = useState<string>();
  const [problem, setProblem] = useState<string>();
  /** It could not be cut: it is taken whole, or not at all. */
  const [whole, setWhole] = useState(false);
  const still = useReducedMotion();
  /** The cut as it is, once it was tried. */
  const made = useRef<CutOut>(undefined);
  const running = useRef<AbortController>(undefined);
  useEffect(() => {
    // Another file can come from a second chooser: nothing of the first is left.
    made.current = undefined;
    setPicture(undefined);
    setCut(START);
    setStep(undefined);
    setProblem(undefined);
    setWhole(false);
    return () => running.current?.abort();
  }, [file]);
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
    made.current = undefined;
    setCut(next);
  };
  const go = async () => {
    if (!picture || busy) return;
    const controller = new AbortController();
    running.current = controller;
    setProblem(undefined);
    setStep('Preparing the picture…');
    try {
      made.current ??= {
        file: await cutPicture(frame, picture, cut, file, controller.signal, (part) =>
          setStep(`Preparing the picture, ${Math.floor(part * 100)}%`)
        ),
        moving: picture.moving !== undefined,
      };
      // One that stands still is drawn to its end, whoever left meanwhile.
      controller.signal.throwIfAborted();
      await onAccept(made.current, controller.signal, setStep);
      if (!controller.signal.aborted) onClose();
    } catch (error) {
      if (controller.signal.aborted) return;
      setStep(undefined);
      setProblem(reasonOf(error));
      if (orWhole && picture.moving && !made.current) {
        made.current = { file, moving: true };
        // Whatever the reason: no other file has to be chosen.
        setProblem(CANNOT_CUT);
        // What shows of it then is its middle.
        setCut(START);
        setWhole(true);
      }
    }
  };
  const onKeyDown = (evt: KeyboardEvent) => {
    // On a button Enter presses that.
    if (!enter || evt.key !== 'Enter' || evt.repeat) return;
    swallowHeldEnter();
    if (evt.target instanceof Element && evt.target.closest('button')) return;
    evt.preventDefault();
    go();
  };
  return (
    /* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- Enter on what is in it */
    <div
      className={css.Box}
      data-sheet={useInDrawer()}
      data-testid={`${frame.name}-box`}
      onKeyDown={onKeyDown}
    >
      <h2 className={css.Title}>{title}</h2>
      <Stage
        frame={frame}
        label={stageLabel}
        first={enter}
        over={over}
        picture={picture}
        cut={cut}
        fixed={busy || whole}
        onCut={change}
      />
      <div className={css.Zoom}>
        <Icon src={Icons.Photo} size="50" />
        <input
          className={css.Slider}
          type="range"
          aria-label="Zoom"
          min={0}
          max={1}
          step={0.01}
          disabled={busy || whole || !picture}
          value={Math.log(cut.zoom) / Math.log(MAX_ZOOM)}
          onChange={(evt) => {
            const zoom = MAX_ZOOM ** Number(evt.target.value);
            if (picture) change((now) => settled(frame, picture.size, { ...now, zoom }));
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
            {problem && !whole ? 'Try again' : accept}
          </Act>
        )}
      </div>
    </div>
  );
}

/**
 * Asks which part of a picture is to be used, and stays until that is taken:
 * closing what lies behind it cannot stop what it does unseen.
 */
export function CropBox(props: CropBoxProps) {
  const { frame, title, enter, onClose } = props;
  return (
    <DrawerOrModal
      open
      dialog
      scope={frame.name}
      label={title}
      requestClose={onClose}
      focusTrapOptions={{
        initialFocus: `[data-testid="${frame.name}-stage"]`,
        returnFocusOnDeactivate: true,
        // A dialog beneath selects all of its first field as it gets the focus
        // back, such as a name typed before: the next key would replace it.
        ...(enter && {
          setReturnFocus: (before) => {
            const place = returnPlace(null, before);
            place?.focus();
            if (place instanceof HTMLInputElement && place.selectionStart !== null) {
              place.setSelectionRange(place.value.length, place.value.length);
            }
            return false;
          },
        }),
      }}
    >
      <Box {...props} />
    </DrawerOrModal>
  );
}
