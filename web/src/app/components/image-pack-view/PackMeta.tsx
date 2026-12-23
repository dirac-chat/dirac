import React, { FormEventHandler, ReactNode, useCallback, useState, useId } from 'react';
import {
  Box,
  Text,
  Avatar,
  AvatarImage,
  AvatarFallback,
  Button,
  Icon,
  Icons,
  Input,
  TextArea,
  Chip,
} from 'folds';
import Linkify from 'linkify-react';
import { PackMedia } from '../PackMedia';
import { nameInitials } from '../../utils/common';
import { BreakWord } from '../../styles/Text.css';
import { LINKIFY_OPTS } from '../../plugins/react-custom-html-parser';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { useFilePicker } from '../../hooks/useFilePicker';
import { useObjectURL } from '../../hooks/useObjectURL';
import {
  PackUpload,
  PackUploadItem,
  PackOptimizationSwitch,
  packOptimizationLabel,
} from './PackUpload';
import { PackUploadSession } from '../../utils/media/uploadPackMedia';
import { localAvatar } from '../../utils/media/avatarSource';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { PackMetaReader } from '../../plugins/custom-emoji';

type ImagePackAvatarProps = {
  url?: string;
  name?: string;
};
function ImagePackAvatar({ url, name }: ImagePackAvatarProps) {
  let content = (
    <AvatarFallback>
      <Text size="H2">{nameInitials(name ?? 'Unknown')}</Text>
    </AvatarFallback>
  );
  if (url?.startsWith('mxc://'))
    content = (
      <PackMedia
        mxc={url}
        size={64}
        persist
        alt={name ?? 'Unknown'}
        style={{ width: '100%', height: '100%', objectFit: 'contain' }}
      />
    );
  else if (localAvatar(url)) content = <AvatarImage src={url} alt={name ?? 'Unknown'} />;
  return (
    <Avatar size="500" className={ContainerColor({ variant: 'Secondary' })}>
      {content}
    </Avatar>
  );
}

type ImagePackProfileProps = {
  meta: PackMetaReader;
  canEdit?: boolean;
  onEdit?: () => void;
  actions?: ReactNode;
};
export function ImagePackProfile({ meta, canEdit, onEdit, actions }: ImagePackProfileProps) {
  const avatarUrl = meta.avatar;

  return (
    <Box gap="400">
      <Box grow="Yes" direction="Column" gap="300">
        <Box direction="Column" gap="100">
          <Text className={BreakWord} size="H5">
            {meta.name ?? 'Unknown'}
          </Text>
          {meta.attribution && (
            <Text className={BreakWord} size="T200">
              <Linkify options={LINKIFY_OPTS}>{meta.attribution}</Linkify>
            </Text>
          )}
        </Box>
        {(canEdit || actions) && (
          <Box gap="200" wrap="Wrap" alignItems="Start">
            {canEdit && (
              <Chip
                variant="Secondary"
                fill="Soft"
                radii="300"
                before={<Icon size="50" src={Icons.Pencil} />}
                onClick={onEdit}
                outlined
              >
                <Text size="B300">Edit</Text>
              </Chip>
            )}
            {actions}
          </Box>
        )}
      </Box>
      <Box shrink="No">
        <ImagePackAvatar url={avatarUrl} name={meta.name} />
      </Box>
    </Box>
  );
}

