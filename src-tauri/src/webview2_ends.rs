//! Hears from WebView2 that the page's process ended (Windows), which Wry
//! does not follow: WebView2 then shows a page of its own that says so, and
//! the app's page is gone until it is loaded again.
//!
//! Written against `webview2-com` and checked by type only: no Windows host
//! runs the suites.

use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2ProcessFailedEventHandler, COREWEBVIEW2_PROCESS_FAILED_KIND,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
    },
    ProcessFailedEventHandler,
};

/// Calls `ended` each time the process of the webview's page ended.
pub fn follow(webview: &ICoreWebView2, ended: impl Fn() + 'static) -> windows::core::Result<()> {
    let mut token = 0i64;
    unsafe { webview.add_ProcessFailed(&handler(ended), &mut token) }
}

/// WebView2 tells of every process here. Those of the graphics, of sound and
/// of a frame leave the page, a slow page may answer again, and with the
/// browser's own the webview itself is gone, which no load brings back.
fn handler(ended: impl Fn() + 'static) -> ICoreWebView2ProcessFailedEventHandler {
    ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
        if let Some(args) = args {
            unsafe { args.ProcessFailedKind(&mut kind)? };
            if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                ended();
            }
        }
        Ok(())
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, rc::Rc};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2ProcessFailedEventArgs, ICoreWebView2ProcessFailedEventArgs_Impl,
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
    };

    #[windows_core::implement(ICoreWebView2ProcessFailedEventArgs)]
    struct Failed(COREWEBVIEW2_PROCESS_FAILED_KIND);

    impl ICoreWebView2ProcessFailedEventArgs_Impl for Failed_Impl {
        fn ProcessFailedKind(
            &self,
            kind: *mut COREWEBVIEW2_PROCESS_FAILED_KIND,
        ) -> windows_core::Result<()> {
            // SAFETY: the handler gives a place for it.
            unsafe { *kind = self.0 };
            Ok(())
        }
    }

    #[test]
    fn the_page_is_loaded_again_only_when_its_own_process_ended() {
        let ends = Rc::new(Cell::new(0));
        let counted = ends.clone();
        let handler = handler(move || counted.set(counted.get() + 1));
        let tell = |kind| {
            let args = ICoreWebView2ProcessFailedEventArgs::from(Failed(kind));
            unsafe { handler.Invoke(None::<&ICoreWebView2>, &args) }.unwrap();
            ends.get()
        };
        assert_eq!(
            tell(COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED),
            1
        );
        for other in [
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
        ] {
            assert_eq!(tell(other), 1);
        }
    }
}
