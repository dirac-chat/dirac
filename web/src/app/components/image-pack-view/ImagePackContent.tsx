import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { as, Box, Text, config, Button, Menu, Spinner } from 'folds';
import {
  ImagePack,
  ImageUsage,
  PackContent,
  PackImages,
  objectOf,
  setOwnField,
  PackImage,
  PackImageReader,
  packMetaEqual,
  PackMetaReader,
} from '../../plugins/custom-emoji';
import { SequenceCard } from '../sequence-card';
import { ImageTile, ImageTileEdit } from './ImageTile';
import { SettingTile } from '../setting-tile';
import { UsageSwitcher } from './UsageSwitcher';
import { ImagePackProfile, ImagePackProfileEdit } from './PackMeta';
import * as css from './style.css';
import { useFilePicker } from '../../hooks/useFilePicker';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import {
  PackUpload,
  PackUploadItem,
  PackOptimizationSwitch,
  packOptimizationLabel,
} from './PackUpload';
import { PreparedPackMedia } from '../../utils/media/preparePackMedia';
import { PackUploadSession } from '../../utils/media/uploadPackMedia';
import { useOptimizePack } from './useOptimizePack';
import { suffixRename, replaceSpaceWithDash } from '../../utils/common';
import { getFileNameWithoutExt } from '../../utils/mimeTypes';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { PackDestructiveAction } from './PackDestructiveAction';

export type ImagePackContentProps = {
  imagePack: ImagePack;
  canEdit?: boolean;
  onUpdate?: (packContent: PackContent, base: PackContent) => Promise<void>;
  onDelete?: (reviewed: PackContent) => Promise<void>;
  sourceName?: string;
};

