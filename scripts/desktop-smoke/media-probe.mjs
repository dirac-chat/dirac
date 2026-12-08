// Runs in the installed app's page. The macOS smoke build exposes the same
// DOM measurements to XCTest as accessible, noninteractive text.
export function mediaDimensions() {
  const cases = {
    image: 'img[alt="Smoke image.png"]',
    memberAvatar: 'img[alt="Smoke Media Peer"]',
    roomAvatar: 'header img[alt^="Desktop Smoke "]',
    messageEmoji: '[data-testid="timeline"] img[alt="smoke_comet"]',
    boardEmoji: '[data-emoji-shortcode="smoke_comet"] img',
    encryptedImage: 'img[alt="Smoke encrypted.png"]',
    preview: '[data-testid="url-previews"] img[alt="Smoke Link Preview"]',
  };
  return Object.fromEntries(Object.entries(cases).map(([name, selector]) => {
    const images = Array.from(document.querySelectorAll(selector));
    const rendered = images.find((image) =>
      image.getBoundingClientRect().width > 0 && image.getBoundingClientRect().height > 0
      && image.naturalWidth > 0 && image.naturalHeight > 0
      && /^(?:blob:|dirac-media:|https?:\/\/dirac-media\.localhost\/)/.test(image.currentSrc));
    return [name, rendered ? [rendered.naturalWidth, rendered.naturalHeight] : null];
  }));
}

export function exposeMediaDimensions() {
  const region = document.createElement('div');
  region.style.cssText =
    'position:fixed;bottom:0;left:0;opacity:.05;pointer-events:none;z-index:2147483647;font:11px monospace';
  document.body.append(region);

  // XCTest cannot consistently find the icon-only composer control in the
  // WKWebView tree. This smoke-only button activates that real control.
  const emojiBoard = document.createElement('button');
  emojiBoard.type = 'button';
  emojiBoard.textContent = 'Open smoke emoji board';
  emojiBoard.style.cssText =
    'position:fixed;left:8px;top:50%;opacity:.1;z-index:2147483647';
  emojiBoard.addEventListener('click', () => {
    document.querySelector('button[aria-label="Emoji"]:enabled')?.click();
  });
  document.body.append(emojiBoard);

  function update() {
    const sizes = Object.entries(mediaDimensions())
      .map(([name, size]) => `smoke-${name}-${size?.join('x') ?? 'waiting'}`);
    const room = document.querySelector('[data-testid="room-title"]')?.textContent.trim();
    if (room) sizes.push(`smoke-room-${room}`);
    const timeline = document.querySelector('[data-testid="timeline"]');
    const pulse = timeline?.innerText.match(/\bSmoke sync ([0-9a-f]{12})\b/)?.[1];
    if (pulse) sizes.push(`smoke-peer-${pulse}`);
    const label = sizes.join(' ');
    if (region.textContent !== label) region.textContent = label;
  }
  update();
  setInterval(update, 500);
}
