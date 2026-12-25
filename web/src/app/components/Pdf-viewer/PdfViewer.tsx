import React, {
  FormEventHandler,
  ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { FocusTrap } from 'focus-trap-react';
import {
  Box,
  Button,
  Chip,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Menu,
  RectCords,
  Scroll,
  Spinner,
  Text,
  as,
  config,
} from 'folds';
import { PopOut } from '../popout';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../drawer/focusTrap';
import { useZoom } from '../../hooks/useZoom';
import { Pdf, drawPdfPage, freeCanvases, isLockedPdf, readPdf } from '../../plugins/pdfjs-dist';
import { saveFile } from '../../utils/desktop';
import { stopPropagation } from '../../utils/keyboard';
import * as css from './PdfViewer.css';

type Reading =
  | { state: 'reading' }
  | { state: 'read'; pdf: Pdf }
  | { state: 'failed'; locked: boolean };

/** Reads the file, and lets go of what was read of it at the end. */
const usePdf = (file: Blob): [Reading, () => void] => {
  const [reading, setReading] = useState<Reading>({ state: 'reading' });
  const [round, setRound] = useState(0);

  useEffect(() => {
    let live = true;
    let done: Pdf | undefined;
    setReading({ state: 'reading' });
    readPdf(file).then(
      (pdf) => {
        done = pdf;
        if (live) setReading({ state: 'read', pdf });
        else pdf.loadingTask.destroy();
      },
      (error) => {
        if (live) setReading({ state: 'failed', locked: isLockedPdf(error) });
      }
    );
    return () => {
      live = false;
      done?.loadingTask.destroy();
    };
  }, [file, round]);

  return [reading, useCallback(() => setRound((value) => value + 1), [])];
};

/** Puts what is drawn of a page in the place of the one before. */
const putOn = (sheet: HTMLElement | null, ...pages: HTMLCanvasElement[]) => {
  const before = sheet?.querySelectorAll('canvas') ?? [];
  sheet?.replaceChildren(...pages);
  freeCanvases(before);
};

/** One page. The one before stays until it is drawn, or known to be damaged. */
function Page({ pdf, number, zoom }: { pdf: Pdf; number: number; zoom: number }) {
  const scroll = useRef<HTMLDivElement>(null);
  const [sheet, setSheet] = useState<HTMLDivElement | null>(null);
  const [damaged, setDamaged] = useState(false);

  useEffect(() => {
    if (!sheet) return undefined;
    const drawing = new AbortController();
    setDamaged(false);
    drawPdfPage(pdf, number, zoom, drawing.signal).then(
      (canvas) => {
        putOn(sheet, canvas);
        scroll.current?.scrollTo({ top: 0 });
      },
      () => {
        if (drawing.signal.aborted) return;
        putOn(sheet);
        setDamaged(true);
      }
    );
    return () => drawing.abort();
  }, [pdf, number, zoom, sheet]);

  useEffect(() => () => putOn(sheet), [sheet]);

  return (
    <Scroll ref={scroll} direction="Both" size="300" variant="Surface" visibility="Hover">
      <Box>
        {damaged && <Text className={css.Damaged}>Couldn’t display this page.</Text>}
        <div
          ref={setSheet}
          className={css.Sheet}
          style={damaged ? { display: 'none' } : undefined}
        />
      </Box>
    </Scroll>
  );
}

/** Which page is shown, of how many. Pressed, it asks for another one. */
function PageNumber({
  number,
  count,
  onJump,
}: {
  number: number;
  count: number;
  onJump: (number: number) => void;
}) {
  const [anchor, setAnchor] = useState<RectCords>();
  const close = () => setAnchor(undefined);

  // The browser itself says which numbers are pages.
  const jump: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    const typed = new FormData(evt.currentTarget).get('page');
    if (!typed) return;
    onJump(Number(typed));
    close();
  };

  return (
    <PopOut
      anchor={anchor}
      align="Center"
      position="Top"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu variant="Surface">
            <Box
              as="form"
              onSubmit={jump}
              direction="Column"
              gap="200"
              style={{ padding: config.space.S200 }}
            >
              <Input
                name="page"
                type="number"
                aria-label="Page Number"
                min={1}
                max={count}
                step={1}
                defaultValue={number}
                size="300"
                variant="Background"
                radii="300"
                outlined
              />
              <Button type="submit" size="300" variant="Primary" radii="300">
                <Text size="B300">Go to Page</Text>
              </Button>
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      <Chip
        variant="SurfaceVariant"
        radii="300"
        aria-pressed={!!anchor}
        onClick={(evt) => setAnchor(evt.currentTarget.getBoundingClientRect())}
      >
        <Text size="B300">{`${number}/${count}`}</Text>
      </Chip>
    </PopOut>
  );
}

