use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine;
use sha2::{Digest, Sha256};

use super::paired_v2_authentication::authenticate_paired_v2_closure;
use crate::app_theme::paired_v2::{
    AppThemePairedCompileV2Response, PAIRED_V2_MAX_SOURCE_BYTES, PairedV2AdapterCompileRequest,
    validate_adapter_request_transport, validate_compile_response_transport,
};
use crate::app_theme::types::{
    AdapterBindDocumentResponse, AdapterSubprocessRequest, AdapterSubprocessResponse,
    AppThemeCompileResponse, AppThemeExportResponse, AppThemeMaterialPreviewDto,
    AppThemePairedCompileResponse, AppThemePairedMaterialCompileResponse, MaterialControlsDto,
    OwnerBindingInputOrigin, OwnerBindingRecord, PairedProfileDto, ProfileDocumentSchemaVersion,
    ProfileVerificationStatus, ThemeSpecificationDto, sanitize_error_code, sanitize_untrusted_text,
};
use crate::errors::{StudioCommandError, StudioReasonCode, StudioResult};

const MAX_COMPILE_INPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_COMPILE_OUTPUT_BYTES: usize = 2 * 1024 * 1024 + 1024;
const MAX_STDERR_BYTES: usize = 64 * 1024;
pub const MAX_PROFILE_DOCUMENT_BYTES: usize = 1024 * 1024;
const EXECUTION_TIMEOUT: Duration = Duration::from_secs(5);
const TERMINATION_TIMEOUT: Duration = Duration::from_millis(2000);
pub const COMPILER_VERSION: &str = "0.3.0";

pub(crate) const SOLAR_SAIL_ADAPTER_BYTES: &[u8] =
    include_bytes!("../../solar-sail-adapter/solar-sail-adapter.mjs");
/// The adapter statically imports this sibling, so it is pinned the same way.
pub(crate) const MATERIAL_COMPILE_BYTES: &[u8] =
    include_bytes!("../../solar-sail-adapter/material-compile.mjs");

#[inline]
fn sidecar_unavail() -> StudioCommandError {
    StudioCommandError::new(StudioReasonCode::SidecarArtifactUnavailable)
}

#[inline]
fn protocol_invalid() -> StudioCommandError {
    StudioCommandError::new(StudioReasonCode::SidecarProtocolInvalid)
}

#[inline]
fn sidecar_crashed() -> StudioCommandError {
    StudioCommandError::new(StudioReasonCode::SidecarCrashed)
}

fn is_lower_hex_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_material_preview_valid(preview: &AppThemeMaterialPreviewDto) -> bool {
    let verification = &preview.verification;
    let digests = &preview.digests;
    let digest_fields = [
        digests.base_input_digest.as_str(),
        digests.base_output_digest.as_str(),
        digests.base_report_digest.as_str(),
        verification.source_profile_sha256.as_str(),
        verification.canonical_profile_sha256.as_str(),
        verification.canonical_digest.as_str(),
        verification.original_source_profile_sha256.as_str(),
    ];
    if preview.schema_version != "tfss.studio-material-preview-v1"
        || digest_fields
            .iter()
            .any(|value| !is_lower_hex_sha256(value))
        || !matches!(
            verification.verification_status,
            ProfileVerificationStatus::Verified | ProfileVerificationStatus::Transformed
        )
        || verification.is_transformed
            != (verification.verification_status == ProfileVerificationStatus::Transformed)
    {
        return false;
    }
    if verification.is_transformed {
        if verification
            .parent_source_profile_sha256
            .as_deref()
            .is_none_or(|value| {
                !is_lower_hex_sha256(value) || value != verification.original_source_profile_sha256
            })
        {
            return false;
        }
    } else if verification.parent_source_profile_sha256.is_some() {
        return false;
    }

    let material_digests = [
        digests.material_input_digest.as_deref(),
        digests.material_sidecar_output_digest.as_deref(),
        digests.material_descriptor_digest.as_deref(),
        digests.material_css_output_digest.as_deref(),
    ];
    let has_material = preview.material_css.is_some();
    if has_material {
        if preview.material_schema_version.as_deref() != Some("tfss.material-v1")
            || material_digests
                .iter()
                .any(|value| value.is_none_or(|digest| !is_lower_hex_sha256(digest)))
            || material_digests.iter().any(|value| value.is_none())
            || !preview.diagnostics.iter().any(|diagnostic| {
                diagnostic.code == "MATERIAL_SIDECAR_COMPILED" && diagnostic.severity == "info"
            })
        {
            return false;
        }
    } else if preview.material_schema_version.is_some()
        || material_digests.iter().any(Option::is_some)
        || !preview.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "MATERIAL_SIDECAR_OMITTED" && diagnostic.severity == "info"
        })
    {
        return false;
    }
    preview.diagnostics.iter().all(|diagnostic| {
        matches!(
            diagnostic.code.as_str(),
            "MATERIAL_SIDECAR_COMPILED" | "MATERIAL_SIDECAR_OMITTED"
        ) && diagnostic.severity == "info"
    })
}

pub use super::payload_authentication::authenticate_payload_closure;

pub(crate) fn authenticate_solar_sail_adapter(path: &Path) -> StudioResult<()> {
    for ancestor in path.ancestors().skip(1) {
        let meta = std::fs::symlink_metadata(ancestor).map_err(|_| sidecar_unavail())?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err(sidecar_unavail());
        }
    }
    authenticate_pinned_file(path, SOLAR_SAIL_ADAPTER_BYTES)?;
    let material_compile = path
        .parent()
        .ok_or_else(sidecar_unavail)?
        .join("material-compile.mjs");
    authenticate_pinned_file(&material_compile, MATERIAL_COMPILE_BYTES)?;
    authenticate_payload_closure(path)?;
    Ok(())
}

fn authenticate_pinned_file(path: &Path, expected: &[u8]) -> StudioResult<()> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| sidecar_unavail())?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() != expected.len() as u64 {
        return Err(sidecar_unavail());
    }
    let content = std::fs::read(path).map_err(|_| sidecar_unavail())?;
    if Sha256::digest(&content) != Sha256::digest(expected) {
        return Err(sidecar_unavail());
    }
    Ok(())
}

