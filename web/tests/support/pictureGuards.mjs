// Build-time guard of "Load pictures and videos automatically": in "Never,
// even for profiles" no picture loads by itself. One place says whether one
// may, src/app/state/hooks/picturesHeld.tsx, and what loads pictures asks
// there, so a view that shows one through UserAvatar, RoomAvatar, PackMedia,
// CustomEmoji or BannerPicture needs nothing of its own. A view with an <img>
// or a download of its own goes around it: this refuses it. `npm test --prefix
// web` (CI's Checks) runs it.
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { webRoot } from './shownDataGuards.mjs';

const require = createRequire(import.meta.url);
const { ESLint } = require('eslint');

export const MESSAGE =
  'A picture loaded around the setting that holds pictures back. Show it with UserAvatar, RoomAvatar, PackMedia, CustomEmoji or BannerPicture, or ask usePicturesHeld (src/app/state/hooks/picturesHeld.tsx) and list the place in tests/support/pictureGuards.mjs.';

/**
 * Every place that loads or draws a picture by itself, with how many times
 * and why no picture gets around the setting there.
 */
export const PICTURE_PLACES = {
  'src/app/components/PackMedia.tsx': [2, 'draws what useCachedMediaSrc gives, which asks'],
  'src/app/components/avatar/AvatarPicture.tsx': [1, 'draws what useAvatarMedia gives, which asks'],
  'src/app/components/banner/BannerPicture.tsx': [2, 'draws what useBanner gives, and asks itself'],
  'src/app/components/message/InlinePicture.tsx': [
    1,
    'draws what useCachedMediaSrc gives, which asks',
  ],
  'src/app/components/power/PowerIcon.tsx': [1, 'asks itself'],
  'src/app/features/person-card/Strip.tsx': [1, 'draws what useAvatarMedia gives, which asks'],
  'src/app/hooks/useAvatarMedia.ts': [1, 'asks itself'],
  'src/app/hooks/useBanner.ts': [1, 'asks itself'],
  'src/app/hooks/useCachedMediaSrc.ts': [1, 'asks itself'],
  'src/app/hooks/usePictureNameColor.ts': [1, 'asks itself'],
  'src/app/utils/media/avatarNotification.ts': [1, 'asks itself'],
  'src/app/features/message-search/SearchResultGroup.tsx': [
    2,
    'a reaction asks itself; an attachment waits by useRoomMediaAutoLoad',
  ],
  'src/app/components/RenderMessageContent.tsx': [2, 'attachments: wait by useRoomMediaAutoLoad'],
  'src/app/components/media/Image.tsx': [1, 'attachments: wait by useRoomMediaAutoLoad'],
  'src/app/components/message/content/FileContent.tsx': [1, 'a file that was pressed'],
  'src/app/components/message/content/ImageContent.tsx': [
    1,
    'attachments: wait by useRoomMediaAutoLoad',
  ],
  'src/app/components/message/content/usePicture.ts': [
    1,
    'attachments: wait by useRoomMediaAutoLoad',
  ],
  'src/app/features/room/RoomTimeline.tsx': [1, 'attachments: wait by useRoomMediaAutoLoad'],
  'src/app/features/room/message/CompactedImageGroup.tsx': [
    1,
    'attachments: wait by useRoomMediaAutoLoad',
  ],
  'src/app/features/room/room-event-summary/RoomEventSummary.tsx': [
    1,
    'attachments: wait by useRoomMediaAutoLoad',
  ],
  'src/app/components/url-preview/UrlPreviewCard.tsx': [
    7,
    'link previews: wait by useRoomMediaAutoLoad',
  ],
  'src/app/components/image-viewer/ImageViewer.tsx': [
    2,
    'a picture that was opened, and those beside it',
  ],
  'src/app/features/room/timelineImageViewer.tsx': [1, 'a picture that was opened'],
  'src/app/hooks/media/usePlayableFile.ts': [1, 'a video or sound that was pressed'],
  'src/app/hooks/useMediaDownload.ts': [3, 'a file that was saved'],
  'src/app/components/crop/CropBox.tsx': [1, 'a file just picked'],
  'src/app/components/crop/pictureFile.ts': [1, 'a file just picked'],
  'src/app/components/file-preview/FilePreviewTile.tsx': [1, 'a file just picked'],
  'src/app/components/upload-card/UploadCardRenderer.tsx': [1, 'a file just picked'],
  'src/app/features/create/PictureButton.tsx': [1, 'a file just picked'],
  'src/app/features/outbox/RoomOutboxTray.tsx': [1, 'a file just picked'],
  'src/app/features/message-search/filters/pictures.tsx': [
    1,
    'the emoji to search for, opened to choose one',
  ],
  'src/app/features/own-pack/nearOwn.ts': [2, "adding to the user's own pack, once pressed"],
  'src/app/features/own-pack/useCopyIntoPack.ts': [
    1,
    "adding to the user's own pack, once pressed",
  ],
  'src/app/features/preferences/packs/usePackEditing.ts': [1, 'changing a pack'],
  'src/app/features/preferences/banner/BannerRow.tsx': [
    1,
    'draws what useAvatarMedia gives, which asks',
  ],
  'src/app/features/preferences/faces.tsx': [1, 'an invented person, drawn by the app'],
  'src/app/pages/auth/ProviderIcon.tsx': [
    2,
    'names a sign-in button, where there is no account yet',
  ],
  'src/app/utils/matrix.ts': [3, 'the downloads themselves'],
  'src/app/utils/dom.ts': [1, 'reads the size of a file it is given'],
  'src/app/utils/media/avatarImages.ts': [1, 'decodes what loadAvatarMedia gave'],
  'src/app/utils/media/canvasReadback.ts': [1, 'decodes a file it is given'],
  'src/app/utils/media/firstFrame.ts': [1, 'decodes a file it is given'],
  'src/app/utils/media/nativeAvatar.ts': [1, 'decodes a file it is given'],
  'src/app/utils/media/objectUrls.ts': [2, 'decodes a file it is given'],
  'src/app/utils/media/receivedMedia.ts': [2, 'decodes a file it is given'],
  'src/app/utils/media/validatePackMedia.ts': [1, 'decodes a file it is given'],
};

