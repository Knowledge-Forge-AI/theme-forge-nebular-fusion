use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};

use super::protocol_dto::SceneRasterPreview;

pub(super) const MAX_INLINE_SVG_BYTES: usize = 4 * 1024 * 1024;
const MAX_PNG_BYTES: usize = 4 * 1024 * 1024;
const MAX_PNG_EDGE: u32 = 576;
const RENDERER_BUILD: &str =
    "sha256:22bf6e9f9a100d972da0411a69c5ba504367fc1fa87b3b64e3f35e53926d2d70";
const PNG_IHDR_PREFIX: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";

pub(super) fn raster_preview_matches(preview: &SceneRasterPreview, svg_digest: &str) -> bool {
    (1..=MAX_PNG_EDGE).contains(&preview.width)
        && (1..=MAX_PNG_EDGE).contains(&preview.height)
        && decode_bound_png(preview, svg_digest, MAX_PNG_BYTES).is_some()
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
