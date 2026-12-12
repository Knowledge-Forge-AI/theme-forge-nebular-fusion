//! Runs Nebular's WebP helper: it inspects an ImageMagick install, or
//! encodes a scene PNG with the install the host bound by path and digest.

use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;

use super::preview::SceneExportRaster;
use super::runner::{MAX_STDERR_BYTES, MAX_STDOUT_BYTES, TERMINATION_TIMEOUT};
use crate::errors::{StudioCommandError, StudioReasonCode, StudioResult};
use crate::scene::session::compute_sha256;

const ENCODE_TIMEOUT: Duration = Duration::from_secs(30);
const INSPECT_TIMEOUT: Duration = Duration::from_secs(15);
const POLL_DELAY: Duration = Duration::from_millis(2);
const MAX_PNG_BYTES: usize = super::preview::MAX_EXPORT_PNG_BYTES;
const MAX_VERSION_BYTES: usize = 64;
const MAX_REASON_BYTES: usize = 512;

/// A WebP from the helper, bound to its source PNG and output size.
pub struct EncodedSceneWebp {
    pub bytes: Vec<u8>,
    pub source_png_digest: String,
    pub output_digest: String,
    pub width: u32,
    pub height: u32,
}

impl std::fmt::Debug for EncodedSceneWebp {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("EncodedSceneWebp")
            .field("byte_count", &self.bytes.len())
            .field("width", &self.width)
            .field("height", &self.height)
            .finish_non_exhaustive()
    }
}

impl EncodedSceneWebp {
    /// A RIFF/WEBP file of the right size, for this PNG, matching its digest.
    pub(crate) fn matches(&self, png_digest: &str, dimensions: (u32, u32)) -> bool {
        let size = self.bytes.len();
        let riff_length = self
            .bytes
            .get(4..8)
            .and_then(|size| <[u8; 4]>::try_from(size).ok().map(u32::from_le_bytes));
        self.source_png_digest == png_digest
            && (self.width, self.height) == dimensions
            && (20..=32 * 1024 * 1024).contains(&size)
            && self.bytes.starts_with(b"RIFF")
            && self.bytes.get(8..12) == Some(b"WEBP")
            && riff_length.is_some_and(|length| length as usize == size - 8)
            && self.output_digest == format!("sha256:{}", compute_sha256(&self.bytes))
    }
}

/// An ImageMagick install that passed the helper's inspection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct InspectedEncoder {
    /// The resolved path; it stays in the host.
    pub(crate) path: std::path::PathBuf,
    pub(crate) sha256: String,
    pub(crate) version: String,
}

/// What the helper found at a path, with Burst's reason when it can't be used.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Inspection {
    Available(InspectedEncoder),
    /// Not a working ImageMagick 7 with PNG and WebP support.
    Unavailable(String),
    /// The file or its folder could be changed by someone else.
    Untrusted(String),
}

#[derive(Debug)]
pub(super) struct WorkerPipes {
    input: UnixStream,
    output: UnixStream,
    errors: UnixStream,
}

impl WorkerPipes {
    pub(super) fn connected() -> io::Result<(Self, [Stdio; 3])> {
        let (input, worker_input) = UnixStream::pair()?;
        let (output, worker_output) = UnixStream::pair()?;
        let (errors, worker_errors) = UnixStream::pair()?;
        for socket in [&input, &output, &errors] {
            socket.set_nonblocking(true)?;
        }
        let stdio = [worker_input, worker_output, worker_errors]
            .map(|socket| Stdio::from(OwnedFd::from(socket)));
        Ok((
            Self {
                input,
                output,
                errors,
            },
            stdio,
        ))
    }

    fn pump(
        &mut self,
        pending: &mut &[u8],
        output: &mut Vec<u8>,
        stderr: &mut usize,
    ) -> StudioResult<bool> {
        if !pending.is_empty() {
            match self.input.write(pending) {
                Ok(written) => *pending = &pending[written..],
                Err(error) if retry(&error) => {}
                Err(_) => return Err(crashed()),
            }
        }
        let mut buffer = [0; 16 * 1024];
        let output_closed = match self.output.read(&mut buffer) {
            Ok(0) => true,
            Ok(count) => {
                if output.len() + count > MAX_STDOUT_BYTES {
                    return Err(StudioCommandError::new(StudioReasonCode::ResultTooLarge));
                }
                output.extend_from_slice(&buffer[..count]);
                false
            }
            Err(error) if retry(&error) => false,
            Err(_) => return Err(crashed()),
        };
        let errors_closed = match self.errors.read(&mut buffer) {
            Ok(0) => true,
            Ok(count) => {
                *stderr += count;
                if *stderr > MAX_STDERR_BYTES {
                    return Err(StudioCommandError::new(StudioReasonCode::ResultTooLarge));
                }
                false
            }
            Err(error) if retry(&error) => false,
            Err(_) => return Err(crashed()),
        };
        Ok(output_closed && errors_closed)
    }
}