#[derive(Debug, Default)]
struct ExecutionState {
    is_active: bool,
    pending_ticket: Option<u64>,
    next_ticket: u64,
}

#[derive(Debug, Default)]
struct ExecutionController {
    active_cancel: Mutex<Option<Arc<AtomicBool>>>,
    execution_state: Mutex<ExecutionState>,
    execution_cvar: std::sync::Condvar,
}

#[derive(Debug, Default)]
struct DocumentExecutionState {
    is_active: bool,
    active_cancel: Option<Arc<AtomicBool>>,
    next_ticket: u64,
    serving_ticket: u64,
    cancelled_before_ticket: u64,
}

#[cfg(test)]
#[derive(Debug)]
struct DocumentRegistrationGate {
    entered_tx: mpsc::Sender<()>,
    release_rx: mpsc::Receiver<()>,
}

#[derive(Debug, Default)]
struct DocumentExecutionController {
    execution_state: Mutex<DocumentExecutionState>,
    execution_cvar: std::sync::Condvar,
    #[cfg(test)]
    registration_gate: Mutex<Option<DocumentRegistrationGate>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PairedV2Operation {
    ticket: u64,
    nonce: u64,
}

#[derive(Debug)]
struct PairedV2Active {
    operation: PairedV2Operation,
    cancel: Arc<AtomicBool>,
}

#[derive(Debug, Default)]
struct PairedV2ExecutionState {
    next_ticket: u64,
    pending: Option<PairedV2Operation>,
    active: Option<PairedV2Active>,
    latest: Option<PairedV2Operation>,
}

#[derive(Debug, Default)]
struct PairedV2ExecutionController {
    execution_state: Mutex<PairedV2ExecutionState>,
    execution_cvar: Condvar,
    launch_gate: Mutex<()>,
}

struct PairedV2Lease {
    operation: PairedV2Operation,
    cancel: Arc<AtomicBool>,
}

struct PairedV2LeaseGuard {
    controller: Arc<PairedV2ExecutionController>,
    operation: PairedV2Operation,
}

struct PairedV2LaunchGuard<'a> {
    _guard: MutexGuard<'a, ()>,
}

#[derive(Debug, Clone)]
pub struct AppThemeRunner {
    node_binary: PathBuf,
    adapter_path: PathBuf,
    controller: Arc<ExecutionController>,
    document_controller: Arc<DocumentExecutionController>,
    paired_v2_controller: Arc<PairedV2ExecutionController>,
    authenticate_payload: bool,
}

fn material_subprocess_request(
    raw_bytes: &[u8],
    controls: MaterialControlsDto,
    ui_revision: u64,
) -> AdapterSubprocessRequest {
    AdapterSubprocessRequest {
        action: "paired_material_compile".to_owned(),
        specification: None,
        profile: None,
        raw_bytes_base64: None,
        source_bytes_base64: Some(base64::engine::general_purpose::STANDARD.encode(raw_bytes)),
        destination: None,
        language: None,
        ui_revision: Some(ui_revision),
        controls: Some(controls),
        paired_v2_request: None,
    }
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

impl<'a> Drop for ChildProcessGuard<'a> {
    fn drop(&mut self) {
        if !self.reaped {
            let _ = terminate_child(self.child);
        }
    }
}

impl Drop for PairedV2LeaseGuard {
    fn drop(&mut self) {
        self.controller.finish(self.operation);
    }
}

impl PairedV2ExecutionController {
    fn reserve(&self, nonce: u64) -> StudioResult<PairedV2Operation> {
        let _launch_guard = self.launch_gate.lock().map_err(|_| sidecar_crashed())?;
        let mut state = self.execution_state.lock().map_err(|_| sidecar_crashed())?;
        let ticket = state
            .next_ticket
            .checked_add(1)
            .ok_or_else(sidecar_crashed)?;
        state.next_ticket = ticket;
        let operation = PairedV2Operation { ticket, nonce };
        if let Some(active) = state.active.as_ref() {
            active.cancel.store(true, Ordering::SeqCst);
        }
        state.pending = Some(operation);
        state.latest = Some(operation);
        self.execution_cvar.notify_all();
        Ok(operation)
    }

    fn abort(&self, operation: PairedV2Operation) {
        let Ok(_launch_guard) = self.launch_gate.lock() else {
            return;
        };
        let Ok(mut state) = self.execution_state.lock() else {
            return;
        };
        if state.latest != Some(operation) {
            return;
        }
        if let Some(active) = state.active.as_ref()
            && active.operation == operation
        {
            active.cancel.store(true, Ordering::SeqCst);
        }
        if state.pending == Some(operation) {
            state.pending = None;
        }
        state.latest = None;
        self.execution_cvar.notify_all();
    }

    fn cancel(&self) {
        let Ok(_launch_guard) = self.launch_gate.lock() else {
            return;
        };
        let Ok(mut state) = self.execution_state.lock() else {
            return;
        };
        if let Some(active) = state.active.as_ref() {
            active.cancel.store(true, Ordering::SeqCst);
        }
        state.pending = None;
        state.latest = None;
        self.execution_cvar.notify_all();
    }

    fn acquire(&self, operation: PairedV2Operation) -> StudioResult<PairedV2Lease> {
        let mut state = self.execution_state.lock().map_err(|_| sidecar_crashed())?;
        loop {
            if state.latest != Some(operation) {
                return Err(StudioCommandError::new(StudioReasonCode::Cancelled));
            }
            if state.active.is_none() && state.pending == Some(operation) {
                break;
            }
            state = self
                .execution_cvar
                .wait(state)
                .map_err(|_| sidecar_crashed())?;
        }
        state.pending = None;
        let cancel = Arc::new(AtomicBool::new(false));
        state.active = Some(PairedV2Active {
            operation,
            cancel: cancel.clone(),
        });
        Ok(PairedV2Lease { operation, cancel })
    }

    fn begin_phase<'a>(&'a self, lease: &PairedV2Lease) -> StudioResult<PairedV2LaunchGuard<'a>> {
        let launch_guard = self.launch_gate.lock().map_err(|_| sidecar_crashed())?;
        let state = self.execution_state.lock().map_err(|_| sidecar_crashed())?;
        let current = state
            .active
            .as_ref()
            .is_some_and(|active| active.operation == lease.operation)
            && state.latest == Some(lease.operation)
            && !lease.cancel.load(Ordering::SeqCst);
        drop(state);
        if !current {
            return Err(StudioCommandError::new(StudioReasonCode::Cancelled));
        }
        Ok(PairedV2LaunchGuard {
            _guard: launch_guard,
        })
    }

    fn finish(&self, operation: PairedV2Operation) {
        let Ok(mut state) = self.execution_state.lock() else {
            return;
        };
        if state
            .active
            .as_ref()
            .is_some_and(|active| active.operation == operation)
        {
            state.active = None;
            if state.pending.is_none() && state.latest == Some(operation) {
                state.latest = None;
            }
            self.execution_cvar.notify_all();
        }
    }

    #[cfg(test)]
    fn snapshot(&self) -> (Option<PairedV2Operation>, Option<PairedV2Operation>) {
        self.execution_state.lock().map_or((None, None), |state| {
            (
                state.pending,
                state.active.as_ref().map(|active| active.operation),
            )
        })
    }
}

