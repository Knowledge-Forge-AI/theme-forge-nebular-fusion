use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::io::MAX_REVIEWED_SVG_BYTES;
use super::protocol_dto::{
    SceneDiagnosticDto, SceneMetricsDto, SceneRasterPreview, SceneReceiptDto,
};
use super::runner::SceneSubprocessResponse;
use super::types::{ScenePathPartition, VectorScene};
use crate::sidecar::scene_artifact::SceneWireProtocol;

const HEADER_LIMIT: usize = 65_536;
const SCENE_LIMIT: usize = 8 * 1024 * 1024;
const PREVIEW_LIMIT: usize = 4 * 1024 * 1024;
const FRAME_LIMIT: usize = 32 * 1024 * 1024;
use super::preview::MAX_EXPORT_PNG_BYTES;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Field {
    length: usize,
    sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Preview {
    mime: String,
    width: u32,
    height: u32,
    sha256: String,
    svg_digest: String,
    renderer_build_digest: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Header {
    version: u8,
    action: String,
    status: String,
    valid: bool,
    diagnostics: Vec<SceneDiagnosticDto>,
    receipt: Option<SceneReceiptDto>,
    metrics: Option<SceneMetricsDto>,
    classification: Option<String>,
    #[serde(default)]
    reason_codes: Vec<String>,
    #[serde(default)]
    normalizations: Vec<String>,
    #[serde(default)]
    reviewed_compact: bool,
    preview: Option<Preview>,
    canonical_scene: Field,
    svg: Field,
    preview_png: Field,
    /// rasterize_svg only: the export PNG's receipt and its fourth body.
    #[serde(default)]
    raster: Option<Preview>,
    #[serde(default)]
    raster_png: Option<Field>,
}

fn take_field<'a>(
    body: &'a [u8],
    field: &Field,
    limit: usize,
) -> Result<(&'a [u8], &'a [u8]), &'static str> {
    if field.length > limit {
        return Err("FRAME_FIELD_LIMIT");
    }
    let (data, remainder) = body.split_at_checked(field.length).ok_or("FRAME_BODY")?;
    if format!("{:x}", Sha256::digest(data)) != field.sha256 {
        return Err("FRAME_DIGEST");
    }
    Ok((data, remainder))
}

fn optional_text(bytes: &[u8]) -> Result<Option<String>, &'static str> {
    if bytes.is_empty() {
        Ok(None)
    } else {
        std::str::from_utf8(bytes)
            .map(|text| Some(text.to_owned()))
            .map_err(|_| "FRAME_UTF8")
    }
}