type ImagePackProfileEditProps = {
  meta: PackMetaReader;
  onCancel: () => void;
  onSave: (meta: PackMetaReader) => void;
};
export function ImagePackProfileEdit({ meta, onCancel, onSave }: ImagePackProfileEditProps) {
  const labelId = useId();
  const [avatar, setAvatar] = useState(meta.avatar);

  const avatarUrl = avatar;

  const [imageItem, setImageItem] = useState<PackUploadItem>();
  const [session] = useState(() => new PackUploadSession());
  const [optimize] = useSetting(settingsAtom, 'optimizePackImages');
  const [result, setResult] = useState('');
  const avatarFileUrl = useObjectURL(imageItem?.file);
  const uploadingAvatar = !!imageItem;
  const pickFile = useFilePicker(
    useCallback(
      (file: File) => {
        setImageItem({ id: crypto.randomUUID(), file, optimize, usage: 'avatar' });
      },
      [optimize]
    ),
    false
  );

  const handleRemoveUpload = useCallback(() => {
    setImageItem(undefined);
  }, []);

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (uploadingAvatar) return;

    const target = evt.target as HTMLFormElement | undefined;
    const nameInput = target?.nameInput as HTMLInputElement | undefined;
    const attributionTextArea = target?.attributionTextArea as HTMLTextAreaElement | undefined;
    if (!nameInput || !attributionTextArea) return;

    const name = nameInput.value.trim();
    const attribution = attributionTextArea.value.trim();
    if (!name) return;

    const metaReader = new PackMetaReader({
      ...meta.content,
      avatar_url: avatar,
      display_name: name,
      attribution,
    });
    onSave(metaReader);
  };

  return (
    <Box as="form" onSubmit={handleSubmit} direction="Column" gap="400">
      <PackOptimizationSwitch />
      {result && (
        <Text size="T200" role="status">
          {result}
        </Text>
      )}
      <Box gap="400">
        <Box grow="Yes" direction="Column" gap="100">
          <Text size="L400">Pack Avatar</Text>
          {imageItem ? (
            <Box gap="200" direction="Column">
              <PackUpload
                item={imageItem}
                session={session}
                onRemove={handleRemoveUpload}
                onComplete={(id, image, media) => {
                  if (imageItem.id !== id) return;
                  setAvatar(image.url);
                  setResult(packOptimizationLabel(media));
                  setImageItem(undefined);
                }}
              />
            </Box>
          ) : (
            <Box gap="200">
              <Button
                type="button"
                size="300"
                variant="Secondary"
                fill="Soft"
                radii="300"
                onClick={() => pickFile('image/*')}
              >
                <Text size="B300">Upload</Text>
              </Button>
              {!avatar && meta.avatar && (
                <Button
                  type="button"
                  size="300"
                  variant="Success"
                  fill="None"
                  radii="300"
                  onClick={() => setAvatar(meta.avatar)}
                >
                  <Text size="B300">Reset</Text>
                </Button>
              )}
              {avatar && (
                <Button
                  type="button"
                  size="300"
                  variant="Critical"
                  fill="None"
                  radii="300"
                  onClick={() => setAvatar(undefined)}
                >
                  <Text size="B300">Remove</Text>
                </Button>
              )}
            </Box>
          )}
        </Box>
        <Box shrink="No">
          <ImagePackAvatar url={avatarFileUrl ?? avatarUrl} name={meta.name} />
        </Box>
      </Box>
      <Box direction="Inherit" gap="100">
        <Text id={`${labelId}name`} size="L400">
          Name
        </Text>
        <Input
          aria-labelledby={`${labelId}name`}
          name="nameInput"
          defaultValue={meta.name}
          variant="Secondary"
          radii="300"
          required
        />
      </Box>
      <Box direction="Inherit" gap="100">
        <Text id={`${labelId}attribution`} size="L400">
          Attribution
        </Text>
        <TextArea
          aria-labelledby={`${labelId}attribution`}
          name="attributionTextArea"
          defaultValue={meta.attribution}
          variant="Secondary"
          radii="300"
        />
      </Box>
      <Box gap="300">
        <Button type="submit" variant="Success" size="300" radii="300" disabled={uploadingAvatar}>
          <Text size="B300">Save</Text>
        </Button>
        <Button
          type="reset"
          onClick={onCancel}
          variant="Secondary"
          fill="Soft"
          size="300"
          radii="300"
        >
          <Text size="B300">Cancel</Text>
        </Button>
      </Box>
    </Box>
  );
}
