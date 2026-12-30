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
  'src/app/hooks/useBanner.ts': [1, 'asks itself'],
  'src/app/hooks/useCachedMediaSrc.ts': [1, 'asks itself'],
  'src/app/hooks/usePictureNameColor.ts': [1, 'asks itself'],
  'src/app/utils/media/avatarNotification.ts': [1, 'asks itself'],
  'src/app/features/message-search/ResultMessage.tsx': [
    1,
    'attachments: wait by useRoomMediaAutoLoad',
  ],
  'src/app/features/message-search/ResultReactions.tsx': [1, 'asks itself'],
  'src/app/components/RenderMessageContent.tsx': [2, 'attachments: wait by useRoomMediaAutoLoad'],
  'src/app/components/media/Image.tsx': [1, 'attachments: wait by useRoomMediaAutoLoad'],
  'src/app/components/message/content/ImageContent.tsx': [
    1,
    'attachments: wait by useRoomMediaAutoLoad',
  ],
  'src/app/features/room/timeline/TimelineRowView.tsx': [
    1,
    'attachments: wait by useRoomMediaAutoLoad',
  ],
  'src/app/features/room/message/CompactedImageGroup.tsx': [
    1,
    'attachments: wait by useRoomMediaAutoLoad',
  ],
  'src/app/features/room/room-event-summary/RoomEventSummary.tsx': [
    1,
    'attachments: wait by useRoomMediaAutoLoad',
  ],
  'src/app/hooks/media/usePlayableFile.ts': [1, 'a video or sound that was pressed'],
  'src/app/hooks/useMediaDownload.ts': [3, 'a file that was saved'],
  'src/app/components/crop/CropBox.tsx': [1, 'a file just picked'],
  'src/app/components/crop/pictureFile.ts': [1, 'a file just picked'],
  'src/app/components/file-preview/FilePreviewTile.tsx': [1, 'a file just picked'],
  'src/app/components/upload-card/FilePicture.tsx': [1, 'a file just picked'],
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
  'src/app/features/preferences/faces.tsx': [1, 'an invented person, drawn by the app'],
  'src/app/pages/auth/ProviderIcon.tsx': [
    2,
    'names a sign-in button, where there is no account yet',
  ],
  'src/app/utils/dom.ts': [1, 'reads the size of a file it is given'],
  'src/app/utils/media/avatarImages.ts': [1, 'decodes what loadAvatarMedia gave'],
  'src/app/utils/media/canvasReadback.ts': [1, 'decodes a file it is given'],
  'src/app/utils/media/firstFrame.ts': [1, 'decodes a file it is given'],
  'src/app/utils/media/nativeAvatar.ts': [1, 'decodes a file it is given'],
  'src/app/utils/media/objectUrls.ts': [2, 'decodes a file it is given'],
  'src/app/utils/media/receivedMedia.ts': [2, 'decodes a file it is given'],
  'src/app/utils/media/validatePackMedia.ts': [1, 'decodes a file it is given'],
  'src/app/components/avatar/AvatarViewer.tsx': [1, 'a profile picture that was opened'],
  'src/app/components/banner/BannerBox.tsx': [1, 'asked: changing the banner'],
  'src/app/components/emoji-board/EmojiBoard.tsx': [1, 'asked: opened to choose a picture'],
  'src/app/components/image-viewer/ImageViewer.tsx': [
    2,
    'a picture that was opened, and those beside it that may load',
  ],
  'src/app/components/image-viewer/ViewerPicture.tsx': [1, 'a picture that was opened'],
  'src/app/components/message/content/FileContent.tsx': [2, 'a file that was pressed'],
  'src/app/components/message/content/usePicture.ts': [
    2,
    'attachments: wait by useRoomMediaAutoLoad',
  ],
  'src/app/components/url-preview/UrlPreviewCard.tsx': [
    8,
    'link previews: wait by useRoomMediaAutoLoad',
  ],
  'src/app/features/own-pack/AddToPack.tsx': [1, "asked: adding to the user's own pack"],
  'src/app/features/person-card/PersonCard.tsx': [
    1,
    'asked: only once "Show pictures" was pressed',
  ],
  'src/app/features/preferences/PictureRow.tsx': [1, 'asked: changing a picture'],
  'src/app/features/preferences/banner/BannerRow.tsx': [
    2,
    'asked: changing the banner; draws what useAvatarMedia gives',
  ],
  'src/app/features/preferences/packs/PackFace.tsx': [1, 'asked: changing a pack'],
  'src/app/features/preferences/room/pages/RolesPage.tsx': [1, "asked: changing a role's picture"],
  'src/app/features/room/timelineImageViewer.tsx': [
    3,
    'a picture that was opened, and those beside it that may load',
  ],
  'src/app/hooks/useAvatarMedia.ts': [3, 'asks itself; the plain fetch reads a file just picked'],
  'src/app/pages/auth/providerIconFile.ts': [
    1,
    'names a sign-in button, where there is no account yet',
  ],
  'src/app/utils/matrix.ts': [4, 'the downloads themselves'],
  'src/app/utils/media/loadAvatarMedia.ts': [1, 'behind the loaders above'],
  'src/app/utils/media/mediaClient.ts': [6, 'the downloads themselves'],
  'src/app/utils/media/packMediaResource.ts': [1, 'behind demandPackResource'],
  'src/app/utils/media/packMediaTransfer.ts': [1, 'behind demandPackResource'],
  'src/app/utils/media/readBanner.ts': [1, 'behind watchBanner'],
  'src/app/utils/media/browserDownload.ts': [1, 'a file that was saved'],
  'src/app/utils/desktop.ts': [1, 'a data address, turned into bytes'],
  'src/app/utils/clientConfigFile.ts': [1, 'no picture: the configuration'],
  'src/app/components/url-preview/twitterUrl.ts': [1, 'no picture: what a link preview says'],
  'src/app/hooks/mentionScan.ts': [4, 'no picture: a function of its own, for messages'],
  'src/app/host/ways.ts': [1, 'no picture: a command to the app'],
  'src/app/perf/perf.ts': [1, 'no picture: measurements'],
  'src/app/state/appRestart.ts': [1, 'no picture: whether the app answers'],
  'src/app/state/webUpdate.ts': [1, 'no picture: the version of the web client'],
  'src/backend/hostFile.ts': [1, 'a file that the host is asked for'],
  'src/backend/tauriTransport.ts': [1, 'no picture: messages to the backend'],
  'src/sw.ts': [2, 'passes on what the page asks for'],
};

const NAMES =
  'loadAvatarMedia|prepareAvatarImage|loadPackMediaDisplay|demandPackResource|watchBanner|downloadMedia|downloadMediaWithProgress|downloadEncryptedMedia|downloadDecryptedMedia|fetchNative|fetch';
const LOADERS = `^(${NAMES})$`;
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
      { selector: 'JSXAttribute[name.name="poster"]', message: MESSAGE },
      // A loader under another name.
      {
        selector: `ImportSpecifier[imported.name=/${LOADERS}/]:not([local.name=/${LOADERS}/])`,
        message: MESSAGE,
      },
      // The two ways to let pictures load whatever the setting says.
      { selector: 'JSXOpeningElement[name.name="PicturesAsked"]', message: MESSAGE },
      {
        selector: 'CallExpression[callee.name="useAvatarMedia"] Property[key.name="original"]',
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
  new RegExp(
    `<(?:img|image|Image|AvatarImage|PicturesAsked)\\b|new Image\\b|createElement\\('img'|url\\(|poster=|original:|\\b(?:${NAMES})\\b`
  ).test(text);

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