pub(super) fn decode(frame: &[u8]) -> Result<SceneSubprocessResponse, &'static str> {
    if frame.len() > FRAME_LIMIT {
        return Err("FRAME_LIMIT");
    }
    let (prefix, body) = frame.split_at_checked(4).ok_or("FRAME_PREFIX")?;
    let header_len = u32::from_be_bytes(prefix.try_into().map_err(|_| "FRAME_PREFIX")?) as usize;
    if !(1..=HEADER_LIMIT).contains(&header_len) {
        return Err("FRAME_HEADER_LIMIT");
    }
    let (encoded_header, body) = body.split_at_checked(header_len).ok_or("FRAME_HEADER")?;
    let header: Header = serde_json::from_slice(encoded_header).map_err(|_| "FRAME_HEADER")?;
    if header.version != 1 {
        return Err("FRAME_VERSION");
    }
    if !matches!(
        header.action.as_str(),
        "import_svg" | "compile" | "canonicalize" | "split_path" | "rasterize_svg"
    ) {
        return Err("FRAME_ACTION");
    }
    let rasterize = header.action == "rasterize_svg";
    if rasterize != header.raster_png.is_some() || (!rasterize && header.raster.is_some()) {
        return Err("FRAME_RASTER");
    }
    let (scene, body) = take_field(body, &header.canonical_scene, SCENE_LIMIT)?;
    let (svg, body) = take_field(body, &header.svg, MAX_REVIEWED_SVG_BYTES)?;
    let (png, body) = take_field(body, &header.preview_png, PREVIEW_LIMIT)?;
    let (export_png, body) = match &header.raster_png {
        Some(field) => take_field(body, field, MAX_EXPORT_PNG_BYTES)?,
        None => (&[][..], body),
    };
    if !body.is_empty() {
        return Err("FRAME_TRAILING");
    }
    let raster = match (header.raster, export_png.is_empty()) {
        (None, true) => None,
        (Some(raster), false) => Some(SceneRasterPreview {
            mime: raster.mime,
            width: raster.width,
            height: raster.height,
            bytes: STANDARD.encode(export_png),
            sha256: raster.sha256,
            svg_digest: raster.svg_digest,
            renderer_build_digest: raster.renderer_build_digest,
        }),
        _ => return Err("FRAME_RASTER"),
    };
    let raster_preview = match (header.preview, png.is_empty()) {
        (None, true) => None,
        (Some(preview), false) => Some(SceneRasterPreview {
            mime: preview.mime,
            width: preview.width,
            height: preview.height,
            bytes: STANDARD.encode(png),
            sha256: preview.sha256,
            svg_digest: preview.svg_digest,
            renderer_build_digest: preview.renderer_build_digest,
        }),
        _ => return Err("FRAME_PREVIEW"),
    };
    Ok(SceneSubprocessResponse {
        status: header.status,
        action: header.action,
        valid: header.valid,
        canonical_json: optional_text(scene)?,
        svg: optional_text(svg)?,
        receipt: header.receipt,
        metrics: header.metrics,
        diagnostics: header.diagnostics,
        classification: header.classification,
        reason_codes: header.reason_codes,
        normalizations: header.normalizations,
        imported_scene: None,
        raster_preview,
        raster,
        reviewed_compact: header.reviewed_compact,
        error_code: None,
        error_message: None,
        wire_protocol: SceneWireProtocol::DenseFrameV1,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Request<'a> {
    version: u8,
    action: &'a str,
    length: usize,
    sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    dry_run: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    compact_paths: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    split_path: Option<&'a ScenePathPartition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    suggest_path_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_svg_digest: Option<&'a str>,
}

pub(super) fn encode(
    action: &str,
    svg: Option<&str>,
    scene: Option<&VectorScene>,
    dry_run: Option<bool>,
    compact_paths: Option<bool>,
    split_path: Option<&ScenePathPartition>,
    expected_svg_digest: Option<&str>,
) -> Result<Vec<u8>, &'static str> {
    if (action == "rasterize_svg") != expected_svg_digest.is_some() {
        return Err("FRAME_ACTION");
    }
    let (body, limit) = match (action, svg, scene, split_path) {
        ("import_svg" | "rasterize_svg", Some(svg), None, None) => {
            (svg.as_bytes().to_vec(), MAX_REVIEWED_SVG_BYTES)
        }
        ("compile" | "canonicalize", None, Some(scene), None)
        | ("split_path", None, Some(scene), Some(_)) => (
            serde_json::to_vec(scene).map_err(|_| "FRAME_SCENE")?,
            SCENE_LIMIT,
        ),
        _ => return Err("FRAME_ACTION"),
    };
    if body.is_empty() || body.len() > limit {
        return Err("FRAME_FIELD_LIMIT");
    }
    let request = Request {
        version: 1,
        action,
        length: body.len(),
        sha256: format!("{:x}", Sha256::digest(&body)),
        dry_run,
        compact_paths,
        split_path,
        suggest_path_id: None,
        expected_svg_digest,
    };
    frame(&request, &body)
}

/// Frames a contour suggestion request. The worker answers with one compact
/// JSON reply rather than a frame; `suggestions` validates it.
pub(super) fn encode_suggestions(
    scene: &VectorScene,
    path_id: &str,
) -> Result<Vec<u8>, &'static str> {
    let body = serde_json::to_vec(scene).map_err(|_| "FRAME_SCENE")?;
    if body.is_empty() || body.len() > SCENE_LIMIT {
        return Err("FRAME_FIELD_LIMIT");
    }
    let request = Request {
        version: 1,
        action: "suggest_path_splits",
        length: body.len(),
        sha256: format!("{:x}", Sha256::digest(&body)),
        dry_run: None,
        compact_paths: None,
        split_path: None,
        suggest_path_id: Some(path_id),
        expected_svg_digest: None,
    };
    frame(&request, &body)
}

