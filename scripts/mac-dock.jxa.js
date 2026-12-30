// What the Dock shows, and presses in an app, on macOS' own screen: run by
// osascript -l JavaScript (test-mac-restart.mjs). The runner's shell may drive
// System Events.
//
//   <app> list            the Dock's items: [{ kind, name, running }]
//   <app> front           { front, windows }: the app in front, and how many
//                         windows <app> has (-1 where it does not run)
//   <app> press           presses the app's first icon in the Dock
//   <app> menu <title>    chooses the item of the app menu that starts so
//   <app> tray <title>    chooses the item of its menu bar icon that starts so
//   <app> button <title>  presses a button of one of its windows, or of a box
//                         macOS shows for it
//   <app> click <x> <y>   clicks a place on the screen

ObjC.import('Cocoa');

const events = Application('System Events');

const or = (otherwise, look) => {
  try {
    const seen = look();
    return seen === undefined || seen === null ? otherwise : seen;
  } catch {
    return otherwise;
  }
};

const click = (x, y, right = false) => {
  const button = right ? $.kCGMouseButtonRight : $.kCGMouseButtonLeft;
  const [down, up] = right
    ? [$.kCGEventRightMouseDown, $.kCGEventRightMouseUp]
    : [$.kCGEventLeftMouseDown, $.kCGEventLeftMouseUp];
  [$.kCGEventMouseMoved, down, up].forEach((kind) => {
    const event = $.CGEventCreateMouseEvent($(), kind, { x, y }, button);
    $.CGEventPost($.kCGHIDEventTap, event);
    delay(0.1);
  });
};
const middle = (element) => {
  const [x, y] = element.position();
  const [width, height] = element.size();
  return [x + width / 2, y + height / 2];
};

const inDock = () =>
  events.processes
    .byName('Dock')
    .lists[0].uiElements()
    .map((item) => ({
      item,
      kind: or('', () => item.subrole()),
      name: or('', () => item.name()),
      running: or(false, () => item.attributes.byName('AXIsApplicationRunning').value()),
    }));

const chosen = (items, title) => {
  const found = items.find((item) => or('', () => item.name()).startsWith(title));
  if (found) found.click();
  return !!found;
};

// osascript calls it.
// eslint-disable-next-line no-unused-vars
function run([app, what, ...rest]) {
  const its = events.processes.byName(app);
  const title = rest[0];
  if (what === 'list') {
    return JSON.stringify(inDock().map(({ kind, name, running }) => ({ kind, name, running })));
  }
  if (what === 'front') {
    return JSON.stringify({
      front: or('', () => events.processes.whose({ frontmost: true })[0].name()),
      windows: or(-1, () => its.windows.length),
    });
  }
  if (what === 'press') {
    inDock()
      .find(({ name }) => name === app)
      .item.actions.byName('AXPress')
      .perform();
    return 'pressed';
  }
  if (what === 'menu') {
    if (chosen(its.menuBars[0].menuBarItems[1].menus[0].menuItems(), title)) return 'chosen';
    throw new Error(`no such item: ${title}`);
  }
  if (what === 'tray') {
    // A left click brings the window.
    const icon = its.menuBars[1].menuBarItems[0];
    click(...middle(icon), true);
    delay(1);
    const items = or([], () => icon.menus[0].menuItems());
    if (items.length > 0 && chosen(items, title)) return 'chosen';
    // The open menu takes the words typed into it.
    events.keystroke(title);
    delay(0.5);
    events.keyCode(36);
    return 'typed';
  }
  if (what === 'button') {
    const seen = [];
    // A box without a window of the app's is a program of macOS'.
    const asking = events.processes.byName('UserNotificationCenter');
    const open = [its, asking].flatMap((one) => or([], () => one.windows()));
    const holders = open.flatMap((window) => [window, ...or([], () => window.sheets())]);
    const buttons = holders.flatMap((holder) => or([], () => holder.buttons()));
    const all = [...buttons, ...holders.flatMap((holder) => or([], () => holder.entireContents()))];
    const found = all.find((one) => {
      const named = [or('', () => one.name()), or('', () => one.title())];
      const kind = or('', () => one.role());
      if (kind === 'AXButton') seen.push(named.join('/'));
      return kind === 'AXButton' && named.includes(title);
    });
    if (!found) throw new Error(`no such button: ${title}; there are ${seen.join(', ')}`);
    found.click();
    return 'pressed';
  }
  if (what === 'click') {
    click(Number(rest[0]), Number(rest[1]));
    return 'clicked';
  }
  throw new Error(`what is ${what}?`);
}
