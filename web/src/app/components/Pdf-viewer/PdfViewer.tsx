import React, {
  FormEventHandler,
  ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import FocusTrap from 'focus-trap-react';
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
  color,
  config,
} from 'folds';
import { PopOut } from '../popout';
import { useZoom } from '../../hooks/useZoom';
import { Pdf, drawPdfPage, isLockedPdf, readPdf } from '../../plugins/pdfjs-dist';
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

/** Words in the place of a page. */
function Said({ children, below }: { children: ReactNode; below?: ReactNode }) {
  return (
    <Box
      direction="Column"
      alignItems="Center"
      justifyContent="Center"
      gap="300"
      style={{ minHeight: '100%', padding: config.space.S400 }}
    >
      <Text role="status" align="Center">
        {children}
      </Text>
      {below}
    </Box>
  );
}

/** One page. The one before stays until it is drawn, or known to be damaged. */
function Page({ pdf, number, zoom }: { pdf: Pdf; number: number; zoom: number }) {
  const sheet = useRef<HTMLDivElement>(null);
  const [damaged, setDamaged] = useState<number>();

  useEffect(() => {
    const drawing = new AbortController();
    drawPdfPage(pdf, number, zoom, drawing.signal).then(
      (canvas) => {
        if (drawing.signal.aborted) return;
        setDamaged(undefined);
        sheet.current?.replaceChildren(canvas);
      },
      () => {
        if (drawing.signal.aborted) return;
        sheet.current?.replaceChildren();
        setDamaged(number);
      }
    );
    return () => drawing.abort();
  }, [pdf, number, zoom]);

  return (
    <>
      <div
        ref={sheet}
        className={css.PdfViewerSheet}
        role="img"
        aria-label={`Page ${number}`}
        style={damaged === undefined ? undefined : { display: 'none' }}
      />
      {damaged !== undefined && <Said>This page could not be shown.</Said>}
    </>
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

  const jump: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    const typed = Number(new FormData(evt.currentTarget).get('page') || NaN);
    // Another number can be typed for one that is no page.
    if (!Number.isInteger(typed) || typed < 1 || typed > count) return;
    onJump(typed);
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
            onDeactivate: close,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu variant="Surface">
            <Box
              as="form"
              noValidate
              onSubmit={jump}
              direction="Column"
              gap="200"
              style={{ padding: config.space.S200 }}
            >
              <Input
                className={css.PdfPageField}
                name="page"
                type="number"
                aria-label="Page Number"
                placeholder="Page Number"
                min={1}
                max={count}
                step={1}
                defaultValue={number}
                size="300"
                variant="Background"
                radii="300"
                autoFocus
              />
              <Button type="submit" size="300" variant="Primary" radii="300">
                <Text size="B300">Jump To Page</Text>
              </Button>
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      <Chip
        variant="SurfaceVariant"
        radii="300"
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        onClick={(evt) => setAnchor(anchor ? undefined : evt.currentTarget.getBoundingClientRect())}
      >
        <Text size="B300">{`${number}/${count}`}</Text>
      </Chip>
    </PopOut>
  );
}

export type PdfViewerProps = {
  name: string;
  file: Blob;
  onDownload: () => void;
  requestClose: () => void;
};

/** Reads a PDF page by page. */
export const PdfViewer = as<'div', PdfViewerProps>(
  ({ className, name, file, onDownload, requestClose, ...props }, ref) => {
    const [reading, readAgain] = usePdf(file);
    const [number, setNumber] = useState(1);
    const { zoom, zoomIn, zoomOut, setZoom } = useZoom(0.2);
    const count = reading.state === 'read' ? reading.pdf.numPages : 0;

    const step = (label: string, to: number) => {
      const there = to >= 1 && to <= count;
      return (
        <Chip
          variant="Primary"
          radii="300"
          aria-disabled={!there}
          onClick={() => there && setNumber(to)}
        >
          <Text size="B300">{label}</Text>
        </Chip>
      );
    };

    return (
      <Box className={classNames(css.PdfViewer, className)} direction="Column" {...props} ref={ref}>
        <Header className={css.PdfViewerHeader} size="400">
          <Box grow="Yes" alignItems="Center" gap="200" style={{ minWidth: 0 }}>
            <IconButton size="300" radii="300" onClick={requestClose} aria-label="Close">
              <Icon size="50" src={Icons.ArrowLeft} />
            </IconButton>
            <Text size="T300" truncate>
              {name}
            </Text>
          </Box>
          <Box shrink="No" alignItems="Center" gap="200">
            <IconButton size="300" radii="300" onClick={zoomOut} aria-label="Zoom Out">
              <Icon size="50" src={Icons.Minus} />
            </IconButton>
            <Chip variant="SurfaceVariant" radii="300" onClick={() => setZoom(zoom === 1 ? 2 : 1)}>
              <Text size="B300">{`${Math.round(zoom * 100)}%`}</Text>
            </Chip>
            <IconButton size="300" radii="300" onClick={zoomIn} aria-label="Zoom In">
              <Icon size="50" src={Icons.Plus} />
            </IconButton>
            <Chip
              variant="Primary"
              radii="300"
              onClick={onDownload}
              before={<Icon size="50" src={Icons.Download} />}
            >
              <Text size="B300">Download</Text>
            </Chip>
          </Box>
        </Header>

        <Box grow="Yes" className={css.PdfViewerContent}>
          <Scroll
            direction="Both"
            size="300"
            variant="Background"
            visibility="Hover"
            hideTrack
            tabIndex={0}
          >
            {reading.state === 'read' && <Page pdf={reading.pdf} number={number} zoom={zoom} />}
            {reading.state === 'reading' && (
              <Box alignItems="Center" justifyContent="Center" style={{ minHeight: '100%' }}>
                <Spinner variant="Secondary" size="600" />
              </Box>
            )}
            {reading.state === 'failed' && reading.locked && (
              <Said>This PDF is locked with a password. Download it to open it.</Said>
            )}
            {reading.state === 'failed' && !reading.locked && (
              <Said
                below={
                  <Button
                    variant="Critical"
                    fill="Soft"
                    size="300"
                    radii="300"
                    outlined
                    onClick={readAgain}
                    before={<Icon size="50" src={Icons.Warning} filled />}
                  >
                    <Text size="B300">Retry</Text>
                  </Button>
                }
              >
                <span style={{ color: color.Critical.Main }}>Failed to load PDF</span>
              </Said>
            )}
          </Scroll>
        </Box>

        {count > 0 && (
          <Header as="footer" className={css.PdfViewerFooter} size="400">
            <Box grow="Yes" alignItems="Center" justifyContent="Center" gap="300">
              {step('Previous', number - 1)}
              <PageNumber number={number} count={count} onJump={setNumber} />
              {step('Next', number + 1)}
            </Box>
          </Header>
        )}
      </Box>
    );
  }
);
