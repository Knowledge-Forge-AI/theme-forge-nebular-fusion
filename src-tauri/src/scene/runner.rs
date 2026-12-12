use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use super::dense_wire;
use super::io::{MAX_REVIEWED_SVG_BYTES, MAX_SVG_FILE_BYTES};
use super::preview::{
    MAX_INLINE_SVG_BYTES, SceneExportRaster, decode_export_raster, raster_preview_matches,
};
use super::protocol_dto::{
    SceneDiagnosticDto, SceneMetricsDto, SceneRasterPreview, SceneReceiptDto, SceneWebpResizeFilter,
};
use super::suggestions::{
    ScenePathSuggestions, SuggestionRefusal, SuggestionReplyError, decode_scene_path_suggestions,
};
use super::types::{ScenePathPartition, VectorScene};
use super::webp::{EncodedSceneWebp, InspectedEncoder, Inspection};
use crate::errors::{StudioCommandError, StudioReasonCode, StudioResult};
use crate::sidecar::scene_artifact::{self, SceneWireProtocol};
use sha2::{Digest, Sha256};

/// The WebP settings a plan asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SceneWebpEncoding {
    pub(crate) quality: u8,
    pub(crate) sharp_chroma: bool,
    pub(crate) resize_filter: Option<SceneWebpResizeFilter>,
}

fn decode_response(
    protocol: SceneWireProtocol,
    output_bytes: &[u8],
) -> StudioResult<SceneSubprocessResponse> {
    let invalid = || StudioCommandError::new(StudioReasonCode::SidecarProtocolInvalid);
    let response: SceneSubprocessResponse = match protocol {
        SceneWireProtocol::Json => serde_json::from_slice(output_bytes).map_err(|_| invalid())?,
        SceneWireProtocol::DenseFrameV1 => {
            dense_wire::decode(output_bytes).map_err(|_| invalid())?
        }
    };
    if response.status != "success" && response.status != "error" {
        return Err(invalid());
    }
    Ok(response)
}

fn validate_response(response: &SceneSubprocessResponse) -> StudioResult<()> {
    let invalid = || StudioCommandError::new(StudioReasonCode::SidecarProtocolInvalid);
    if response.diagnostics.len() > 128
        || response.reason_codes.len() > 128
        || response.normalizations.len() > 128
        || response
            .diagnostics
            .iter()
            .any(|d| d.code.len() > 128 || d.message.len() > 512)
    {
        return Err(invalid());
    }
    if response.action == "rasterize_svg" {
        // A raster reply carries only the export PNG, or one refusal.
        if response.canonical_json.is_some()
            || response.svg.is_some()
            || response.receipt.is_some()
            || response.raster_preview.is_some()
            || response.metrics.is_some()
            || response.classification.is_some()
            || !response.reason_codes.is_empty()
            || !response.normalizations.is_empty()
            || response.imported_scene.is_some()
            || response.reviewed_compact
            || response.raster.is_some() != response.valid
            || (response.valid
                && (response.status != "success" || !response.diagnostics.is_empty()))
            || (!response.valid && (response.status != "error" || response.diagnostics.is_empty()))
        {
            return Err(invalid());
        }
        return Ok(());
    }
    if response.raster.is_some() {
        return Err(invalid());
    }
    if !response.valid {
        if response.svg.is_some()
            || response.receipt.is_some()
            || response.raster_preview.is_some()
            || response.reviewed_compact
            || (response.action == "import_svg" && response.imported_scene.is_some())
        {
            return Err(invalid());
        }
        return Ok(());
    }
    let canonical = response.canonical_json.as_ref().ok_or_else(invalid)?;
    let svg = response.svg.as_ref().ok_or_else(invalid)?;
    let receipt = response.receipt.as_ref().ok_or_else(invalid)?;
    if canonical.len() > 8 * 1024 * 1024
        || svg.len() > MAX_REVIEWED_SVG_BYTES
        || (svg.len() > MAX_INLINE_SVG_BYTES
            && (!matches!(response.wire_protocol, SceneWireProtocol::DenseFrameV1)
                || response.raster_preview.is_none()))
        || (response.reviewed_compact
            && (response.action != "import_svg"
                || response.classification.as_deref() != Some("SUPPORTED_IMPORT")
                || response.imported_scene.is_some()))
    {
        return Err(invalid());
    }
    let scene: VectorScene = serde_json::from_str(canonical).map_err(|_| invalid())?;
    if scene.has_symbol_contour_pairs() {
        return Err(invalid());
    }
    if response.action == "import_svg"
        && let Some(imported) = &response.imported_scene
        && (imported.has_symbol_contour_pairs()
            || ((scene.has_contour_pairs() || imported.has_contour_pairs()) && imported != &scene))
    {
        return Err(invalid());
    }
    let digest = |bytes: &[u8]| format!("sha256:{:x}", Sha256::digest(bytes));
    if receipt.schema != "tfsb.scene-compile-receipt-v1"
        || receipt.scene_schema != "tfsb.vector-scene-v1"
        || receipt.scene_compatibility != 1
        || receipt.scene_compiler_level != 1
        || receipt.glyph_catalog_digest
            != "sha256:8ec3bc8e99cf1cda2cdc362f5a0b6e1f94a8e1c544853d9af46bd999f8a0941a"
        || receipt.source_digest != digest(canonical.as_bytes())
        || receipt.svg_digest != digest(svg.as_bytes())
        || receipt.profile != scene.profile
        || receipt.artboard != scene.artboard
        || response.status != "success"
    {
        return Err(invalid());
    }
    if response
        .raster_preview
        .as_ref()
        .is_some_and(|preview| !raster_preview_matches(preview, &receipt.svg_digest))
    {
        return Err(invalid());
    }
    Ok(())
}

