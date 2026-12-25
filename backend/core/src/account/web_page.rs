//! The web page something before the homeserver answers with: the network of a
//! plane or a hotel answers every address so until its user signed in there.
//! Nothing it says is taken for the homeserver's word, or for a file.

use std::time::Duration;

#[cfg(not(target_family = "wasm"))]
use dirac_protocol::{BackendError, ErrorCode};
use eyeball::SharedObservable;
#[cfg(not(target_family = "wasm"))]
use matrix_sdk::reqwest;
use matrix_sdk::{
    BoxFuture, Client, Error, TransmissionProgress,
    config::RequestConfig,
    media::{DefaultMediaFetcher, MediaFetcher, MediaRequestParameters},
    ruma::api::client::discovery::get_supported_versions,
};

use crate::error::{by_homeserver, is_page};

/// What a fetch of media comes to.
type Fetched = Result<Vec<u8>, Error>;

/// What the user is told of what such a network answered.
const NOT_THE_HOMESERVER: &str =
    "The network returned a web page instead of a response from your homeserver.";

/// How long the homeserver has to say that it is there.
const ANSWER_WAIT: Duration = Duration::from_secs(15);

/// Whether the homeserver answers at its address, and not something before
/// it: asked where a web page came for something else, which a homeserver, or
/// its proxy, may have meant as well.
pub(super) async fn homeserver_answers(client: &Client) -> bool {
    let config = RequestConfig::new().disable_retry().timeout(ANSWER_WAIT);
    let asked = client
        .send(get_supported_versions::Request::new())
        .with_request_config(config);
    match asked.await {
        Ok(_) => true,
        Err(error) => error.as_client_api_error().is_some_and(by_homeserver),
    }
}

/// Whether the answer to a download is a web page, which such a network may
/// have given ([`not_the_homeserver`]), or a file that is one.
#[cfg(not(target_family = "wasm"))]
pub(super) fn may_be_a_page(answer: &reqwest::Response) -> bool {
    answer
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|kind| kind.to_str().ok())
        .is_some_and(|kind| kind.trim_start().starts_with("text/html"))
}

/// The failure of a download such a network answered with its page.
#[cfg(not(target_family = "wasm"))]
pub(super) fn not_the_homeserver() -> BackendError {
    BackendError::new(ErrorCode::Network, NOT_THE_HOMESERVER)
}

/// Gets media as the SDK does, and never takes such a network's page for a
/// file: it would be kept, and shown as the picture from then on.
#[derive(Debug)]
pub(super) struct FilesOnly;

impl FilesOnly {
    async fn checked(client: &Client, fetched: Fetched) -> Fetched {
        let body = fetched?;
        match is_page(&body) && !homeserver_answers(client).await {
            true => Err(Error::UnknownError(NOT_THE_HOMESERVER.into())),
            false => Ok(body),
        }
    }
}

impl MediaFetcher for FilesOnly {
    fn fetch_media_content<'a>(
        &'a self,
        client: &'a Client,
        request: &'a MediaRequestParameters,
        progress: Option<SharedObservable<TransmissionProgress>>,
    ) -> BoxFuture<'a, Fetched> {
        Box::pin(async move {
            let fetched = DefaultMediaFetcher.fetch_media_content(client, request, progress);
            Self::checked(client, fetched.await).await
        })
    }

    fn fetch_media_content_with_config<'a>(
        &'a self,
        client: &'a Client,
        request: &'a MediaRequestParameters,
        config: RequestConfig,
        progress: Option<SharedObservable<TransmissionProgress>>,
    ) -> BoxFuture<'a, Fetched> {
        Box::pin(async move {
            let fetched = DefaultMediaFetcher
                .fetch_media_content_with_config(client, request, config, progress);
            Self::checked(client, fetched.await).await
        })
    }
}
