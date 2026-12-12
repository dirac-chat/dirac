//! Thumbnails made here, for pictures whose homeserver cannot make one: an
//! encrypted picture sent without a thumbnail. Decoding a picture someone
//! else sent is the riskiest thing the media pre-fetch does, so it happens in
//! a worker process of its own, which runs [`run_as_worker`] and is started
//! and talked to by [`start`]:
//!
//! - only JPEG, PNG, GIF and WebP, told by their first bytes, whatever the
//!   event says;
//! - the dimensions are read from the header first, and a picture larger
//!   than [`MAX_SIDE`] on a side or [`MAX_PIXELS`] in all is not decoded;
//! - the decoder itself is held to the same and to [`MAX_ALLOC`] bytes;
//! - the worker can do nothing but read its request and write its answer
//!   ([`confine`]): no files, no network, no other process, and no more than
//!   [`WORKER_MEMORY`] and [`WORKER_CPU_SECONDS`]. It makes sure of that
//!   before it reads anything, and where it cannot be, it makes nothing
//!   (exit 4): no picture is decoded unconfined;
//! - the backend kills it after [`WALL_TIME`];
//! - of an animation only the first frame is used; EXIF orientation is
//!   applied and the color profile kept.
//!
//! What it makes stays here: nothing is sent to the homeserver and no event
//! is changed.

mod confine;
#[cfg(feature = "start")]
pub mod start;
mod worker;

pub use worker::{WORKER, run_as_worker};

use std::io::Cursor;

use image::{
    DynamicImage, ExtendedColorType, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, Limits,
    codecs::{jpeg::JpegEncoder, png::PngEncoder},
    imageops::FilterType,
};

/// The longest side decoded.
pub const MAX_SIDE: u32 = 12_000;
/// The most pixels decoded: 40 megapixels, beyond any phone's camera.
pub const MAX_PIXELS: u64 = 40_000_000;
/// The most the decoder may allocate.
pub const MAX_ALLOC: u64 = 512 * 1024 * 1024;
/// Pictures smaller than this are shown as they are: a thumbnail saves
/// little of them.
pub const GENERATE_FROM: u64 = 256 * 1024;
/// The most a worker is given to read.
pub const MAX_INPUT: usize = 64 * 1024 * 1024;
/// The most a worker may answer: a thumbnail is far smaller.
pub const MAX_OUTPUT: usize = 16 * 1024 * 1024;
/// How long the backend waits for a worker.
pub const WALL_TIME: std::time::Duration = std::time::Duration::from_secs(20);
/// The memory a worker may take beyond what its program and libraries are
/// mapped to when it starts (on Linux and macOS; the desktop app's are large),
/// or in all (on Windows, where its program is small): the decoder's
/// allowance and room for its own work.
pub const WORKER_MEMORY: u64 = MAX_ALLOC + 256 * 1024 * 1024;
/// The processor time a worker may use.
pub const WORKER_CPU_SECONDS: u64 = 10;

/// How a worker ends: made one, refused the picture, could not read what it
/// was asked, could not shut itself in, the picture already fits, or the
/// picture brought it down (macOS; elsewhere the system says how it ended).
pub mod exit {
    pub const MADE: i32 = 0;
    pub const BAD_REQUEST: i32 = 2;
    pub const REFUSED: i32 = 3;
    pub const NO_SANDBOX: i32 = 4;
    pub const FITS: i32 = 5;
    pub const DOWN: i32 = 6;
}

/// The formats decoded, told by their first bytes.
pub fn sniff(bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(ImageFormat::Jpeg)
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(ImageFormat::Png)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(ImageFormat::Gif)
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(ImageFormat::WebP)
    } else {
        None
    }
}

/// Why no thumbnail was made.
#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// Not JPEG, PNG, GIF or WebP.
    Format,
    /// Larger than is decoded.
    TooLarge { width: u32, height: u32 },
    /// More bytes than a worker is given ([`MAX_INPUT`]).
    Oversized { bytes: usize },
    /// Already within the bounds: the picture itself is its thumbnail.
    Fits,
    /// The decoder failed: a damaged or truncated file, or one that would
    /// need more memory than it is given.
    Undecodable(String),
    /// The worker did not answer as it should: stopped, killed or late.
    Worker(String),
    /// No worker could be started this time. Not the picture's doing, so
    /// not remembered of it.
    Unavailable(String),
    /// The worker could not shut itself in, so decoded nothing: none is
    /// started again until the host restarts.
    Unconfined(String),
}