pub const MAX_STDIN_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
pub const MAX_STDOUT_BYTES: usize = 32 * 1024 * 1024; // 32 MiB
pub const MAX_STDERR_BYTES: usize = 64 * 1024; // 64 KiB
pub const EXECUTION_TIMEOUT: Duration = Duration::from_secs(10);
pub const TERMINATION_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Default)]
struct ExecutionState {
    is_active: bool,
    pending_ticket: Option<u64>,
    next_ticket: u64,
}

#[derive(Debug, Default)]
struct ExecutionController {
    epoch: AtomicU64,
    unavailable: AtomicBool,
    #[cfg(test)]
    test_timeout_ms: std::sync::atomic::AtomicU64,
    active_cancel: Mutex<Option<Arc<AtomicBool>>>,
    execution_state: Mutex<ExecutionState>,
    execution_cvar: Condvar,
}

#[derive(Debug, Clone)]
pub struct SceneRunner {
    node_binary: PathBuf,
    scene_adapter: PathBuf,
    controller: Arc<ExecutionController>,
}

fn terminate_child(child: &mut Child) -> bool {
    match child.try_wait() {
        Ok(Some(_)) => return true,
        Ok(None) => {}
        Err(_) => return false,
    }
    if child.kill().is_err() {
        return false;
    }
    let deadline = Instant::now() + TERMINATION_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(10));
            }
            Ok(None) | Err(_) => return false,
        }
    }
}

struct ChildProcessGuard<'a> {
    child: &'a mut Child,
    reaped: bool,
}

