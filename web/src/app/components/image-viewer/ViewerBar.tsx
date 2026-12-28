import React from 'react';
import { Chip, Header, Icon, IconButton, IconSrc, Icons, Text } from 'folds';
import * as css from './viewerFrame.css';

type ViewerBarProps = {
  /** What the picture is called. */
  alt: string;
  /** Icons alone, for fingers and narrow windows. */
  compact: boolean;
  requestClose: () => void;
  zoom: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomToggle: () => void;
  galleryShown: boolean;
  onGalleryToggle: () => void;
  infoShown: boolean;
  onInfoToggle: () => void;
  canDownload: boolean;
  onDownload: () => void;
};

/** A button is lit while what it does is in effect. */
const lit = (on: boolean, variant: 'Success' | 'Secondary') =>
  ({ variant: on ? variant : 'SurfaceVariant', outlined: on } as const);

const percent = (zoom: number) => `${Math.round(zoom * 100)}%`;
const toggleName = (zoom: number) => `Toggle zoom, currently ${percent(zoom)}`;

type ZoomStepProps = { way: 'In' | 'Out'; zoom: number; compact: boolean; onClick: () => void };

function ZoomStep({ way, zoom, compact, onClick }: ZoomStepProps) {
  return (
    <IconButton
      {...lit(way === 'In' ? zoom > 1 : zoom < 1, 'Success')}
      size={compact ? '400' : '300'}
      radii="Pill"
      onClick={onClick}
      aria-label={`Zoom ${way}`}
    >
      <Icon size={compact ? '100' : '50'} src={way === 'In' ? Icons.Plus : Icons.Minus} />
    </IconButton>
  );
}

type SwitchProps = { what: string; on: boolean; icon: IconSrc; onClick: () => void };

function WideSwitch({ what, on, icon, onClick }: SwitchProps) {
  return (
    <Chip
      {...lit(on, 'Secondary')}
      radii="300"
      onClick={onClick}
      before={<Icon size="50" src={icon} />}
    >
      <Text size="B300">{`${on ? 'Hide' : 'Show'} ${what}`}</Text>
    </Chip>
  );
}

function WideBar({
  alt,
  requestClose,
  zoom,
  onZoomIn,
  onZoomOut,
  onZoomToggle,
  galleryShown,
  onGalleryToggle,
  infoShown,
  onInfoToggle,
  canDownload,
  onDownload,
}: ViewerBarProps) {
  const step = { zoom, compact: false };
  return (
    <Header className={css.WideBar} size="400">
      <IconButton size="300" radii="300" onClick={requestClose} aria-label="Close image viewer">
        <Icon size="50" src={Icons.ArrowLeft} />
      </IconButton>
      <div className={css.Name}>
        <Text size="T300" truncate>
          {alt}
        </Text>
      </div>
      <ZoomStep way="Out" {...step} onClick={onZoomOut} />
      <Chip
        variant="SurfaceVariant"
        radii="Pill"
        onClick={onZoomToggle}
        aria-label={toggleName(zoom)}
      >
        <Text size="B300">{percent(zoom)}</Text>
      </Chip>
      <ZoomStep way="In" {...step} onClick={onZoomIn} />
      <WideSwitch
        what="Gallery"
        on={galleryShown}
        icon={galleryShown ? Icons.EyeBlind : Icons.Eye}
        onClick={onGalleryToggle}
      />
      <WideSwitch what="Metadata" on={infoShown} icon={Icons.Info} onClick={onInfoToggle} />
      <Chip
        variant="Primary"
        radii="300"
        onClick={onDownload}
        aria-disabled={!canDownload}
        before={<Icon size="50" src={Icons.Download} />}
      >
        <Text size="B300">Download</Text>
      </Chip>
    </Header>
  );
}

function CompactSwitch({ what, on, icon, onClick }: SwitchProps) {
  const name = `${on ? 'Hide' : 'Show'} ${what}`;
  return (
    <IconButton
      {...lit(on, 'Secondary')}
      size="400"
      radii="300"
      onClick={onClick}
      aria-label={name}
      title={name}
    >
      <Icon size="100" src={icon} />
    </IconButton>
  );
}

function CompactBar({
  requestClose,
  zoom,
  onZoomIn,
  onZoomOut,
  onZoomToggle,
  galleryShown,
  onGalleryToggle,
  infoShown,
  onInfoToggle,
  canDownload,
  onDownload,
}: ViewerBarProps) {
  const step = { zoom, compact: true };
  return (
    <Header className={css.CompactBar} size="600">
      <div className={css.StartGroup}>
        <IconButton size="400" radii="300" onClick={requestClose} aria-label="Close image viewer">
          <Icon size="400" src={Icons.ArrowLeft} />
        </IconButton>
      </div>
      <div className={css.ZoomGroup}>
        <ZoomStep way="Out" {...step} onClick={onZoomOut} />
        <IconButton
          variant="SurfaceVariant"
          size="400"
          radii="Pill"
          onClick={onZoomToggle}
          aria-label={toggleName(zoom)}
          title={percent(zoom)}
        >
          <Icon size="100" src={Icons.Search} />
        </IconButton>
        <ZoomStep way="In" {...step} onClick={onZoomIn} />
      </div>
      <div className={css.EndGroup}>
        <CompactSwitch
          what="gallery"
          on={galleryShown}
          icon={galleryShown ? Icons.EyeBlind : Icons.Photo}
          onClick={onGalleryToggle}
        />
        <CompactSwitch what="metadata" on={infoShown} icon={Icons.Info} onClick={onInfoToggle} />
        <IconButton
          variant="Primary"
          size="400"
          radii="300"
          onClick={onDownload}
          disabled={!canDownload}
          aria-disabled={!canDownload}
          aria-label="Download image"
        >
          <Icon size="100" src={Icons.Download} />
        </IconButton>
      </div>
    </Header>
  );
}

/** What can be done with the picture, above it. */
export function ViewerBar(props: ViewerBarProps) {
  const { compact } = props;
  return compact ? <CompactBar {...props} /> : <WideBar {...props} />;
}