impl Refusal {
    /// Whether the refusal is of the picture, and so stands for good: no
    /// worker is started for it again.
    pub fn of_the_picture(&self) -> bool {
        !matches!(self, Refusal::Unavailable(_) | Refusal::Unconfined(_))
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Refusal::Format => f.write_str("not a picture made here"),
            Refusal::TooLarge { width, height } => {
                write!(f, "{width} × {height} is larger than is decoded")
            }
            Refusal::Oversized { bytes } => write!(f, "{bytes} bytes is more than is decoded"),
            Refusal::Fits => f.write_str("already as small as a thumbnail"),
            Refusal::Undecodable(why) => write!(f, "could not be decoded: {why}"),
            Refusal::Worker(why) => write!(f, "the thumbnail worker failed: {why}"),
            Refusal::Unavailable(why) => write!(f, "no thumbnail worker could start: {why}"),
            Refusal::Unconfined(why) => {
                write!(f, "the thumbnail worker cannot run confined: {why}")
            }
        }
    }
}

fn limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_ALLOC);
    limits
}

/// The dimensions the header gives, without decoding the picture. Read
/// without the decoder's limits, which would refuse a large header as
/// undecodable: reading a header allocates nothing of the picture.
pub fn dimensions(bytes: &[u8]) -> Result<(u32, u32), Refusal> {
    let format = sniff(bytes).ok_or(Refusal::Format)?;
    ImageReader::with_format(Cursor::new(bytes), format)
        .into_dimensions()
        .map_err(|e| Refusal::Undecodable(e.to_string()))
}

/// A thumbnail of `bytes` that fits in `width` × `height`, as the
/// homeserver's `scale` method makes one: JPEG, or PNG where the picture has
/// transparency, with the picture's color profile. A picture already that
/// small is refused ([`Refusal::Fits`]): the original serves better than a
/// copy encoded anew. In this process: call it in a worker
/// ([`run_as_worker`]).
pub fn make(bytes: &[u8], width: u32, height: u32) -> Result<(Vec<u8>, &'static str), Refusal> {
    make_within(bytes, width, height, limits())
}

fn make_within(
    bytes: &[u8],
    width: u32,
    height: u32,
    limits: Limits,
) -> Result<(Vec<u8>, &'static str), Refusal> {
    let format = sniff(bytes).ok_or(Refusal::Format)?;
    let (w, h) = dimensions(bytes)?;
    if w > MAX_SIDE || h > MAX_SIDE || u64::from(w) * u64::from(h) > MAX_PIXELS {
        return Err(Refusal::TooLarge {
            width: w,
            height: h,
        });
    }
    let undecodable = |e: image::ImageError| Refusal::Undecodable(e.to_string());
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits.clone());
    // The decoder of the format, for its orientation and color profile; of
    // an animation it reads the first frame.
    let mut decoder = reader.into_decoder().map_err(undecodable)?;
    let orientation = decoder.orientation().map_err(undecodable)?;
    // As it is shown: turned a quarter, its sides swap.
    let (shown_w, shown_h) = match orientation {
        image::metadata::Orientation::Rotate90
        | image::metadata::Orientation::Rotate270
        | image::metadata::Orientation::Rotate90FlipH
        | image::metadata::Orientation::Rotate270FlipH => (h, w),
        _ => (w, h),
    };
    if shown_w <= width && shown_h <= height {
        return Err(Refusal::Fits);
    }
    // The decoded picture counts against the allowance, as
    // `ImageReader::decode` counts it: no decoder does so itself.
    let mut allowance = limits;
    allowance
        .reserve(decoder.total_bytes())
        .map_err(undecodable)?;
    decoder.set_limits(allowance).map_err(undecodable)?;
    let icc = decoder.icc_profile().ok().flatten();
    let mut picture = DynamicImage::from_decoder(decoder).map_err(undecodable)?;
    picture.apply_orientation(orientation);
    let picture = picture.resize(width.max(1), height.max(1), FilterType::Triangle);
    let mut out = Vec::new();
    let failed = |e: image::ImageError| Refusal::Undecodable(e.to_string());
    if translucent(&picture) {
        let rgba = picture.to_rgba8();
        let mut encoder = PngEncoder::new(&mut out);
        if let Some(icc) = icc {
            let _ = encoder.set_icc_profile(icc);
        }
        encoder
            .write_image(
                rgba.as_raw(),
                rgba.width(),
                rgba.height(),
                ExtendedColorType::Rgba8,
            )
            .map_err(failed)?;
        Ok((out, "image/png"))
    } else {
        let rgb = picture.to_rgb8();
        let mut encoder = JpegEncoder::new_with_quality(&mut out, 80);
        if let Some(icc) = icc {
            let _ = encoder.set_icc_profile(icc);
        }
        encoder
            .write_image(
                rgb.as_raw(),
                rgb.width(),
                rgb.height(),
                ExtendedColorType::Rgb8,
            )
            .map_err(failed)?;
        Ok((out, "image/jpeg"))
    }
}

