import React, { useRef, useState } from 'react';
import { Box, Button, Chip, Dialog, Text, Spinner, Icon, Icons, config } from 'folds';
import { ImagePack, PackContent } from '../../plugins/custom-emoji';
import { DrawerOrModal } from '../drawer/DrawerOrModal';

type Props = {
  imagePack: ImagePack;
  sourceName?: string;
  disabledReason?: string;
  canEdit: boolean;
  onDelete: (reviewed: PackContent) => Promise<void>;
  onOpenChange: (open: boolean) => void;
};

export function PackDestructiveAction({
  imagePack,
  sourceName,
  disabledReason,
  canEdit,
  onDelete,
  onOpenChange,
}: Props) {
  const [reviewed, setReviewed] = useState<ImagePack>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const personal = !imagePack.address;
  const label = personal ? 'Reset personal pack' : 'Delete pack';
  const imageCount = reviewed?.images.collection.size ?? 0;
  const imageSummary = `${imageCount} ${imageCount === 1 ? 'image' : 'images'}`;
  const close = () => {
    if (running.current) return;
    setReviewed(undefined);
    onOpenChange(false);
  };
  const submit = async () => {
    if (running.current || !reviewed || !canEdit || disabledReason) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await onDelete(reviewed.content);
      running.current = false;
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to update this pack. Please try again.');
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  return (
    <Box direction="Column" alignItems="Start" gap="200">
      {canEdit && (
        <Chip
          variant="Secondary"
          fill="Soft"
          radii="300"
          outlined
          before={<Icon size="50" src={Icons.Delete} />}
          aria-label={`${label}…`}
          disabled={!!disabledReason || imagePack.deleted}
          onClick={() => {
            setReviewed(imagePack);
            setError(undefined);
            onOpenChange(true);
          }}
        >
          <Text size="B300">{personal ? 'Reset…' : 'Delete…'}</Text>
        </Chip>
      )}
      {canEdit && disabledReason && <Text size="T200">{disabledReason}</Text>}
      {reviewed && (
        <DrawerOrModal
          open
          desktopContent
          scope="delete-image-pack"
          label={label}
          requestClose={close}
          focusTrapOptions={{
            // FocusTrap reads these options on mount. Callbacks must consult the
            // live ref rather than capture the initial (idle) render's busy state.
            escapeDeactivates: (event) => {
              event.stopPropagation();
              return !running.current;
            },
            clickOutsideDeactivates: () => !running.current,
            fallbackFocus: () => dialogRef.current as HTMLDivElement,
            returnFocusOnDeactivate: true,
          }}
        >
          <Dialog ref={dialogRef} tabIndex={-1} variant="Surface" aria-label={label}>
            <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
              <Text size="H4">{label}</Text>
              <Text size="T300">
                {personal
                  ? `Clear ${imageSummary}, name, avatar, and attribution from your personal pack? You can reuse the empty pack afterwards.`
                  : `Delete “${
                      reviewed.meta.name ?? 'Unnamed pack'
                    }” and its ${imageSummary} from ${
                      sourceName ?? 'this room'
                    }? This affects everyone using this pack.`}
              </Text>
              <Text size="T200">
                Previously sent messages, recent emoji shortcuts, and uploaded files will remain.
              </Text>
              {!canEdit && (
                <Text role="alert" size="T200">
                  You no longer have permission to delete this pack.
                </Text>
              )}
              {error && (
                <Text role="alert" size="T200">
                  {error}
                </Text>
              )}
              <Box gap="200" wrap="Wrap">
                <Button disabled={busy} onClick={close}>
                  <Text size="B300">Cancel</Text>
                </Button>
                <Button
                  variant="Critical"
                  disabled={busy || !canEdit || !!disabledReason}
                  onClick={submit}
                  before={busy && <Spinner size="100" />}
                >
                  <Text size="B300">{label}</Text>
                </Button>
              </Box>
            </Box>
          </Dialog>
        </DrawerOrModal>
      )}
    </Box>
  );
}