/** Makes the pages larger or smaller; it is lit while they are. */
function ZoomButton({
  label,
  lit,
  onClick,
}: {
  label: 'In' | 'Out';
  lit: boolean;
  onClick: () => void;
}) {
  return (
    <IconButton
      variant={lit ? 'Success' : 'SurfaceVariant'}
      outlined={lit}
      size="300"
      radii="Pill"
      onClick={onClick}
      aria-label={`Zoom ${label}`}
    >
      <Icon size="50" src={label === 'In' ? Icons.Plus : Icons.Minus} />
    </IconButton>
  );
}

/** Saves the file under its name, and says why where that did not work. */
const useSave = (file: Blob, name: string) => {
  const saving = useRef(false);
  const [fault, setFault] = useState<string>();
  const save = async () => {
    if (saving.current) return;
    saving.current = true;
    setFault(undefined);
    try {
      await saveFile(file, name);
    } catch (error) {
      setFault(error instanceof Error ? error.message : String(error));
    } finally {
      saving.current = false;
    }
  };
  return { save, fault };
};

export type PdfViewerProps = {
  name: string;
  file: Blob;
  requestClose: () => void;
};

/** Reads a PDF page by page. */
export const PdfViewer = as<'div', PdfViewerProps>(
  ({ className, name, file, requestClose, ...props }, ref) => {
    const [reading, readAgain] = usePdf(file);
    const { save, fault } = useSave(file, name);
    const [number, setNumber] = useState(1);
    const { zoom, zoomIn, zoomOut, setZoom } = useZoom(0.2);

    const renderPages = (): ReactNode => {
      if (reading.state === 'read') return <Page pdf={reading.pdf} number={number} zoom={zoom} />;
      if (reading.state === 'reading') return <Spinner variant="Secondary" size="600" />;
      if (reading.locked) {
        return <Text>This PDF requires a password. Download it and open it in a PDF reader.</Text>;
      }
      return (
        <>
          <Text>Couldn’t open this PDF</Text>
          <Button
            variant="Critical"
            fill="Soft"
            size="300"
            radii="300"
            onClick={readAgain}
            before={<Icon size="50" src={Icons.Warning} />}
          >
            <Text size="B300">Retry</Text>
          </Button>
        </>
      );
    };

    const renderFooter = ({ numPages: count }: Pdf) => {
      const turn = (by: 1 | -1) => {
        const to = number + by;
        const there = to >= 1 && to <= count;
        return { 'aria-disabled': !there, onClick: () => there && setNumber(to) };
      };
      return (
        <Header as="footer" className={css.Bar} size="400">
          <Chip
            variant="Secondary"
            radii="300"
            before={<Icon size="50" src={Icons.ChevronLeft} />}
            {...turn(-1)}
          >
            <Text size="B300">Previous</Text>
          </Chip>
          <Box grow="Yes" alignItems="Center" justifyContent="Center">
            <PageNumber number={number} count={count} onJump={setNumber} />
          </Box>
          <Chip
            variant="Primary"
            radii="300"
            after={<Icon size="50" src={Icons.ChevronRight} />}
            {...turn(1)}
          >
            <Text size="B300">Next</Text>
          </Chip>
        </Header>
      );
    };

    return (
      <Box className={classNames(css.PdfViewer, className)} direction="Column" {...props} ref={ref}>
        <Header className={css.Bar} size="400">
          <div className={css.WhichFile}>
            <IconButton aria-label="Close" onClick={requestClose} size="300" radii="300">
              <Icon size="50" src={Icons.ArrowLeft} />
            </IconButton>
            <Text truncate size="T300">
              {name}
            </Text>
          </div>
          <div className={css.Tools}>
            <ZoomButton label="Out" lit={zoom < 1} onClick={zoomOut} />
            <Chip variant="SurfaceVariant" radii="Pill" onClick={() => setZoom(zoom === 1 ? 2 : 1)}>
              <Text size="B300">{`${Math.round(zoom * 100)}%`}</Text>
            </Chip>
            <ZoomButton label="In" lit={zoom > 1} onClick={zoomIn} />
            <Chip
              variant="Primary"
              radii="300"
              onClick={save}
              before={<Icon size="50" src={Icons.Download} />}
            >
              <Text size="B300">Download</Text>
            </Chip>
          </div>
        </Header>
        {fault !== undefined && (
          <Text className={css.NotSaved} size="T200" align="Center" data-testid="pdf-not-saved">
            <b>{fault}</b> Try downloading the PDF again.
          </Text>
        )}
        <Box grow="Yes" direction="Column" alignItems="Center" justifyContent="Center" gap="200">
          {renderPages()}
        </Box>
        {reading.state === 'read' && renderFooter(reading.pdf)}
      </Box>
    );
  }
);
