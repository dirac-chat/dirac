/* eslint-disable jsx-a11y/no-noninteractive-element-interactions */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { ParseResult } from '@character-foundry/character-foundry/loader';
import classNames from 'classnames';
import {
  Box,
  Checkbox,
  Chip,
  Header,
  Icon,
  IconButton,
  Icons,
  Spinner,
  Text,
  as,
  type IconSrc,
} from 'folds';
import * as css from './ImageViewer.css';
import { useZoom } from '../../hooks/useZoom';
import { usePan } from '../../hooks/usePan';
import type { Pan } from '../../hooks/usePan';
import { useMediaDownload } from '../../hooks/useMediaDownload';
import { bytesToSize } from '../../utils/common';
import { copyToClipboard } from '../../utils/dom';
import { isWebKit } from '../../utils/user-agent';
import { useSetting, useTimeZone } from '../../state/hooks/settings';
import { TimeZone, timeDateAndTime } from '../../utils/time';
import { ImageViewerMetadataPanelTab, settingsAtom } from '../../state/settings';
import type { GenerationMetadataSummary } from './generationMetadata';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { galleryItemBlurred, tilesToRelease } from './galleryThumbnails';
import type {
  ImageViewerGalleryItem,
  ImageViewerMetadata,
  ImageViewerProps,
  ImageViewerResolvedImage,
} from './types';

export type {
  ImageViewerGalleryItem,
  ImageViewerMetadata,
  ImageViewerProps,
  ImageViewerResolvedImage,
};

const GALLERY_ITEM_WIDTH = 96;
const GALLERY_ITEM_HEIGHT = 64;
// Taller thumbnails on touch devices — the strip is the primary way to switch
// images there, so the larger tap target is worth the extra height. Width (and
// thus the horizontal virtualizer) is unchanged; only the item box grows, and
// thumbnails are object-fit: cover so they don't distort.
const GALLERY_ITEM_HEIGHT_COMPACT = 96;
const GALLERY_ITEM_GAP = 8;
const GALLERY_ITEM_SIZE = GALLERY_ITEM_WIDTH + GALLERY_ITEM_GAP;
const METADATA_ROW_PREVIEW_LIMIT = 700;
const RAW_METADATA_ROW_PREVIEW_LIMIT = 64;
const IMAGE_VIEWER_MIN_ZOOM = 0.1;
const IMAGE_VIEWER_MAX_ZOOM = 5;
const IMAGE_VIEWER_COMPACT_CONTROLS_QUERY = '(max-width: 750px), (hover: none), (pointer: coarse)';
const TOUCH_SWIPE_DISTANCE = 60;
const TOUCH_SWIPE_AXIS_RATIO = 1.35;
const COMPACT_GENERATION_ROW_KEYS = new Set(['raw', 'promptGraph', 'workflow']);
const copyFieldIcon: IconSrc = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" fill="none">
    <rect x="9" y="8" width="11" height="12" rx="2" stroke="currentColor" strokeWidth="1.8" />
    <rect x="4" y="3" width="11" height="12" rx="2" stroke="currentColor" strokeWidth="1.8" />
  </svg>
);

const formatDimensions = (width?: number, height?: number): string | undefined => {
  if (typeof width !== 'number' || typeof height !== 'number') return undefined;
  return `${width} x ${height}`;
};

// In the date and time formats and the zone chosen in Settings > General.
const formatTimestamp = (
  timestamp: number | undefined,
  dateFormatString: string,
  hour24Clock: boolean,
  zone: TimeZone
): string | undefined => {
  if (typeof timestamp !== 'number') return undefined;
  return timeDateAndTime(timestamp, dateFormatString, hour24Clock, zone);
};

const getCardText = (value: string | null | undefined): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const getMetadataRowValue = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  return value;
};

type GalleryThumbnailState = {
  status: 'loading' | 'ready' | 'error';
  src?: string;
  ownedSrc?: boolean;
};

type CharacterCardSummary = {
  spec: string;
  specVersion: string;
  sourceFormat: string;
  containerFormat: string;
  name: string;
  creator?: string;
  characterVersion?: string;
  description?: string;
  personality?: string;
  scenario?: string;
  firstMessage?: string;
  messageExample?: string;
  creatorNotes?: string;
  systemPrompt?: string;
  postHistoryInstructions?: string;
  tags: string[];
  alternateGreetingCount: number;
  groupGreetingCount: number;
  lorebookEntryCount: number;
  warnings: string[];
};

type CharacterCardState =
  | {
      status: 'idle' | 'loading' | 'not-card';
    }
  | {
      status: 'error';
      message: string;
    }
  | {
      status: 'ready';
      summary: CharacterCardSummary;
    };

type GenerationMetadataState =
  | {
      status: 'idle' | 'loading' | 'not-found';
    }
  | {
      status: 'error';
      message: string;
    }
  | {
      status: 'ready';
      summary: GenerationMetadataSummary;
    };

type ImageViewerMetadataRow = {
  key: string;
  label: string;
  value: string;
};

type RenderInlineTextArgs = {
  text: string;
  keyPrefix: string;
};

type MetadataValueContentProps = {
  rowId: string;
  value: string;
  expanded: boolean;
  previewLimit?: number;
  onToggleExpand: (rowId: string) => void;
};

type MetadataFieldItemProps = {
  rowId: string;
  label: string;
  value: string;
  expanded: boolean;
  onToggleExpand: (rowId: string) => void;
  onCopy: (rowId: string, value: string) => void;
  copied: boolean;
  previewLimit?: number;
};

type TouchPoint = {
  x: number;
  y: number;
};

type TouchGestureState =
  | {
      mode: 'swipe' | 'pan';
      start: TouchPoint;
      last: TouchPoint;
    }
  | {
      mode: 'pinch';
      startDistance: number;
      /** The point of the picture between the fingers, from its middle, in its own pixels. */
      held: TouchPoint;
      startZoom: number;
    };

/**
 * Bind a `wheel` listener natively with `{ passive: false }` so it can
 * `preventDefault()`. React's `onWheel` is delivered through a passive root
 * listener (React 17+), where preventDefault is silently ignored and the
 * browser logs "Unable to preventDefault inside passive event listener
 * invocation". The latest handler is read through a ref so the listener is
 * only re-bound when the element (or `enabled`) changes, not on every render.
 */
const useNonPassiveWheel = (
  ref: React.RefObject<HTMLElement | null>,
  handler: (event: WheelEvent) => void,
  enabled: boolean
) => {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useEffect(() => {
    const el = enabled ? ref.current : null;
    if (!el) return undefined;
    const listener = (event: WheelEvent) => handlerRef.current(event);
    el.addEventListener('wheel', listener, { passive: false });
    return () => el.removeEventListener('wheel', listener);
  }, [ref, enabled]);
};

/** What WebKit tells of a pinch: on a touchpad alone, of fingers on glass beside their touches. */
type PinchEvent = UIEvent & {
  /** How far apart the fingers are, as a multiple of how far they were. */
  scale: number;
  clientX: number;
  clientY: number;
};

const PINCH_EVENTS = ['gesturestart', 'gesturechange', 'gestureend'];

/** How far a wheel or a touchpad goes for one step of the zoom, in pixels. */
const WHEEL_STEP = 50;
/** The same for two fingers drawn apart on a touchpad, which tell of less. */
const PINCH_STEP = 8;

/** Steps of the wheel within this time of each other are shown at once in WebKit. */
const WHEEL_REST_MS = 150;

/** How far a wheel was turned, in pixels: some browsers count lines or pages. */
const wheelWay = ({ deltaY, deltaMode }: WheelEvent): number =>
  deltaY * ([1, 33, 400][deltaMode] ?? 1);

const getTouchPoint = (touch: React.Touch): TouchPoint => ({
  x: touch.clientX,
  y: touch.clientY,
});

const getTouchCenter = (firstTouch: React.Touch, secondTouch: React.Touch): TouchPoint => ({
  x: (firstTouch.clientX + secondTouch.clientX) / 2,
  y: (firstTouch.clientY + secondTouch.clientY) / 2,
});

const getTouchDistance = (firstTouch: React.Touch, secondTouch: React.Touch): number => {
  const deltaX = firstTouch.clientX - secondTouch.clientX;
  const deltaY = firstTouch.clientY - secondTouch.clientY;
  return Math.hypot(deltaX, deltaY);
};

const clampImageViewerZoom = (value: number): number =>
  Math.min(IMAGE_VIEWER_MAX_ZOOM, Math.max(IMAGE_VIEWER_MIN_ZOOM, value));

const renderInlineCodeText = ({ text, keyPrefix }: RenderInlineTextArgs): React.ReactNode[] => {
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  let part = 0;

  while (cursor < text.length) {
    const codeStart = text.indexOf('`', cursor);
    if (codeStart === -1) {
      const plain = text.slice(cursor);
      if (plain) nodes.push(<span key={`${keyPrefix}-plain-${part}`}>{plain}</span>);
      break;
    }

    if (codeStart > cursor) {
      nodes.push(<span key={`${keyPrefix}-plain-${part}`}>{text.slice(cursor, codeStart)}</span>);
      part += 1;
    }

    const codeEnd = text.indexOf('`', codeStart + 1);
    if (codeEnd === -1) {
      nodes.push(<span key={`${keyPrefix}-plain-${part}`}>{text.slice(codeStart)}</span>);
      break;
    }

    const inlineCode = text.slice(codeStart + 1, codeEnd);
    nodes.push(
      <code key={`${keyPrefix}-code-${part}`} className={css.ImageViewerMetaInlineCode}>
        {inlineCode}
      </code>
    );
    part += 1;
    cursor = codeEnd + 1;
  }

  return nodes;
};