impl AppThemeRunner {
    pub fn is_packaged_bundle(current_exe: &Path) -> bool {
        crate::platform::is_packaged_bundle(current_exe)
    }

    pub fn discover(resource: &Path, executable: &Path) -> Self {
        Self::discover_with_mode(resource, executable, Self::is_packaged_bundle(executable))
    }

    pub fn new(node_binary: PathBuf, adapter_path: PathBuf) -> Self {
        Self {
            node_binary,
            adapter_path,
            controller: Arc::new(ExecutionController::default()),
            document_controller: Arc::new(DocumentExecutionController::default()),
            paired_v2_controller: Arc::new(PairedV2ExecutionController::default()),
            authenticate_payload: false,
        }
    }

    pub fn discover_with_mode(resource: &Path, executable: &Path, packaged: bool) -> Self {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let node_binary = crate::platform::select_runtime(root, executable, packaged);
        let res_adapter = resource.join("solar-sail-adapter/solar-sail-adapter.mjs");
        let adapter_path = if packaged || !cfg!(debug_assertions) || res_adapter.is_file() {
            res_adapter
        } else {
            root.join("solar-sail-adapter/solar-sail-adapter.mjs")
        };
        Self {
            node_binary,
            adapter_path,
            controller: Arc::new(ExecutionController::default()),
            document_controller: Arc::new(DocumentExecutionController::default()),
            paired_v2_controller: Arc::new(PairedV2ExecutionController::default()),
            authenticate_payload: true,
        }
    }

    pub fn is_available(&self) -> bool {
        let node_ok = self.node_binary.is_file();
        let adapter_ok = if self.authenticate_payload {
            authenticate_solar_sail_adapter(&self.adapter_path).is_ok()
        } else {
            self.adapter_path.is_file()
        };
        node_ok && adapter_ok
    }

    /// Paired-v2 has an independent authenticated closure and fixed adapter
    /// entrypoint.  Legacy availability deliberately remains unchanged.
    pub fn is_paired_v2_available(&self) -> bool {
        self.node_binary.is_file()
            && authenticate_paired_v2_closure(&self.node_binary, &self.adapter_path).is_ok()
    }

    pub fn node_binary_path(&self) -> &Path {
        &self.node_binary
    }

    pub fn adapter_path(&self) -> &Path {
        &self.adapter_path
    }

    pub fn document_ticket_counts(&self) -> (u64, u64) {
        self.document_controller
            .execution_state
            .lock()
            .map_or((0, 0), |s| (s.serving_ticket, s.next_ticket))
    }