fn retry(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock
    )
}

fn crashed() -> StudioCommandError {
    StudioCommandError::new(StudioReasonCode::SidecarCrashed)
}

pub(super) fn supervise(
    child: &mut Child,
    pipes: &mut WorkerPipes,
    raster: SceneExportRaster,
    dimensions: (u32, u32),
    cancel: &AtomicBool,
) -> StudioResult<EncodedSceneWebp> {
    let result = collect(child, pipes, &raster.png, cancel, ENCODE_TIMEOUT);
    if result.is_err() {
        let _ = pipes.input.shutdown(Shutdown::Write);
        let deadline = Instant::now() + TERMINATION_TIMEOUT;
        while let Ok(None) = child.try_wait() {
            if Instant::now() >= deadline {
                break;
            }
            let mut discard = [0; 8192];
            let _ = pipes.output.read(&mut discard);
            let _ = pipes.errors.read(&mut discard);
            thread::sleep(POLL_DELAY);
        }
    }
    decode_result(&result?, &raster, dimensions)
}

/// Collects an inspect reply. The helper reads no input.
pub(super) fn supervise_inspection(
    child: &mut Child,
    pipes: &mut WorkerPipes,
    cancel: &AtomicBool,
) -> StudioResult<Inspection> {
    let _ = pipes.input.shutdown(Shutdown::Write);
    let output = collect(child, pipes, &[], cancel, INSPECT_TIMEOUT)?;
    decode_inspection(&output)
}

fn collect(
    child: &mut Child,
    pipes: &mut WorkerPipes,
    png: &[u8],
    cancel: &AtomicBool,
    timeout: Duration,
) -> StudioResult<Vec<u8>> {
    if png.len() > MAX_PNG_BYTES {
        return Err(StudioCommandError::new(StudioReasonCode::ResultTooLarge));
    }
    let mut pending = png;
    let mut output = Vec::new();
    let mut stderr = 0;
    let deadline = Instant::now() + timeout;
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(StudioCommandError::new(StudioReasonCode::Cancelled));
        }
        if Instant::now() >= deadline {
            return Err(StudioCommandError::new(StudioReasonCode::RequestTimeout));
        }
        let closed = pipes.pump(&mut pending, &mut output, &mut stderr)?;
        if let Some(status) = child.try_wait().map_err(|_| crashed())?
            && closed
        {
            if !status.success() || !pending.is_empty() {
                return Err(crashed());
            }
            return Ok(output);
        }
        thread::sleep(POLL_DELAY);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InspectOutput {
    ok: bool,
    available: Option<bool>,
    path: Option<String>,
    sha256: Option<String>,
    version: Option<String>,
    code: Option<String>,
    reason: Option<String>,
}