const LOADERS =
  '^(loadAvatarMedia|demandPackResource|watchBanner|downloadMedia|downloadMediaWithProgress|downloadEncryptedMedia)$';
const DRAWN = '^(img|image|Image|AvatarImage)$';

export const pictureGuardConfig = {
  parser: '@typescript-eslint/parser',
  parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } },
  rules: {
    'no-restricted-syntax': [
      'error',
      { selector: `CallExpression[callee.name=/${LOADERS}/]`, message: MESSAGE },
      { selector: `JSXOpeningElement[name.name=/${DRAWN}/]`, message: MESSAGE },
      { selector: 'NewExpression[callee.name="Image"]', message: MESSAGE },
      {
        selector: 'CallExpression[callee.property.name="createElement"][arguments.0.value="img"]',
        message: MESSAGE,
      },
      // A picture behind a box is asked for as well.
      {
        selector:
          'JSXAttribute[name.name="style"] Property[key.name=/^background(Image)?$/] TemplateLiteral[quasis.0.value.raw=/url\\(/]',
        message: MESSAGE,
      },
    ],
  },
};

let cachedLinter;
const linter = () => {
  cachedLinter ??= new ESLint({
    cwd: webRoot,
    useEslintrc: false,
    allowInlineConfig: false,
    overrideConfig: pictureGuardConfig,
  });
  return cachedLinter;
};

const mayViolate = (text) =>
  /<(?:img|image|Image|AvatarImage)\b|new Image\b|createElement\('img'|url\(|(?:loadAvatarMedia|demandPackResource|watchBanner|downloadMedia|downloadMediaWithProgress|downloadEncryptedMedia)\(/.test(
    text
  );

const walk = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (
      entry.isFile() &&
      /\.(?:ts|tsx)$/.test(entry.name) &&
      !/\.test\.tsx?$/.test(entry.name)
    )
      out.push(full);
  }
  return out;
};

/** What the guard says of some code. */
export const pictureGuardText = async (code, filePath = 'src/guarded.tsx') => {
  const [result] = await linter().lintText(code, { filePath: path.join(webRoot, filePath) });
  return result.messages.map((message) => message.message);
};

/** Each file that loads or draws a picture by itself, with how often. */
export const pictureGuardTree = async () => {
  const candidates = walk(path.join(webRoot, 'src')).filter((file) =>
    mayViolate(readFileSync(file, 'utf8'))
  );
  const results = candidates.length > 0 ? await linter().lintFiles(candidates) : [];
  const found = {};
  results.forEach((result) => {
    if (result.messages.length === 0) return;
    found[path.relative(webRoot, result.filePath).split(path.sep).join('/')] =
      result.messages.length;
  });
  return found;
};
