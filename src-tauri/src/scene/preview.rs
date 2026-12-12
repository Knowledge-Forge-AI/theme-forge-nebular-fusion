use std::sync::Arc;

use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};

use super::protocol_dto::{SceneRasterPreview, SceneReceiptDto};

pub(super) const MAX_INLINE_SVG_BYTES: usize = 4 * 1024 * 1024;
const MAX_PNG_BYTES: usize = 4 * 1024 * 1024;
const MAX_PNG_EDGE: u32 = 576;
/// A full-size export PNG; the same bound the worker applies.
pub(super) const MAX_EXPORT_PNG_BYTES: usize = (32 * 1024 * 1024 - 16 * 1024) * 3 / 4;
const MAX_EXPORT_EDGE: u32 = 16_384;
const MAX_EXPORT_PIXELS: u64 = 16_777_216;
const RENDERER_BUILD: &str =
    "sha256:22bf6e9f9a100d972da0411a69c5ba504367fc1fa87b3b64e3f35e53926d2d70";
const PNG_IHDR_PREFIX: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";

pub(super) fn raster_preview_matches(preview: &SceneRasterPreview, svg_digest: &str) -> bool {
    (1..=MAX_PNG_EDGE).contains(&preview.width)
        && (1..=MAX_PNG_EDGE).contains(&preview.height)
        && decode_bound_png(preview, svg_digest, MAX_PNG_BYTES).is_some()
}

/// A full-size PNG of the compiled scene, bound to its SVG digest and renderer.
#[derive(Clone)]
pub struct SceneExportRaster {
    pub png: Arc<[u8]>,
    pub width: u32,
    pub height: u32,
    pub png_digest: String,
    pub svg_digest: String,
    pub renderer_build_digest: String,
}

impl std::fmt::Debug for SceneExportRaster {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SceneExportRaster")
            .field("byte_count", &self.png.len())
            .field("width", &self.width)
            .field("height", &self.height)
            .finish_non_exhaustive()
    }
}

/// The WebP output size for an export raster: the artboard size, or a
/// smaller requested width whose height keeps the artboard's exact ratio.
pub(crate) fn webp_export_dimensions(
    width: u32,
    height: u32,
    requested_width: Option<u32>,
) -> Option<(u32, u32)> {
    if !(1..=MAX_EXPORT_EDGE).contains(&width)
        || !(1..=MAX_EXPORT_EDGE).contains(&height)
        || u64::from(width) * u64::from(height) > MAX_EXPORT_PIXELS
    {
        return None;
    }
    let output = requested_width.unwrap_or(width);
    if !(1..=width).contains(&output) {
        return None;
    }
    let numerator = u64::from(height) * u64::from(output);
    let width = u64::from(width);
    if numerator % width != 0 {
        return None;
    }
    u32::try_from(numerator / width)
        .ok()
        .map(|height| (output, height))
}

/// Accepts a worker raster only at the receipt's artboard size, within the
/// export bounds, for the receipt's SVG and the pinned renderer.
pub(super) fn decode_export_raster(
    raster: SceneRasterPreview,
    receipt: &SceneReceiptDto,
) -> Option<SceneExportRaster> {
    if webp_export_dimensions(raster.width, raster.height, None).is_none()
        || f64::from(raster.width) != receipt.artboard.width
        || f64::from(raster.height) != receipt.artboard.height
    {
        return None;
    }
    let png = decode_bound_png(&raster, &receipt.svg_digest, MAX_EXPORT_PNG_BYTES)?;
    Some(SceneExportRaster {
        png: png.into(),
        width: raster.width,
        height: raster.height,
        png_digest: raster.sha256,
        svg_digest: raster.svg_digest,
        renderer_build_digest: raster.renderer_build_digest,
    })
}

fn decode_bound_png(
    raster: &SceneRasterPreview,
    svg_digest: &str,
    max_bytes: usize,
) -> Option<Vec<u8>> {
    if raster.mime != "image/png"
        || raster.svg_digest != svg_digest
        || raster.renderer_build_digest != RENDERER_BUILD
        || raster.bytes.len() > max_bytes.div_ceil(3) * 4
    {
        return None;
    }

    let png = STANDARD.decode(&raster.bytes).ok()?;
    let valid = png.len() <= max_bytes
        && png.starts_with(PNG_IHDR_PREFIX)
        && png.get(16..20) == Some(&raster.width.to_be_bytes())
        && png.get(20..24) == Some(&raster.height.to_be_bytes())
        // The pinned renderer returns 8-bit RGBA with standard compression/filtering.
        && png.get(24..29) == Some(&[8, 6, 0, 0, 0])
        && png.len() > 33
        && raster.sha256 == format!("sha256:{:x}", Sha256::digest(&png));
    valid.then_some(png)
}

#[cfg(test)]
pub(super) const PREVIEW_TEST_PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn responsive_webp_preserves_the_artboard_ratio_and_bounds() {
        assert_eq!(webp_export_dimensions(1024, 1536, None), Some((1024, 1536)));
        assert_eq!(
            webp_export_dimensions(1024, 1536, Some(512)),
            Some((512, 768))
        );
        assert_eq!(webp_export_dimensions(1024, 1536, Some(513)), None);
        assert_eq!(webp_export_dimensions(1024, 1536, Some(1025)), None);
        assert_eq!(webp_export_dimensions(1024, 1536, Some(0)), None);
        assert_eq!(webp_export_dimensions(16_385, 1, None), None);
        assert_eq!(webp_export_dimensions(16_384, 1_025, None), None);
    }

    #[test]
    fn validates_png_content_extent_and_provenance() -> Result<(), base64::DecodeError> {
        let raw = STANDARD.decode(PREVIEW_TEST_PNG)?;
        let svg_digest = format!("sha256:{:x}", Sha256::digest(b"svg"));
        let valid = SceneRasterPreview {
            mime: "image/png".into(),
            width: 1,
            height: 1,
            bytes: PREVIEW_TEST_PNG.into(),
            sha256: format!("sha256:{:x}", Sha256::digest(&raw)),
            svg_digest: svg_digest.clone(),
            renderer_build_digest: RENDERER_BUILD.into(),
        };
        assert!(raster_preview_matches(&valid, &svg_digest));
        assert!(!raster_preview_matches(&valid, "another SVG digest"));
        assert!(decode_bound_png(&valid, &svg_digest, raw.len() - 1).is_none());

        for invalid in [
            SceneRasterPreview {
                renderer_build_digest: format!("sha256:{}", "0".repeat(64)),
                ..valid.clone()
            },
            SceneRasterPreview {
                width: 2,
                ..valid.clone()
            },
            SceneRasterPreview {
                width: 577,
                ..valid.clone()
            },
            SceneRasterPreview {
                height: 0,
                ..valid.clone()
            },
            SceneRasterPreview {
                mime: "image/svg+xml".into(),
                ..valid.clone()
            },
            SceneRasterPreview {
                sha256: format!("sha256:{}", "0".repeat(64)),
                ..valid.clone()
            },
            SceneRasterPreview {
                bytes: "invalid base64".into(),
                ..valid.clone()
            },
        ] {
            assert!(!raster_preview_matches(&invalid, &svg_digest));
        }

        let mut wrong_png = raw;
        wrong_png[25] = 2;
        let wrong_ihdr = SceneRasterPreview {
            sha256: format!("sha256:{:x}", Sha256::digest(&wrong_png)),
            bytes: STANDARD.encode(wrong_png),
            ..valid
        };
        assert!(!raster_preview_matches(&wrong_ihdr, &svg_digest));
        Ok(())
    }
}