    pub fn cancel_active(&self) {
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

    pub fn cancel_documents(&self) {
        if let Ok(mut state) = self.document_controller.execution_state.lock() {
            state.cancelled_before_ticket = state.next_ticket;
            if let Some(ref token) = state.active_cancel {
                token.store(true, Ordering::SeqCst);
            }
            if !state.is_active {
                state.serving_ticket = state.next_ticket;
            }
            self.document_controller.execution_cvar.notify_all();
        }
    }

    pub(crate) fn reserve_paired_v2(&self, nonce: u64) -> StudioResult<PairedV2Operation> {
        self.paired_v2_controller.reserve(nonce)
    }

    pub(crate) fn abort_paired_v2(&self, operation: &PairedV2Operation) {
        self.paired_v2_controller.abort(*operation);
    }

    pub(crate) fn cancel_paired_v2(&self) {
        self.paired_v2_controller.cancel();
    }

    #[cfg(test)]
    pub(crate) fn install_document_registration_gate(
        &self,
    ) -> (mpsc::Receiver<()>, mpsc::Sender<()>) {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        if let Ok(mut guard) = self.document_controller.registration_gate.lock() {
            *guard = Some(DocumentRegistrationGate {
                entered_tx,
                release_rx,
            });
        }
        (entered_rx, release_tx)
    }

    #[cfg(test)]
    fn pause_at_document_registration_gate(&self) {
        let gate = self
            .document_controller
            .registration_gate
            .lock()
            .ok()
            .and_then(|mut g| g.take());
        if let Some(gate) = gate {
            let _ = gate.entered_tx.send(());
            let _ = gate.release_rx.recv_timeout(Duration::from_secs(5));
        }
    }

    pub fn cancel_all(&self) {
        self.cancel_active();
        self.cancel_documents();
        self.cancel_paired_v2();
    }

    fn execute_process(
        &self,
        request: &AdapterSubprocessRequest,
    ) -> StudioResult<AdapterSubprocessResponse> {
        if !self.is_available() {
            return Err(sidecar_unavail());
        }
        let request_bytes = serde_json::to_vec(request).map_err(|_| protocol_invalid())?;
        if request_bytes.len() > MAX_COMPILE_INPUT_BYTES {
            return Err(StudioCommandError::new(StudioReasonCode::ResultTooLarge));
        }

        self.cancel_active();

        let mut state = self
            .controller
            .execution_state
            .lock()
            .map_err(|_| sidecar_crashed())?;
        let ticket = state.next_ticket;
        state.next_ticket = state.next_ticket.wrapping_add(1);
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
                .map_err(|_| sidecar_crashed())?;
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
                .map_err(|_| sidecar_crashed())?;
            *guard = Some(cancel_token.clone());
        }

        let result = self.execute_process_inner(request, &request_bytes, &cancel_token);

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

    fn execute_document_process(
        &self,
        request: &AdapterSubprocessRequest,
    ) -> StudioResult<AdapterSubprocessResponse> {
        if !self.is_available() {
            return Err(sidecar_unavail());
        }
        let request_bytes = serde_json::to_vec(request).map_err(|_| protocol_invalid())?;
        if request_bytes.len() > MAX_COMPILE_INPUT_BYTES {
            return Err(StudioCommandError::new(StudioReasonCode::ResultTooLarge));
        }

        let mut state = self
            .document_controller
            .execution_state
            .lock()
            .map_err(|_| sidecar_crashed())?;
        let ticket = state.next_ticket;
        state.next_ticket = state.next_ticket.wrapping_add(1);

        while state.is_active || state.serving_ticket != ticket {
            if ticket < state.cancelled_before_ticket {
                return Err(StudioCommandError::new(StudioReasonCode::Cancelled));
            }
            state = self
                .document_controller
                .execution_cvar
                .wait(state)
                .map_err(|_| sidecar_crashed())?;
        }

        if ticket < state.cancelled_before_ticket {
            state.serving_ticket = state
                .serving_ticket
                .wrapping_add(1)
                .max(state.cancelled_before_ticket);
            self.document_controller.execution_cvar.notify_all();
            return Err(StudioCommandError::new(StudioReasonCode::Cancelled));
        }

        let cancel_token = Arc::new(AtomicBool::new(false));
        state.is_active = true;
        state.active_cancel = Some(cancel_token.clone());
        drop(state);

        #[cfg(test)]
        self.pause_at_document_registration_gate();

        let result = self.execute_process_inner(request, &request_bytes, &cancel_token);

        if let Ok(mut state) = self.document_controller.execution_state.lock() {
            if let Some(ref current) = state.active_cancel
                && Arc::ptr_eq(current, &cancel_token)
            {
                state.active_cancel = None;
            }
            state.is_active = false;
            let next_serving = state.serving_ticket.wrapping_add(1);
            state.serving_ticket = next_serving.max(state.cancelled_before_ticket);
            self.document_controller.execution_cvar.notify_all();
        }

        result
    }

    fn execute_process_inner(
        &self,
        request: &AdapterSubprocessRequest,
        request_bytes: &[u8],
        cancel_token: &Arc<AtomicBool>,
    ) -> StudioResult<AdapterSubprocessResponse> {
        if cancel_token.load(Ordering::SeqCst) {
            return Err(StudioCommandError::new(StudioReasonCode::Cancelled));
        }

        let entrypoint = self.adapter_path.clone();
        let child = Command::new(&self.node_binary)
            .arg(entrypoint)
            .env_clear()
            .env("NODE_ENV", "production")
            .env("LANG", "C")
            .env("LC_ALL", "C")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;

        self.execute_spawned_child(request, request_bytes, cancel_token, child, None)
    }

    fn execute_paired_v2_phase(
        &self,
        request: &AdapterSubprocessRequest,
        request_bytes: &[u8],
        lease: &PairedV2Lease,
    ) -> StudioResult<AdapterSubprocessResponse> {
        if lease.cancel.load(Ordering::SeqCst) {
            return Err(StudioCommandError::new(StudioReasonCode::Cancelled));
        }
        let entrypoint = if request.action == "paired_compile_v2" {
            // Authentication is mandatory and deliberately outside the launch
            // gate; the gate is only a current-ticket-to-spawn barrier.
            authenticate_paired_v2_closure(&self.node_binary, &self.adapter_path)?;
            self.adapter_path.with_file_name("paired-v2-adapter.mjs")
        } else {
            self.adapter_path.clone()
        };
        let launch_guard = self.paired_v2_controller.begin_phase(lease)?;
        let child = Command::new(&self.node_binary)
            .arg(entrypoint)
            .env_clear()
            .env("NODE_ENV", "production")
            .env("LANG", "C")
            .env("LC_ALL", "C")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;

        self.execute_spawned_child(
            request,
            request_bytes,
            &lease.cancel,
            child,
            Some(launch_guard),
        )
    }

    fn execute_spawned_child(
        &self,
        request: &AdapterSubprocessRequest,
        request_bytes: &[u8],
        cancel_token: &Arc<AtomicBool>,
        mut child: Child,
        launch_guard: Option<PairedV2LaunchGuard<'_>>,
    ) -> StudioResult<AdapterSubprocessResponse> {
        let mut guard = ChildProcessGuard {
            child: &mut child,
            reaped: false,
        };
        let io_threads = spawn_adapter_io_threads(guard.child, request_bytes);
        // The gate must not be held through the wait loop or any fallible
        // cleanup/thread join.  Drop it before propagating pipe-acquisition
        // failure as well as before the normal wait path.
        drop(launch_guard);
        let (stdin_thread, stdout_thread, stderr_thread, stdout_rx) = io_threads?;

        let start = Instant::now();
        let mut cancelled = false;
        let mut timed_out = false;
        loop {
            if cancel_token.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            if start.elapsed() > EXECUTION_TIMEOUT {
                timed_out = true;
                break;
            }
            match guard.child.try_wait() {
                Ok(Some(_)) | Err(_) => break,
                Ok(None) => thread::sleep(Duration::from_millis(5)),
            }
        }

        if cancelled || timed_out {
            guard.reaped = terminate_child(guard.child);
            join_io_threads(stdin_thread, stdout_thread, stderr_thread);
            let reason = if cancelled {
                StudioReasonCode::Cancelled
            } else {
                StudioReasonCode::RequestTimeout
            };
            return Err(StudioCommandError::new(reason));
        }

        let exit_status = guard
            .child
            .wait()
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        guard.reaped = true;
        join_io_threads(stdin_thread, stdout_thread, stderr_thread);

        let stdout_result = stdout_rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap_or(Err(StudioReasonCode::SidecarCrashed));
        let output_bytes = stdout_result.map_err(StudioCommandError::new)?;
        if !exit_status.success() && (exit_status.code() != Some(1) || output_bytes.is_empty()) {
            return Err(sidecar_crashed());
        }

        let response: AdapterSubprocessResponse =
            serde_json::from_slice(&output_bytes).map_err(|_| protocol_invalid())?;
        if request.action == "bind_document" {
            if (response.status != "bound" && response.status != "error")
                || (!exit_status.success() && response.status != "error")
            {
                return Err(protocol_invalid());
            }
        } else if ((request.action != "paired_material_compile"
            && response.status != "success"
            && response.status != "error")
            || (request.action == "paired_material_compile"
                && response.status != "success"
                && response.status != "ok"
                && response.status != "error"))
            || (!exit_status.success() && response.status != "error")
        {
            return Err(protocol_invalid());
        }
        if let Some(req_rev) = request.ui_revision
            && response.ui_revision != Some(req_rev)
        {
            return Err(protocol_invalid());
        }
        Ok(response)
    }

    pub(crate) fn bind_document(
        &self,
        raw_bytes: &[u8],
        ui_revision: Option<u64>,
    ) -> StudioResult<AdapterBindDocumentResponse> {
        if raw_bytes.len() > MAX_PROFILE_DOCUMENT_BYTES {
            return Err(StudioCommandError::new(StudioReasonCode::ResultTooLarge));
        }
        let expected_raw_sha256 = format!("{:x}", Sha256::digest(raw_bytes));
        let req = AdapterSubprocessRequest {
            action: "bind_document".to_owned(),
            specification: None,
            profile: None,
            raw_bytes_base64: Some(base64::engine::general_purpose::STANDARD.encode(raw_bytes)),
            source_bytes_base64: None,
            controls: None,
            destination: None,
            language: None,
            ui_revision,
            paired_v2_request: None,
        };
        let res = self.execute_document_process(&req)?;
        decode_bind_response(raw_bytes, &expected_raw_sha256, res)
    }

    pub fn compile(
        &self,
        specification: ThemeSpecificationDto,
        ui_revision: Option<u64>,
    ) -> StudioResult<AppThemeCompileResponse> {
        let rev = ui_revision.unwrap_or(0);
        let mut clean_spec = specification;
        if clean_spec.schema_version == "tfss.theme-v1" {
            clean_spec.surfaces.content = None;
        }
        let req = AdapterSubprocessRequest {
            action: "compile".to_owned(),
            specification: Some(clean_spec),
            profile: None,
            raw_bytes_base64: None,
            source_bytes_base64: None,
            controls: None,
            destination: None,
            language: None,
            ui_revision: Some(rev),
            paired_v2_request: None,
        };
        let res = self.execute_process(&req)?;
        Ok(AppThemeCompileResponse {
            status: res.status,
            valid: res.valid,
            ui_revision: res.ui_revision.unwrap_or(rev),
            compiled_css: res.compiled_css,
            descriptor: res.descriptor,
            diagnostics: res.diagnostics,
            error: res.error,
        })
    }

    pub fn paired_compile(
        &self,
        profile: PairedProfileDto,
        ui_revision: Option<u64>,
    ) -> StudioResult<AppThemePairedCompileResponse> {
        let rev = ui_revision.unwrap_or(0);
        let req = AdapterSubprocessRequest {
            action: "paired_compile".to_owned(),
            specification: None,
            profile: Some(profile),
            raw_bytes_base64: None,
            source_bytes_base64: None,
            controls: None,
            destination: None,
            language: None,
            ui_revision: Some(rev),
            paired_v2_request: None,
        };
        let res = self.execute_process(&req)?;
        let solar_sail = res
            .solar_sail
            .map(|b| *b)
            .unwrap_or_else(|| AppThemeCompileResponse {
                status: res.status.clone(),
                valid: res.valid,
                ui_revision: rev,
                compiled_css: res.compiled_css,
                descriptor: res.descriptor,
                diagnostics: res.diagnostics,
                error: res.error.clone(),
            });
        Ok(AppThemePairedCompileResponse {
            status: res.status,
            valid: res.valid,
            ui_revision: rev,
            solar_sail,
            stellar_loom: res.stellar_loom.map(|b| *b),
            shared_tokens: res.shared_tokens,
            error: res.error,
        })
    }

    pub(crate) fn paired_compile_v2(
        &self,
        operation: PairedV2Operation,
        raw_bytes: &[u8],
        request: PairedV2AdapterCompileRequest,
    ) -> StudioResult<AppThemePairedCompileV2Response> {
        if validate_adapter_request_transport(&request).is_err() {
            self.paired_v2_controller.abort(operation);
            return Err(protocol_invalid());
        }
        if raw_bytes.len() > PAIRED_V2_MAX_SOURCE_BYTES
            || request.raw_source_base64
                != base64::engine::general_purpose::STANDARD.encode(raw_bytes)
            || format!("{:x}", Sha256::digest(raw_bytes)) != request.expected_raw_source_sha256
        {
            self.paired_v2_controller.abort(operation);
            return Err(protocol_invalid());
        }
        let lease = match self.paired_v2_controller.acquire(operation) {
            Ok(lease) => lease,
            Err(error) => {
                self.paired_v2_controller.abort(operation);
                return Err(error);
            }
        };
        let _lease_guard = PairedV2LeaseGuard {
            controller: self.paired_v2_controller.clone(),
            operation,
        };
        if !self.is_available() {
            return Err(sidecar_unavail());
        }

        let bind_request = AdapterSubprocessRequest {
            action: "bind_document".to_owned(),
            specification: None,
            profile: None,
            raw_bytes_base64: Some(base64::engine::general_purpose::STANDARD.encode(raw_bytes)),
            source_bytes_base64: None,
            controls: None,
            destination: None,
            language: None,
            ui_revision: None,
            paired_v2_request: None,
        };
        let bind_request_bytes =
            serde_json::to_vec(&bind_request).map_err(|_| protocol_invalid())?;
        if bind_request_bytes.len() > MAX_COMPILE_INPUT_BYTES {
            return Err(StudioCommandError::new(StudioReasonCode::ResultTooLarge));
        }
        let bind_response =
            self.execute_paired_v2_phase(&bind_request, &bind_request_bytes, &lease)?;
        let bound = decode_bind_response(
            raw_bytes,
            &request.expected_raw_source_sha256,
            bind_response,
        )?;
        if bound.status != "bound"
            || !bound.valid
            || bound.schema_version != ProfileDocumentSchemaVersion::PairedProfileV2
            || bound.verification_status != ProfileVerificationStatus::Verified
            || bound.canonical_digest.as_deref() != Some(request.expected_canonical_digest.as_str())
        {
            return Err(protocol_invalid());
        }

        let ui_revision = request.ui_revision;
        let compile_request = AdapterSubprocessRequest {
            action: "paired_compile_v2".to_owned(),
            specification: None,
            profile: None,
            raw_bytes_base64: None,
            source_bytes_base64: None,
            controls: None,
            destination: None,
            language: None,
            ui_revision: Some(ui_revision),
            paired_v2_request: Some(Box::new(request)),
        };
        let compile_request_bytes =
            serde_json::to_vec(&compile_request).map_err(|_| protocol_invalid())?;
        if compile_request_bytes.len() > MAX_COMPILE_INPUT_BYTES {
            return Err(StudioCommandError::new(StudioReasonCode::ResultTooLarge));
        }
        let res = self.execute_paired_v2_phase(&compile_request, &compile_request_bytes, &lease)?;
        let nested = res
            .paired_v2_response
            .map(|response| *response)
            .ok_or_else(protocol_invalid)?;
        let nested_valid = match &nested {
            AppThemePairedCompileV2Response::Success { valid, .. }
            | AppThemePairedCompileV2Response::Partial { valid, .. } => *valid,
            _ => false,
        };
        if res.valid != nested_valid || (res.status == "success") != nested_valid {
            return Err(protocol_invalid());
        }
        validate_compile_response_transport(&nested).map_err(|_| protocol_invalid())?;
        if nested_ui_revision(&nested) != ui_revision {
            return Err(protocol_invalid());
        }
        Ok(nested)
    }

    pub fn paired_material_compile(
        &self,
        raw_bytes: &[u8],
        controls: MaterialControlsDto,
        ui_revision: Option<u64>,
    ) -> StudioResult<AppThemePairedMaterialCompileResponse> {
        if raw_bytes.len() > MAX_PROFILE_DOCUMENT_BYTES || !controls.is_valid() {
            return Err(protocol_invalid());
        }
        let rev = ui_revision.unwrap_or(0);
        let req = material_subprocess_request(raw_bytes, controls, rev);
        let res = self.execute_document_process(&req)?;
        let status = match res.status.as_str() {
            "ok" => "success".to_owned(),
            other => other.to_owned(),
        };
        if status == "success" {
            let preview = res.preview.ok_or_else(protocol_invalid)?;
            if !res.valid || !is_material_preview_valid(&preview) || res.error.is_some() {
                return Err(protocol_invalid());
            }
            return Ok(AppThemePairedMaterialCompileResponse {
                status,
                valid: true,
                ui_revision: res.ui_revision.unwrap_or(rev),
                details: vec![],
                schema_version: "tfss.studio-material-compile-v1".to_owned(),
                preview: Some(preview),
                error_code: None,
                error: None,
            });
        }
        if status != "error" || res.valid || res.preview.is_some() {
            return Err(protocol_invalid());
        }
        Ok(AppThemePairedMaterialCompileResponse {
            status,
            valid: false,
            ui_revision: res.ui_revision.unwrap_or(rev),
            details: res.details,
            schema_version: "tfss.studio-material-compile-v1".to_owned(),
            preview: None,
            error_code: res.error_code,
            error: res.error,
        })
    }

    pub fn export_package(
        &self,
        specification: ThemeSpecificationDto,
        destination: String,
        language: Option<String>,
    ) -> StudioResult<AppThemeExportResponse> {
        let req = AdapterSubprocessRequest {
            action: "export_package".to_owned(),
            specification: Some(specification),
            profile: None,
            raw_bytes_base64: None,
            source_bytes_base64: None,
            controls: None,
            destination: Some(destination),
            language,
            ui_revision: None,
            paired_v2_request: None,
        };
        let res = self.execute_process(&req)?;
        Ok(AppThemeExportResponse {
            cancelled: false,
            destination: res.destination,
            file_count: res.file_count,
            error: res.error,
        })
    }
}

fn decode_bind_response(
    raw_bytes: &[u8],
    expected_raw_sha256: &str,
    res: AdapterSubprocessResponse,
) -> StudioResult<AdapterBindDocumentResponse> {
    let raw_source_sha256 = res.raw_source_sha256.ok_or_else(protocol_invalid)?;
    if !is_lower_hex_sha256(&raw_source_sha256) || raw_source_sha256 != expected_raw_sha256 {
        return Err(protocol_invalid());
    }
    let schema_version = res.schema_version.ok_or_else(protocol_invalid)?;
    let alias_resolved = res.alias_resolved.ok_or_else(protocol_invalid)?;
    let verification_status = res.verification_status.ok_or_else(protocol_invalid)?;

    if res.status == "bound" {
        if !res.valid
            || res.error.is_some()
            || res.error_code.is_some()
            || verification_status != ProfileVerificationStatus::Verified
        {
            return Err(protocol_invalid());
        }
        let owner_binding = res.owner_binding.ok_or_else(protocol_invalid)?;
        let raw_len = raw_bytes.len() as u64;
        match schema_version {
            ProfileDocumentSchemaVersion::PairedProfileV1 => {
                let normalized_sha256 = res.normalized_sha256.ok_or_else(protocol_invalid)?;
                let profile = res.profile.ok_or_else(protocol_invalid)?;
                if !is_lower_hex_sha256(&normalized_sha256)
                    || res.v2_profile.is_some()
                    || res.canonical_digest.is_some()
                    || profile.schema_version != "tf-paired-profile-v1"
                {
                    return Err(protocol_invalid());
                }
                check_owner_binding(
                    &owner_binding,
                    schema_version,
                    alias_resolved,
                    expected_raw_sha256,
                    raw_len,
                    Some(&normalized_sha256),
                    None,
                )?;
                Ok(AdapterBindDocumentResponse {
                    status: res.status,
                    valid: true,
                    schema_version,
                    alias_resolved,
                    verification_status,
                    raw_source_sha256,
                    normalized_sha256: Some(normalized_sha256),
                    canonical_digest: None,
                    owner_binding: Some(owner_binding),
                    profile: Some(profile),
                    v2_profile: None,
                    error_code: None,
                    error: None,
                    details: vec![],
                })
            }
            ProfileDocumentSchemaVersion::PairedProfileV2 => {
                let canonical_digest = res.canonical_digest.ok_or_else(protocol_invalid)?;
                let v2_profile = res.v2_profile.ok_or_else(protocol_invalid)?;
                if !is_lower_hex_sha256(&canonical_digest)
                    || res.normalized_sha256.is_some()
                    || res.profile.is_some()
                    || alias_resolved
                    || v2_profile.schema_version != "tf-paired-profile-v2"
                {
                    return Err(protocol_invalid());
                }
                check_owner_binding(
                    &owner_binding,
                    schema_version,
                    alias_resolved,
                    expected_raw_sha256,
                    raw_len,
                    None,
                    Some(&canonical_digest),
                )?;
                Ok(AdapterBindDocumentResponse {
                    status: res.status,
                    valid: true,
                    schema_version,
                    alias_resolved: false,
                    verification_status,
                    raw_source_sha256,
                    normalized_sha256: None,
                    canonical_digest: Some(canonical_digest),
                    owner_binding: Some(owner_binding),
                    profile: None,
                    v2_profile: Some(v2_profile),
                    error_code: None,
                    error: None,
                    details: vec![],
                })
            }
            ProfileDocumentSchemaVersion::Corrupt => Err(protocol_invalid()),
        }
    } else {
        if res.valid
            || res.owner_binding.is_some()
            || res.profile.is_some()
            || res.v2_profile.is_some()
            || res.normalized_sha256.is_some()
            || res.canonical_digest.is_some()
        {
            return Err(protocol_invalid());
        }
        let error_code = res
            .error_code
            .as_deref()
            .map(|c| sanitize_error_code(c, "BIND_ERROR"))
            .unwrap_or_else(|| "BIND_ERROR".to_owned());
        let error_msg = res
            .error
            .as_deref()
            .map(|e| sanitize_untrusted_text(e, 512))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Profile document validation failed".to_owned());
        let details = res
            .details
            .iter()
            .take(16)
            .map(|d| sanitize_untrusted_text(d, 512))
            .filter(|s| !s.is_empty())
            .collect();
        Ok(AdapterBindDocumentResponse {
            status: "error".to_owned(),
            valid: false,
            schema_version,
            alias_resolved,
            verification_status,
            raw_source_sha256,
            normalized_sha256: None,
            canonical_digest: None,
            owner_binding: None,
            profile: None,
            v2_profile: None,
            error_code: Some(error_code),
            error: Some(error_msg),
            details,
        })
    }
}

fn nested_ui_revision(response: &AppThemePairedCompileV2Response) -> u64 {
    match response {
        AppThemePairedCompileV2Response::Success { ui_revision, .. }
        | AppThemePairedCompileV2Response::Partial { ui_revision, .. }
        | AppThemePairedCompileV2Response::Stale { ui_revision, .. }
        | AppThemePairedCompileV2Response::Cancelled { ui_revision, .. }
        | AppThemePairedCompileV2Response::Error { ui_revision, .. } => *ui_revision,
    }
}

fn check_owner_binding(
    owner: &OwnerBindingRecord,
    schema_version: ProfileDocumentSchemaVersion,
    alias_resolved: bool,
    expected_raw_sha256: &str,
    raw_len: u64,
    top_normalized: Option<&str>,
    top_canonical: Option<&str>,
) -> StudioResult<()> {
    if !is_lower_hex_sha256(&owner.raw_source_sha256)
        || owner.verification_status != ProfileVerificationStatus::Verified
        || owner.is_transformed
        || owner.parent_source_sha256.is_some()
        || owner.byte_length == 0
    {
        return Err(protocol_invalid());
    }
    match owner.input_origin {
        OwnerBindingInputOrigin::SourceBytes => {
            if alias_resolved
                || owner.raw_source_sha256 != expected_raw_sha256
                || owner.byte_length != raw_len
            {
                return Err(protocol_invalid());
            }
        }
        OwnerBindingInputOrigin::ResolvedLegacyAlias => {
            if !alias_resolved || schema_version != ProfileDocumentSchemaVersion::PairedProfileV1 {
                return Err(protocol_invalid());
            }
        }
    }
    match schema_version {
        ProfileDocumentSchemaVersion::PairedProfileV1
            if owner.normalized_sha256.as_deref() == top_normalized
                && owner.canonical_digest.is_none() =>
        {
            Ok(())
        }
        ProfileDocumentSchemaVersion::PairedProfileV2
            if owner.canonical_digest.as_deref() == top_canonical
                && owner.normalized_sha256.is_none() =>
        {
            Ok(())
        }
        _ => Err(protocol_invalid()),
    }
}

type AdapterIoThreads = (
    Option<thread::JoinHandle<()>>,
    Option<thread::JoinHandle<()>>,
    Option<thread::JoinHandle<()>>,
    mpsc::Receiver<Result<Vec<u8>, StudioReasonCode>>,
);

fn spawn_adapter_io_threads(
    child: &mut Child,
    request_bytes: &[u8],
) -> StudioResult<AdapterIoThreads> {
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
    let bytes_to_write = request_bytes.to_vec();
    let stdin_thread = Some(thread::spawn(move || {
        let _ = stdin.write_all(&bytes_to_write);
        let _ = stdin.flush();
        drop(stdin);
    }));

    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
    let (stdout_tx, stdout_rx) = mpsc::channel();
    let stdout_thread = Some(thread::spawn(move || {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) => {
                    let _ = stdout_tx.send(Ok(buffer));
                    break;
                }
                Ok(n) => {
                    buffer.extend_from_slice(&chunk[..n]);
                    if buffer.len() > MAX_COMPILE_OUTPUT_BYTES {
                        let _ = stdout_tx.send(Err(StudioReasonCode::ResultTooLarge));
                        break;
                    }
                }
                Err(_) => {
                    let _ = stdout_tx.send(Err(StudioReasonCode::SidecarCrashed));
                    break;
                }
            }
        }
    }));

    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
    let (stderr_tx, _stderr_rx) = mpsc::channel();
    let stderr_thread = Some(thread::spawn(move || {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match stderr.read(&mut chunk) {
                Ok(0) | Err(_) => {
                    let _ = stderr_tx.send(buffer);
                    break;
                }
                Ok(n) => {
                    if buffer.len() < MAX_STDERR_BYTES {
                        let take = (MAX_STDERR_BYTES - buffer.len()).min(n);
                        buffer.extend_from_slice(&chunk[..take]);
                    }
                }
            }
        }
    }));

    Ok((stdin_thread, stdout_thread, stderr_thread, stdout_rx))
}

