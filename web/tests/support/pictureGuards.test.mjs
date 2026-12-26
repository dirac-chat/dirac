// node --test web/tests/support/pictureGuards.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { MESSAGE, PICTURE_PLACES, pictureGuardText, pictureGuardTree } from './pictureGuards.mjs';

test('a picture loaded around the setting is refused', async () => {
  for (const code of [
    'const a = <img src={mediaUrl(person.avatarUrl, 96)} alt="" />;',
    'const a = <Avatar><AvatarImage src={src} /></Avatar>;',
    'const a = <Image src={src} alt="" />;',
    'const a = <svg><image href={src} /></svg>;',
    'const a = <div style={{ backgroundImage: `url(${src})` }} />;',
    'const picture = new Image();',
    "const picture = document.createElement('img');",
    'loadAvatarMedia(mx, mxc, { size: 64 });',
    'const stop = watchBanner(client, mxc, true, listener);',
    'demandPackResource(key, token, demand);',
    'const blob = await downloadMedia(media.mxcUrlToHttp(mxc));',
    'const blob = await downloadDecryptedMedia(src, type, encInfo, token);',
    'const answer = await fetchNative(media.mxcUrlToHttp(mxc));',
    'const answer = await fetch(media.mxcUrlToHttp(mxc));',
    "import { loadAvatarMedia as load } from './loadAvatarMedia';",
    'const a = <video poster={src} />;',
    'const a = <PicturesAsked><MemberList /></PicturesAsked>;',
    'const { src } = useAvatarMedia(source, { original: true });',
  ]) {
    assert.ok((await pictureGuardText(code)).includes(MESSAGE), code);
  }
  for (const code of [
    'const a = <UserAvatar userId={userId} src={mediaUrl(picture, 48)} renderFallback={nobody} />;',
    'const a = <PackMedia mxc={mxc} size={32} alt={shortcode} />;',
    'const a = <BannerPicture banner={banner} />;',
    'const a = <div style={{ background: color.Surface.Container }} />;',
    'const address = media.mxcUrlToHttp(mxc);',
  ]) {
    assert.deepEqual(await pictureGuardText(code), [], code);
  }
});

test('pictures load and are drawn in the listed places only', async () => {
  const found = await pictureGuardTree();
  const listed = Object.fromEntries(
    Object.entries(PICTURE_PLACES).map(([file, [count]]) => [file, count])
  );
  const added = Object.entries(found).filter(([file, count]) => count > (listed[file] ?? 0));
  assert.deepEqual(added, [], MESSAGE);
  const gone = Object.entries(listed).filter(([file, count]) => (found[file] ?? 0) < count);
  assert.deepEqual(gone, [], 'PICTURE_PLACES lists more than there is: lower it');
});
