//! Keeps the main window where a person can reach it.
//!
//! The window comes back in the place and the size it had, at the next start
//! and from the tray. The screens may have changed meanwhile: one taken away,
//! moved or replaced, or its scale. A window whose title bar is then on no
//! screen cannot be moved back by hand, and one larger than the screens has
//! its lower part, the message box in it, where nobody sees it. Such a window
//! is moved, and made smaller where it must be; any other stays as it was
//! left, also partly off the screen or across two.
//!
//! Used on Windows, which shows a window wherever it is told to. On macOS
//! the system keeps a title bar on a screen, and on Linux the window manager
//! places a window it is about to show.

#![cfg_attr(not(windows), allow(dead_code))]

use tauri::{PhysicalPosition, PhysicalSize, Runtime, WebviewWindow};

/// A window, or the part of a screen that windows have, in pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Area {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

/// How much of the title bar must be on a screen: enough to take hold of.
const GRIP_WIDTH: i32 = 120;
const GRIP_HEIGHT: i32 = 16;
/// How far down from the window's top the title bar is looked for.
const TITLE_HEIGHT: i32 = 32;
/// How much larger than the screens a window may be: Windows counts the
/// unseen border around a window as its own.
const BORDER: i32 = 40;

impl Area {
    fn right(self) -> i32 {
        self.x.saturating_add(self.width)
    }

    fn bottom(self) -> i32 {
        self.y.saturating_add(self.height)
    }

    /// The width and the height two areas share.
    fn shared(self, other: Self) -> (i32, i32) {
        (
            (self.right().min(other.right()) - self.x.max(other.x)).max(0),
            (self.bottom().min(other.bottom()) - self.y.max(other.y)).max(0),
        )
    }

    fn shared_size(self, other: Self) -> i64 {
        let (width, height) = self.shared(other);
        i64::from(width) * i64::from(height)
    }

    fn distance(self, other: Self) -> i64 {
        let apart = |a: i32, a_length: i32, b: i32, b_length: i32| {
            (2 * i64::from(a) + i64::from(a_length) - 2 * i64::from(b) - i64::from(b_length)).pow(2)
        };
        apart(self.x, self.width, other.x, other.width)
            + apart(self.y, self.height, other.y, other.height)
    }
}

/// Where a window at `window` goes, with `screens` being there now; none
/// when it can stay.
fn reachable(window: Area, screens: &[Area]) -> Option<Area> {
    let title = Area {
        height: TITLE_HEIGHT.min(window.height),
        ..window
    };
    let held = screens.iter().any(|screen| {
        let (width, height) = title.shared(*screen);
        width >= GRIP_WIDTH.min(window.width) && height >= GRIP_HEIGHT.min(title.height)
    });
    let left = screens.iter().map(|screen| screen.x).min()?;
    let top = screens.iter().map(|screen| screen.y).min()?;
    let right = screens.iter().map(|screen| screen.right()).max()?;
    let bottom = screens.iter().map(|screen| screen.bottom()).max()?;
    let fits = window.width <= right.saturating_sub(left).saturating_add(BORDER)
        && window.height <= bottom.saturating_sub(top).saturating_add(BORDER);
    if held && fits {
        return None;
    }
    let screen = screens.iter().max_by_key(|screen| {
        (
            window.shared_size(**screen),
            std::cmp::Reverse(window.distance(**screen)),
        )
    })?;
    let width = window.width.min(screen.width);
    let height = window.height.min(screen.height);
    Some(Area {
        x: window.x.clamp(screen.x, screen.right() - width),
        y: window.y.clamp(screen.y, screen.bottom() - height),
        width,
        height,
    })
}

/// Moves `window` to a screen that is there, if a person could not reach it
/// or see all of it where it is. For a window about to be shown.
pub fn bring_within_reach<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<()> {
    if window.is_maximized()? || window.is_fullscreen()? || window.is_minimized()? {
        return Ok(());
    }
    let (at, outer) = (window.outer_position()?, window.outer_size()?);
    let area = |x: i32, y: i32, size: PhysicalSize<u32>| Area {
        x,
        y,
        width: i32::try_from(size.width).unwrap_or(i32::MAX),
        height: i32::try_from(size.height).unwrap_or(i32::MAX),
    };
    let screens: Vec<Area> = window
        .available_monitors()?
        .iter()
        .map(|screen| screen.work_area())
        .map(|free| area(free.position.x, free.position.y, free.size))
        .collect();
    let Some(to) = reachable(area(at.x, at.y, outer), &screens) else {
        return Ok(());
    };
    // The place first: a screen of another scale changes the size.
    window.set_position(PhysicalPosition::new(to.x, to.y))?;
    let (outer, inner) = (window.outer_size()?, window.inner_size()?);
    let over = (
        outer.width.saturating_sub(to.width.unsigned_abs()),
        outer.height.saturating_sub(to.height.unsigned_abs()),
    );
    if over != (0, 0) {
        // What is set is the size without the title bar and the borders.
        window.set_size(PhysicalSize::new(
            inner.width.saturating_sub(over.0).max(1),
            inner.height.saturating_sub(over.1).max(1),
        ))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn area(x: i32, y: i32, width: i32, height: i32) -> Area {
        Area {
            x,
            y,
            width,
            height,
        }
    }

    /// A laptop's screen, with its taskbar below.
    const LAPTOP: Area = area(0, 0, 1440, 860);

    #[test]
    fn a_window_that_can_be_reached_stays_as_it_was_left() {
        let beside = area(1440, -200, 2560, 1400);
        for window in [
            area(100, 100, 1280, 700),
            // Half off the screen, at the right and below.
            area(900, 500, 1280, 700),
            // Off at the left, with a corner of its title bar left.
            area(-1100, 40, 1280, 700),
            // Filling the screen, with Windows' unseen border around it.
            area(-8, -8, 1456, 876),
        ] {
            assert_eq!(reachable(window, &[LAPTOP]), None, "{window:?}");
        }
        for window in [
            area(1700, 0, 2000, 1200),
            // Across both screens.
            area(700, 0, 3000, 800),
        ] {
            assert_eq!(reachable(window, &[LAPTOP, beside]), None, "{window:?}");
        }
        assert_eq!(reachable(area(5000, 0, 800, 600), &[]), None);
    }

    #[test]
    fn a_window_of_a_screen_taken_away_comes_to_one_that_is_there() {
        // To the right, and to the left of what is left.
        assert_eq!(
            reachable(area(2000, 100, 1280, 700), &[LAPTOP]),
            Some(area(160, 100, 1280, 700))
        );
        assert_eq!(
            reachable(area(-1900, 100, 1280, 700), &[LAPTOP]),
            Some(area(0, 100, 1280, 700))
        );
        // The screen was above: only the window's lower edge is left, which
        // moves nothing.
        assert_eq!(
            reachable(area(100, -690, 1280, 700), &[LAPTOP]),
            Some(area(100, 0, 1280, 700))
        );
        // The nearest of those left.
        let right = area(1440, 0, 1920, 1040);
        assert_eq!(
            reachable(area(3600, 100, 1280, 700), &[LAPTOP, right]),
            Some(area(2080, 100, 1280, 700))
        );
    }

    #[test]
    fn a_window_larger_than_the_screens_is_made_to_fit() {
        // Kept from a larger screen, or one of another scale.
        assert_eq!(
            reachable(area(200, 100, 2400, 1300), &[LAPTOP]),
            Some(LAPTOP)
        );
        assert_eq!(
            reachable(area(200, 100, 1000, 1300), &[LAPTOP]),
            Some(area(200, 0, 1000, 860))
        );
    }
}
