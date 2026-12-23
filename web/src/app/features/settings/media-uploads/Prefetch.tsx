import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Button, ProgressBar, Spinner, Text, color } from 'folds';

import { useAppBackend } from '../../../components/BackendLoader';
import { useKeptRead } from '../../../hooks/useKeptRead';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingTile, SettingSwitch } from '../../../components/setting-tile';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import {
  NotificationLevelOption,
  NotificationModeSwitcher,
} from '../notifications/NotificationModeSwitcher';
import { SequenceCardStyle } from '../styles.css';
import type {
  PrefetchPeriod,
  PrefetchPool,
  PrefetchSettings,
  PrefetchState,
} from '../../../../backend/protocol.gen';

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** Sizes as the options name them: binary units, written GB and MB. */
export const prefetchSize = (bytes: number): string => {
  if (bytes >= GB) return `${Number((bytes / GB).toFixed(1))} GB`;
  if (bytes >= MB) return `${Number((bytes / MB).toFixed(1))} MB`;
  return `${Math.ceil(bytes / 1024)} KB`;
};

const NONE = 'none';

const sizeOptions = (sizes: number[], unit: number, none?: string) => {
  const options: NotificationLevelOption<string>[] = sizes.map((size) => ({
    label: prefetchSize(size * unit),
    value: String(size * unit),
  }));
  return none ? [{ label: none, value: NONE }, ...options] : options;
};

const PICTURE_STORAGE = sizeOptions([1, 2, 5, 10, 20, 50], GB);
const PICTURE_LIMIT = sizeOptions([5, 10, 20, 50], MB, 'No limit');
const VIDEO_STORAGE = sizeOptions([1, 2, 5, 10, 20], GB);
const VIDEO_LIMIT = sizeOptions([20, 50, 100, 200, 500], MB);
const NETWORK_LIMIT = sizeOptions([1, 5, 20, 50, 100], GB, 'No limit');

const PERIODS: NotificationLevelOption<PrefetchPeriod>[] = [
  { label: 'per hour', value: 'hour' },
  { label: 'per day', value: 'day' },
  { label: 'per week', value: 'week' },
  { label: 'per month', value: 'month' },
];

const PERIOD_NOW: Record<PrefetchPeriod, string> = {
  hour: 'this hour',
  day: 'today',
  week: 'this week',
  month: 'this month',
};

/** An option's value for a size that may be missing. */
const optionOf = (bytes: number | undefined) => (bytes === undefined ? NONE : String(bytes));
const sizeOf = (value: string) => (value === NONE ? undefined : Number(value));

function SizeChoice({
  value,
  options,
  onChange,
}: {
  value: number | undefined;
  options: NotificationLevelOption<string>[];
  onChange: (bytes: number | undefined) => void;
}) {
  // A size set elsewhere than among the options still shows as itself.
  const current = optionOf(value);
  const shown = options.some((o) => o.value === current)
    ? options
    : [...options, { label: prefetchSize(value ?? 0), value: current }];
  return (
    <NotificationModeSwitcher
      value={current}
      options={shown}
      onChange={(next) => onChange(sizeOf(next))}
    />
  );
}

function PoolRow({ name, pool }: { name: string; pool: PrefetchPool }) {
  return (
    <Box direction="Column" gap="100">
      <Box justifyContent="SpaceBetween" gap="200" wrap="Wrap">
        <Text size="T300">{name}</Text>
        <Text size="T200" priority="300">
          {prefetchSize(pool.bytes)} of {prefetchSize(pool.budget)} · {pool.items}{' '}
          {pool.items === 1 ? 'item' : 'items'}
        </Text>
      </Box>
      <ProgressBar
        variant="Secondary"
        size="300"
        min={0}
        max={Math.max(pool.budget, 1)}
        value={Math.min(pool.bytes, pool.budget)}
      />
    </Box>
  );
}

const dateTime = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });

/**
 * The media pre-fetch, on the hosts that offer it (the desktop app and the
 * Dirac server): its settings, its storage and network use, and Clear.
 */