impl Drop for ChildProcessGuard<'_> {
    fn drop(&mut self) {
        if !self.reaped {
            let _ = terminate_child(self.child);
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SceneSubprocessRequest<'a> {
    action: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    scene: Option<&'a VectorScene>,
    #[serde(skip_serializing_if = "Option::is_none")]
    svg_text: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dry_run: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    compact_paths: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    split_path: Option<&'a ScenePathPartition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_svg_digest: Option<&'a str>,
}

#[derive(Clone, Copy)]
enum BatchMode {
    Queued,
    Suggestions,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneSubprocessResponse {
    pub status: String,
    pub action: String,
    #[serde(default)]
    pub valid: bool,
    #[serde(default)]
    pub canonical_json: Option<String>,
    #[serde(default)]
    pub svg: Option<String>,
    #[serde(default)]
    pub receipt: Option<SceneReceiptDto>,
    #[serde(default)]
    pub metrics: Option<SceneMetricsDto>,
    #[serde(default)]
    pub diagnostics: Vec<SceneDiagnosticDto>,
    #[serde(default)]
    pub classification: Option<String>,
    #[serde(default)]
    pub reason_codes: Vec<String>,
    #[serde(default)]
    pub normalizations: Vec<String>,
    #[serde(default)]
    pub imported_scene: Option<VectorScene>,
    #[serde(default)]
    pub raster_preview: Option<SceneRasterPreview>,
    /// A full-size export PNG; only framed rasterize_svg replies carry one.
    #[serde(skip)]
    pub raster: Option<SceneRasterPreview>,
    #[serde(default)]
    pub reviewed_compact: bool,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(skip)]
    pub(crate) wire_protocol: SceneWireProtocol,
}

impl SceneRunner {
    pub fn new(node_binary: PathBuf, scene_adapter: PathBuf) -> Self {
        Self {
            node_binary,
            scene_adapter,
            controller: Arc::new(ExecutionController::default()),
        }
    }

    pub fn is_packaged_bundle(current_exe: &Path) -> bool {
        crate::platform::is_packaged_bundle(current_exe)
    }

    pub fn discover(resource_dir: &Path, current_exe: &Path) -> Self {
        Self::discover_with_mode(
            resource_dir,
            current_exe,
            crate::platform::is_packaged_bundle(current_exe),
        )
    }

    pub fn discover_with_mode(resource_dir: &Path, current_exe: &Path, packaged: bool) -> Self {
        let node_binary = crate::platform::select_runtime(
            Path::new(env!("CARGO_MANIFEST_DIR")),
            current_exe,
            packaged,
        );
        let scene_adapter = if packaged
            || !cfg!(debug_assertions)
            || resource_dir
                .join("scene-payload/bin/scene-batch.js")
                .is_file()
        {
            resource_dir.join("scene-payload/bin/scene-batch.js")
        } else {
            Path::new(env!("CARGO_MANIFEST_DIR")).join("scene-payload/bin/scene-batch.js")
        };
        Self::new(node_binary, scene_adapter)
    }

    pub fn node_binary_path(&self) -> &Path {
        &self.node_binary
    }

    pub fn scene_adapter_path(&self) -> &Path {
        &self.scene_adapter
    }

    pub fn is_available(&self) -> bool {
        !self.controller.unavailable.load(Ordering::SeqCst)
            && crate::sidecar::scene_artifact::verify(&self.node_binary, &self.scene_adapter)
                .is_ok()
    }

    pub fn close(&self) -> bool {
        self.controller.unavailable.store(true, Ordering::SeqCst);
        self.cancel_active();
        let deadline = Instant::now() + TERMINATION_TIMEOUT;
        let Ok(mut state) = self.controller.execution_state.lock() else {
            return false;
        };
        while state.is_active {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            let Ok((next, _)) = self
                .controller
                .execution_cvar
                .wait_timeout(state, remaining)
            else {
                return false;
            };
            state = next;
        }
        true
    }

    pub fn cancel_active(&self) {
        if self
            .controller
            .epoch
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_add(1))
            .is_err()
        {
            self.controller.unavailable.store(true, Ordering::SeqCst);
        }
        if let Ok(guard) = self.controller.active_cancel.lock()
            && let Some(ref token) = *guard
        {
            token.store(true, Ordering::SeqCst);
        }
        if let Ok(mut state) = self.controller.execution_state.lock() {
            state.pending_ticket = None;
            self.controller.execution_cvar.notify_all();
        }
    }

    fn execute_batch(
        &self,
        request: &SceneSubprocessRequest<'_>,
    ) -> StudioResult<SceneSubprocessResponse> {
        let epoch = self.controller.epoch.load(Ordering::SeqCst);
        if self.controller.unavailable.load(Ordering::SeqCst) {
            return Err(StudioCommandError::new(
                StudioReasonCode::SidecarArtifactUnavailable,
            ));
        }
        let protocol = scene_artifact::verify(&self.node_binary, &self.scene_adapter)?;
        let invalid = || StudioCommandError::new(StudioReasonCode::SidecarProtocolInvalid);
        let request_bytes = match protocol {
            // The stock worker has no contour or full-size raster actions.
            SceneWireProtocol::Json
                if request.split_path.is_some() || request.expected_svg_digest.is_some() =>
            {
                return Err(StudioCommandError::new(
                    StudioReasonCode::SidecarArtifactUnavailable,
                ));
            }
            SceneWireProtocol::Json => serde_json::to_vec(request).map_err(|_| invalid())?,
            SceneWireProtocol::DenseFrameV1 => dense_wire::encode(
                request.action,
                request.svg_text,
                request.scene,
                request.dry_run,
                request.compact_paths,
                request.split_path,
                request.expected_svg_digest,
            )
            .map_err(|reason| {
                if reason == "FRAME_FIELD_LIMIT" {
                    StudioCommandError::new(StudioReasonCode::ResultTooLarge)
                } else {
                    invalid()
                }
            })?,
        };

        let output = self.run_batch(epoch, &request_bytes, BatchMode::Queued)?;
        let response = decode_response(protocol, &output)?;
        if response.action != request.action {
            return Err(StudioCommandError::new(
                StudioReasonCode::SidecarProtocolInvalid,
            ));
        }
        validate_response(&response)?;
        Ok(response)
    }

    /// Asks the dense worker for the widest gaps between a path's contours.
    /// The request is framed; the worker replies with one compact JSON object
    /// that `decode_scene_path_suggestions` validates.
    pub fn suggest_path_splits(
        &self,
        scene: &VectorScene,
        path_id: &str,
    ) -> StudioResult<ScenePathSuggestions> {
        let mut chars = path_id.bytes();
        if path_id.len() > 128
            || !chars
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == b'_')
            || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
        {
            return Err(StudioCommandError::new(StudioReasonCode::SelectionRejected));
        }
        let epoch = self.controller.epoch.load(Ordering::SeqCst);
        if self.controller.unavailable.load(Ordering::SeqCst) {
            return Err(StudioCommandError::new(
                StudioReasonCode::SidecarArtifactUnavailable,
            ));
        }
        // Suggestions are advisory: refuse before any other check when an edit
        // is running or waiting. `run_batch` checks again under its own lock.
        {
            let state = self
                .controller
                .execution_state
                .lock()
                .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
            if state.is_active || state.pending_ticket.is_some() {
                return Err(StudioCommandError::new(StudioReasonCode::RequestBusy));
            }
        }
        // The stock worker has no contour actions.
        if !matches!(
            scene_artifact::verify(&self.node_binary, &self.scene_adapter)?,
            SceneWireProtocol::DenseFrameV1
        ) {
            return Err(StudioCommandError::new(
                StudioReasonCode::SidecarArtifactUnavailable,
            ));
        }
        let request_bytes = dense_wire::encode_suggestions(scene, path_id).map_err(|reason| {
            if reason == "FRAME_FIELD_LIMIT" {
                StudioCommandError::new(StudioReasonCode::ResultTooLarge)
            } else {
                StudioCommandError::new(StudioReasonCode::SidecarProtocolInvalid)
            }
        })?;
        let reply = self.run_batch(epoch, &request_bytes, BatchMode::Suggestions)?;
        decode_scene_path_suggestions(&reply, path_id).map_err(|error| {
            let code = match error {
                SuggestionReplyError::WorkerRefused(
                    SuggestionRefusal::SceneSuggestionPathUnavailable
                    | SuggestionRefusal::SceneSuggestionSceneInvalid,
                ) => StudioReasonCode::SelectionRejected,
                SuggestionReplyError::WorkerRefused(SuggestionRefusal::SceneInputLimit) => {
                    StudioReasonCode::ResultTooLarge
                }
                SuggestionReplyError::WorkerRefused(SuggestionRefusal::SceneRequestInvalid)
                | SuggestionReplyError::Invalid => StudioReasonCode::SidecarProtocolInvalid,
            };
            StudioCommandError::new(code)
        })
    }

    fn run_batch(
        &self,
        epoch: u64,
        request_bytes: &[u8],
        mode: BatchMode,
    ) -> StudioResult<Vec<u8>> {
        if request_bytes.len() > MAX_STDIN_BYTES {
            return Err(StudioCommandError::new(StudioReasonCode::ResultTooLarge));
        }

        let mut state = self
            .controller
            .execution_state
            .lock()
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        // Suggestions are advisory: they never queue behind or displace an edit.
        if matches!(mode, BatchMode::Suggestions)
            && (state.is_active || state.pending_ticket.is_some())
        {
            return Err(StudioCommandError::new(StudioReasonCode::RequestBusy));
        }
        let ticket = state.next_ticket;
        state.next_ticket = state
            .next_ticket
            .checked_add(1)
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::ContextStale))?;
        state.pending_ticket = Some(ticket);
        self.controller.execution_cvar.notify_all();

        while state.is_active || state.pending_ticket != Some(ticket) {
            if state.pending_ticket != Some(ticket) {
                return Err(StudioCommandError::new(StudioReasonCode::Cancelled));
            }
            state = self
                .controller
                .execution_cvar
                .wait(state)
                .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        }

        if self.controller.epoch.load(Ordering::SeqCst) != epoch {
            return Err(StudioCommandError::new(StudioReasonCode::Cancelled));
        }
        state.is_active = true;
        state.pending_ticket = None;
        drop(state);

        let cancel_token = Arc::new(AtomicBool::new(false));
        {
            let mut guard = self
                .controller
                .active_cancel
                .lock()
                .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
            *guard = Some(cancel_token.clone());
        }

        if self.controller.epoch.load(Ordering::SeqCst) != epoch {
            cancel_token.store(true, Ordering::SeqCst);
        }
        let stdout_limit = match mode {
            BatchMode::Queued => MAX_STDOUT_BYTES,
            BatchMode::Suggestions => super::suggestions::MAX_REPLY_BYTES,
        };
        let result = self.execute_batch_inner(request_bytes, &cancel_token, stdout_limit);

        if let Ok(mut guard) = self.controller.active_cancel.lock()
            && let Some(ref current) = *guard
            && Arc::ptr_eq(current, &cancel_token)
        {
            *guard = None;
        }

        if let Ok(mut state) = self.controller.execution_state.lock() {
            state.is_active = false;
            self.controller.execution_cvar.notify_all();
        }

        result
    }

    fn execute_batch_inner(
        &self,
        request_bytes: &[u8],
        cancel_token: &Arc<AtomicBool>,
        stdout_limit: usize,
    ) -> StudioResult<Vec<u8>> {
        if cancel_token.load(Ordering::SeqCst) {
            return Err(StudioCommandError::new(StudioReasonCode::Cancelled));
        }

        let mut child =
            Command::new(&self.node_binary)
                .arg("--permission")
                .arg(format!(
                    "--allow-fs-read={}",
                    self.scene_adapter
                        .parent()
                        .and_then(Path::parent)
                        .ok_or_else(|| StudioCommandError::new(
                            StudioReasonCode::SidecarArtifactInvalid
                        ))?
                        .display()
                ))
                .arg(&self.scene_adapter)
                .current_dir(self.scene_adapter.parent().ok_or_else(|| {
                    StudioCommandError::new(StudioReasonCode::SidecarArtifactInvalid)
                })?)
                .env_clear()
                .env("NODE_ENV", "production")
                .env("LANG", "C")
                .env("LC_ALL", "C")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;

        let mut guard = ChildProcessGuard {
            child: &mut child,
            reaped: false,
        };

        let mut stdin = guard
            .child
            .stdin
            .take()
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        let stdin_bytes = request_bytes.to_vec();
        let stdin_thread = thread::Builder::new()
            .name("scene-batch-stdin".to_owned())
            .spawn(move || stdin.write_all(&stdin_bytes));

        let mut stdout = guard
            .child
            .stdout
            .take()
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        let (stdout_tx, stdout_rx) = mpsc::channel();
        let stdout_thread = thread::Builder::new()
            .name("scene-batch-stdout".to_owned())
            .spawn(move || {
                let mut output_bytes = Vec::new();
                let mut buffer = [0u8; 8192];
                loop {
                    match stdout.read(&mut buffer) {
                        Ok(0) => {
                            let _ = stdout_tx.send(Ok(output_bytes));
                            break;
                        }
                        Ok(n) => {
                            output_bytes.extend_from_slice(&buffer[..n]);
                            if output_bytes.len() > stdout_limit {
                                let _ = stdout_tx.send(Err(StudioReasonCode::ResultTooLarge));
                                break;
                            }
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => {
                            let _ = stdout_tx.send(Err(StudioReasonCode::SidecarCrashed));
                            break;
                        }
                    }
                }
            });

        let mut stderr = guard
            .child
            .stderr
            .take()
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        let stderr_exceeded = Arc::new(AtomicBool::new(false));
        let stderr_flag = stderr_exceeded.clone();
        let stderr_thread = thread::Builder::new()
            .name("scene-batch-stderr".to_owned())
            .spawn(move || {
                let mut buffer = [0u8; 4096];
                let mut total = 0usize;
                loop {
                    match stderr.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(n) => {
                            total = total.saturating_add(n);
                            if total > MAX_STDERR_BYTES {
                                stderr_flag.store(true, Ordering::SeqCst);
                                break;
                            }
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
            });

        let execution_timeout = EXECUTION_TIMEOUT;
        #[cfg(test)]
        let execution_timeout = match self.controller.test_timeout_ms.load(Ordering::SeqCst) {
            0 => execution_timeout,
            millis => Duration::from_millis(millis),
        };
        let deadline = Instant::now() + execution_timeout;
        if stdin_thread.is_err() || stdout_thread.is_err() || stderr_thread.is_err() {
            guard.reaped = terminate_child(guard.child);
            self.controller.unavailable.store(true, Ordering::SeqCst);
            let _ = stdin_thread.map(|t| t.join());
            let _ = stdout_thread.map(|t| t.join());
            let _ = stderr_thread.map(|t| t.join());
            return Err(StudioCommandError::new(StudioReasonCode::SidecarCrashed));
        }
        let mut timed_out = false;
        let mut cancelled = false;

        loop {
            if cancel_token.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            if Instant::now() >= deadline {
                timed_out = true;
                break;
            }
            match guard.child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) => thread::sleep(Duration::from_millis(5)),
                Err(_) => break,
            }
        }

        if cancelled {
            guard.reaped = terminate_child(guard.child);
            if !guard.reaped {
                self.controller.unavailable.store(true, Ordering::SeqCst);
            }
            let _ = stdin_thread.map(|t| t.join());
            let _ = stdout_thread.map(|t| t.join());
            let _ = stderr_thread.map(|t| t.join());
            return Err(StudioCommandError::new(StudioReasonCode::Cancelled));
        }

        if timed_out {
            guard.reaped = terminate_child(guard.child);
            if !guard.reaped {
                self.controller.unavailable.store(true, Ordering::SeqCst);
            }
            let _ = stdin_thread.map(|t| t.join());
            let _ = stdout_thread.map(|t| t.join());
            let _ = stderr_thread.map(|t| t.join());
            return Err(StudioCommandError::new(StudioReasonCode::RequestTimeout));
        }

        let exit_status = guard
            .child
            .wait()
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        guard.reaped = true;

        stdin_thread
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?
            .join()
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        stdout_thread
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?
            .join()
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        stderr_thread
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?
            .join()
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        if stderr_exceeded.load(Ordering::SeqCst) {
            return Err(StudioCommandError::new(StudioReasonCode::ResultTooLarge));
        }

        let stdout_result = match stdout_rx.recv_timeout(Duration::from_secs(3)) {
            Ok(res) => res,
            Err(_) => Err(StudioReasonCode::SidecarCrashed),
        };

        let output_bytes = stdout_result.map_err(StudioCommandError::new)?;

        if !exit_status.success() {
            return Err(StudioCommandError::new(StudioReasonCode::SidecarCrashed));
        }

        Ok(output_bytes)
    }

    pub(crate) fn selected_svg_limit(&self) -> StudioResult<usize> {
        match scene_artifact::verify(&self.node_binary, &self.scene_adapter)? {
            SceneWireProtocol::Json => Ok(MAX_SVG_FILE_BYTES),
            SceneWireProtocol::DenseFrameV1 => Ok(MAX_REVIEWED_SVG_BYTES),
        }
    }

    pub fn compile(
        &self,
        scene: &VectorScene,
        dry_run: bool,
    ) -> StudioResult<SceneSubprocessResponse> {
        self.compile_with_spelling(scene, dry_run, false)
    }

    pub(crate) fn compile_with_spelling(
        &self,
        scene: &VectorScene,
        dry_run: bool,
        compact_paths: bool,
    ) -> StudioResult<SceneSubprocessResponse> {
        self.execute_batch(&SceneSubprocessRequest {
            action: "compile",
            scene: Some(scene),
            svg_text: None,
            dry_run: Some(dry_run),
            compact_paths: compact_paths.then_some(true),
            split_path: None,
            expected_svg_digest: None,
        })
    }

    pub fn canonicalize(&self, scene: &VectorScene) -> StudioResult<SceneSubprocessResponse> {
        self.execute_batch(&SceneSubprocessRequest {
            action: "canonicalize",
            scene: Some(scene),
            svg_text: None,
            dry_run: None,
            compact_paths: None,
            split_path: None,
            expected_svg_digest: None,
        })
    }

    /// Splits one path at a straight cut and recompiles the scene. The worker
    /// refuses a cut that touches a contour; the reply is then not valid.
    pub fn split_path(
        &self,
        scene: &VectorScene,
        partition: &ScenePathPartition,
        compact_paths: bool,
    ) -> StudioResult<SceneSubprocessResponse> {
        self.execute_batch(&SceneSubprocessRequest {
            action: "split_path",
            scene: Some(scene),
            svg_text: None,
            dry_run: None,
            compact_paths: Some(compact_paths),
            split_path: Some(partition),
            expected_svg_digest: None,
        })
    }

    /// Renders a compiled SVG to a full-size PNG at its receipt's artboard
    /// size, for export. Only the dense worker can; the PNG is bound to the
    /// receipt's SVG digest and the pinned renderer.
    pub fn rasterize_svg(
        &self,
        svg_text: &str,
        receipt: &SceneReceiptDto,
    ) -> StudioResult<SceneExportRaster> {
        if svg_text.len() > MAX_REVIEWED_SVG_BYTES {
            return Err(StudioCommandError::new(StudioReasonCode::ResultTooLarge));
        }
        let svg_digest = format!("sha256:{:x}", Sha256::digest(svg_text.as_bytes()));
        if svg_digest != receipt.svg_digest {
            return Err(StudioCommandError::new(StudioReasonCode::DigestMismatch));
        }
        let response = self.execute_batch(&SceneSubprocessRequest {
            action: "rasterize_svg",
            scene: None,
            svg_text: Some(svg_text),
            dry_run: None,
            compact_paths: None,
            split_path: None,
            expected_svg_digest: Some(&svg_digest),
        })?;
        let raster = response
            .raster
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::DomainFailed))?;
        decode_export_raster(raster, receipt)
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SidecarProtocolInvalid))
    }

    /// True when this build's Scene payload carries the WebP helper.
    pub(crate) fn webp_worker_available(&self) -> bool {
        scene_artifact::authenticate_webp_worker(&self.node_binary, &self.scene_adapter).is_ok()
    }

    /// Runs the WebP helper with read access to the payload and to the
    /// resolved ImageMagick's folder, and nothing else.
    fn spawn_webp_helper(
        &self,
        magick: &Path,
        arguments: &[String],
    ) -> StudioResult<(Child, super::webp::WorkerPipes)> {
        let worker =
            scene_artifact::authenticate_webp_worker(&self.node_binary, &self.scene_adapter)?;
        let root = worker
            .parent()
            .and_then(Path::parent)
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SidecarArtifactInvalid))?;
        let folder = magick
            .parent()
            .filter(|folder| folder.is_absolute() && *folder != Path::new("/"))
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::CapabilityUnavailable))?;
        let (pipes, [stdin, stdout, stderr]) = super::webp::WorkerPipes::connected()
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        let child = Command::new(&self.node_binary)
            .arg("--permission")
            .arg("--allow-child-process")
            .arg(format!("--allow-fs-read={}", root.display()))
            .arg(format!("--allow-fs-read={}", folder.display()))
            .arg(&worker)
            .args(arguments)
            .env_clear()
            .env("NODE_ENV", "production")
            .env("LANG", "C")
            .env("LC_ALL", "C")
            .current_dir(root)
            .stdin(stdin)
            .stdout(stdout)
            .stderr(stderr)
            .spawn()
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        Ok((child, pipes))
    }

    /// Asks the WebP helper whether `magick`, an already resolved absolute
    /// path, is a usable ImageMagick 7 install.
    pub(crate) fn inspect_webp_encoder(
        &self,
        magick: &Path,
        cancel: &AtomicBool,
    ) -> StudioResult<Inspection> {
        let path = magick
            .to_str()
            .filter(|path| magick.is_absolute() && path.len() <= 4096)
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::CapabilityUnavailable))?;
        let (mut child, mut pipes) =
            self.spawn_webp_helper(magick, &["inspect".to_owned(), path.to_owned()])?;
        let guard = ChildProcessGuard {
            child: &mut child,
            reaped: false,
        };
        super::webp::supervise_inspection(guard.child, &mut pipes, cancel)
    }

    /// Encodes an export raster to WebP at `dimensions` with the inspected
    /// install. The helper checks the install's digest again before running it.
    pub(crate) fn encode_webp_at_size(
        &self,
        raster: SceneExportRaster,
        dimensions: (u32, u32),
        encoding: SceneWebpEncoding,
        encoder: &InspectedEncoder,
        cancel: &AtomicBool,
    ) -> StudioResult<EncodedSceneWebp> {
        if cancel.load(Ordering::Acquire) {
            return Err(StudioCommandError::new(StudioReasonCode::Cancelled));
        }
        let path = encoder
            .path
            .to_str()
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::CapabilityUnavailable))?;
        let SceneWebpEncoding {
            quality,
            sharp_chroma,
            resize_filter,
        } = encoding;
        let mut arguments = vec![
            path.to_owned(),
            encoder.sha256.clone(),
            dimensions.0.to_string(),
            dimensions.1.to_string(),
            raster.png_digest.clone(),
            raster.png.len().to_string(),
        ];
        if quality != 94 || sharp_chroma {
            arguments.push(quality.to_string());
        }
        if sharp_chroma {
            arguments.push("sharp-yuv".to_owned());
        }
        if let Some(filter) = resize_filter.and_then(SceneWebpResizeFilter::worker_argument) {
            arguments.push(filter.to_owned());
        }
        let (mut child, mut pipes) = self.spawn_webp_helper(&encoder.path, &arguments)?;
        let guard = ChildProcessGuard {
            child: &mut child,
            reaped: false,
        };
        super::webp::supervise(guard.child, &mut pipes, raster, dimensions, cancel)
    }

    pub fn import_svg(&self, svg_text: &str) -> StudioResult<SceneSubprocessResponse> {
        self.execute_batch(&SceneSubprocessRequest {
            action: "import_svg",
            scene: None,
            svg_text: Some(svg_text),
            dry_run: None,
            compact_paths: None,
            split_path: None,
            expected_svg_digest: None,
        })
    }
}