fn join_io_threads(
    stdin_thread: Option<thread::JoinHandle<()>>,
    stdout_thread: Option<thread::JoinHandle<()>>,
    stderr_thread: Option<thread::JoinHandle<()>>,
) {
    let _ = stdin_thread.map(|t| t.join());
    let _ = stdout_thread.map(|t| t.join());
    let _ = stderr_thread.map(|t| t.join());
}

#[cfg(test)]
#[path = "document_queue_tests.rs"]
mod document_queue_tests;

#[cfg(test)]
#[path = "paired_v2_controller_tests.rs"]
mod paired_v2_controller_tests;

#[cfg(test)]
mod material_tests {
    use super::*;
    use crate::app_theme::types::{
        MaterialDiagnosticDto, MaterialDigestSummaryDto, MaterialVerificationSummaryDto,
    };

    fn preview() -> AppThemeMaterialPreviewDto {
        let source = "a".repeat(64);
        AppThemeMaterialPreviewDto {
            schema_version: "tfss.studio-material-preview-v1".to_owned(),
            base_css: ":root {}".to_owned(),
            material_css: None,
            material_schema_version: None,
            digests: MaterialDigestSummaryDto {
                base_input_digest: "b".repeat(64),
                base_output_digest: "c".repeat(64),
                base_report_digest: "d".repeat(64),
                material_input_digest: None,
                material_sidecar_output_digest: None,
                material_descriptor_digest: None,
                material_css_output_digest: None,
            },
            verification: MaterialVerificationSummaryDto {
                verification_status: ProfileVerificationStatus::Verified,
                is_transformed: false,
                source_profile_sha256: source.clone(),
                canonical_profile_sha256: "e".repeat(64),
                canonical_digest: "f".repeat(64),
                original_source_profile_sha256: source,
                parent_source_profile_sha256: None,
            },
            diagnostics: vec![MaterialDiagnosticDto {
                code: "MATERIAL_SIDECAR_OMITTED".to_owned(),
                severity: "info".to_owned(),
            }],
        }
    }