const renderMetadataValueText = (text: string, keyPrefix: string): React.ReactNode[] => {
  const nodes: React.ReactNode[] = [];
  const blockRegex = /```([^\n`]*)\n?([\s\S]*?)```/g;

  let cursor = 0;
  let block = 0;

  let match: RegExpExecArray | null = blockRegex.exec(text);
  while (match) {
    const [matchedText, languageRaw, codeBody] = match;
    if (match.index > cursor) {
      nodes.push(
        <span key={`${keyPrefix}-text-${block}`} className={css.ImageViewerMetaInlineContainer}>
          {renderInlineCodeText({
            text: text.slice(cursor, match.index),
            keyPrefix: `${keyPrefix}-inline-${block}`,
          })}
        </span>
      );
    }

    const language = languageRaw?.trim();
    nodes.push(
      <span key={`${keyPrefix}-block-${block}`} className={css.ImageViewerMetaCodeBlock}>
        {language && <span className={css.ImageViewerMetaCodeBlockLang}>{language}</span>}
        <code className={css.ImageViewerMetaCodeBlockCode}>{codeBody}</code>
      </span>
    );

    cursor = match.index + matchedText.length;
    block += 1;
    match = blockRegex.exec(text);
  }

  if (cursor < text.length) {
    nodes.push(
      <span key={`${keyPrefix}-text-tail`} className={css.ImageViewerMetaInlineContainer}>
        {renderInlineCodeText({
          text: text.slice(cursor),
          keyPrefix: `${keyPrefix}-inline-tail`,
        })}
      </span>
    );
  }

  return nodes;
};

function MetadataValueContent({
  rowId,
  value,
  expanded,
  previewLimit = METADATA_ROW_PREVIEW_LIMIT,
  onToggleExpand,
}: MetadataValueContentProps) {
  const isTruncated = value.length > previewLimit;
  const renderedText =
    isTruncated && !expanded ? `${value.slice(0, previewLimit).trimEnd()}...` : value;

  return (
    <Box direction="Column" gap="100">
      <div className={css.ImageViewerMetaValue}>{renderMetadataValueText(renderedText, rowId)}</div>
      {isTruncated && (
        <button
          className={css.ImageViewerMetaExpandButton}
          type="button"
          onClick={() => onToggleExpand(rowId)}
        >
          {expanded ? 'Show less' : 'Read more'}
        </button>
      )}
    </Box>
  );
}

function MetadataFieldItem({
  rowId,
  label,
  value,
  expanded,
  onToggleExpand,
  onCopy,
  copied,
  previewLimit,
}: MetadataFieldItemProps) {
  return (
    <div className={css.ImageViewerMetaListItem}>
      <Box
        className={css.ImageViewerMetaLabelRow}
        alignItems="Center"
        justifyContent="SpaceBetween"
      >
        <Text className={css.ImageViewerMetaLabel} size="T200">
          {label}
        </Text>
        <IconButton
          className={classNames(
            css.ImageViewerMetaCopyButton,
            copied && css.ImageViewerMetaCopyButtonSuccess
          )}
          size="300"
          variant="SurfaceVariant"
          fill="None"
          radii="300"
          onClick={() => onCopy(rowId, value)}
          aria-label={copied ? `Copied ${label}` : `Copy ${label}`}
          title={copied ? `Copied ${label}` : `Copy ${label}`}
        >
          <Icon size="50" src={copied ? Icons.Check : copyFieldIcon} />
        </IconButton>
      </Box>
      <MetadataValueContent
        rowId={rowId}
        value={value}
        expanded={expanded}
        previewLimit={previewLimit}
        onToggleExpand={onToggleExpand}
      />
    </div>
  );
}

const summarizeCharacterCard = (result: ParseResult): CharacterCardSummary => {
  const { card, spec, sourceFormat, containerFormat, warnings } = result;
  const characterBook = card.data.character_book;
  const tags = Array.isArray(card.data.tags)
    ? card.data.tags.filter(
        (tag): tag is string => typeof tag === 'string' && tag.trim().length > 0
      )
    : [];

  return {
    spec,
    specVersion: card.spec_version,
    sourceFormat,
    containerFormat,
    name: getCardText(card.data.name) ?? 'Unnamed Character',
    creator: getCardText(card.data.creator),
    characterVersion: getCardText(card.data.character_version),
    description: getCardText(card.data.description),
    personality: getCardText(card.data.personality ?? undefined),
    scenario: getCardText(card.data.scenario),
    firstMessage: getCardText(card.data.first_mes),
    messageExample: getCardText(card.data.mes_example ?? undefined),
    creatorNotes: getCardText(card.data.creator_notes),
    systemPrompt: getCardText(card.data.system_prompt),
    postHistoryInstructions: getCardText(card.data.post_history_instructions),
    tags,
    alternateGreetingCount: Array.isArray(card.data.alternate_greetings)
      ? card.data.alternate_greetings.length
      : 0,
    groupGreetingCount: Array.isArray(card.data.group_only_greetings)
      ? card.data.group_only_greetings.length
      : 0,
    lorebookEntryCount:
      characterBook && Array.isArray(characterBook.entries) ? characterBook.entries.length : 0,
    warnings: warnings ?? [],
  };
};

export const ImageViewer = as<'div', ImageViewerProps>(
  (
    {
      className,
      alt,
      src,
      requestClose,
      metadata,
      canNavigatePrev,
      canNavigateNext,
      onNavigatePrev,
      onNavigateNext,
      navigationBusy,
      imageLoading,
      loadFailed,
      onRetry,
      galleryItems,
      galleryCurrentId,
      onGalleryItemSelect,
      onGalleryItemReveal,
      downloadUrls,
      original,
      ...props
    },
    ref
  ) => {
    useModalHistoryClose('image-viewer', requestClose);
    const [showThumbnailGallery, setShowThumbnailGallery] = useSetting(
      settingsAtom,
      'imageViewerThumbnailGallery'
    );
    const [showMetadataPanel, setShowMetadataPanel] = useSetting(
      settingsAtom,
      'imageViewerInfoPanel'
    );
    const [preferredMetadataTab, setPreferredMetadataTab] = useSetting(
      settingsAtom,
      'imageViewerMetadataPanelTab'
    );
    const [autoLoadExtraMetadata, setAutoLoadExtraMetadata] = useSetting(
      settingsAtom,
      'imageViewerAutoLoadExtraMetadata'
    );
    const startDownload = useMediaDownload();
    const compactControls = useMediaQuery(IMAGE_VIEWER_COMPACT_CONTROLS_QUERY);
    const galleryItemHeight = compactControls ? GALLERY_ITEM_HEIGHT_COMPACT : GALLERY_ITEM_HEIGHT;
    const { zoom, zoomIn, zoomOut, setZoom } = useZoom(0.2);
    // Fingers on the picture, or a pinch on a touchpad: it goes where they go, at once.
    const [touched, setTouched] = useState(false);
    // The wheel or a touchpad turns on before the last step is shown.
    const [hurried, setHurried] = useState(false);
    const { pan, setPan, cursor, onMouseDown } = usePan(zoom, touched);
    // What is shown, also between a movement and its render.
    const viewRef = useRef({ zoom, pan });
    viewRef.current = { zoom, pan };
    const showView = useCallback(
      (next: { zoom: number; pan: Pan }) => {
        viewRef.current = next;
        setZoom(next.zoom);
        setPan(next.pan);
      },
      [setZoom, setPan]
    );
    // Another picture is shown whole, wherever the one before was looked at.
    useLayoutEffect(() => {
      setZoom(1);
      setPan({ translateX: 0, translateY: 0 });
    }, [src, setZoom, setPan]);
    // The file that came and is no picture the browser can show.
    const [brokenSrc, setBrokenSrc] = useState<string>();
    const broken = src !== undefined && src === brokenSrc;
    const [hoveredNavEdge, setHoveredNavEdge] = useState<'left' | 'right' | null>(null);
    const [busyNavEdge, setBusyNavEdge] = useState<'left' | 'right' | null>(null);
    const [thumbnailStateMap, setThumbnailStateMap] = useState<
      Record<string, GalleryThumbnailState>
    >({});
    const thumbnailStateRef = useRef(thumbnailStateMap);
    thumbnailStateRef.current = thumbnailStateMap;
    // The load under way for each tile; a load no longer here is let go.
    const thumbnailLoadRef = useRef<Map<string, AbortController>>(new Map());
    const thumbnailObjectUrlsRef = useRef<Map<string, string>>(new Map());
    const characterCardCacheRef = useRef<Map<string, CharacterCardSummary | null>>(new Map());
    const generationMetadataCacheRef = useRef<Map<string, GenerationMetadataSummary | null>>(
      new Map()
    );
    const extraMetadataDataLoadRef = useRef<Map<string, Promise<Uint8Array>>>(new Map());
    const characterCardLoadSeqRef = useRef(0);
    const generationMetadataLoadSeqRef = useRef(0);
    const galleryScrollRef = useRef<HTMLDivElement>(null);
    const mainContentRef = useRef<HTMLDivElement>(null);
    const touchGestureRef = useRef<TouchGestureState | null>(null);
    const galleryList = useMemo(() => galleryItems ?? [], [galleryItems]);
    const galleryVisible = showThumbnailGallery && galleryList.length > 0 && !!onGalleryItemSelect;
    const galleryCurrentIndex = useMemo(
      () => (galleryCurrentId ? galleryList.findIndex((item) => item.id === galleryCurrentId) : -1),
      [galleryCurrentId, galleryList]
    );
    // The image the viewer was opened on is revealed by definition (you reveal a
    // spoiler in the timeline before you can click through to it). Images reached
    // afterward via navigation/gallery stay gated until explicitly revealed.
    // `galleryItems[].spoiler` already reflects reveals recorded before the
    // viewer opened; this set covers reveals made inside it, which are also
    // reported to the host so the timeline agrees once the viewer closes.
    const [revealedIds, setRevealedIds] = useState<Set<string>>(
      () => new Set(galleryCurrentId ? [galleryCurrentId] : [])
    );
    const currentGalleryItem =
      galleryCurrentIndex >= 0 ? galleryList[galleryCurrentIndex] : undefined;
    // A host that records reveals decides alone (see `galleryItemBlurred`).
    const hostReveals = !!onGalleryItemReveal;
    const currentSpoilered = galleryItemBlurred(currentGalleryItem, revealedIds, hostReveals);
    const revealCurrentSpoiler = useCallback(() => {
      const id = galleryCurrentId;
      if (!id) return;
      setRevealedIds((prev) => {
        if (prev.has(id)) return prev;
        const next = new Set(prev);
        next.add(id);
        return next;
      });
      onGalleryItemReveal?.(id);
    }, [galleryCurrentId, onGalleryItemReveal]);
    const metadataPanelVisible = showMetadataPanel;
    const characterCardCacheKey = metadata?.eventId ?? src ?? '';
    const generationMetadataCacheKey = metadata?.eventId ?? src ?? '';
    const [characterCardState, setCharacterCardState] = useState<CharacterCardState>({
      status: 'idle',
    });
    const [generationMetadataState, setGenerationMetadataState] = useState<GenerationMetadataState>(
      {
        status: 'idle',
      }
    );
    const [expandedMetadataRows, setExpandedMetadataRows] = useState<Record<string, boolean>>({});
    const [copiedMetadataRows, setCopiedMetadataRows] = useState<Record<string, boolean>>({});
    const copyFeedbackTimeoutRef = useRef<Map<string, number>>(new Map());
    const showGenerationMetadataTab = generationMetadataState.status === 'ready';
    const showCharacterCardTab = characterCardState.status === 'ready';
    const extraMetadataLoading =
      characterCardState.status === 'loading' || generationMetadataState.status === 'loading';
    let activeMetadataTab: ImageViewerMetadataPanelTab = 'metadata';
    if (preferredMetadataTab === 'character-card' && showCharacterCardTab) {
      activeMetadataTab = 'character-card';
    } else if (preferredMetadataTab === 'generation-metadata' && showGenerationMetadataTab) {
      activeMetadataTab = 'generation-metadata';
    }
    const handleToggleExpandedMetadataRow = useCallback((rowId: string) => {
      setExpandedMetadataRows((current) => ({
        ...current,
        [rowId]: !current[rowId],
      }));
    }, []);

    useEffect(
      () => () => {
        copyFeedbackTimeoutRef.current.forEach((timeoutId) => window.clearTimeout(timeoutId));
        copyFeedbackTimeoutRef.current.clear();
      },
      []
    );

    useEffect(() => {
      copyFeedbackTimeoutRef.current.forEach((timeoutId) => window.clearTimeout(timeoutId));
      copyFeedbackTimeoutRef.current.clear();
      setCopiedMetadataRows({});
    }, [characterCardCacheKey]);

    const handleCopyMetadataFieldValue = useCallback(async (rowId: string, value: string) => {
      if (!(await copyToClipboard(value))) return;
      setCopiedMetadataRows((current) => ({
        ...current,
        [rowId]: true,
      }));

      const existingTimeout = copyFeedbackTimeoutRef.current.get(rowId);
      if (existingTimeout !== undefined) window.clearTimeout(existingTimeout);

      const timeoutId = window.setTimeout(() => {
        setCopiedMetadataRows((current) => {
          if (!current[rowId]) return current;
          const next = { ...current };
          delete next[rowId];
          return next;
        });
        copyFeedbackTimeoutRef.current.delete(rowId);
      }, 1200);

      copyFeedbackTimeoutRef.current.set(rowId, timeoutId);
    }, []);
    const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
    const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
    const timeZone = useTimeZone();
    const metadataRows = useMemo(() => {
      if (!metadataPanelVisible) return [];

      const rows: ImageViewerMetadataRow[] = [];
      // `alt` is the event body, which for a captioned media event (MSC2530) is
      // the caption — not a file name. Prefer the real filename for "Name" and
      // surface the caption as its own row so the two are never conflated.
      const filenameValue = getMetadataRowValue(metadata?.filename);
      const captionValue = getMetadataRowValue(alt);
      const nameValue = filenameValue ?? captionValue;
      if (nameValue) {
        rows.push({ key: 'name', label: 'Name', value: nameValue });
      }
      if (captionValue && filenameValue && captionValue !== filenameValue) {
        rows.push({ key: 'caption', label: 'Caption', value: captionValue });
      }
      const sourceValue = getMetadataRowValue(metadata?.sourceUrl ?? src);
      if (sourceValue) {
        rows.push({ key: 'source', label: 'Source', value: sourceValue });
      }
      if (metadata?.mimeType) {
        rows.push({ key: 'mimeType', label: 'MIME Type', value: metadata.mimeType });
      }

      const dimensions = formatDimensions(metadata?.width, metadata?.height);
      if (dimensions) rows.push({ key: 'dimensions', label: 'Dimensions', value: dimensions });

      if (typeof metadata?.sizeBytes === 'number') {
        rows.push({ key: 'size', label: 'File Size', value: bytesToSize(metadata.sizeBytes) });
      }

      if (typeof metadata?.encrypted === 'boolean') {
        rows.push({
          key: 'encrypted',
          label: 'Encrypted',
          value: metadata.encrypted ? 'Yes' : 'No',
        });
      }

      if (metadata?.eventId) {
        rows.push({ key: 'eventId', label: 'Event ID', value: metadata.eventId });
      }

      const sentAt = formatTimestamp(metadata?.sentAt, dateFormatString, hour24Clock, timeZone);
      if (sentAt) rows.push({ key: 'sentAt', label: 'Sent At', value: sentAt });

      const inferredThumbnail =
        metadata &&
        (metadata.thumbnailUrl ||
          metadata.thumbnailMimeType ||
          typeof metadata.thumbnailEncrypted === 'boolean' ||
          typeof metadata.thumbnailWidth === 'number' ||
          typeof metadata.thumbnailHeight === 'number');
      let hasThumbnailValue: 'Yes' | 'No' | 'Unknown' = 'Unknown';
      if (typeof metadata?.hasThumbnail === 'boolean') {
        hasThumbnailValue = metadata.hasThumbnail ? 'Yes' : 'No';
      } else if (inferredThumbnail) {
        hasThumbnailValue = 'Yes';
      } else if (metadata) {
        hasThumbnailValue = 'No';
      }
      rows.push({ key: 'hasThumbnail', label: 'Has Thumbnail', value: hasThumbnailValue });

      if (hasThumbnailValue === 'Yes') {
        if (metadata?.thumbnailMimeType) {
          rows.push({
            key: 'thumbnailMimeType',
            label: 'Thumbnail MIME Type',
            value: metadata.thumbnailMimeType,
          });
        }
        const thumbnailDimensions = formatDimensions(
          metadata?.thumbnailWidth,
          metadata?.thumbnailHeight
        );
        if (thumbnailDimensions) {
          rows.push({
            key: 'thumbnailDimensions',
            label: 'Thumbnail Dimensions',
            value: thumbnailDimensions,
          });
        }
        if (typeof metadata?.thumbnailSizeBytes === 'number') {
          rows.push({
            key: 'thumbnailSize',
            label: 'Thumbnail Size',
            value: bytesToSize(metadata.thumbnailSizeBytes),
          });
        }
        if (typeof metadata?.thumbnailEncrypted === 'boolean') {
          rows.push({
            key: 'thumbnailEncrypted',
            label: 'Thumbnail Encrypted',
            value: metadata.thumbnailEncrypted ? 'Yes' : 'No',
          });
        }
        if (metadata?.thumbnailUrl) {
          rows.push({
            key: 'thumbnailSource',
            label: 'Thumbnail Source',
            value: metadata.thumbnailUrl,
          });
        }
      }

      return rows;
    }, [metadataPanelVisible, alt, src, metadata, dateFormatString, hour24Clock, timeZone]);
    const characterCardRows = useMemo(() => {
      if (characterCardState.status !== 'ready') return [];

      const { summary } = characterCardState;
      const rows: ImageViewerMetadataRow[] = [
        { key: 'cardName', label: 'Character Name', value: summary.name },
        { key: 'spec', label: 'Spec', value: `${summary.spec} (${summary.specVersion})` },
        { key: 'sourceFormat', label: 'Source Format', value: summary.sourceFormat },
        { key: 'containerFormat', label: 'Container Format', value: summary.containerFormat },
      ];

      if (summary.creator) rows.push({ key: 'creator', label: 'Creator', value: summary.creator });
      if (summary.characterVersion) {
        rows.push({
          key: 'characterVersion',
          label: 'Character Version',
          value: summary.characterVersion,
        });
      }
      if (summary.tags.length > 0) {
        rows.push({
          key: 'tags',
          label: 'Tags',
          value: summary.tags.join(', '),
        });
      }
      if (summary.description) {
        rows.push({ key: 'description', label: 'Description', value: summary.description });
      }
      if (summary.personality) {
        rows.push({ key: 'personality', label: 'Personality', value: summary.personality });
      }
      if (summary.scenario)
        rows.push({ key: 'scenario', label: 'Scenario', value: summary.scenario });
      if (summary.firstMessage) {
        rows.push({ key: 'firstMessage', label: 'First Message', value: summary.firstMessage });
      }
      if (summary.messageExample) {
        rows.push({
          key: 'messageExample',
          label: 'Message Example',
          value: summary.messageExample,
        });
      }
      if (summary.creatorNotes) {
        rows.push({ key: 'creatorNotes', label: 'Creator Notes', value: summary.creatorNotes });
      }
      if (summary.systemPrompt) {
        rows.push({ key: 'systemPrompt', label: 'System Prompt', value: summary.systemPrompt });
      }
      if (summary.postHistoryInstructions) {
        rows.push({
          key: 'postHistoryInstructions',
          label: 'Post History Instructions',
          value: summary.postHistoryInstructions,
        });
      }

      rows.push({
        key: 'alternateGreetingCount',
        label: 'Alternate Greetings',
        value: `${summary.alternateGreetingCount}`,
      });
      rows.push({
        key: 'groupGreetingCount',
        label: 'Group Greetings',
        value: `${summary.groupGreetingCount}`,
      });
      rows.push({
        key: 'lorebookEntryCount',
        label: 'Lorebook Entries',
        value: `${summary.lorebookEntryCount}`,
      });

      if (summary.warnings.length > 0) {
        rows.push({
          key: 'warnings',
          label: 'Warnings',
          value: summary.warnings.join('\n'),
        });
      }

      return rows;
    }, [characterCardState]);
    const generationMetadataRows = useMemo(
      () =>
        generationMetadataState.status === 'ready' ? generationMetadataState.summary.rows : [],
      [generationMetadataState]
    );

    const loadCurrentImageMetadataBytes = useCallback(async (): Promise<Uint8Array> => {
      if (!src) {
        throw new Error('Image is still loading.');
      }

      const cachedPromise = extraMetadataDataLoadRef.current.get(characterCardCacheKey);
      if (cachedPromise) return cachedPromise;

      const loadPromise = (async () => {
        const response = await fetch(src);
        if (!response.ok) throw new Error(`Failed to load image data (${response.status})`);
        return new Uint8Array(await response.arrayBuffer());
      })();

      extraMetadataDataLoadRef.current.set(characterCardCacheKey, loadPromise);
      try {
        return await loadPromise;
      } finally {
        if (extraMetadataDataLoadRef.current.get(characterCardCacheKey) === loadPromise) {
          extraMetadataDataLoadRef.current.delete(characterCardCacheKey);
        }
      }
    }, [characterCardCacheKey, src]);

    const ensureCharacterCardData = useCallback(async (): Promise<
      'ready' | 'not-found' | 'error'
    > => {
      const cached = characterCardCacheRef.current.get(characterCardCacheKey);
      if (cached !== undefined) {
        if (cached === null) {
          setCharacterCardState({ status: 'not-card' });
          return 'not-found';
        }
        setCharacterCardState({
          status: 'ready',
          summary: cached,
        });
        return 'ready';
      }

      const currentSeq = characterCardLoadSeqRef.current + 1;
      characterCardLoadSeqRef.current = currentSeq;
      setCharacterCardState({ status: 'loading' });

      let fileData: Uint8Array;
      try {
        fileData = await loadCurrentImageMetadataBytes();
      } catch (error) {
        if (characterCardLoadSeqRef.current !== currentSeq) return 'error';
        setCharacterCardState({
          status: 'error',
          message: error instanceof Error ? error.message : 'Failed to read image data.',
        });
        return 'error';
      }

      try {
        const { parseCardAsync } = await import('@character-foundry/character-foundry/loader');
        const result = await parseCardAsync(fileData, {
          extractAssets: false,
        });
        if (characterCardLoadSeqRef.current !== currentSeq) return 'error';
        const summary = summarizeCharacterCard(result);
        characterCardCacheRef.current.set(characterCardCacheKey, summary);
        setCharacterCardState({
          status: 'ready',
          summary,
        });
        return 'ready';
      } catch {
        if (characterCardLoadSeqRef.current !== currentSeq) return 'error';
        characterCardCacheRef.current.set(characterCardCacheKey, null);
        setCharacterCardState({ status: 'not-card' });
        return 'not-found';
      }
    }, [characterCardCacheKey, loadCurrentImageMetadataBytes]);

    const ensureGenerationMetadataData = useCallback(async (): Promise<
      'ready' | 'not-found' | 'error'
    > => {
      const cached = generationMetadataCacheRef.current.get(generationMetadataCacheKey);
      if (cached !== undefined) {
        if (cached === null) {
          setGenerationMetadataState({ status: 'not-found' });
          return 'not-found';
        }
        setGenerationMetadataState({
          status: 'ready',
          summary: cached,
        });
        return 'ready';
      }

      const currentSeq = generationMetadataLoadSeqRef.current + 1;
      generationMetadataLoadSeqRef.current = currentSeq;
      setGenerationMetadataState({ status: 'loading' });

      let fileData: Uint8Array;
      try {
        fileData = await loadCurrentImageMetadataBytes();
      } catch (error) {
        if (generationMetadataLoadSeqRef.current !== currentSeq) return 'error';
        setGenerationMetadataState({
          status: 'error',
          message: error instanceof Error ? error.message : 'Failed to read image data.',
        });
        return 'error';
      }

      try {
        const { extractGenerationMetadata } = await import('./generationMetadata');
        const summary = await extractGenerationMetadata(fileData);
        if (generationMetadataLoadSeqRef.current !== currentSeq) return 'error';
        if (!summary) {
          generationMetadataCacheRef.current.set(generationMetadataCacheKey, null);
          setGenerationMetadataState({ status: 'not-found' });
          return 'not-found';
        }
        generationMetadataCacheRef.current.set(generationMetadataCacheKey, summary);
        setGenerationMetadataState({
          status: 'ready',
          summary,
        });
        return 'ready';
      } catch (error) {
        if (generationMetadataLoadSeqRef.current !== currentSeq) return 'error';
        setGenerationMetadataState({
          status: 'error',
          message: error instanceof Error ? error.message : 'Failed to parse generation metadata.',
        });
        return 'error';
      }
    }, [generationMetadataCacheKey, loadCurrentImageMetadataBytes]);

    const handleLoadExtraMetadata = useCallback(async () => {
      if (!src) return;
      await Promise.all([ensureCharacterCardData(), ensureGenerationMetadataData()]);
    }, [ensureCharacterCardData, ensureGenerationMetadataData, src]);
    const handleEnableAutoLoadExtraMetadata = useCallback(() => {
      setAutoLoadExtraMetadata(true);
      if (src) {
        handleLoadExtraMetadata();
      }
    }, [setAutoLoadExtraMetadata, handleLoadExtraMetadata, src]);

    useEffect(() => {
      const cachedCharacter = characterCardCacheRef.current.get(characterCardCacheKey);
      if (cachedCharacter === undefined) {
        setCharacterCardState({ status: 'idle' });
      } else if (cachedCharacter === null) {
        setCharacterCardState({ status: 'not-card' });
      } else {
        setCharacterCardState({
          status: 'ready',
          summary: cachedCharacter,
        });
      }

      const cachedGeneration = generationMetadataCacheRef.current.get(generationMetadataCacheKey);
      if (cachedGeneration === undefined) {
        setGenerationMetadataState({ status: 'idle' });
      } else if (cachedGeneration === null) {
        setGenerationMetadataState({ status: 'not-found' });
      } else {
        setGenerationMetadataState({
          status: 'ready',
          summary: cachedGeneration,
        });
      }
    }, [characterCardCacheKey, generationMetadataCacheKey]);

    useEffect(() => {
      setExpandedMetadataRows({});
    }, [characterCardCacheKey, generationMetadataCacheKey]);

    useEffect(() => {
      if (!src) return;
      if (!metadataPanelVisible || !autoLoadExtraMetadata) return;
      if (characterCardState.status === 'loading' || generationMetadataState.status === 'loading') {
        return;
      }
      if (characterCardState.status !== 'idle' && generationMetadataState.status !== 'idle') {
        return;
      }

      handleLoadExtraMetadata();
    }, [
      src,
      metadataPanelVisible,
      autoLoadExtraMetadata,
      characterCardState.status,
      generationMetadataState.status,
      handleLoadExtraMetadata,
    ]);

    const galleryVirtualizer = useVirtualizer({
      count: galleryVisible ? galleryList.length : 0,
      horizontal: true,
      getScrollElement: () => galleryScrollRef.current,
      estimateSize: () => GALLERY_ITEM_SIZE,
      overscan: 3,
    });
    const virtualItems = galleryVirtualizer.getVirtualItems();

    useEffect(
      () => () => {
        characterCardLoadSeqRef.current += 1;
        generationMetadataLoadSeqRef.current += 1;
        extraMetadataDataLoadRef.current.clear();
        thumbnailLoadRef.current.forEach((load) => load.abort());
        thumbnailLoadRef.current.clear();
        thumbnailObjectUrlsRef.current.forEach((objectUrl) => URL.revokeObjectURL(objectUrl));
        thumbnailObjectUrlsRef.current.clear();
      },
      []
    );

    useEffect(() => {
      const validIds = new Set(galleryList.map((item) => item.id));
      thumbnailLoadRef.current.forEach((load, key) => {
        if (validIds.has(key)) return;
        load.abort();
        thumbnailLoadRef.current.delete(key);
      });
      thumbnailObjectUrlsRef.current.forEach((objectUrl, key) => {
        if (validIds.has(key)) return;
        URL.revokeObjectURL(objectUrl);
        thumbnailObjectUrlsRef.current.delete(key);
      });
      setThumbnailStateMap((current) => {
        let changed = false;
        const next: Record<string, GalleryThumbnailState> = {};
        Object.entries(current).forEach(([key, value]) => {
          if (!validIds.has(key)) {
            changed = true;
            return;
          }
          next[key] = value;
        });
        return changed ? next : current;
      });
    }, [galleryList]);

    const ensureGalleryThumbnail = useCallback((item: ImageViewerGalleryItem) => {
      if (item.thumbnailSrc || !item.resolveThumbnail) return;
      if (thumbnailLoadRef.current.has(item.id)) return;
      const current = thumbnailStateRef.current[item.id];
      if (current?.status === 'ready' || current?.status === 'error') return;

      setThumbnailStateMap((state) => ({
        ...state,
        [item.id]: {
          status: 'loading',
        },
      }));

      const load = new AbortController();
      thumbnailLoadRef.current.set(item.id, load);
      const stillWanted = () => thumbnailLoadRef.current.get(item.id) === load;
      item
        .resolveThumbnail(load.signal)
        .then((resolved) => {
          // The tile was scrolled away, or the strip closed, meanwhile.
          if (!stillWanted()) {
            if (resolved?.ownedSrc) URL.revokeObjectURL(resolved.src);
            return;
          }
          if (!resolved) {
            setThumbnailStateMap((state) => ({
              ...state,
              [item.id]: {
                status: 'error',
              },
            }));
            return;
          }

          if (resolved.ownedSrc) {
            const currentObjectUrl = thumbnailObjectUrlsRef.current.get(item.id);
            if (currentObjectUrl && currentObjectUrl !== resolved.src) {
              URL.revokeObjectURL(currentObjectUrl);
            }
            thumbnailObjectUrlsRef.current.set(item.id, resolved.src);
          }

          setThumbnailStateMap((state) => ({
            ...state,
            [item.id]: {
              status: 'ready',
              src: resolved.src,
              ownedSrc: resolved.ownedSrc,
            },
          }));
        })
        .catch(() => {
          if (!stillWanted()) return;
          setThumbnailStateMap((state) => ({
            ...state,
            [item.id]: {
              status: 'error',
            },
          }));
        })
        .finally(() => {
          if (stillWanted()) thumbnailLoadRef.current.delete(item.id);
        });
    }, []);

    // The pictures of tiles scrolled far away are let go, and loaded again
    // when they come back: the strip holds those near what it shows.
    const galleryIndexById = useMemo(
      () => new Map(galleryList.map((item, index) => [item.id, index])),
      [galleryList]
    );
    useEffect(() => {
      if (!galleryVisible || virtualItems.length === 0) return;
      const held = new Map<string, number>();
      const indexOf = (id: string) => galleryIndexById.get(id) ?? -1;
      thumbnailObjectUrlsRef.current.forEach((_, id) => held.set(id, indexOf(id)));
      thumbnailLoadRef.current.forEach((_, id) => held.set(id, indexOf(id)));
      const release = tilesToRelease(
        held,
        virtualItems[0].index,
        virtualItems[virtualItems.length - 1].index
      );
      if (release.length === 0) return;
      release.forEach((id) => {
        thumbnailLoadRef.current.get(id)?.abort();
        thumbnailLoadRef.current.delete(id);
        const objectUrl = thumbnailObjectUrlsRef.current.get(id);
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        thumbnailObjectUrlsRef.current.delete(id);
      });
      setThumbnailStateMap((state) => {
        const next = { ...state };
        release.forEach((id) => {
          delete next[id];
        });
        return next;
      });
    }, [galleryVisible, virtualItems, galleryIndexById]);

    useEffect(() => {
      if (!galleryVisible) return;
      virtualItems.forEach((virtualItem) => {
        const item = galleryList[virtualItem.index];
        if (!item) return;
        // Spoilered items still get their thumbnail loaded — it's rendered
        // blurred (see thumbSpoilered below) until revealed. Skipping the
        // load here would leave the strip with no image at all.
        ensureGalleryThumbnail(item);
      });
    }, [galleryVisible, virtualItems, galleryList, ensureGalleryThumbnail]);

    useEffect(() => {
      if (!galleryVisible || galleryCurrentIndex < 0) return;
      galleryVirtualizer.scrollToIndex(galleryCurrentIndex, {
        align: 'auto',
      });
    }, [galleryVisible, galleryCurrentIndex, galleryVirtualizer, galleryCurrentId]);

    useEffect(() => {
      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        // Leave arrow keys alone when a modifier is held or the user is typing
        // (e.g. into the gallery, a copy field, or any focused control).
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (target.isContentEditable ||
            target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT')
        ) {
          return;
        }
        if (navigationBusy) return;
        if (event.key === 'ArrowLeft' && canNavigatePrev && onNavigatePrev) {
          event.preventDefault();
          setBusyNavEdge('left');
          onNavigatePrev();
        } else if (event.key === 'ArrowRight' && canNavigateNext && onNavigateNext) {
          event.preventDefault();
          setBusyNavEdge('right');
          onNavigateNext();
        }
      };
      window.addEventListener('keydown', handleKeyDown);
      return () => window.removeEventListener('keydown', handleKeyDown);
    }, [canNavigatePrev, canNavigateNext, navigationBusy, onNavigatePrev, onNavigateNext]);

    const handleImageMouseDown: React.MouseEventHandler<HTMLImageElement> = (e) => {
      onMouseDown(e);
    };
    const handleImageDoubleClick: React.MouseEventHandler<HTMLImageElement> = () => {
      setZoom((z) => (z === 1 ? 2 : 1));
    };

    /** From where the middle of the picture is as long as it is not moved. */
    const fromMiddle = (point: TouchPoint): TouchPoint => {
      const box = mainContentRef.current?.getBoundingClientRect();
      if (!box) return { x: 0, y: 0 };
      return { x: point.x - box.left - box.width / 2, y: point.y - box.top - box.height / 2 };
    };

    const beginPinchGesture = (touches: React.TouchList) => {
      const firstTouch = touches[0];
      const secondTouch = touches[1];
      if (!firstTouch || !secondTouch) return;

      const { zoom: startZoom, pan: startPan } = viewRef.current;
      const center = fromMiddle(getTouchCenter(firstTouch, secondTouch));
      touchGestureRef.current = {
        mode: 'pinch',
        startDistance: getTouchDistance(firstTouch, secondTouch),
        held: {
          x: center.x / startZoom - startPan.translateX,
          y: center.y / startZoom - startPan.translateY,
        },
        startZoom,
      };
    };

    // React registers touchstart/touchmove/wheel as *passive* root listeners, so
    // calling preventDefault() from these handlers is a no-op that only logs
    // "Unable to preventDefault inside passive event listener invocation".
    // Native scroll/zoom on the content box is already suppressed by
    // `touch-action: none` in ImageViewerMain, so the touch handlers don't need
    // preventDefault at all; the wheel handlers, which do need to cancel the
    // default, are attached below as native `{ passive: false }` listeners.
    const handleContentTouchStart: React.TouchEventHandler<HTMLDivElement> = (evt) => {
      setTouched(true);
      if (evt.touches.length >= 2) {
        beginPinchGesture(evt.touches);
        return;
      }

      const firstTouch = evt.touches[0];
      if (!firstTouch) return;
      const point = getTouchPoint(firstTouch);
      touchGestureRef.current = {
        mode: viewRef.current.zoom === 1 ? 'swipe' : 'pan',
        start: point,
        last: point,
      };
    };

    const handleContentTouchMove: React.TouchEventHandler<HTMLDivElement> = (evt) => {
      const gesture = touchGestureRef.current;
      if (!gesture) return;

      if (evt.touches.length >= 2) {
        if (gesture.mode !== 'pinch') {
          beginPinchGesture(evt.touches);
          return;
        }

        const firstTouch = evt.touches[0];
        const secondTouch = evt.touches[1];
        if (!firstTouch || !secondTouch || gesture.startDistance === 0) return;

        const nextDistance = getTouchDistance(firstTouch, secondTouch);
        const nextCenter = fromMiddle(getTouchCenter(firstTouch, secondTouch));
        const nextZoom = clampImageViewerZoom(
          gesture.startZoom * (nextDistance / gesture.startDistance)
        );

        showView({
          zoom: nextZoom,
          pan: {
            translateX: nextCenter.x / nextZoom - gesture.held.x,
            translateY: nextCenter.y / nextZoom - gesture.held.y,
          },
        });
        return;
      }

      const firstTouch = evt.touches[0];
      if (!firstTouch) return;

      const point = getTouchPoint(firstTouch);
      if (gesture.mode === 'pan') {
        const { zoom: shownZoom, pan: shownPan } = viewRef.current;
        showView({
          zoom: shownZoom,
          pan: {
            translateX: shownPan.translateX + (point.x - gesture.last.x) / shownZoom,
            translateY: shownPan.translateY + (point.y - gesture.last.y) / shownZoom,
          },
        });
        touchGestureRef.current = {
          ...gesture,
          last: point,
        };
        return;
      }

      if (gesture.mode !== 'swipe') return;
      touchGestureRef.current = {
        ...gesture,
        last: point,
      };
    };

    /** No finger is left. About as large as at first, the picture is so again. */
    const letGo = () => {
      setTouched(false);
      touchGestureRef.current = null;
      const { zoom: shownZoom, pan: shownPan } = viewRef.current;
      if (Math.round(shownZoom * 100) === 100) showView({ zoom: 1, pan: shownPan });
    };

    const handleContentTouchEnd: React.TouchEventHandler<HTMLDivElement> = (evt) => {
      const gesture = touchGestureRef.current;

      if (evt.touches.length >= 2) {
        beginPinchGesture(evt.touches);
        return;
      }

      if (evt.touches.length === 1) {
        // The finger left over from a pinch moves the picture, and does not turn to the next.
        const point = getTouchPoint(evt.touches[0]);
        touchGestureRef.current = { mode: 'pan', start: point, last: point };
        return;
      }

      letGo();
      if (!gesture) return;

      if (gesture.mode !== 'swipe' || navigationBusy) return;

      const deltaX = gesture.last.x - gesture.start.x;
      const deltaY = gesture.last.y - gesture.start.y;
      const isHorizontalSwipe =
        Math.abs(deltaX) >= TOUCH_SWIPE_DISTANCE &&
        Math.abs(deltaX) >= Math.abs(deltaY) * TOUCH_SWIPE_AXIS_RATIO;

      if (!isHorizontalSwipe) return;

      evt.preventDefault();
      if (deltaX < 0 && canNavigateNext) {
        setBusyNavEdge('right');
        onNavigateNext?.();
      } else if (deltaX > 0 && canNavigatePrev) {
        setBusyNavEdge('left');
        onNavigatePrev?.();
      }
    };

    const handleContentTouchCancel: React.TouchEventHandler<HTMLDivElement> = () => {
      letGo();
    };

    /** A pinch on a touchpad: the picture is held where the pointer is. */
    const touchpadPinchRef = useRef<{ startZoom: number; at: TouchPoint; held: TouchPoint }>(
      undefined
    );
    const handlePinchEvent = (event: PinchEvent) => {
      // Else the page is zoomed, or the same is told as turns of the wheel.
      event.preventDefault();
      if (event.type === 'gesturestart') {
        // Fingers on glass are followed by their touches.
        if (touchGestureRef.current) return;
        const { zoom: startZoom, pan: startPan } = viewRef.current;
        const at = fromMiddle({ x: event.clientX, y: event.clientY });
        const held = {
          x: at.x / startZoom - startPan.translateX,
          y: at.y / startZoom - startPan.translateY,
        };
        touchpadPinchRef.current = { startZoom, at, held };
        setTouched(true);
        return;
      }
      const pinch = touchpadPinchRef.current;
      if (!pinch) return;
      if (event.type === 'gestureend' || touchGestureRef.current) {
        touchpadPinchRef.current = undefined;
        if (!touchGestureRef.current) letGo();
        return;
      }
      const nextZoom = clampImageViewerZoom(pinch.startZoom * event.scale);
      showView({
        zoom: nextZoom,
        pan: {
          translateX: pinch.at.x / nextZoom - pinch.held.x,
          translateY: pinch.at.y / nextZoom - pinch.held.y,
        },
      });
    };
    const handlePinchEventRef = useRef(handlePinchEvent);
    handlePinchEventRef.current = handlePinchEvent;
    useEffect(() => {
      const main = mainContentRef.current;
      if (!main) return undefined;
      const listener = (event: Event) => handlePinchEventRef.current(event as PinchEvent);
      PINCH_EVENTS.forEach((type) => main.addEventListener(type, listener, { passive: false }));
      return () => PINCH_EVENTS.forEach((type) => main.removeEventListener(type, listener));
    }, []);

    const wheelRef = useRef<{ way: number; at: number; rest?: number }>({ way: 0, at: 0 });
    useEffect(() => () => window.clearTimeout(wheelRef.current.rest), []);
    const handleWheel = useCallback(
      (e: WheelEvent) => {
        e.preventDefault();
        e.stopPropagation();

        // A mouse's wheel turns by notches, a step of the zoom each. A touchpad
        // tells of every little way, and those are added up to a step.
        const way = wheelWay(e);
        const wheel = wheelRef.current;
        const goesOn = Math.sign(way) === Math.sign(wheel.way) && e.timeStamp - wheel.at < 400;
        wheel.way = goesOn ? wheel.way + way : way;
        wheel.at = e.timeStamp;
        if (Math.abs(wheel.way) < (e.ctrlKey ? PINCH_STEP : WHEEL_STEP)) return;
        if (wheel.way < 0) zoomIn();
        else zoomOut();
        wheel.way = 0;
        if (!isWebKit()) return;
        setHurried(wheel.rest !== undefined);
        window.clearTimeout(wheel.rest);
        wheel.rest = window.setTimeout(() => {
          wheel.rest = undefined;
          setHurried(false);
        }, WHEEL_REST_MS);
      },
      [zoomIn, zoomOut]
    );
    useNonPassiveWheel(mainContentRef, handleWheel, true);

    const handleDownload = () => {
      // Composite images (e.g. an X/Twitter mosaic) can't be downloaded as shown —
      // save each underlying photo instead, so the whole set is captured.
      if (downloadUrls && downloadUrls.length > 0) {
        downloadUrls.forEach((downloadUrl, index) => {
          startDownload({
            src: downloadUrl,
            title: downloadUrls.length > 1 ? `${alt} ${index + 1}` : alt,
            nameUrl: downloadUrl,
            stableId: downloadUrl,
            kind: 'image',
          });
        });
        return;
      }
      if (original) {
        startDownload(original);
        return;
      }
      if (!src) return;
      // `src` is already the resolved (decrypted) media, so no encInfo is needed.
      startDownload({
        src,
        filename: metadata?.filename,
        body: alt,
        mimeType: metadata?.mimeType,
        nameUrl: src,
        stableId: metadata?.downloadId ?? metadata?.sourceUrl ?? src,
        kind: 'image',
      });
    };

    const handleContentMouseMove: React.MouseEventHandler<HTMLDivElement> = (evt) => {
      const rect = evt.currentTarget.getBoundingClientRect();
      const zoneWidth = Math.max(rect.width * 0.16, 56);
      const offsetX = evt.clientX - rect.left;
      let nextEdge: 'left' | 'right' | null = null;
      if (offsetX <= zoneWidth) nextEdge = 'left';
      else if (offsetX >= rect.width - zoneWidth) nextEdge = 'right';
      setHoveredNavEdge((prev) => (prev === nextEdge ? prev : nextEdge));
    };

    const handleContentMouseLeave: React.MouseEventHandler<HTMLDivElement> = () => {
      setHoveredNavEdge(null);
    };

    const handlePrevClick = () => {
      setBusyNavEdge('left');
      onNavigatePrev?.();
    };

    const handleNextClick = () => {
      setBusyNavEdge('right');
      onNavigateNext?.();
    };

    const handleGalleryWheel = useCallback((evt: WheelEvent) => {
      const scroll = galleryScrollRef.current;
      if (!scroll) return;
      if (Math.abs(evt.deltaY) <= Math.abs(evt.deltaX)) return;
      evt.preventDefault();
      scroll.scrollLeft += evt.deltaY;
    }, []);
    // The gallery strip mounts/unmounts with `galleryVisible`, so re-bind on toggle.
    useNonPassiveWheel(galleryScrollRef, handleGalleryWheel, galleryVisible);

    return (
      <Box
        className={classNames(css.ImageViewer, className)}
        direction="Column"
        {...props}
        ref={ref}
      >
        <Header
          className={classNames(
            css.ImageViewerHeader,
            compactControls && css.ImageViewerHeaderCompact
          )}
          size={compactControls ? '600' : '400'}
        >
          {compactControls ? (
            <>
              {/* The sides share the room beside the zoom controls but never
                  take less than their own buttons: at phone width the right
                  side's three would otherwise slide over the zoom controls. */}
              <Box
                grow="Yes"
                basis="No"
                alignItems="Center"
                gap="200"
                style={{ minWidth: 'max-content' }}
              >
                <IconButton
                  size="400"
                  radii="300"
                  onClick={requestClose}
                  aria-label="Close image viewer"
                >
                  {/* size 400 matches the room timeline header's mobile back
                      arrow (same glyph, same scale) so the two read as one. */}
                  <Icon size="400" src={Icons.ArrowLeft} />
                </IconButton>
              </Box>
              <Box
                shrink="No"
                alignItems="Center"
                gap="200"
                className={css.ImageViewerZoomControls}
              >
                <IconButton
                  variant={zoom < 1 ? 'Success' : 'SurfaceVariant'}
                  outlined={zoom < 1}
                  size="400"
                  radii="Pill"
                  onClick={zoomOut}
                  aria-label="Zoom Out"
                >
                  <Icon size="100" src={Icons.Minus} />
                </IconButton>
                <IconButton
                  variant="SurfaceVariant"
                  size="400"
                  radii="Pill"
                  onClick={() => setZoom(zoom === 1 ? 2 : 1)}
                  aria-label={`Toggle zoom, currently ${Math.round(zoom * 100)}%`}
                  title={`${Math.round(zoom * 100)}%`}
                >
                  <Icon size="100" src={Icons.Search} />
                </IconButton>
                <IconButton
                  variant={zoom > 1 ? 'Success' : 'SurfaceVariant'}
                  outlined={zoom > 1}
                  size="400"
                  radii="Pill"
                  onClick={zoomIn}
                  aria-label="Zoom In"
                >
                  <Icon size="100" src={Icons.Plus} />
                </IconButton>
              </Box>
              <Box
                grow="Yes"
                basis="No"
                alignItems="Center"
                justifyContent="End"
                gap="200"
                style={{ minWidth: 'max-content' }}
              >
                <IconButton
                  variant={showThumbnailGallery ? 'Secondary' : 'SurfaceVariant'}
                  outlined={showThumbnailGallery}
                  size="400"
                  radii="300"
                  onClick={() => setShowThumbnailGallery((value) => !value)}
                  aria-label={showThumbnailGallery ? 'Hide gallery' : 'Show gallery'}
                  title={showThumbnailGallery ? 'Hide gallery' : 'Show gallery'}
                >
                  <Icon size="100" src={showThumbnailGallery ? Icons.EyeBlind : Icons.Photo} />
                </IconButton>
                <IconButton
                  variant={showMetadataPanel ? 'Secondary' : 'SurfaceVariant'}
                  outlined={showMetadataPanel}
                  size="400"
                  radii="300"
                  onClick={() => setShowMetadataPanel((value) => !value)}
                  aria-label={showMetadataPanel ? 'Hide metadata' : 'Show metadata'}
                  title={showMetadataPanel ? 'Hide metadata' : 'Show metadata'}
                >
                  <Icon size="100" src={Icons.Info} />
                </IconButton>
                <IconButton
                  variant="Primary"
                  size="400"
                  radii="300"
                  onClick={handleDownload}
                  aria-label="Download image"
                  aria-disabled={!src}
                  disabled={!src}
                >
                  <Icon size="100" src={Icons.Download} />
                </IconButton>
              </Box>
            </>
          ) : (
            <>
              <Box grow="Yes" alignItems="Center" gap="200">
                <IconButton
                  size="300"
                  radii="300"
                  onClick={requestClose}
                  aria-label="Close image viewer"
                >
                  <Icon size="50" src={Icons.ArrowLeft} />
                </IconButton>
                <Text size="T300" truncate>
                  {alt}
                </Text>
              </Box>
              <Box shrink="No" alignItems="Center" gap="200">
                <IconButton
                  variant={zoom < 1 ? 'Success' : 'SurfaceVariant'}
                  outlined={zoom < 1}
                  size="300"
                  radii="Pill"
                  onClick={zoomOut}
                  aria-label="Zoom Out"
                >
                  <Icon size="50" src={Icons.Minus} />
                </IconButton>
                <Chip
                  variant="SurfaceVariant"
                  radii="Pill"
                  onClick={() => setZoom(zoom === 1 ? 2 : 1)}
                >
                  <Text size="B300">{Math.round(zoom * 100)}%</Text>
                </Chip>
                <IconButton
                  variant={zoom > 1 ? 'Success' : 'SurfaceVariant'}
                  outlined={zoom > 1}
                  size="300"
                  radii="Pill"
                  onClick={zoomIn}
                  aria-label="Zoom In"
                >
                  <Icon size="50" src={Icons.Plus} />
                </IconButton>
                <Chip
                  variant={showThumbnailGallery ? 'Secondary' : 'SurfaceVariant'}
                  outlined={showThumbnailGallery}
                  radii="300"
                  onClick={() => setShowThumbnailGallery((value) => !value)}
                  before={
                    <Icon size="50" src={showThumbnailGallery ? Icons.EyeBlind : Icons.Eye} />
                  }
                >
                  <Text size="B300">{showThumbnailGallery ? 'Hide Gallery' : 'Show Gallery'}</Text>
                </Chip>
                <Chip
                  variant={showMetadataPanel ? 'Secondary' : 'SurfaceVariant'}
                  outlined={showMetadataPanel}
                  radii="300"
                  onClick={() => setShowMetadataPanel((value) => !value)}
                  before={<Icon size="50" src={Icons.Info} />}
                >
                  <Text size="B300">{showMetadataPanel ? 'Hide Metadata' : 'Show Metadata'}</Text>
                </Chip>
                <Chip
                  variant="Primary"
                  onClick={handleDownload}
                  radii="300"
                  before={<Icon size="50" src={Icons.Download} />}
                  aria-disabled={!src}
                >
                  <Text size="B300">Download</Text>
                </Chip>
              </Box>
            </>
          )}
        </Header>
        <Box grow="Yes" className={css.ImageViewerContent}>
          <Box
            ref={mainContentRef}
            className={css.ImageViewerMain}
            justifyContent="Center"
            alignItems="Center"
            onMouseMove={handleContentMouseMove}
            onMouseLeave={handleContentMouseLeave}
            onTouchStart={handleContentTouchStart}
            onTouchMove={handleContentTouchMove}
            onTouchEnd={handleContentTouchEnd}
            onTouchCancel={handleContentTouchCancel}
          >
            {onNavigatePrev && (
              <button
                className={classNames(
                  css.ImageViewerNavArea,
                  css.ImageViewerNavAreaLeft,
                  !canNavigatePrev &&
                    !navigationBusy &&
                    hoveredNavEdge === 'left' &&
                    css.ImageViewerNavAreaDisabledHover,
                  canNavigatePrev &&
                    busyNavEdge === 'left' &&
                    (navigationBusy || hoveredNavEdge === 'left') &&
                    css.ImageViewerNavAreaBusyHold
                )}
                type="button"
                aria-label="Previous image"
                onClick={handlePrevClick}
                disabled={!canNavigatePrev || navigationBusy}
              >
                <Icon className={css.ImageViewerNavIcon} size="300" src={Icons.ChevronLeft} />
              </button>
            )}
            {src && !broken && (
              <img
                className={classNames(
                  css.ImageViewerImg,
                  currentSpoilered && css.ImageViewerImgSpoiler
                )}
                style={{
                  cursor,
                  transform: `scale(${zoom}) translate(${pan.translateX}px, ${pan.translateY}px)`,
                  // Begun anew with each movement of the hand, a transition
                  // stays behind it, and WebKit shows the picture now where it
                  // was, now where it goes.
                  transition: touched || hurried || cursor === 'grabbing' ? 'none' : undefined,
                }}
                src={src}
                alt={alt}
                draggable={false}
                onError={() => setBrokenSrc(src)}
                onMouseDown={currentSpoilered ? undefined : handleImageMouseDown}
                onDoubleClick={currentSpoilered ? undefined : handleImageDoubleClick}
              />
            )}
            {src && !broken && currentSpoilered && (
              <Box className={css.ImageViewerSpoilerOverlay}>
                <Chip
                  variant="Secondary"
                  radii="Pill"
                  size="500"
                  outlined
                  style={{ pointerEvents: 'auto' }}
                  onClick={revealCurrentSpoiler}
                  before={<Icon size="100" src={Icons.Eye} />}
                >
                  <Text size="B300">Reveal</Text>
                </Chip>
              </Box>
            )}
            {imageLoading && (
              <Box
                style={{
                  position: 'absolute',
                  inset: 0,
                  zIndex: 1,
                  background: 'rgba(0, 0, 0, 0.12)',
                }}
                alignItems="Center"
                justifyContent="Center"
                direction="Column"
                gap="300"
              >
                <Spinner variant="Secondary" size="400" />
                <Text size="B300">Loading image...</Text>
              </Box>
            )}
            {((loadFailed && !src) || broken) && !imageLoading && (
              <Box
                style={{ position: 'absolute', inset: 0, zIndex: 1 }}
                alignItems="Center"
                justifyContent="Center"
                direction="Column"
                gap="300"
                data-testid="image-viewer-failed"
              >
                <Text size="B300">The image could not be loaded.</Text>
                {onRetry && (
                  <Chip variant="Secondary" radii="Pill" size="500" outlined onClick={onRetry}>
                    <Text size="B300">Try again</Text>
                  </Chip>
                )}
              </Box>
            )}
            {onNavigateNext && (
              <button
                className={classNames(
                  css.ImageViewerNavArea,
                  css.ImageViewerNavAreaRight,
                  !canNavigateNext &&
                    !navigationBusy &&
                    hoveredNavEdge === 'right' &&
                    css.ImageViewerNavAreaDisabledHover,
                  canNavigateNext &&
                    busyNavEdge === 'right' &&
                    (navigationBusy || hoveredNavEdge === 'right') &&
                    css.ImageViewerNavAreaBusyHold
                )}
                type="button"
                aria-label="Next image"
                onClick={handleNextClick}
                disabled={!canNavigateNext || navigationBusy}
              >
                <Icon className={css.ImageViewerNavIcon} size="300" src={Icons.ChevronRight} />
              </button>
            )}
          </Box>
          {metadataPanelVisible && (
            <aside className={css.ImageViewerMetaPanel} aria-label="Image metadata">
              <div className={css.ImageViewerMetaPanelScroll}>
                <Box className={css.ImageViewerMetaPanelInner} direction="Column" gap="300">
                  <Text size="L400">Image Metadata</Text>
                  <Box wrap="Wrap" gap="100" role="tablist" aria-label="Image Metadata">
                    <Chip
                      role="tab"
                      variant={activeMetadataTab === 'metadata' ? 'SurfaceVariant' : 'Secondary'}
                      outlined={activeMetadataTab !== 'metadata'}
                      radii="300"
                      onClick={() => setPreferredMetadataTab('metadata')}
                      aria-selected={activeMetadataTab === 'metadata'}
                    >
                      <Text size="B300">Metadata</Text>
                    </Chip>
                    {showCharacterCardTab && (
                      <Chip
                        role="tab"
                        variant={
                          activeMetadataTab === 'character-card' ? 'SurfaceVariant' : 'Secondary'
                        }
                        outlined={activeMetadataTab !== 'character-card'}
                        radii="300"
                        onClick={() => setPreferredMetadataTab('character-card')}
                        aria-selected={activeMetadataTab === 'character-card'}
                      >
                        <Text size="B300">Character Card</Text>
                      </Chip>
                    )}
                    {showGenerationMetadataTab && (
                      <Chip
                        role="tab"
                        variant={
                          activeMetadataTab === 'generation-metadata'
                            ? 'SurfaceVariant'
                            : 'Secondary'
                        }
                        outlined={activeMetadataTab !== 'generation-metadata'}
                        radii="300"
                        onClick={() => setPreferredMetadataTab('generation-metadata')}
                        aria-selected={activeMetadataTab === 'generation-metadata'}
                      >
                        <Text size="B300">Generative Metadata</Text>
                      </Chip>
                    )}
                  </Box>
                  {activeMetadataTab === 'metadata' && (
                    <>
                      <div className={css.ImageViewerMetaList}>
                        {metadataRows.map((row) => (
                          <MetadataFieldItem
                            key={row.key}
                            rowId={`metadata:${row.key}`}
                            label={row.label}
                            value={row.value}
                            expanded={!!expandedMetadataRows[`metadata:${row.key}`]}
                            copied={!!copiedMetadataRows[`metadata:${row.key}`]}
                            onToggleExpand={handleToggleExpandedMetadataRow}
                            onCopy={handleCopyMetadataFieldValue}
                          />
                        ))}
                      </div>
                      <Box alignItems="Center" gap="200">
                        {autoLoadExtraMetadata ? (
                          <Box as="label" alignItems="Center" gap="100">
                            <Checkbox
                              size="50"
                              variant="Primary"
                              checked={autoLoadExtraMetadata}
                              onClick={() => setAutoLoadExtraMetadata(false)}
                            />
                            <Text size="T200">Auto load extra metadata</Text>
                          </Box>
                        ) : (
                          <Chip
                            variant="Secondary"
                            outlined
                            radii="300"
                            onClick={
                              extraMetadataLoading || !src
                                ? undefined
                                : handleEnableAutoLoadExtraMetadata
                            }
                            before={<Icon size="50" src={Icons.Info} />}
                            aria-disabled={extraMetadataLoading || !src}
                          >
                            <Text size="B300">Load Extra Metadata</Text>
                          </Chip>
                        )}
                        {extraMetadataLoading && <Spinner variant="Secondary" size="200" />}
                      </Box>
                      {characterCardState.status === 'not-card' && (
                        <MetadataFieldItem
                          rowId="metadata:character-card-not-found"
                          label="Character Card"
                          value="No SillyTavern-compatible character card metadata found in this image."
                          expanded={!!expandedMetadataRows['metadata:character-card-not-found']}
                          copied={!!copiedMetadataRows['metadata:character-card-not-found']}
                          onToggleExpand={handleToggleExpandedMetadataRow}
                          onCopy={handleCopyMetadataFieldValue}
                        />
                      )}
                      {generationMetadataState.status === 'not-found' && (
                        <MetadataFieldItem
                          rowId="metadata:generation-not-found"
                          label="Generative Metadata"
                          value="No supported A1111/Forge, NovelAI, InvokeAI, Midjourney, or ComfyUI metadata was found in this image."
                          expanded={!!expandedMetadataRows['metadata:generation-not-found']}
                          copied={!!copiedMetadataRows['metadata:generation-not-found']}
                          onToggleExpand={handleToggleExpandedMetadataRow}
                          onCopy={handleCopyMetadataFieldValue}
                        />
                      )}
                      {characterCardState.status === 'error' && (
                        <MetadataFieldItem
                          rowId="metadata:character-card-error"
                          label="Character Card"
                          value={characterCardState.message}
                          expanded={!!expandedMetadataRows['metadata:character-card-error']}
                          copied={!!copiedMetadataRows['metadata:character-card-error']}
                          onToggleExpand={handleToggleExpandedMetadataRow}
                          onCopy={handleCopyMetadataFieldValue}
                        />
                      )}
                      {generationMetadataState.status === 'error' && (
                        <MetadataFieldItem
                          rowId="metadata:generation-error"
                          label="Generative Metadata"
                          value={generationMetadataState.message}
                          expanded={!!expandedMetadataRows['metadata:generation-error']}
                          copied={!!copiedMetadataRows['metadata:generation-error']}
                          onToggleExpand={handleToggleExpandedMetadataRow}
                          onCopy={handleCopyMetadataFieldValue}
                        />
                      )}
                    </>
                  )}
                  {activeMetadataTab === 'character-card' && (
                    <>
                      {characterCardState.status === 'loading' && (
                        <Box alignItems="Center" gap="200">
                          <Spinner variant="Secondary" size="200" />
                          <Text size="B300">Loading character card metadata...</Text>
                        </Box>
                      )}
                      {characterCardState.status === 'ready' && (
                        <div className={css.ImageViewerMetaList}>
                          {characterCardRows.map((row) => (
                            <MetadataFieldItem
                              key={row.key}
                              rowId={`character-card:${row.key}`}
                              label={row.label}
                              value={row.value}
                              expanded={!!expandedMetadataRows[`character-card:${row.key}`]}
                              copied={!!copiedMetadataRows[`character-card:${row.key}`]}
                              onToggleExpand={handleToggleExpandedMetadataRow}
                              onCopy={handleCopyMetadataFieldValue}
                            />
                          ))}
                        </div>
                      )}
                    </>
                  )}
                  {activeMetadataTab === 'generation-metadata' && (
                    <>
                      {generationMetadataState.status === 'loading' && (
                        <Box alignItems="Center" gap="200">
                          <Spinner variant="Secondary" size="200" />
                          <Text size="B300">Loading generative image metadata...</Text>
                        </Box>
                      )}
                      {generationMetadataState.status === 'ready' && (
                        <div className={css.ImageViewerMetaList}>
                          <MetadataFieldItem
                            rowId="generation:source"
                            label="Source"
                            value={generationMetadataState.summary.source}
                            expanded={!!expandedMetadataRows['generation:source']}
                            copied={!!copiedMetadataRows['generation:source']}
                            onToggleExpand={handleToggleExpandedMetadataRow}
                            onCopy={handleCopyMetadataFieldValue}
                          />
                          {generationMetadataRows.map((row) => (
                            <MetadataFieldItem
                              key={row.key}
                              rowId={`generation:${row.key}`}
                              label={row.label}
                              value={row.value}
                              expanded={!!expandedMetadataRows[`generation:${row.key}`]}
                              copied={!!copiedMetadataRows[`generation:${row.key}`]}
                              previewLimit={
                                COMPACT_GENERATION_ROW_KEYS.has(row.key)
                                  ? RAW_METADATA_ROW_PREVIEW_LIMIT
                                  : METADATA_ROW_PREVIEW_LIMIT
                              }
                              onToggleExpand={handleToggleExpandedMetadataRow}
                              onCopy={handleCopyMetadataFieldValue}
                            />
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </Box>
              </div>
            </aside>
          )}
        </Box>
        {galleryVisible && (
          <Box className={css.ImageViewerGallery}>
            <div ref={galleryScrollRef} className={css.ImageViewerGalleryScroll}>
              <div
                className={css.ImageViewerGalleryTrack}
                style={{
                  height: `${galleryItemHeight}px`,
                  width: `${Math.max(galleryVirtualizer.getTotalSize(), GALLERY_ITEM_WIDTH)}px`,
                }}
              >
                {virtualItems.map((virtualItem) => {
                  const item = galleryList[virtualItem.index];
                  if (!item) return null;
                  const thumbnailState = thumbnailStateMap[item.id];
                  const thumbnailSrc = thumbnailState?.src ?? item.thumbnailSrc;
                  const active = item.id === galleryCurrentId;
                  const thumbSpoilered = galleryItemBlurred(item, revealedIds, hostReveals);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={classNames(
                        css.ImageViewerGalleryItem,
                        active && css.ImageViewerGalleryItemActive
                      )}
                      style={{
                        transform: `translateX(${virtualItem.start}px)`,
                        width: `${GALLERY_ITEM_WIDTH}px`,
                        height: `${galleryItemHeight}px`,
                      }}
                      onClick={() => onGalleryItemSelect?.(item.id)}
                      aria-label={item.alt}
                      aria-current={active ? 'true' : undefined}
                    >
                      {thumbnailSrc ? (
                        <img
                          className={classNames(
                            css.ImageViewerGalleryThumbImage,
                            thumbSpoilered && css.ImageViewerGalleryThumbSpoiler
                          )}
                          src={thumbnailSrc}
                          alt={item.alt}
                          draggable={false}
                          onError={() =>
                            setThumbnailStateMap((state) => ({
                              ...state,
                              [item.id]: { status: 'error' },
                            }))
                          }
                        />
                      ) : (
                        <div className={css.ImageViewerGalleryThumbFallback}>
                          {thumbnailState?.status === 'loading' ? (
                            <Spinner variant="Secondary" size="200" />
                          ) : (
                            <Text size="T200" truncate>
                              {item.alt}
                            </Text>
                          )}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          </Box>
        )}
      </Box>
    );
  }
);