#[cfg(test)]
mod boundary_tests {
    use super::*;

    fn prepared_runner() -> SceneRunner {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        SceneRunner::new(
            crate::platform::prepared_runtime(root),
            root.join("scene-payload/bin/scene-batch.js"),
        )
    }

    #[test]
    fn only_a_framed_response_with_a_bound_png_can_cross_the_inline_limit()
    -> Result<(), Box<dyn std::error::Error>> {
        use base64::{Engine, engine::general_purpose::STANDARD};
        use serde_json::{Value, json};

        let scene = VectorScene::default();
        let canonical = serde_json::to_vec(&scene)?;
        let svg = format!(
            "<svg xmlns=\"http://www.w3.org/2000/svg\"><!--{}--></svg>",
            "x".repeat(MAX_INLINE_SVG_BYTES),
        );
        let digest = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
        let receipt = json!({
            "schema": "tfsb.scene-compile-receipt-v1",
            "diagnostics": [],
            "sourceSnapshotDigest": "",
            "sceneSchema": "tfsb.vector-scene-v1",
            "sceneCompatibility": 1,
            "sceneCompilerLevel": 1,
            "sourceDigest": format!("sha256:{}", digest(&canonical)),
            "svgDigest": format!("sha256:{}", digest(svg.as_bytes())),
            "profile": scene.profile,
            "artboard": scene.artboard,
            "glyphCatalogDigest": "sha256:8ec3bc8e99cf1cda2cdc362f5a0b6e1f94a8e1c544853d9af46bd999f8a0941a",
            "tokenDigest": "",
            "metrics": {
                "expandedElementCount": 0, "authoredElementCount": 0, "pathSegmentCount": 0,
                "glyphCount": 0, "maxNestingDepth": 0, "gradientStopCount": 0
            }
        });
        let png = STANDARD.decode(super::super::preview::PREVIEW_TEST_PNG)?;
        let descriptor = json!({
            "mime": "image/png", "width": 1, "height": 1,
            "sha256": format!("sha256:{}", digest(&png)),
            "svgDigest": receipt["svgDigest"],
            "rendererBuildDigest": "sha256:22bf6e9f9a100d972da0411a69c5ba504367fc1fa87b3b64e3f35e53926d2d70"
        });
        let decode = |preview: Option<Value>| -> Result<SceneSubprocessResponse, Box<dyn std::error::Error>> {
            let field = |raw: &[u8]| json!({"length": raw.len(), "sha256": digest(raw)});
            let image: &[u8] = if preview.is_some() { &png } else { &[] };
            let mut header = json!({
                "version": 1, "action": "compile", "status": "success", "valid": true,
                "diagnostics": [], "receipt": receipt, "canonicalScene": field(&canonical),
                "svg": field(svg.as_bytes()), "previewPng": field(image)
            });
            if let Some(preview) = preview {
                header["preview"] = preview;
            }
            let header = serde_json::to_vec(&header)?;
            let mut frame = (header.len() as u32).to_be_bytes().to_vec();
            frame.extend_from_slice(&header);
            frame.extend_from_slice(&canonical);
            frame.extend_from_slice(svg.as_bytes());
            frame.extend_from_slice(image);
            Ok(dense_wire::decode(&frame)?)
        };

        let mut verified = decode(Some(descriptor.clone()))?;
        assert!(validate_response(&verified).is_ok());
        verified.wire_protocol = SceneWireProtocol::Json;
        assert!(validate_response(&verified).is_err());
        assert!(validate_response(&decode(None)?).is_err());

        for (field, value) in [
            (
                "rendererBuildDigest",
                json!(format!("sha256:{}", "0".repeat(64))),
            ),
            ("sha256", json!(format!("sha256:{}", "0".repeat(64)))),
            ("width", json!(2)),
            ("svgDigest", json!(format!("sha256:{}", "0".repeat(64)))),
        ] {
            let mut invalid = descriptor.clone();
            invalid[field] = value;
            assert!(
                validate_response(&decode(Some(invalid))?).is_err(),
                "{field}"
            );
        }
        Ok(())
    }