/// Whether any pixel is less than opaque: a picture with an alpha channel
/// it does not use is a photo or a screenshot, and is made a JPEG.
fn translucent(picture: &DynamicImage) -> bool {
    picture.color().has_alpha() && picture.to_rgba8().pixels().any(|p| p.0[3] < u8::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Delay, Frame, Rgb, RgbImage, Rgba, RgbaImage, codecs::gif::GifEncoder};

    fn jpeg(width: u32, height: u32) -> Vec<u8> {
        let picture = RgbImage::from_fn(width, height, |x, y| {
            Rgb([(x * 7) as u8, (y * 5) as u8, ((x + y) * 3) as u8])
        });
        let mut out = Vec::new();
        JpegEncoder::new_with_quality(&mut out, 85)
            .encode_image(&picture)
            .unwrap();
        out
    }

    fn png_of(picture: &RgbaImage) -> Vec<u8> {
        let mut out = Vec::new();
        PngEncoder::new(&mut out)
            .write_image(
                picture.as_raw(),
                picture.width(),
                picture.height(),
                image::ExtendedColorType::Rgba8,
            )
            .unwrap();
        out
    }

    fn decoded(bytes: &[u8]) -> DynamicImage {
        image::load_from_memory(bytes).unwrap()
    }

    #[test]
    fn a_large_photo_becomes_a_small_jpeg() {
        let started = std::time::Instant::now();
        let (thumbnail, mime) = make(&jpeg(4000, 3000), 600, 800).unwrap();
        let took = started.elapsed();
        assert_eq!(mime, "image/jpeg");
        let small = decoded(&thumbnail);
        assert_eq!((small.width(), small.height()), (600, 450));
        assert!(thumbnail.len() < 200 * 1024, "{}", thumbnail.len());
        eprintln!("a 12-megapixel JPEG made into a thumbnail in {took:?}");
    }

    #[test]
    fn transparency_is_kept_as_png() {
        let picture = RgbaImage::from_fn(300, 200, |x, _| Rgba([200, 10, 10, (x % 256) as u8]));
        let (thumbnail, mime) = make(&png_of(&picture), 150, 150).unwrap();
        assert_eq!(mime, "image/png");
        let small = decoded(&thumbnail);
        assert_eq!((small.width(), small.height()), (150, 100));
        assert!(small.color().has_alpha());
    }

    #[test]
    fn only_four_formats_are_decoded() {
        assert_eq!(make(b"BM not a bitmap", 10, 10), Err(Refusal::Format));
        assert_eq!(make(b"<svg xmlns=", 10, 10), Err(Refusal::Format));
        let mut tiff = b"II*\0".to_vec();
        tiff.extend_from_slice(&[0; 64]);
        assert_eq!(make(&tiff, 10, 10), Err(Refusal::Format));
        assert_eq!(make(&[], 10, 10), Err(Refusal::Format));
    }

    /// A PNG whose header claims `width` × `height` and whose data is a few
    /// bytes of a stream that would inflate to all of it.
    fn bomb(width: u32, height: u32) -> Vec<u8> {
        fn chunk(out: &mut Vec<u8>, kind: &[u8], data: &[u8]) {
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            let mut body = kind.to_vec();
            body.extend_from_slice(data);
            out.extend_from_slice(&body);
            let mut c = 0xffff_ffffu32;
            for b in &body {
                c ^= u32::from(*b);
                for _ in 0..8 {
                    c = if c & 1 != 0 {
                        0xedb8_8320 ^ (c >> 1)
                    } else {
                        c >> 1
                    };
                }
            }
            out.extend_from_slice(&(!c).to_be_bytes());
        }
        let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
        let mut header = Vec::new();
        header.extend_from_slice(&width.to_be_bytes());
        header.extend_from_slice(&height.to_be_bytes());
        header.extend_from_slice(&[8, 2, 0, 0, 0]);
        chunk(&mut out, b"IHDR", &header);
        // zlib, one fixed-Huffman block of zeros: far smaller than what it
        // claims.
        chunk(
            &mut out,
            b"IDAT",
            &[0x78, 0x9c, 0x63, 0x60, 0x18, 0x05, 0x00, 0x00],
        );
        chunk(&mut out, b"IEND", &[]);
        out
    }

    #[test]
    fn a_decompression_bomb_is_refused_from_its_header() {
        // 100 000 × 100 000: 30 GB once decoded, a few dozen bytes sent. The
        // picture's data is cut short: decoded, it would be `Undecodable`.
        assert!(matches!(
            make(&bomb(100_000, 100_000), 600, 800),
            Err(Refusal::TooLarge {
                width: 100_000,
                height: 100_000
            })
        ));
        // Under the side limit, over the pixel limit.
        assert!(matches!(
            make(&bomb(10_000, 10_000), 600, 800),
            Err(Refusal::TooLarge { .. })
        ));
    }

    #[test]
    fn a_truncated_file_is_refused() {
        let whole = jpeg(800, 600);
        for cut in [10, 200, whole.len() / 2] {
            // A JPEG cut short may decode with its missing part grey, or
            // fail: never panic, never hang.
            let _ = make(&whole[..cut], 300, 300);
        }
        let mut picture = png_of(&RgbaImage::from_pixel(400, 300, Rgba([1, 2, 3, 255])));
        picture.truncate(picture.len() / 2);
        assert!(matches!(
            make(&picture, 300, 300),
            Err(Refusal::Undecodable(_))
        ));
    }

    #[test]
    fn of_an_animated_gif_the_first_frame() {
        let mut out = Vec::new();
        {
            let mut encoder = GifEncoder::new(&mut out);
            for color in [[255u8, 0, 0, 255], [0, 0, 255, 255]] {
                let frame = Frame::from_parts(
                    RgbaImage::from_pixel(40, 30, Rgba(color)),
                    0,
                    0,
                    Delay::from_numer_denom_ms(100, 1),
                );
                encoder.encode_frame(frame).unwrap();
            }
        }
        let (thumbnail, _) = make(&out, 20, 20).unwrap();
        let small = decoded(&thumbnail).to_rgb8();
        assert_eq!((small.width(), small.height()), (20, 15));
        let Rgb([r, _, b]) = *small.get_pixel(10, 7);
        assert!(r > 200 && b < 60, "the first frame is red: {r} {b}");
    }

    /// `jpeg` with an EXIF segment that says to turn it a quarter clockwise
    /// (orientation 6).
    fn turned_jpeg(width: u32, height: u32) -> Vec<u8> {
        let plain = jpeg(width, height);
        // APP1 "Exif\0\0", a little-endian TIFF header and one IFD entry:
        // tag 0x0112 (orientation), type SHORT, count 1, value 6.
        let mut exif = b"Exif\0\0II*\0\x08\0\0\0".to_vec();
        exif.extend_from_slice(&1u16.to_le_bytes());
        exif.extend_from_slice(&0x0112u16.to_le_bytes());
        exif.extend_from_slice(&3u16.to_le_bytes());
        exif.extend_from_slice(&1u32.to_le_bytes());
        exif.extend_from_slice(&6u32.to_le_bytes());
        exif.extend_from_slice(&0u32.to_le_bytes());
        let mut out = plain[..2].to_vec();
        out.extend_from_slice(&[0xff, 0xe1]);
        out.extend_from_slice(&((exif.len() + 2) as u16).to_be_bytes());
        out.extend_from_slice(&exif);
        out.extend_from_slice(&plain[2..]);
        out
    }

    #[test]
    fn exif_orientation_is_applied() {
        let (thumbnail, _) = make(&turned_jpeg(80, 40), 20, 20).unwrap();
        let small = decoded(&thumbnail);
        assert_eq!((small.width(), small.height()), (10, 20));
    }

    #[test]
    fn a_picture_that_already_fits_is_not_made_anew() {
        assert_eq!(make(&jpeg(500, 700), 600, 800), Err(Refusal::Fits));
        assert_eq!(make(&jpeg(600, 800), 600, 800), Err(Refusal::Fits));
        // 700 wide as stored, 500 wide as shown.
        assert_eq!(make(&turned_jpeg(700, 500), 600, 800), Err(Refusal::Fits));
        assert!(make(&jpeg(700, 500), 600, 800).is_ok());
    }

    #[test]
    fn an_opaque_picture_with_an_alpha_channel_becomes_a_jpeg() {
        let screenshot = RgbaImage::from_fn(900, 600, |x, y| {
            Rgba([(x % 256) as u8, (y % 256) as u8, 40, 255])
        });
        let (thumbnail, mime) = make(&png_of(&screenshot), 300, 300).unwrap();
        assert_eq!(mime, "image/jpeg");
        assert_eq!(sniff(&thumbnail), Some(ImageFormat::Jpeg));
    }

    /// A made-up color profile: what is kept is the bytes.
    const PROFILE: &[u8] = b"a color profile made up for this test, long enough to be one chunk";

    fn icc_of(bytes: &[u8]) -> Option<Vec<u8>> {
        let format = sniff(bytes).unwrap();
        ImageReader::with_format(Cursor::new(bytes), format)
            .into_decoder()
            .unwrap()
            .icc_profile()
            .unwrap()
    }

    #[test]
    fn the_color_profile_is_kept() {
        let picture =
            RgbImage::from_fn(900, 600, |x, y| Rgb([(x % 256) as u8, (y % 256) as u8, 9]));
        let mut photo = Vec::new();
        let mut encoder = JpegEncoder::new_with_quality(&mut photo, 85);
        encoder.set_icc_profile(PROFILE.to_vec()).unwrap();
        encoder
            .write_image(picture.as_raw(), 900, 600, ExtendedColorType::Rgb8)
            .unwrap();
        assert_eq!(icc_of(&photo).as_deref(), Some(PROFILE));
        let (thumbnail, mime) = make(&photo, 300, 300).unwrap();
        assert_eq!(mime, "image/jpeg");
        assert_eq!(icc_of(&thumbnail).as_deref(), Some(PROFILE));

        let clear = RgbaImage::from_fn(900, 600, |x, _| Rgba([1, 2, 3, (x % 256) as u8]));
        let mut drawing = Vec::new();
        let mut encoder = PngEncoder::new(&mut drawing);
        encoder.set_icc_profile(PROFILE.to_vec()).unwrap();
        encoder
            .write_image(clear.as_raw(), 900, 600, ExtendedColorType::Rgba8)
            .unwrap();
        let (thumbnail, mime) = make(&drawing, 300, 300).unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!(icc_of(&thumbnail).as_deref(), Some(PROFILE));
    }

    #[test]
    fn the_decoder_is_held_to_its_allowance() {
        // Within the header's bounds, over a small allowance once decoded
        // (4 MB, and 3 MB).
        let picture = png_of(&RgbaImage::from_fn(1000, 1000, |x, y| {
            Rgba([x as u8, y as u8, 7, (x % 200) as u8])
        }));
        let mut small = limits();
        small.max_alloc = Some(1024 * 1024);
        assert!(matches!(
            make_within(&picture, 100, 100, small),
            Err(Refusal::Undecodable(_))
        ));
        assert!(make(&picture, 100, 100).is_ok());
        let mut small = limits();
        small.max_alloc = Some(1024 * 1024);
        assert!(matches!(
            make_within(&jpeg(1000, 1000), 100, 100, small),
            Err(Refusal::Undecodable(_))
        ));
        assert!(make(&jpeg(1000, 1000), 100, 100).is_ok());
    }
}
