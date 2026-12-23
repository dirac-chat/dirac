// What of the desktop app is outside its webview, read and used as a person
// does: the menu of its tray icon, and its message boxes. On Linux the menu
// goes over the session bus, as the panel of a desktop reads it, and the
// boxes are clicked with `xdotool`. On Windows both are found through
// UI Automation and clicked with the mouse, so the suite must run in a
// session with a screen.

import { execFileSync } from 'node:child_process';
import { readlinkSync } from 'node:fs';
import { eventually } from './webdriver.mjs';

const PATIENCE = { timeout: 60_000 };

const linux = () => {
  const bus = (...args) =>
    execFileSync('gdbus', [args[0], '--session', ...args.slice(1)], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  const call = (dest, path, method, ...args) =>
    bus('call', '--dest', dest, '--object-path', path, '--method', method, ...args);
  const DBUS = ['org.freedesktop.DBus', '/org/freedesktop/DBus'];

  const menus = new Map();
  /** Where the menu of the app `pid` is on the bus. */
  const menuOf = (pid) => {
    if (menus.has(pid)) return menus.get(pid);
    const names = call(...DBUS, 'org.freedesktop.DBus.ListNames').match(/:\d+\.\d+/g) ?? [];
    const found = names.flatMap((name) => {
      try {
        const reply = call(...DBUS, 'org.freedesktop.DBus.GetConnectionUnixProcessID', name);
        if (Number(/uint32 (\d+)/.exec(reply)?.[1]) !== pid) return [];
        const tree = bus(
          ...['introspect', '--recurse', '--dest', name],
          ...['--object-path', '/org/ayatana/NotificationItem']
        );
        const path = /node (\S+\/Menu) /.exec(tree)?.[1];
        return path ? [{ name, path }] : [];
      } catch {
        return [];
      }
    });
    if (found.length === 0) throw new Error('the app has no tray menu on the bus');
    menus.set(pid, found[0]);
    return found[0];
  };
  const layout = (pid) => {
    const { name, path } = menuOf(pid);
    const text = call(name, path, 'com.canonical.dbusmenu.GetLayout', '0', '--', '-1', '[]');
    return [...text.matchAll(/<\((\d+), (\{.*?\}), @av \[\]\)>/g)].map(([, id, properties]) => ({
      name,
      path,
      id,
      label: /'label': <'(.*?)'>/.exec(properties)?.[1].replace('\\u2026', '…') ?? '',
      enabled: !/'enabled': <false>/.test(properties),
    }));
  };

  const xdotool = (...args) =>
    execFileSync(process.env.XDOTOOL ?? 'xdotool', args, { encoding: 'utf8', timeout: 20_000 });
  const boxes = () => {
    try {
      return xdotool('search', '--onlyvisible', '--name', '.')
        .trim()
        .split('\n')
        .map((id) => ({ id, title: xdotool('getwindowname', id).trim() }));
    } catch {
      return [];
    }
  };
  return {
    menu: (pid) => layout(pid).map(({ label, enabled }) => ({ label, enabled })),
    choose: (pid, label) => {
      const item = layout(pid).find((one) => one.label === label);
      if (!item) throw new Error(`no "${label}" in the menu`);
      const event = [item.id, 'clicked', "<''>", '0'];
      call(item.name, item.path, 'com.canonical.dbusmenu.Event', ...event);
    },
    shown: () => boxes().map(({ title }) => title),
    windows: () => boxes().map(({ title }) => title),
    /** The window of that title, for `x11.mjs`. */
    idOf: (title) => Number(boxes().find((one) => one.title === title)?.id),
    width: (title) => {
      const box = boxes().find((one) => one.title === title);
      if (!box) return 0;
      return Number(/WIDTH=(\d+)/.exec(xdotool('getwindowgeometry', '--shell', box.id))?.[1]);
    },
    /** Presses the last button of the app's small window; Escape for the other. */
    pressSmall: (title, last) => {
      const box = boxes().find((one) => one.title === title);
      if (!box) throw new Error(`no window "${title}"`);
      const shape = xdotool('getwindowgeometry', '--shell', box.id);
      const size = (name) => Number(new RegExp(`${name}=(\\d+)`).exec(shape)?.[1]);
      const at = last ? [size('WIDTH') - 45, size('HEIGHT') - 36] : [size('WIDTH') / 2, 8];
      xdotool('mousemove', '--window', box.id, ...at.map((one) => String(Math.round(one))));
      xdotool('click', '1');
      if (!last) xdotool('key', 'Escape');
    },
    /** Presses the first button of the box, or the last. */
    press: (title, yes) => {
      const box = boxes().find((one) => one.title === title);
      if (!box) throw new Error(`no box "${title}"`);
      const shape = xdotool('getwindowgeometry', '--shell', box.id);
      const size = (name) => Number(new RegExp(`${name}=(\\d+)`).exec(shape)?.[1]);
      // Up to three buttons share the last row, each as wide as the others.
      const x = Math.round(size('WIDTH') * (yes ? 0.15 : 0.85));
      const y = size('HEIGHT') - 15;
      xdotool('mousemove', '--window', box.id, String(x), String(y), 'click', '1');
    },
    /** Only the setup of Windows has pages. */
    goOn: () => undefined,
    pids: (binary) =>
      execFileSync('ps', ['-eo', 'pid='], { encoding: 'utf8' })
        .split('\n')
        .map(Number)
        .filter((pid) => {
          try {
            return pid && readlinkSync(`/proc/${pid}/exe`).replace(' (deleted)', '') === binary;
          } catch {
            return false;
          }
        }),
  };
};

const WINDOWS_HELPERS = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Namespace Test -Name Mouse -MemberDefinition @'
public struct Box { public int Left, Top, Right, Bottom; }
[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr a, IntPtr b);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
[DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr menu);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetMenuString(IntPtr menu, uint item, System.Text.StringBuilder text, int size, uint flags);
[DllImport("user32.dll")] public static extern uint GetMenuState(IntPtr menu, uint item, uint flags);
[DllImport("user32.dll")] public static extern bool GetMenuItemRect(IntPtr window, IntPtr menu, uint item, out Box box);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
'@
[void][Test.Mouse]::SetProcessDPIAware()
$A = [Windows.Automation.AutomationElement]
$root = $A::RootElement
function Press($element, $right) {
  $at = $element.Current.BoundingRectangle
  Click ($at.X + $at.Width / 2) ($at.Y + $at.Height / 2) $right
}
function Click($x, $y, $right) {
  [void][Test.Mouse]::SetCursorPos([int]$x, [int]$y)
  Start-Sleep -Milliseconds 150
  $down, $up = if ($right) { 8, 16 } else { 2, 4 }
  [Test.Mouse]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
  [Test.Mouse]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
}
function Is($property, $value) { New-Object Windows.Automation.PropertyCondition($property, $value) }
function Await($look) {
  foreach ($try in 1..40) { $found = & $look; if ($found) { return $found }; Start-Sleep -Milliseconds 100 }
}
function Icon {
  $root.FindAll('Children', [Windows.Automation.Condition]::TrueCondition) |
    Where-Object { $_.Current.ClassName -match 'TrayWnd|NotifyIconOverflow|TopLevelWindowForOverflow' } |
    ForEach-Object { $_.FindAll('Descendants', (Is $A::ControlTypeProperty ([Windows.Automation.ControlType]::Button))) } |
    Where-Object { $_.Current.Name -match '^Dirac' -and $_.Current.AutomationId -match 'NotifyItemIcon' -and -not $_.Current.BoundingRectangle.IsEmpty } |
    Select-Object -First 1
}
function OpenMenu {
  $icon = Icon
  if (-not $icon) {
    $more = $root.FindAll('Descendants', (Is $A::AutomationIdProperty 'SystemTrayIcon')) |
      Where-Object { $_.Current.Name -match 'Hidden Icons' } | Select-Object -First 1
    if ($more) { Press $more $false }
    $icon = Await { Icon }
  }
  if (-not $icon) { throw 'no tray icon' }
  Press $icon $true
  $menu = Await { $root.FindFirst('Children', (Is $A::ClassNameProperty '#32768')) }
  if (-not $menu) { throw 'no menu' }
  $menu
}
# The items of a menu that is open, asked of the menu itself: UI Automation
# does not always know them.
function Items($menu) {
  $window = [IntPtr]$menu.Current.NativeWindowHandle
  $handle = [Test.Mouse]::SendMessage($window, 0x1E1, [IntPtr]::Zero, [IntPtr]::Zero)
  $count = [Test.Mouse]::GetMenuItemCount($handle)
  if ($count -lt 1) { throw 'no items in the menu' }
  foreach ($at in 0..($count - 1)) {
    $text = New-Object Text.StringBuilder 256
    [void][Test.Mouse]::GetMenuString($handle, $at, $text, 256, 0x400)
    $box = New-Object Test.Mouse+Box
    [void][Test.Mouse]::GetMenuItemRect([IntPtr]::Zero, $handle, $at, [ref]$box)
    [pscustomobject]@{
      Name = "$text"
      IsEnabled = -not ([Test.Mouse]::GetMenuState($handle, $at, 0x400) -band 3)
      X = ($box.Left + $box.Right) / 2
      Y = ($box.Top + $box.Bottom) / 2
    }
  }
}
function CloseMenu { (New-Object -ComObject WScript.Shell).SendKeys('{ESC}'); Start-Sleep -Milliseconds 200 }
# The windows on the screen that are the app's own, not a box of the system.
function Windows {
  $root.FindAll('Children', [Windows.Automation.Condition]::TrueCondition) |
    Where-Object { $_.Current.ClassName -notin '#32770', 'Shell_TrayWnd', 'Progman' -and $_.Current.Name -and -not $_.Current.IsOffscreen }
}
function Boxes {
  $box = Is $A::ClassNameProperty '#32770'
  $root.FindAll('Children', $box)
  # A box with an owner window is among that window's children.
  $root.FindAll('Children', [Windows.Automation.Condition]::TrueCondition) |
    ForEach-Object { $_.FindAll('Children', $box) }
}
`;

const windows = () => {
  const powershell = (script, ...args) =>
    execFileSync(
      'powershell',
      [
        ...['-NoProfile', '-NonInteractive', '-EncodedCommand'],
        Buffer.from(
          `${WINDOWS_HELPERS}\n$given = '${JSON.stringify(args).replaceAll(
            "'",
            "''"
          )}' | ConvertFrom-Json\n${script}`,
          'utf16le'
        ).toString('base64'),
      ],
      { encoding: 'utf8', timeout: 60_000 }
    ).trim();
  const lines = (text) => text.split(/\r?\n/).filter(Boolean);
  return {
    menu: () =>
      lines(
        powershell('Items (OpenMenu) | ForEach-Object { "$($_.IsEnabled) $($_.Name)" }; CloseMenu')
      ).map((line) => ({
        label: line.replace(/^\w+ /, ''),
        enabled: line.startsWith('True '),
      })),
    choose: (_pid, label) => {
      powershell(
        `$item = Items (OpenMenu) | Where-Object { $_.Name -eq $given[0] } | Select-Object -First 1
         if (-not $item) { CloseMenu; throw 'not in the menu' }
         Click $item.X $item.Y $false
         Start-Sleep -Milliseconds 200
         if ($root.FindFirst('Children', (Is $A::ClassNameProperty '#32768'))) { CloseMenu }`,
        label
      );
    },
    shown: () => lines(powershell('Boxes | ForEach-Object { $_.Current.Name }')),
    windows: () => lines(powershell('Windows | ForEach-Object { $_.Current.Name }')),
    width: (title) =>
      Number(
        powershell(
          `$one = Windows | Where-Object { $_.Current.Name -eq $given[0] } | Select-Object -First 1
           if ($one) { [int]$one.Current.BoundingRectangle.Width } else { 0 }`,
          title
        )
      ),
    pressSmall: (title, last) => {
      powershell(
        `$one = Windows | Where-Object { $_.Current.Name -eq $given[0] } | Select-Object -First 1
         if (-not $one) { throw 'no such window' }
         $at = $one.Current.BoundingRectangle
         if ($given[1]) { Click ($at.Right - 45) ($at.Bottom - 36) $false }
         else {
           Click ($at.X + $at.Width / 2) ($at.Y + 8) $false
           Start-Sleep -Milliseconds 200
           (New-Object -ComObject WScript.Shell).SendKeys('{ESC}')
         }`,
        title,
        last
      );
    },
    press: (title, yes) => {
      powershell(
        `$box = Boxes | Where-Object { $_.Current.Name -eq $given[0] } | Select-Object -First 1
         if (-not $box) { throw 'no such box' }
         # A box that has just opened may not have them yet. UI Automation
         # gives them now as the box's own, now as plain windows of theirs.
         $buttons = Await {
           $box.FindAll('Descendants', [Windows.Automation.Condition]::TrueCondition) |
             Where-Object { $_.Current.AutomationId -like 'CommandButton_*' -or $_.Current.ClassName -eq 'Button' }
         } | Sort-Object { $_.Current.BoundingRectangle.X }
         if (-not $buttons) { throw 'no buttons in the box' }
         Press $(if ($given[1]) { @($buttons)[0] } else { @($buttons)[-1] }) $false`,
        title,
        yes
      );
    },
    /** Goes on to the next page of the installer, when it lets one. */
    goOn: () => {
      powershell(
        `$setup = Boxes | Where-Object { $_.Current.Name -match ' Setup\\b' } | Select-Object -First 1
         $next = if ($setup) { $setup.FindFirst('Children', (Is $A::AutomationIdProperty '1')) }
         if ($next -and $next.Current.IsEnabled) {
           # Another window may cover it.
           [void][Test.Mouse]::SetForegroundWindow([IntPtr]$setup.Current.NativeWindowHandle)
           Start-Sleep -Milliseconds 300
           Press $next $false
         }`
      );
    },
    pids: (binary) =>
      lines(
        powershell(
          'Get-Process | Where-Object { $_.Path -eq $given[0] } | ForEach-Object { $_.Id }',
          binary
        )
      ).map(Number),
  };
};

/** The app's tray menu and message boxes on this system. */
export const nativeUi = () => {
  const ui = process.platform === 'win32' ? windows() : linux();
  const up = (title) => ui.shown().includes(title);
  return {
    ...ui,
    up,
    /** Waits for the box `title`. */
    box: (title, timeout = PATIENCE.timeout) =>
      eventually(() => up(title) || undefined, { timeout, what: `the box "${title}"` }).catch(
        (error) => {
          throw new Error(`${error.message}; shown: ${JSON.stringify(ui.shown())}`);
        }
      ),
    /** Answers the box `title`, and waits until it is gone. */
    answer: async (title, yes) => {
      ui.press(title, yes);
      await eventually(() => !up(title) || undefined, {
        ...PATIENCE,
        what: `the box "${title}" to close`,
      });
    },
  };
};