export const ImagePackContent = as<'div', ImagePackContentProps>(
  ({ imagePack, canEdit: editAllowed, onUpdate, onDelete, sourceName, ...props }, ref) => {
    const [destructiveOpen, setDestructiveOpen] = useState(false);
    const canEdit = editAllowed && !destructiveOpen;
    const [metaEditing, setMetaEditing] = useState(false);
    const [savedMeta, setSavedMeta] = useState<PackMetaReader>();
    const currentMeta = savedMeta ?? imagePack.meta;

    const images = useMemo(() => Array.from(imagePack.images.collection.values()), [imagePack]);
    const [files, setFiles] = useState<PackUploadItem[]>([]);
    const [optimizeUploads] = useSetting(settingsAtom, 'optimizePackImages');
    const [uploadSession] = useState(() => new PackUploadSession());
    const editBase = useRef(imagePack.content);
    const [results, setResults] = useState<Map<string, string>>(new Map());
    const [uploadedImages, setUploadedImages] = useState<PackImageReader[]>([]);
    const [imagesEditing, setImagesEditing] = useState<Set<string>>(new Set());
    const [savedImages, setSavedImages] = useState<Map<string, PackImageReader>>(new Map());
    const [deleteImages, setDeleteImages] = useState<Set<string>>(new Set());

    const hasImageWithShortcode = useCallback(
      (shortcode: string): boolean => {
        const hasInPack = imagePack.images.collection.has(shortcode);
        if (hasInPack) return true;
        const hasInUploaded =
          uploadedImages.find((img) => img.shortcode === shortcode) !== undefined;
        if (hasInUploaded) return true;
        const hasInSaved =
          Array.from(savedImages).find(([, img]) => img.shortcode === shortcode) !== undefined;
        return hasInSaved;
      },
      [imagePack, savedImages, uploadedImages]
    );

    const pickFiles = useFilePicker(
      useCallback(
        (pickedFiles: File[]) => {
          setFiles((pending) => {
            const names = new Set(pending.map((item) => getFileNameWithoutExt(item.file.name)));
            const items = pickedFiles.map((file) => {
              const base = replaceSpaceWithDash(getFileNameWithoutExt(file.name)) || 'image';
              const taken = (name: string) => names.has(name) || hasImageWithShortcode(name);
              const shortcode = taken(base) ? suffixRename(base, taken) : base;
              names.add(shortcode);
              const ext = file.name.includes('.') ? `.${file.name.split('.').pop()}` : '';
              return {
                id: crypto.randomUUID(),
                file: new File([file], shortcode + ext, { type: file.type }),
                optimize: optimizeUploads,
                usage: currentMeta.usage,
              };
            });
            return [...pending, ...items];
          });
        },
        [hasImageWithShortcode, optimizeUploads, currentMeta]
      ),
      true
    );

    const handleMetaSave = useCallback(
      (editedMeta: PackMetaReader) => {
        setMetaEditing(false);
        setSavedMeta(
          (m) =>
            new PackMetaReader({
              ...imagePack.meta.content,
              ...m?.content,
              ...editedMeta.content,
            })
        );
      },
      [imagePack.meta]
    );

    const handleMetaCancel = () => setMetaEditing(false);

    const handlePackUsageChange = useCallback(
      (usg: ImageUsage[]) => {
        setSavedMeta(
          (m) =>
            new PackMetaReader({
              ...imagePack.meta.content,
              ...m?.content,
              usage: usg,
            })
        );
      },
      [imagePack.meta]
    );

    const handleUploadRemove = useCallback((id: string) => {
      setFiles((fs) => fs.filter((f) => f.id !== id));
    }, []);

    const handleUploadComplete = useCallback(
      (id: string, content: PackImage, media: PreparedPackMedia) => {
        const item = files.find((f) => f.id === id);
        if (!item) return;
        const image = PackImageReader.fromPackImage(getFileNameWithoutExt(item.file.name), content);
        if (!image) return;
        handleUploadRemove(id);
        setUploadedImages((imgs) => [image, ...imgs]);
        setResults((current) =>
          new Map(current).set(image.shortcode, packOptimizationLabel(media))
        );
      },
      [files, handleUploadRemove]
    );

    const optimizer = useOptimizePack(!!canEdit, uploadSession, (shortcode, image, label) => {
      setResults((current) => new Map(current).set(shortcode, label));
      if (!label.startsWith('Failed:'))
        setSavedImages((current) => new Map(current).set(shortcode, image));
    });

    const handleImageEdit = (shortcode: string) => {
      setImagesEditing((shortcodes) => {
        const shortcodeSet = new Set(shortcodes);
        shortcodeSet.add(shortcode);
        return shortcodeSet;
      });
    };
    const handleDeleteToggle = (shortcode: string) => {
      setDeleteImages((shortcodes) => {
        const shortcodeSet = new Set(shortcodes);
        if (shortcodeSet.has(shortcode)) shortcodeSet.delete(shortcode);
        else shortcodeSet.add(shortcode);
        return shortcodeSet;
      });
    };

    const handleImageEditCancel = (shortcode: string) => {
      setImagesEditing((shortcodes) => {
        const shortcodeSet = new Set(shortcodes);
        shortcodeSet.delete(shortcode);
        return shortcodeSet;
      });
    };

    const handleImageEditSave = (shortcode: string, image: PackImageReader) => {
      handleImageEditCancel(shortcode);

      const saveImage =
        shortcode !== image.shortcode && hasImageWithShortcode(image.shortcode)
          ? new PackImageReader(
              suffixRename(image.shortcode, hasImageWithShortcode),
              image.url,
              image.content
            )
          : image;

      setSavedImages((sImgs) => {
        const imgs = new Map(sImgs);
        imgs.set(shortcode, saveImage);
        return imgs;
      });
    };

    const handleResetSavedChanges = () => {
      setResults(new Map());
      setSavedMeta(undefined);
      setFiles([]);
      setUploadedImages([]);
      setSavedImages(new Map());
      setDeleteImages(new Set());
    };

    const [applyState, applyChanges] = useAsyncCallback(
      useCallback(async () => {
        if (!canEdit) throw new Error('You no longer have permission to edit this pack.');
        const base = editBase.current;
        const packImages = { ...objectOf(base.images) } as PackImages;
        const pack: PackContent = {
          ...base,
          pack: savedMeta?.content ?? base.pack,
          images: packImages,
        };
        savedImages.forEach((image, shortcode) => {
          delete packImages[shortcode];
          setOwnField(packImages, image.shortcode, image.content);
        });
        uploadedImages.forEach((image) => {
          const updated = savedImages.get(image.shortcode) ?? image;
          setOwnField(packImages, updated.shortcode, updated.content);
        });
        deleteImages.forEach((shortcode) => {
          delete packImages[shortcode];
          const renamed = savedImages.get(shortcode)?.shortcode;
          if (renamed) delete packImages[renamed];
        });
        await onUpdate?.(pack, base);
      }, [canEdit, savedMeta, uploadedImages, savedImages, deleteImages, onUpdate])
    );

    useEffect(() => {
      if (applyState.status === AsyncStatus.Success) {
        handleResetSavedChanges();
      }
    }, [applyState]);

    const savedChanges =
      (savedMeta && !packMetaEqual(imagePack.meta, savedMeta)) ||
      uploadedImages.length > 0 ||
      savedImages.size > 0 ||
      deleteImages.size > 0;
    useEffect(() => {
      if (
        !savedChanges &&
        !metaEditing &&
        imagesEditing.size === 0 &&
        files.length === 0 &&
        !optimizer.running
      )
        editBase.current = imagePack.content;
    }, [imagePack, savedChanges, metaEditing, imagesEditing.size, files.length, optimizer.running]);
    const canApplyChanges =
      !!canEdit &&
      !optimizer.running &&
      !metaEditing &&
      imagesEditing.size === 0 &&
      files.length === 0;
    const applying = applyState.status === AsyncStatus.Loading;
    let destructiveDisabledReason: string | undefined;
    if (savedChanges || metaEditing || imagesEditing.size > 0) {
      destructiveDisabledReason = 'Apply or discard your pending edits first.';
    }
    if (applying || optimizer.running || files.length > 0) {
      destructiveDisabledReason = 'Finish or cancel saving, uploads, and optimization first.';
    }

    const renderImage = (image: PackImageReader) => (
      <SequenceCard
        key={image.shortcode}
        style={{ padding: config.space.S300 }}
        variant={deleteImages.has(image.shortcode) ? 'Critical' : 'SurfaceVariant'}
        direction="Column"
        gap="400"
      >
        {imagesEditing.has(image.shortcode) ? (
          <ImageTileEdit
            defaultShortcode={image.shortcode}
            image={savedImages.get(image.shortcode) ?? image}
            packUsage={currentMeta.usage}
            onCancel={handleImageEditCancel}
            onSave={handleImageEditSave}
          />
        ) : (
          <ImageTile
            defaultShortcode={image.shortcode}
            image={savedImages.get(image.shortcode) ?? image}
            packUsage={currentMeta.usage}
            canEdit={canEdit && !optimizer.running && !applying}
            onOptimize={() =>
              canApplyChanges &&
              !applying &&
              optimizer.start(
                [{ key: image.shortcode, image: savedImages.get(image.shortcode) ?? image }],
                currentMeta.usage
              )
            }
            result={results.get(image.shortcode)}
            onEdit={handleImageEdit}
            deleted={deleteImages.has(image.shortcode)}
            onDeleteToggle={handleDeleteToggle}
          />
        )}
      </SequenceCard>
    );

    return (
      <Box grow="Yes" direction="Column" gap="700" {...props} ref={ref}>
        {savedChanges && (
          <Menu className={css.UnsavedMenu} variant="Success">
            <Box alignItems="Center" gap="400">
              <Box grow="Yes" direction="Column">
                {applyState.status === AsyncStatus.Error ? (
                  <Text size="T200">
                    <b>
                      {applyState.error instanceof Error
                        ? applyState.error.message
                        : 'Failed to apply changes. Please try again.'}
                    </b>
                  </Text>
                ) : (
                  <Text size="T200">
                    <b>Changes saved! Apply when ready.</b>
                  </Text>
                )}
              </Box>
              <Box shrink="No" gap="200">
                <Button
                  size="300"
                  variant="Success"
                  fill="None"
                  radii="300"
                  disabled={!canApplyChanges || applying}
                  onClick={handleResetSavedChanges}
                >
                  <Text size="B300">Reset</Text>
                </Button>
                <Button
                  size="300"
                  variant="Success"
                  radii="300"
                  disabled={!canApplyChanges || applying}
                  before={applying && <Spinner variant="Success" fill="Solid" size="100" />}
                  onClick={() => applyChanges().catch(() => undefined)}
                >
                  <Text size="B300">Apply Changes</Text>
                </Button>
              </Box>
            </Box>
          </Menu>
        )}
        <Box direction="Column" gap="100">
          <Text size="L400">Pack</Text>

          <SequenceCard
            style={{ padding: config.space.S300 }}
            variant="SurfaceVariant"
            direction="Column"
            gap="400"
          >
            {metaEditing ? (
              <ImagePackProfileEdit
                meta={currentMeta}
                onCancel={handleMetaCancel}
                onSave={handleMetaSave}
              />
            ) : (
              <ImagePackProfile
                meta={currentMeta}
                canEdit={canEdit && !optimizer.running && !applying}
                onEdit={() => setMetaEditing(true)}
                actions={
                  onDelete && (
                    <PackDestructiveAction
                      imagePack={imagePack}
                      sourceName={sourceName}
                      canEdit={!!editAllowed}
                      onDelete={onDelete}
                      onOpenChange={setDestructiveOpen}
                      disabledReason={destructiveDisabledReason}
                    />
                  )
                }
              />
            )}
          </SequenceCard>
          <SequenceCard
            style={{ padding: config.space.S300 }}
            variant="SurfaceVariant"
            direction="Column"
            gap="400"
          >
            <SettingTile
              title="Images Usage"
              description="Select how the images are being used: as emojis, as stickers, or as both."
              after={
                <UsageSwitcher
                  usage={currentMeta.usage}
                  canEdit={canEdit && !optimizer.running && !applying}
                  onChange={handlePackUsageChange}
                />
              }
            />
          </SequenceCard>
        </Box>
        {images.length === 0 && !canEdit ? null : (
          <Box direction="Column" gap="100">
            <Text size="L400">Images</Text>
            {optimizer.status && (
              <Text size="T200" role="status">
                {optimizer.status}
              </Text>
            )}
            {optimizer.running && (
              <Button size="300" onClick={optimizer.cancel}>
                <Text size="B300">Cancel optimization</Text>
              </Button>
            )}
            {canEdit && (
              <SequenceCard
                style={{ padding: config.space.S300 }}
                variant="SurfaceVariant"
                direction="Column"
                gap="400"
              >
                <PackOptimizationSwitch />
                {images.length > 0 && (
                  <Box alignItems="Start">
                    <Button
                      size="300"
                      variant="Secondary"
                      fill="Soft"
                      radii="300"
                      outlined
                      disabled={optimizer.running || !canApplyChanges || applying}
                      onClick={() =>
                        optimizer.start(
                          images
                            .filter((image) => !deleteImages.has(image.shortcode))
                            .map((image) => ({
                              key: image.shortcode,
                              image: savedImages.get(image.shortcode) ?? image,
                            })),
                          currentMeta.usage
                        )
                      }
                    >
                      <Text size="B300">Optimize existing pack</Text>
                    </Button>
                  </Box>
                )}
                <SettingTile
                  title="Upload Images"
                  description="Select images from your storage to upload them in pack."
                  after={
                    <Button
                      variant="Secondary"
                      fill="Soft"
                      size="300"
                      radii="300"
                      type="button"
                      outlined
                      disabled={optimizer.running || applying}
                      onClick={() => pickFiles('image/*')}
                    >
                      <Text size="B300">Select</Text>
                    </Button>
                  }
                />
              </SequenceCard>
            )}
            {files.map((file) => (
              <SequenceCard
                key={file.id}
                style={{ padding: config.space.S300 }}
                variant="SurfaceVariant"
                direction="Column"
                gap="400"
              >
                <PackUpload
                  item={file}
                  session={uploadSession}
                  onRemove={handleUploadRemove}
                  onComplete={handleUploadComplete}
                />
              </SequenceCard>
            ))}
            {uploadedImages.map(renderImage)}
            {images.map(renderImage)}
          </Box>
        )}
      </Box>
    );
  }
);