fn decode_inspection(result: &[u8]) -> StudioResult<Inspection> {
    let invalid = || StudioCommandError::new(StudioReasonCode::SidecarProtocolInvalid);
    let output: InspectOutput = serde_json::from_slice(result).map_err(|_| invalid())?;
    match output {
        InspectOutput {
            ok: true,
            available: Some(true),
            path: Some(path),
            sha256: Some(sha256),
            version: Some(version),
            code: None,
            reason: None,
        } if path.starts_with('/')
            && path.len() <= 4096
            && is_digest(&sha256)
            && !version.is_empty()
            && version.len() <= MAX_VERSION_BYTES
            && version
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b".-+".contains(&byte)) =>
        {
            Ok(Inspection::Available(InspectedEncoder {
                path: path.into(),
                sha256,
                version,
            }))
        }
        InspectOutput {
            ok: true,
            available: Some(false),
            path: None,
            sha256: None,
            version: None,
            code: Some(code),
            reason: Some(reason),
        } if reason.len() <= MAX_REASON_BYTES => match code.as_str() {
            "DERIVATIVE_PROCESSOR_UNAVAILABLE" => Ok(Inspection::Unavailable(reason)),
            "DERIVATIVE_PROCESSOR_UNTRUSTED" => Ok(Inspection::Untrusted(reason)),
            _ => Err(invalid()),
        },
        _ => Err(invalid()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkerOutput {
    ok: bool,
    code: Option<String>,
    receipt: Option<Receipt>,
    webp_base64: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    schema: String,
    schema_version: u32,
    source_sha256: String,
    recipe_digest: String,
    output_sha256: String,
    byte_length: usize,
    mime: String,
    width: u32,
    height: u32,
    alpha: String,
    verification: String,
    processor: Processor,
    receipt_digest: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Processor {
    identity_scope: String,
}

fn is_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|body| {
        body.len() == 64
            && body
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

fn decode_result(
    result: &[u8],
    raster: &SceneExportRaster,
    dimensions: (u32, u32),
) -> StudioResult<EncodedSceneWebp> {
    let invalid = || StudioCommandError::new(StudioReasonCode::SidecarProtocolInvalid);
    let output: WorkerOutput = serde_json::from_slice(result).map_err(|_| invalid())?;
    match (
        output.ok,
        output.code.as_deref(),
        output.receipt,
        output.webp_base64,
    ) {
        (false, Some("PROCESS_CANCELLED"), None, None) => {
            Err(StudioCommandError::new(StudioReasonCode::Cancelled))
        }
        (false, Some("PROCESS_TIMEOUT"), None, None) => {
            Err(StudioCommandError::new(StudioReasonCode::RequestTimeout))
        }
        (false, Some("PROCESSOR_MISMATCH" | "PROCESSOR_UNAVAILABLE"), None, None) => Err(
            StudioCommandError::new(StudioReasonCode::CapabilityUnavailable),
        ),
        (true, None, Some(receipt), Some(data))
            if receipt.matches(&raster.png_digest, dimensions) =>
        {
            let bytes = STANDARD.decode(data).map_err(|_| invalid())?;
            if bytes.len() != receipt.byte_length
                || receipt.output_sha256 != format!("sha256:{}", compute_sha256(&bytes))
            {
                return Err(invalid());
            }
            Ok(EncodedSceneWebp {
                bytes,
                source_png_digest: receipt.source_sha256,
                output_digest: receipt.output_sha256,
                width: receipt.width,
                height: receipt.height,
            })
        }
        _ => Err(invalid()),
    }
}

impl Receipt {
    fn matches(&self, png_digest: &str, dimensions: (u32, u32)) -> bool {
        self.schema == "tfsb.illustration-derivative-receipt"
            && self.schema_version == 1
            && self.source_sha256 == png_digest
            && self.mime == "image/webp"
            && (self.width, self.height) == dimensions
            && matches!(self.alpha.as_str(), "opaque" | "has-alpha")
            && self.verification == "processor-decoded-dimensions"
            && self.processor.identity_scope == "same-host-version-only"
            && [
                &self.recipe_digest,
                &self.output_sha256,
                &self.receipt_digest,
            ]
            .into_iter()
            .all(|digest| is_digest(digest))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const DIGEST: &str = "sha256:0000000000000000000000000000000000000000000000000000000000000000";

    fn inspect(value: serde_json::Value) -> StudioResult<Inspection> {
        decode_inspection(&serde_json::to_vec(&value).map_err(|_| crashed())?)
    }

    #[test]
    fn inspect_replies_name_the_install_or_why_it_cannot_be_used() {
        let found = inspect(json!({
            "ok": true, "available": true, "path": "/opt/homebrew/Cellar/imagemagick/7.1.2-8/bin/magick",
            "sha256": DIGEST, "version": "7.1.2-8"
        }));
        assert!(
            matches!(found, Ok(Inspection::Available(InspectedEncoder { ref version, .. })) if version == "7.1.2-8")
        );
        assert!(matches!(
            inspect(json!({"ok": true, "available": false, "code": "DERIVATIVE_PROCESSOR_UNAVAILABLE", "reason": "no WebP"})),
            Ok(Inspection::Unavailable(reason)) if reason == "no WebP"
        ));
        assert!(matches!(
            inspect(
                json!({"ok": true, "available": false, "code": "DERIVATIVE_PROCESSOR_UNTRUSTED", "reason": "writable"})
            ),
            Ok(Inspection::Untrusted(_))
        ));
        for invalid in [
            json!({"ok": false, "code": "REQUEST_INVALID"}),
            json!({"ok": true, "available": true, "path": "relative/magick", "sha256": DIGEST, "version": "7.1.2-8"}),
            json!({"ok": true, "available": true, "path": "/usr/bin/magick", "sha256": "sha256:00", "version": "7"}),
            json!({"ok": true, "available": true, "path": "/usr/bin/magick", "sha256": DIGEST, "version": "7 <b>"}),
            json!({"ok": true, "available": true, "path": "/usr/bin/magick", "sha256": DIGEST, "version": ""}),
            json!({"ok": true, "available": true, "path": "/usr/bin/magick", "sha256": DIGEST, "version": "7", "code": "X"}),
            json!({"ok": true, "available": false, "code": "OTHER", "reason": "r"}),
            json!({"ok": true, "available": false, "code": "DERIVATIVE_PROCESSOR_UNAVAILABLE", "reason": "r".repeat(513)}),
            json!({"ok": true, "available": false, "path": "/usr/bin/magick", "code": "DERIVATIVE_PROCESSOR_UNAVAILABLE", "reason": "r"}),
            json!({"ok": true, "available": true, "path": "/usr/bin/magick", "sha256": DIGEST, "version": "7", "extra": 1}),
        ] {
            assert!(inspect(invalid.clone()).is_err(), "{invalid}");
        }
    }

    fn webp(size: usize) -> Vec<u8> {
        let mut bytes = vec![0; size];
        bytes[..4].copy_from_slice(b"RIFF");
        bytes[4..8].copy_from_slice(&((size - 8) as u32).to_le_bytes());
        bytes[8..12].copy_from_slice(b"WEBP");
        bytes
    }

    fn raster() -> SceneExportRaster {
        SceneExportRaster {
            png: vec![1, 2, 3].into(),
            width: 4,
            height: 2,
            png_digest: DIGEST.to_owned(),
            svg_digest: DIGEST.to_owned(),
            renderer_build_digest: DIGEST.to_owned(),
        }
    }

    fn reply(bytes: &[u8], change: impl FnOnce(&mut serde_json::Value)) -> Vec<u8> {
        let mut value = json!({
            "ok": true,
            "receipt": {
                "schema": "tfsb.illustration-derivative-receipt", "schemaVersion": 1,
                "sourceSha256": DIGEST, "recipeDigest": DIGEST,
                "outputSha256": format!("sha256:{}", compute_sha256(bytes)),
                "byteLength": bytes.len(), "mime": "image/webp", "width": 4, "height": 2,
                "alpha": "opaque", "verification": "processor-decoded-dimensions",
                "processor": {"identityScope": "same-host-version-only"}, "receiptDigest": DIGEST
            },
            "webpBase64": STANDARD.encode(bytes)
        });
        change(&mut value);
        serde_json::to_vec(&value).unwrap_or_default()
    }

    #[test]
    fn encode_replies_are_bound_to_the_png_and_size() {
        let bytes = webp(32);
        let encoded = decode_result(&reply(&bytes, |_| {}), &raster(), (4, 2));
        assert!(
            matches!(&encoded, Ok(webp) if webp.bytes == bytes && webp.matches(DIGEST, (4, 2)))
        );
        assert!(encoded.is_ok_and(|webp| !webp.matches(DIGEST, (2, 1))));

        let wrong_size = decode_result(&reply(&bytes, |_| {}), &raster(), (2, 1));
        assert!(wrong_size.is_err());
        let other_png = reply(&bytes, |value| {
            value["receipt"]["sourceSha256"] = json!(format!("sha256:{}", "1".repeat(64)))
        });
        assert!(decode_result(&other_png, &raster(), (4, 2)).is_err());
        let wrong_digest = reply(&bytes, |value| {
            value["receipt"]["outputSha256"] = json!(DIGEST)
        });
        assert!(decode_result(&wrong_digest, &raster(), (4, 2)).is_err());

        for (code, reason) in [
            ("PROCESS_CANCELLED", StudioReasonCode::Cancelled),
            ("PROCESS_TIMEOUT", StudioReasonCode::RequestTimeout),
            (
                "PROCESSOR_MISMATCH",
                StudioReasonCode::CapabilityUnavailable,
            ),
        ] {
            let failed =
                serde_json::to_vec(&json!({"ok": false, "code": code})).unwrap_or_default();
            assert!(
                matches!(decode_result(&failed, &raster(), (4, 2)), Err(error) if error.reason_code() == reason)
            );
        }
    }

    #[test]
    fn only_a_whole_riff_webp_matches() {
        let good = EncodedSceneWebp {
            bytes: webp(32),
            source_png_digest: DIGEST.to_owned(),
            output_digest: format!("sha256:{}", compute_sha256(&webp(32))),
            width: 4,
            height: 2,
        };
        assert!(good.matches(DIGEST, (4, 2)));
        let mut truncated = webp(32);
        truncated[4] = 0;
        let truncated = EncodedSceneWebp {
            output_digest: format!("sha256:{}", compute_sha256(&truncated)),
            bytes: truncated,
            ..good
        };
        assert!(!truncated.matches(DIGEST, (4, 2)));
    }
}
