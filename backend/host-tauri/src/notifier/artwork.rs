use std::time::Duration;

use tokio::sync::mpsc::UnboundedReceiver;

const INITIAL_WAIT: Duration = Duration::from_millis(60);

#[derive(Clone, Copy)]
pub(super) enum Icon {
    Sender,
    Conversation,
}

pub(super) type Picture = (Icon, Vec<u8>);

/// Keep any icon already returned when the post's deadline arrives. The
/// receiver stays open for the later update.
pub(super) async fn before_post(receiver: &mut UnboundedReceiver<Picture>) -> Vec<Picture> {
    let mut ready = Vec::new();
    let _ = tokio::time::timeout(INITIAL_WAIT, async {
        while let Some(picture) = receiver.recv().await {
            ready.push(picture);
        }
    })
    .await;
    ready
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_slow_icon_never_holds_up_the_other_icon_or_the_post() {
        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        sender.send((Icon::Sender, vec![1])).unwrap();
        let ready = before_post(&mut receiver).await;
        assert!(matches!(ready.as_slice(), [(Icon::Sender, bytes)] if bytes == &[1]));
        sender.send((Icon::Conversation, vec![2])).unwrap();
        assert!(matches!(receiver.recv().await, Some((Icon::Conversation, bytes)) if bytes == [2]));
    }
}