export function PrefetchSettingsSection() {
  const backend = useAppBackend();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  // Read again every ten seconds (usage changes as pictures arrive) and
  // after each change; the last answer stays on screen meanwhile.
  const [revision, setRevision] = useState(0);
  const revisionNow = useRef(revision);
  revisionNow.current = revision;
  const read = useKeptRead<PrefetchState>({
    view: ['prefetch-state'],
    revision,
    read: useCallback(() => backend.client.request('prefetch.state', {}), [backend]),
  });
  // The settings as last changed here, shown until an answer read after the
  // change was saved (`after`), so that an older read never turns them back.
  const [pending, setPending] = useState<{ settings: PrefetchSettings; after?: number }>();
  const [actionError, setActionError] = useState<string>();
  const [clearing, setClearing] = useState(false);

  useEffect(() => {
    const timer = window.setInterval(() => setRevision((r) => r + 1), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  const answered = read.current;
  useEffect(() => {
    if (pending?.after !== undefined && answered && revision >= pending.after) {
      setPending(undefined);
    }
  }, [pending, answered, revision]);

  const state = read.data && pending ? { ...read.data, settings: pending.settings } : read.data;
  const readError = read.error as { message?: string } | undefined;
  const error = actionError ?? (readError ? readError.message ?? String(readError) : undefined);

  const change = (patch: Partial<PrefetchSettings>) => {
    if (!state) return;
    const settings = { ...state.settings, ...patch };
    setPending({ settings });
    backend.client
      .request('prefetch.setSettings', settings)
      .then(() => {
        setActionError(undefined);
        const next = revisionNow.current + 1;
        setPending((p) => (p?.settings === settings ? { settings, after: next } : p));
        setRevision((r) => Math.max(r, next));
      })
      .catch((e: { message?: string }) => {
        setActionError(e.message ?? String(e));
        // What was saved is what the next answer says.
        const next = revisionNow.current + 1;
        setPending((p) => (p?.settings === settings ? { settings: p.settings, after: next } : p));
        setRevision((r) => Math.max(r, next));
      });
  };

  const clear = () => {
    setClearing(true);
    backend.client
      .request('prefetch.clear', {})
      .then(() => setActionError(undefined))
      .catch((e: { message?: string }) => setActionError(e.message ?? String(e)))
      .finally(() => {
        setClearing(false);
        setRevision((r) => r + 1);
      });
  };

  if (!state) {
    return (
      <Box direction="Column" gap="100">
        <Text size="L400">Pre-fetch</Text>
        <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
          <SettingTile
            title="Pre-fetch media"
            description={error ?? 'Loading…'}
            after={!error && <Spinner variant="Secondary" size="300" />}
          />
        </SequenceCard>
      </Box>
    );
  }

  const { settings } = state;
  const limit = settings.networkLimit;
  let paused: string | undefined;
  if (state.paused?.t === 'limitReached') {
    paused = `Paused: the network limit is reached until ${dateTime(state.paused.until)}.`;
  } else if (state.paused?.t === 'metered') {
    paused = 'Paused while the connection is metered.';
  } else if (state.paused?.t === 'battery') {
    paused = 'Paused while the computer runs on battery.';
  }

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Pre-fetch</Text>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Pre-fetch media"
          description="Fetch the pictures and stickers other people post as they arrive, so they open at once. Only new posts are fetched. Encrypted pictures stay encrypted on disk, and everything is deleted when its message is deleted or you leave the room."
          after={
            <SettingSwitch
              variant="Primary"
              value={settings.enabled}
              onChange={(enabled) => change({ enabled })}
            />
          }
        />
        {error && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            {error}
          </Text>
        )}
        {settings.enabled && paused && (
          <Text size="T200" style={{ color: color.Warning.Main }}>
            {paused}
          </Text>
        )}
      </SequenceCard>

      {settings.enabled && (
        <>
          <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
            <SettingTile
              stackActions={phone}
              title="Storage for pictures"
              description="Pictures, stickers and thumbnails. When it is full, the oldest go first, and each room keeps its fair share."
              after={
                <SizeChoice
                  value={settings.pictureStorage}
                  options={PICTURE_STORAGE}
                  onChange={(bytes) => bytes && change({ pictureStorage: bytes })}
                />
              }
            />
          </SequenceCard>
          <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
            <SettingTile
              stackActions={phone}
              title="Largest picture"
              description="Larger pictures are not fetched ahead; their thumbnails still are."
              after={
                <SizeChoice
                  value={settings.pictureLimit}
                  options={PICTURE_LIMIT}
                  onChange={(bytes) => change({ pictureLimit: bytes })}
                />
              }
            />
          </SequenceCard>

          <SequenceCard
            className={SequenceCardStyle}
            variant="SurfaceVariant"
            direction="Column"
            gap="400"
          >
            <SettingTile
              title="Videos"
              description="Fetch videos too, into storage of their own. Their preview pictures are fetched either way."
              after={
                <SettingSwitch
                  variant="Primary"
                  value={settings.videos}
                  onChange={(videos) => change({ videos })}
                />
              }
            />
            {settings.videos && (
              <>
                <SettingTile
                  stackActions={phone}
                  title="Largest video"
                  after={
                    <SizeChoice
                      value={settings.videoLimit}
                      options={VIDEO_LIMIT}
                      onChange={(bytes) => bytes && change({ videoLimit: bytes })}
                    />
                  }
                />
                <SettingTile
                  stackActions={phone}
                  title="Storage for videos"
                  after={
                    <SizeChoice
                      value={settings.videoStorage}
                      options={VIDEO_STORAGE}
                      onChange={(bytes) => bytes && change({ videoStorage: bytes })}
                    />
                  }
                />
              </>
            )}
          </SequenceCard>

          <SequenceCard
            className={SequenceCardStyle}
            variant="SurfaceVariant"
            direction="Column"
            gap="400"
          >
            <SettingTile
              stackActions={phone}
              title="Network limit"
              description={
                limit
                  ? `${prefetchSize(state.used)} of ${prefetchSize(limit)} used ${
                      PERIOD_NOW[settings.networkPeriod]
                    }.`
                  : `${prefetchSize(state.used)} received ${PERIOD_NOW[settings.networkPeriod]}.`
              }
              after={
                <Box gap="200" wrap="Wrap">
                  <SizeChoice
                    value={limit}
                    options={NETWORK_LIMIT}
                    onChange={(bytes) => change({ networkLimit: bytes })}
                  />
                  <NotificationModeSwitcher
                    value={settings.networkPeriod}
                    options={PERIODS}
                    onChange={(networkPeriod) => change({ networkPeriod })}
                  />
                </Box>
              }
            />
            {limit !== undefined && (
              <ProgressBar
                variant="Secondary"
                size="300"
                min={0}
                max={limit}
                value={Math.min(state.used, limit)}
              />
            )}
          </SequenceCard>

          <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
            <SettingTile
              title="Large public rooms"
              description="Also fetch from public rooms with more than 200 members. A room's own choice, in its settings, comes first."
              after={
                <SettingSwitch
                  variant="Primary"
                  value={settings.largePublicRooms}
                  onChange={(largePublicRooms) => change({ largePublicRooms })}
                />
              }
            />
          </SequenceCard>
        </>
      )}

      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Pre-fetched media"
          description="What is kept now, for every account."
          after={
            <Button
              size="300"
              variant="Secondary"
              fill="Soft"
              radii="300"
              disabled={clearing}
              before={clearing && <Spinner variant="Secondary" size="100" />}
              onClick={clear}
            >
              <Text size="B300">Clear</Text>
            </Button>
          }
        />
        <Box direction="Column" gap="300" style={{ paddingTop: 8 }}>
          <PoolRow name="Thumbnails" pool={state.thumbnails} />
          <PoolRow name="Pictures and stickers" pool={state.pictures} />
          {(settings.videos || state.videos.items > 0) && (
            <PoolRow name="Videos" pool={state.videos} />
          )}
        </Box>
      </SequenceCard>
    </Box>
  );
}