    #[test]
    fn raster_replies_carry_only_an_export_png_bound_to_the_receipt()
    -> Result<(), Box<dyn std::error::Error>> {
        use base64::{Engine, engine::general_purpose::STANDARD};
        use serde_json::{Value, json};

        let digest = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
        let svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1\" height=\"1\"/>";
        let mut scene = VectorScene::default();
        scene.artboard.width = 1.0;
        scene.artboard.height = 1.0;
        let receipt: SceneReceiptDto = serde_json::from_value(json!({
            "schema": "tfsb.scene-compile-receipt-v1", "diagnostics": [],
            "sourceSnapshotDigest": "", "sceneSchema": "tfsb.vector-scene-v1",
            "sceneCompatibility": 1, "sceneCompilerLevel": 1,
            "sourceDigest": format!("sha256:{}", "0".repeat(64)),
            "svgDigest": format!("sha256:{}", digest(svg.as_bytes())),
            "profile": scene.profile, "artboard": scene.artboard,
            "glyphCatalogDigest": "", "tokenDigest": "",
            "metrics": {
                "expandedElementCount": 0, "authoredElementCount": 0, "pathSegmentCount": 0,
                "glyphCount": 0, "maxNestingDepth": 0, "gradientStopCount": 0
            }
        }))?;
        let png = STANDARD.decode(super::super::preview::PREVIEW_TEST_PNG)?;
        let descriptor = json!({
            "mime": "image/png", "width": 1, "height": 1,
            "sha256": format!("sha256:{}", digest(&png)),
            "svgDigest": receipt.svg_digest,
            "rendererBuildDigest": "sha256:22bf6e9f9a100d972da0411a69c5ba504367fc1fa87b3b64e3f35e53926d2d70"
        });
        let field = |raw: &[u8]| json!({"length": raw.len(), "sha256": digest(raw)});
        let decode = |change: &dyn Fn(&mut Value)| -> Result<SceneSubprocessResponse, Box<dyn std::error::Error>> {
            let mut header = json!({
                "version": 1, "action": "rasterize_svg", "status": "success", "valid": true,
                "diagnostics": [], "canonicalScene": field(&[]), "svg": field(&[]),
                "previewPng": field(&[]), "raster": descriptor, "rasterPng": field(&png)
            });
            change(&mut header);
            let image: &[u8] = if header.get("raster").is_some() { &png } else { &[] };
            let header = serde_json::to_vec(&header)?;
            let mut frame = (header.len() as u32).to_be_bytes().to_vec();
            frame.extend_from_slice(&header);
            frame.extend_from_slice(image);
            Ok(dense_wire::decode(&frame)?)
        };

        let reply = decode(&|_| {})?;
        assert!(validate_response(&reply).is_ok());
        let raster = reply.raster.clone().ok_or("raster")?;
        let export = super::super::preview::decode_export_raster(raster.clone(), &receipt)
            .ok_or("export raster")?;
        assert_eq!(
            (export.width, export.height, &*export.png),
            (1, 1, png.as_slice())
        );

        // A raster reply carries nothing else, and a refusal carries no PNG.
        let mut extra = reply.clone();
        extra.reason_codes.push("EXTRA".into());
        assert!(validate_response(&extra).is_err());
        let refused = decode(&|header| {
            header["valid"] = json!(false);
            header["status"] = json!("error");
            header["diagnostics"] =
                json!([{"code": "SCENE_RASTERIZE_FAILED", "message": "m", "severity": "error"}]);
            header.as_object_mut().map(|h| h.remove("raster"));
            header["rasterPng"] =
                json!({"length": 0, "sha256": format!("{:x}", Sha256::digest([]))});
        })?;
        assert!(validate_response(&refused).is_ok());
        let mut refused_with_png = refused;
        refused_with_png.raster = Some(raster.clone());
        assert!(validate_response(&refused_with_png).is_err());
        // Other actions never carry an export PNG.
        let mut compiled = reply;
        compiled.action = "compile".into();
        assert!(validate_response(&compiled).is_err());

        // The PNG must match the receipt's artboard and SVG.
        let mut other_svg = receipt.clone();
        other_svg.svg_digest = format!("sha256:{}", "0".repeat(64));
        assert!(super::super::preview::decode_export_raster(raster.clone(), &other_svg).is_none());
        let mut larger = receipt;
        larger.artboard.width = 2.0;
        assert!(super::super::preview::decode_export_raster(raster, &larger).is_none());
        Ok(())
    }