    #[test]
    fn material_preview_protocol_is_closed_and_identity_bounded() {
        let mut valid = preview();
        assert!(is_material_preview_valid(&valid));
        valid.schema_version = "other".to_owned();
        assert!(!is_material_preview_valid(&valid));

        let mut forged = preview();
        forged.diagnostics[0].code = "CALLER_ASSERTION".to_owned();
        assert!(!is_material_preview_valid(&forged));
    }

    #[test]
    fn material_request_uses_source_envelope_and_preserves_document_envelope()
    -> Result<(), Box<dyn std::error::Error>> {
        let raw_bytes = b"raw source bytes";
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw_bytes);
        let controls = MaterialControlsDto {
            material: None,
            solid_fallback: Some("source-tint".to_owned()),
        };
        let material = material_subprocess_request(raw_bytes, controls, 7);
        let material_json = serde_json::to_value(&material)?;

        assert_eq!(
            material_json,
            serde_json::json!({
                "action": "paired_material_compile",
                "sourceBytesBase64": encoded,
                "uiRevision": 7,
                "controls": {"solidFallback": "source-tint"},
            })
        );

        let bind = AdapterSubprocessRequest {
            action: "bind_document".to_owned(),
            specification: None,
            profile: None,
            raw_bytes_base64: Some(encoded.clone()),
            source_bytes_base64: None,
            destination: None,
            language: None,
            ui_revision: None,
            controls: None,
            paired_v2_request: None,
        };
        let bind_json = serde_json::to_value(&bind)?;
        assert_eq!(
            bind_json,
            serde_json::json!({
                "action": "bind_document",
                "rawBytesBase64": encoded,
            })
        );

        let compile = AdapterSubprocessRequest {
            action: "compile".to_owned(),
            specification: None,
            profile: None,
            raw_bytes_base64: None,
            source_bytes_base64: None,
            destination: None,
            language: None,
            ui_revision: Some(8),
            controls: None,
            paired_v2_request: None,
        };
        let compile_json = serde_json::to_value(&compile)?;
        assert!(compile_json.get("rawBytesBase64").is_none());
        assert!(compile_json.get("sourceBytesBase64").is_none());
        Ok(())
    }
}