fn frame(request: &Request<'_>, body: &[u8]) -> Result<Vec<u8>, &'static str> {
    let header = serde_json::to_vec(request).map_err(|_| "FRAME_HEADER")?;
    if header.len() > HEADER_LIMIT {
        return Err("FRAME_HEADER_LIMIT");
    }
    let header_len = u32::try_from(header.len()).map_err(|_| "FRAME_HEADER_LIMIT")?;
    let mut output = Vec::with_capacity(4 + header.len() + body.len());
    output.extend_from_slice(&header_len.to_be_bytes());
    output.extend_from_slice(&header);
    output.extend_from_slice(body);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn field(bytes: &[u8]) -> Value {
        json!({"length": bytes.len(), "sha256": format!("{:x}", Sha256::digest(bytes))})
    }

    fn header(scene: &[u8], svg: &[u8], png: &[u8]) -> Value {
        json!({
            "version": 1, "action": "import_svg", "status": "success", "valid": true,
            "diagnostics": [], "canonicalScene": field(scene), "svg": field(svg),
            "previewPng": field(png)
        })
    }

    fn preview() -> Value {
        json!({
            "mime": "image/png", "width": 1, "height": 1,
            "sha256": "transport fixture", "svgDigest": "transport fixture",
            "rendererBuildDigest": "transport fixture"
        })
    }

    fn frame(
        header: &Value,
        fields: &[&[u8]],
        pad_header: bool,
    ) -> Result<Vec<u8>, serde_json::Error> {
        let mut header = serde_json::to_vec(header)?;
        if pad_header {
            header.resize(HEADER_LIMIT, b' ');
        }
        let mut frame = (header.len() as u32).to_be_bytes().to_vec();
        frame.extend_from_slice(&header);
        for field in fields {
            frame.extend_from_slice(field);
        }
        Ok(frame)
    }

    #[test]
    fn decodes_the_exact_independent_transport_maxima() -> Result<(), Box<dyn std::error::Error>> {
        let scene = vec![b's'; SCENE_LIMIT];
        let svg = vec![b'v'; MAX_REVIEWED_SVG_BYTES];
        let png = vec![0; PREVIEW_LIMIT];
        let mut header = header(&scene, &svg, &png);
        header["preview"] = preview();
        let frame = frame(&header, &[&scene, &svg, &png], true)?;
        assert_eq!(frame.len(), 28_648_452);
        assert!(frame.len() < super::super::runner::MAX_STDOUT_BYTES);
        let response = decode(&frame)?;
        assert_eq!(
            response.canonical_json.as_ref().map(String::len),
            Some(SCENE_LIMIT)
        );
        assert_eq!(
            response.svg.as_ref().map(String::len),
            Some(MAX_REVIEWED_SVG_BYTES)
        );
        let preview = response.raster_preview.ok_or("missing framed preview")?;
        let image = STANDARD.decode(preview.bytes)?;
        assert_eq!(image, png);
        Ok(())
    }

    #[test]
    fn raster_request_names_the_digest_and_carries_the_svg()
    -> Result<(), Box<dyn std::error::Error>> {
        let svg = "<svg/>";
        let digest = format!("sha256:{:x}", Sha256::digest(svg.as_bytes()));
        let frame = encode(
            "rasterize_svg",
            Some(svg),
            None,
            None,
            None,
            None,
            Some(&digest),
        )?;
        let header_len = u32::from_be_bytes(frame[..4].try_into()?) as usize;
        let header: Value = serde_json::from_slice(&frame[4..4 + header_len])?;
        assert_eq!(header["action"], "rasterize_svg");
        assert_eq!(header["expectedSvgDigest"], digest);
        assert_eq!(&frame[4 + header_len..], svg.as_bytes());
        // The digest belongs to rasterize_svg alone, and rasterize_svg needs it.
        assert_eq!(
            encode("rasterize_svg", Some(svg), None, None, None, None, None).err(),
            Some("FRAME_ACTION")
        );
        assert_eq!(
            encode(
                "import_svg",
                Some(svg),
                None,
                None,
                None,
                None,
                Some(&digest)
            )
            .err(),
            Some("FRAME_ACTION")
        );
        Ok(())
    }

    #[test]
    fn carries_the_export_png_only_in_a_raster_reply() -> Result<(), Box<dyn std::error::Error>> {
        let png = vec![7; 64];
        let mut raster = header(&[], &[], &[]);
        raster["action"] = json!("rasterize_svg");
        raster["raster"] = preview();
        raster["rasterPng"] = field(&png);
        let response = decode(&frame(&raster, &[&png], false)?)?;
        let image = response.raster.ok_or("missing export raster")?;
        assert_eq!(STANDARD.decode(image.bytes)?, png);
        assert!(response.raster_preview.is_none());

        let mut refused = raster.clone();
        refused["valid"] = json!(false);
        refused.as_object_mut().ok_or("header")?.remove("raster");
        refused["rasterPng"] = field(&[]);
        assert!(decode(&frame(&refused, &[], false)?)?.raster.is_none());

        let mut missing_body = raster.clone();
        missing_body
            .as_object_mut()
            .ok_or("header")?
            .remove("rasterPng");
        let mut missing_receipt = raster.clone();
        missing_receipt
            .as_object_mut()
            .ok_or("header")?
            .remove("raster");
        let mut other_action = raster.clone();
        other_action["action"] = json!("compile");
        for (header, fields) in [
            (missing_body, vec![png.as_slice()]),
            (missing_receipt, vec![png.as_slice()]),
            (other_action, vec![png.as_slice()]),
        ] {
            assert!(decode(&frame(&header, &fields, false)?).is_err());
        }
        let mut oversized = raster;
        oversized["rasterPng"] = json!({"length": MAX_EXPORT_PNG_BYTES + 1, "sha256": "0"});
        assert_eq!(
            decode(&frame(&oversized, &[], false)?).err(),
            Some("FRAME_FIELD_LIMIT")
        );
        Ok(())
    }

    #[test]
    fn rejects_truncated_extended_and_corrupt_frames() -> Result<(), serde_json::Error> {
        let header = header(b"canonical", &[], &[]);
        assert_eq!(
            decode(&frame(&header, &[b"corrupted"], false)?).err(),
            Some("FRAME_DIGEST")
        );
        assert_eq!(
            decode(&frame(&header, &[b"canonica"], false)?).err(),
            Some("FRAME_BODY")
        );
        assert_eq!(
            decode(&frame(&header, &[b"canonical!"], false)?).err(),
            Some("FRAME_TRAILING")
        );
        assert_eq!(decode(&[0; 4]).err(), Some("FRAME_HEADER_LIMIT"));
        Ok(())
    }

    #[test]
    fn maximum_svg_request_fits_the_existing_stdin_limit() -> Result<(), Box<dyn std::error::Error>>
    {
        let svg = "z".repeat(MAX_REVIEWED_SVG_BYTES);
        let frame = encode("import_svg", Some(&svg), None, None, None, None, None)?;
        assert!(frame.len() <= super::super::runner::MAX_STDIN_BYTES);
        let header = u32::from_be_bytes(frame[..4].try_into()?) as usize;
        assert_eq!(&frame[4 + header..], svg.as_bytes());
        Ok(())
    }

    #[test]
    fn suggestion_request_names_the_path_and_carries_the_scene()
    -> Result<(), Box<dyn std::error::Error>> {
        let scene = VectorScene::default();
        let frame = encode_suggestions(&scene, "compound")?;
        let header_len = u32::from_be_bytes(frame[..4].try_into()?) as usize;
        let header: Value = serde_json::from_slice(&frame[4..4 + header_len])?;
        let body = &frame[4 + header_len..];
        assert_eq!(body, serde_json::to_vec(&scene)?.as_slice());
        assert_eq!(
            header,
            json!({
                "version": 1, "action": "suggest_path_splits", "length": body.len(),
                "sha256": format!("{:x}", Sha256::digest(body)), "suggestPathId": "compound"
            })
        );
        Ok(())
    }

    #[test]
    fn split_request_carries_the_cut_in_the_header() -> Result<(), Box<dyn std::error::Error>> {
        let scene = VectorScene::default();
        let partition: ScenePathPartition =
            serde_json::from_value(json!({"id": "compound", "newId": "left", "cutX": 15}))?;
        let frame = encode(
            "split_path",
            None,
            Some(&scene),
            None,
            Some(false),
            Some(&partition),
            None,
        )?;
        let header_len = u32::from_be_bytes(frame[..4].try_into()?) as usize;
        let header: Value = serde_json::from_slice(&frame[4..4 + header_len])?;
        assert_eq!(header["action"], "split_path");
        assert_eq!(header["compactPaths"], false);
        assert_eq!(
            header["splitPath"],
            json!({"id": "compound", "newId": "left", "cutX": 15})
        );
        assert_eq!(
            &frame[4 + header_len..],
            serde_json::to_vec(&scene)?.as_slice()
        );
        // A cut belongs only to a split, and a split needs a cut.
        assert_eq!(
            encode(
                "compile",
                None,
                Some(&scene),
                None,
                None,
                Some(&partition),
                None
            )
            .err(),
            Some("FRAME_ACTION")
        );
        assert_eq!(
            encode("split_path", None, Some(&scene), None, None, None, None).err(),
            Some("FRAME_ACTION")
        );
        Ok(())
    }

    #[test]
    fn refuses_closed_header_and_field_violations() -> Result<(), serde_json::Error> {
        let empty = header(&[], &[], &[]);
        for (key, value, reason) in [
            ("version", json!(2), "FRAME_VERSION"),
            ("action", json!("unknown"), "FRAME_ACTION"),
            ("preview", preview(), "FRAME_PREVIEW"),
            (
                "svg",
                json!({"length": MAX_REVIEWED_SVG_BYTES + 1, "sha256": ""}),
                "FRAME_FIELD_LIMIT",
            ),
            ("extra", json!(true), "FRAME_HEADER"),
        ] {
            let mut header = empty.clone();
            header[key] = value;
            assert_eq!(
                decode(&frame(&header, &[], false)?).err(),
                Some(reason),
                "{key}"
            );
        }

        let png = [0];
        let unlabelled = header(&[], &[], &png);
        assert_eq!(
            decode(&frame(&unlabelled, &[&png], false)?).err(),
            Some("FRAME_PREVIEW")
        );
        let bad_text = [0xff];
        let malformed = header(&bad_text, &[], &[]);
        assert_eq!(
            decode(&frame(&malformed, &[&bad_text], false)?).err(),
            Some("FRAME_UTF8")
        );
        Ok(())
    }
}