    #[test]
    fn discovery_packaged_vs_dev_mode() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let exe = manifest_dir.join("target/debug/test-binary");
        let resource = manifest_dir.join("scene-payload");

        let dev_runner = SceneRunner::discover_with_mode(&resource, &exe, false);
        assert_eq!(
            dev_runner.node_binary_path(),
            crate::platform::development_runtime(manifest_dir, &exe)
        );

        let pkg_runner = SceneRunner::discover_with_mode(&resource, &exe, true);
        assert_eq!(
            pkg_runner.node_binary_path(),
            crate::platform::packaged_runtime(&exe)
        );
        assert_eq!(
            pkg_runner.scene_adapter_path(),
            resource.join("scene-payload/bin/scene-batch.js")
        );
    }

    #[test]
    fn real_authenticated_compile_import_and_timeout_reap() -> Result<(), Box<dyn std::error::Error>>
    {
        let runner = prepared_runner();
        if !runner.is_available() {
            let result = runner.compile(&VectorScene::default(), false);
            assert!(
                matches!(result, Err(ref error) if error.reason_code() == StudioReasonCode::SidecarArtifactUnavailable),
                "expected SidecarArtifactUnavailable when scene payload is absent, got: {result:?}"
            );
            return Ok(());
        }
        let output = runner.compile(&VectorScene::default(), false)?;
        assert!(output.valid, "{:?}", output);
        assert!(output.svg.is_some());
        let imported = runner.import_svg("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 100 100\"><circle cx=\"30\" cy=\"30\" r=\"10\"/></svg>")?;
        assert!(imported.valid);
        assert_eq!(imported.classification.as_deref(), Some("SUPPORTED_IMPORT"));
        runner.controller.test_timeout_ms.store(1, Ordering::SeqCst);
        let timeout = runner.compile(&VectorScene::default(), false);
        assert!(
            matches!(timeout, Err(error) if error.reason_code() == StudioReasonCode::RequestTimeout)
        );
        assert!(!runner.controller.unavailable.load(Ordering::SeqCst));
        runner.controller.test_timeout_ms.store(0, Ordering::SeqCst);
        assert!(runner.compile(&VectorScene::default(), false)?.valid);
        Ok(())
    }

    #[test]
    fn cancellation_reaps_active_child_and_queue_remains_usable()
    -> Result<(), Box<dyn std::error::Error>> {
        let runner = prepared_runner();
        if !runner.is_available() {
            return Ok(());
        }
        let worker = runner.clone();
        let thread = thread::spawn(move || worker.compile(&VectorScene::default(), false));
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if runner
                .controller
                .active_cancel
                .lock()
                .map_err(|_| "poisoned")?
                .is_some()
            {
                break;
            }
            if Instant::now() > deadline || thread.is_finished() {
                let result = thread.join().map_err(|_| "worker panicked")?;
                return Err(format!("compiler did not remain active: {result:?}").into());
            }
            thread::sleep(Duration::from_millis(1));
        }
        runner.cancel_active();
        let result = thread.join().map_err(|_| "worker panicked")?;
        assert!(matches!(result, Err(error) if error.reason_code() == StudioReasonCode::Cancelled));
        assert!(!runner.controller.unavailable.load(Ordering::SeqCst));
        assert!(runner.compile(&VectorScene::default(), false)?.valid);
        Ok(())
    }

    #[test]
    fn contour_suggestions_refuse_unbound_worker() {
        let probe = Path::new(env!("CARGO_MANIFEST_DIR")).join("suggestion-probe");
        let runner = SceneRunner::new(probe.join("node"), probe.join("bin/scene-worker.mjs"));
        let result = runner.suggest_path_splits(&VectorScene::default(), "path");
        assert!(
            matches!(result, Err(error) if error.reason_code() == StudioReasonCode::SidecarArtifactUnavailable)
        );
    }

    #[test]
    fn contour_suggestions_do_not_replace_pending_work() -> Result<(), Box<dyn std::error::Error>> {
        // The queue is checked before the worker, so this holds with any
        // prepared payload, or none.
        let runner = prepared_runner();
        {
            let mut queue = runner
                .controller
                .execution_state
                .lock()
                .map_err(|_| "queue poisoned")?;
            queue.pending_ticket = Some(23);
            queue.next_ticket = 24;
        }
        let reply = runner.suggest_path_splits(&VectorScene::default(), "path");
        assert!(
            matches!(reply, Err(error) if error.reason_code() == StudioReasonCode::RequestBusy)
        );
        {
            let mut queue = runner
                .controller
                .execution_state
                .lock()
                .map_err(|_| "queue poisoned")?;
            assert_eq!((queue.pending_ticket, queue.next_ticket), (Some(23), 24));
            queue.pending_ticket = None;
            queue.is_active = true;
        }
        let reply = runner.suggest_path_splits(&VectorScene::default(), "path");
        assert!(
            matches!(reply, Err(error) if error.reason_code() == StudioReasonCode::RequestBusy)
        );
        let queue = runner
            .controller
            .execution_state
            .lock()
            .map_err(|_| "queue poisoned")?;
        assert_eq!(
            (queue.is_active, queue.pending_ticket, queue.next_ticket),
            (true, None, 24)
        );
        Ok(())
    }

    #[test]
    fn contour_suggestions_refuse_stale_revision_and_leave_scene_intact()
    -> Result<(), Box<dyn std::error::Error>> {
        let state = crate::state::scene::SceneState::new(prepared_runner());
        let status_request = || crate::scene::protocol_dto::SceneStatusRequest { expected: None };
        let before = state.status(status_request())?;
        let expected = crate::scene::protocol_dto::SceneExpected {
            session_id: before.session_id.clone(),
            revision: before.revision + 1,
            draft_input_digest: Some(before.draft_input_digest.clone()),
            source_id: before.source_id.clone(),
            token_snapshot_id: before.token_snapshot_id.clone(),
            engine_identity: None,
        };
        let result = state.suggest_path_splits(&expected, "path");
        assert!(matches!(result, Err(error) if error.reason_code() == StudioReasonCode::Stale));
        assert_eq!(state.status(status_request())?, before);
        Ok(())
    }
}
