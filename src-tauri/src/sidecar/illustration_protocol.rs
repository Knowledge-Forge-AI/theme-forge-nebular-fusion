//! Isolated after-image for the read-only illustration 1.3 boundary.
//!
//! This module deliberately owns transport DTOs and cheap wire validation only.
//! The TFSB illustration registry remains the owner of carrier files, PNG
//! decoding, WebP header inspection, and source revalidation.  The module is
//! joined with the isolated native-host source candidate; adoption remains held.

mod wire_presence;
pub(crate) use wire_presence::IllustrationCapabilityField;

use std::collections::HashSet;
use std::error::Error;
use std::fmt::{Display, Formatter};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(crate) const ILLUSTRATION_SERVICE_VERSION: u8 = 1;
pub(crate) const ILLUSTRATION_SNAPSHOT_SCHEMA: &str = "tfsb.illustration-service-snapshot";
pub(crate) const ILLUSTRATION_PREVIEW_SCHEMA: &str = "tfsb.illustration-service-preview";
pub(crate) const ILLUSTRATION_OPEN_METHOD: &str = "illustration.open";
pub(crate) const ILLUSTRATION_PREVIEW_METHOD: &str = "illustration.preview.get";
pub(crate) const ILLUSTRATION_MAX_DERIVATIVE_HANDLES: usize = 4;
pub(crate) const ILLUSTRATION_MAX_PREVIEW_BYTES: u64 = 4 * 1_048_576;
pub(crate) const ILLUSTRATION_MAX_PREVIEW_DIMENSION: u32 = 1_024;
pub(crate) const ILLUSTRATION_MAX_PREVIEW_PIXELS: u64 = 1_048_576;
pub(crate) const ILLUSTRATION_MAX_IMAGE_BYTES: u64 = 32 * 1_048_576;
pub(crate) const ILLUSTRATION_MAX_IMAGE_DIMENSION: u32 = 16_384;
pub(crate) const ILLUSTRATION_MAX_IMAGE_PIXELS: u64 = 16_777_216;
pub(crate) const ILLUSTRATION_MAX_REVISION: u64 = 1_000_000;
pub(crate) const ILLUSTRATION_MAX_DIRECTORY_BYTES: usize = 16_384;
pub(crate) const ILLUSTRATION_MAX_SESSION_NONCE_BYTES: usize = 128;
pub(crate) const ILLUSTRATION_MAX_PUBLIC_TOKEN_BYTES: usize = 128;
pub(crate) const ILLUSTRATION_MAX_PUBLIC_ID_BYTES: usize = 128;

const ILLUSTRATION_HANDLE_BYTES: usize = 43;
const SHA256_DIGEST_BYTES: usize = 71;

/// Stable, value-free failures for the future native boundary.
///
/// In particular, these errors do not retain paths, provider/model text,
/// base64, digest values, or serde messages.  The eventual command owner can
/// map them to the existing fixed Tauri reason registry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IllustrationProtocolError {
    InvalidRequest,
    InvalidSnapshot,
    InvalidPreview,
    InvalidSelection,
    InvalidEncoding,
    DigestMismatch,
    LimitExceeded,
}

impl Display for IllustrationProtocolError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        let message = match self {
            Self::InvalidRequest => "illustration request is invalid",
            Self::InvalidSnapshot => "illustration snapshot is invalid",
            Self::InvalidPreview => "illustration preview is invalid",
            Self::InvalidSelection => "illustration selection result is invalid",
            Self::InvalidEncoding => "illustration preview encoding is invalid",
            Self::DigestMismatch => "illustration preview digest is invalid",
            Self::LimitExceeded => "illustration value exceeds its supported bound",
        };
        formatter.write_str(message)
    }
}

impl Error for IllustrationProtocolError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum IllustrationOpenPurpose {
    #[serde(rename = "illustration-carrier")]
    Carrier,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum IllustrationMime {
    #[serde(rename = "image/png")]
    Png,
    #[serde(rename = "image/webp")]
    Webp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum IllustrationOperation {
    Import,
    Generate,
    Edit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum IllustrationSourceAlpha {
    Opaque,
    Straight,
    Premultiplied,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum IllustrationDerivativeAlpha {
    Opaque,
    HasAlpha,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum IllustrationVerification {
    PngPixelsDecoded,
    WebpHeaderOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum IllustrationState {
    Ready,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum IllustrationCapabilityState {
    ReadOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationCapabilityMethods {
    pub(crate) open: bool,
    pub(crate) preview_get: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationCapabilityLimits {
    pub(crate) max_preview_bytes: u64,
    pub(crate) max_dimension: u32,
    pub(crate) max_pixels: u64,
    pub(crate) max_derivative_handles: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationCapability {
    pub(crate) schema_version: u8,
    pub(crate) methods: IllustrationCapabilityMethods,
    pub(crate) limits: IllustrationCapabilityLimits,
    pub(crate) state: IllustrationCapabilityState,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationOpenRequest {
    pub(crate) session_nonce: String,
    /// Native-host-only absolute carrier directory.  Never place this field in
    /// a public selection, snapshot, preview, or error DTO.
    pub(crate) directory: String,
    pub(crate) purpose: IllustrationOpenPurpose,
}

impl std::fmt::Debug for IllustrationOpenRequest {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("IllustrationOpenRequest { redacted: true }")
    }
}

impl IllustrationOpenRequest {
    pub(crate) fn new(
        session_nonce: impl Into<String>,
        directory: impl Into<String>,
    ) -> Result<Self, IllustrationProtocolError> {
        let request = Self {
            session_nonce: session_nonce.into(),
            directory: directory.into(),
            purpose: IllustrationOpenPurpose::Carrier,
        };
        request.validate()?;
        Ok(request)
    }

    pub(crate) fn validate(&self) -> Result<(), IllustrationProtocolError> {
        if !valid_session_nonce(&self.session_nonce) || !valid_absolute_directory(&self.directory) {
            return Err(IllustrationProtocolError::InvalidRequest);
        }
        if self.purpose != IllustrationOpenPurpose::Carrier {
            return Err(IllustrationProtocolError::InvalidRequest);
        }
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationPreviewRequest {
    pub(crate) session_nonce: String,
    pub(crate) derivative_handle: String,
}

impl std::fmt::Debug for IllustrationPreviewRequest {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("IllustrationPreviewRequest { redacted: true }")
    }
}

impl IllustrationPreviewRequest {
    pub(crate) fn new(
        session_nonce: impl Into<String>,
        derivative_handle: impl Into<String>,
    ) -> Result<Self, IllustrationProtocolError> {
        let request = Self {
            session_nonce: session_nonce.into(),
            derivative_handle: derivative_handle.into(),
        };
        request.validate()?;
        Ok(request)
    }

    pub(crate) fn validate(&self) -> Result<(), IllustrationProtocolError> {
        if !valid_session_nonce(&self.session_nonce) || !valid_handle(&self.derivative_handle) {
            return Err(IllustrationProtocolError::InvalidRequest);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationSnapshotSource {
    pub(crate) sha256: String,
    pub(crate) mime: IllustrationMime,
    pub(crate) byte_length: u64,
    pub(crate) dimensions: IllustrationDimensions,
    pub(crate) alpha: IllustrationSourceAlpha,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationDimensions {
    pub(crate) width: u32,
    pub(crate) height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationSnapshotDerivative {
    pub(crate) derivative_handle: String,
    pub(crate) id: String,
    pub(crate) recipe_digest: String,
    pub(crate) sha256: String,
    pub(crate) byte_length: u64,
    pub(crate) mime: IllustrationMime,
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) alpha: IllustrationDerivativeAlpha,
    pub(crate) verification: IllustrationVerification,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationLineage {
    #[serde(deserialize_with = "wire_presence::required_nullable")]
    pub(crate) parent_digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationCapabilities {
    pub(crate) snapshot: bool,
    pub(crate) preview: bool,
    pub(crate) authoring: bool,
    pub(crate) export: bool,
    pub(crate) install: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationSnapshot {
    pub(crate) schema: String,
    pub(crate) version: u8,
    pub(crate) illustration_handle: String,
    pub(crate) manifest_digest: String,
    pub(crate) record_digest: String,
    pub(crate) illustration_id: String,
    pub(crate) revision: u64,
    pub(crate) operation: IllustrationOperation,
    #[serde(deserialize_with = "wire_presence::required_nullable")]
    pub(crate) provider: Option<String>,
    #[serde(deserialize_with = "wire_presence::required_nullable")]
    pub(crate) model: Option<String>,
    pub(crate) source: IllustrationSnapshotSource,
    pub(crate) lineage: IllustrationLineage,
    pub(crate) derivatives: Vec<IllustrationSnapshotDerivative>,
    pub(crate) capabilities: IllustrationCapabilities,
    pub(crate) state: IllustrationState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationPreview {
    pub(crate) schema: String,
    pub(crate) version: u8,
    pub(crate) derivative_handle: String,
    pub(crate) mime: IllustrationMime,
    pub(crate) bytes_base64: String,
    pub(crate) byte_length: u64,
    pub(crate) sha256: String,
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) alpha: IllustrationDerivativeAlpha,
    pub(crate) verification: IllustrationVerification,
}

/// Public native-selection result.  A cancelled result has no illustration and
/// a selected result has exactly one validated metadata-only illustration.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationSelectionResult {
    pub(crate) cancelled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) illustration: Option<IllustrationSnapshot>,
}

impl IllustrationSelectionResult {
    pub(crate) fn cancelled() -> Self {
        Self {
            cancelled: true,
            illustration: None,
        }
    }

    pub(crate) fn selected(
        snapshot: IllustrationSnapshot,
    ) -> Result<Self, IllustrationProtocolError> {
        let result = Self {
            cancelled: false,
            illustration: Some(snapshot),
        };
        result.validate()?;
        Ok(result)
    }

    pub(crate) fn validate(&self) -> Result<(), IllustrationProtocolError> {
        match (self.cancelled, self.illustration.as_ref()) {
            (true, None) => Ok(()),
            (false, Some(snapshot)) => snapshot
                .validate()
                .map_err(|_| IllustrationProtocolError::InvalidSelection),
            _ => Err(IllustrationProtocolError::InvalidSelection),
        }
    }
}

impl IllustrationCapability {
    pub(crate) fn validate(&self) -> Result<(), IllustrationProtocolError> {
        if self.schema_version != 1
            || !self.methods.open
            || !self.methods.preview_get
            || self.limits.max_preview_bytes != ILLUSTRATION_MAX_PREVIEW_BYTES
            || self.limits.max_dimension != ILLUSTRATION_MAX_PREVIEW_DIMENSION
            || self.limits.max_pixels != ILLUSTRATION_MAX_PREVIEW_PIXELS
            || self.limits.max_derivative_handles as usize != ILLUSTRATION_MAX_DERIVATIVE_HANDLES
            || self.state != IllustrationCapabilityState::ReadOnly
        {
            return Err(IllustrationProtocolError::InvalidSnapshot);
        }
        Ok(())
    }
}

impl IllustrationSnapshot {
    pub(crate) fn validate(&self) -> Result<(), IllustrationProtocolError> {
        validate_snapshot_identity(self)?;
        validate_observed_token(self.provider.as_deref())?;
        validate_observed_token(self.model.as_deref())?;
        validate_source(&self.source)?;
        if let Some(parent_digest) = self.lineage.parent_digest.as_deref()
            && !valid_digest(parent_digest)
        {
            return Err(IllustrationProtocolError::InvalidSnapshot);
        }
        validate_snapshot_derivatives(&self.derivatives)?;
        validate_readonly_capabilities(&self.capabilities)
    }
}

fn validate_snapshot_identity(
    value: &IllustrationSnapshot,
) -> Result<(), IllustrationProtocolError> {
    if value.schema != ILLUSTRATION_SNAPSHOT_SCHEMA
        || value.version != ILLUSTRATION_SERVICE_VERSION
        || !valid_handle(&value.illustration_handle)
        || !valid_digest(&value.manifest_digest)
        || !valid_digest(&value.record_digest)
        || !valid_public_id(&value.illustration_id)
        || value.revision == 0
        || value.revision > ILLUSTRATION_MAX_REVISION
        || value.state != IllustrationState::Ready
    {
        return Err(IllustrationProtocolError::InvalidSnapshot);
    }
    Ok(())
}

fn validate_observed_token(value: Option<&str>) -> Result<(), IllustrationProtocolError> {
    if value.is_some_and(|token| !valid_public_token(token)) {
        return Err(IllustrationProtocolError::InvalidSnapshot);
    }
    Ok(())
}

fn validate_snapshot_derivatives(
    values: &[IllustrationSnapshotDerivative],
) -> Result<(), IllustrationProtocolError> {
    if values.is_empty() || values.len() > ILLUSTRATION_MAX_DERIVATIVE_HANDLES {
        return Err(IllustrationProtocolError::LimitExceeded);
    }
    let mut handles = HashSet::with_capacity(values.len());
    let mut ids = HashSet::with_capacity(values.len());
    for derivative in values {
        validate_derivative(derivative)?;
        if !handles.insert(derivative.derivative_handle.clone())
            || !ids.insert(derivative.id.clone())
        {
            return Err(IllustrationProtocolError::InvalidSnapshot);
        }
    }
    Ok(())
}

fn validate_readonly_capabilities(
    value: &IllustrationCapabilities,
) -> Result<(), IllustrationProtocolError> {
    if value.snapshot && value.preview && !value.authoring && !value.export && !value.install {
        Ok(())
    } else {
        Err(IllustrationProtocolError::InvalidSnapshot)
    }
}

impl IllustrationPreview {
    /// Validate transport identity and return no bytes.  The semantic owner
    /// already verified the MIME and dimensions; this method binds the copied
    /// base64 payload to its declared length and SHA-256 without parsing PNG or
    /// WebP in Rust.
    pub(crate) fn validate(&self) -> Result<(), IllustrationProtocolError> {
        if self.schema != ILLUSTRATION_PREVIEW_SCHEMA
            || self.version != ILLUSTRATION_SERVICE_VERSION
            || !valid_handle(&self.derivative_handle)
            || self.byte_length == 0
            || self.byte_length > ILLUSTRATION_MAX_PREVIEW_BYTES
            || !valid_digest(&self.sha256)
        {
            return Err(IllustrationProtocolError::InvalidPreview);
        }
        validate_dimensions(
            self.width,
            self.height,
            ILLUSTRATION_MAX_PREVIEW_DIMENSION,
            ILLUSTRATION_MAX_PREVIEW_PIXELS,
        )?;
        validate_mime_verification(self.mime, self.verification)
            .map_err(|_| IllustrationProtocolError::InvalidPreview)?;

        let bytes = decode_canonical_base64(&self.bytes_base64)?;
        if bytes.len() as u64 != self.byte_length {
            return Err(IllustrationProtocolError::InvalidPreview);
        }
        if digest_bytes(&bytes) != self.sha256 {
            return Err(IllustrationProtocolError::DigestMismatch);
        }
        validate_derivative_alpha(self.alpha)?;
        Ok(())
    }
}

fn validate_source(source: &IllustrationSnapshotSource) -> Result<(), IllustrationProtocolError> {
    if !valid_digest(&source.sha256)
        || source.byte_length == 0
        || source.byte_length > ILLUSTRATION_MAX_IMAGE_BYTES
    {
        return Err(IllustrationProtocolError::InvalidSnapshot);
    }
    validate_dimensions(
        source.dimensions.width,
        source.dimensions.height,
        ILLUSTRATION_MAX_IMAGE_DIMENSION,
        ILLUSTRATION_MAX_IMAGE_PIXELS,
    )?;
    Ok(())
}

fn validate_derivative(
    derivative: &IllustrationSnapshotDerivative,
) -> Result<(), IllustrationProtocolError> {
    if !valid_handle(&derivative.derivative_handle)
        || !valid_public_id(&derivative.id)
        || !valid_digest(&derivative.recipe_digest)
        || !valid_digest(&derivative.sha256)
        || derivative.byte_length == 0
        || derivative.byte_length > ILLUSTRATION_MAX_IMAGE_BYTES
    {
        return Err(IllustrationProtocolError::InvalidSnapshot);
    }
    validate_dimensions(
        derivative.width,
        derivative.height,
        ILLUSTRATION_MAX_IMAGE_DIMENSION,
        ILLUSTRATION_MAX_IMAGE_PIXELS,
    )?;
    validate_mime_verification(derivative.mime, derivative.verification)?;
    validate_derivative_alpha(derivative.alpha)
}

fn validate_dimensions(
    width: u32,
    height: u32,
    maximum_dimension: u32,
    maximum_pixels: u64,
) -> Result<(), IllustrationProtocolError> {
    if width == 0
        || height == 0
        || width > maximum_dimension
        || height > maximum_dimension
        || u64::from(width) * u64::from(height) > maximum_pixels
    {
        return Err(IllustrationProtocolError::LimitExceeded);
    }
    Ok(())
}

fn validate_mime_verification(
    mime: IllustrationMime,
    verification: IllustrationVerification,
) -> Result<(), IllustrationProtocolError> {
    let valid = matches!(
        (mime, verification),
        (
            IllustrationMime::Png,
            IllustrationVerification::PngPixelsDecoded
        ) | (
            IllustrationMime::Webp,
            IllustrationVerification::WebpHeaderOnly
        )
    );
    if valid {
        Ok(())
    } else {
        Err(IllustrationProtocolError::InvalidSnapshot)
    }
}

fn validate_derivative_alpha(
    alpha: IllustrationDerivativeAlpha,
) -> Result<(), IllustrationProtocolError> {
    match alpha {
        IllustrationDerivativeAlpha::Opaque
        | IllustrationDerivativeAlpha::HasAlpha
        | IllustrationDerivativeAlpha::Unknown => Ok(()),
    }
}

fn decode_canonical_base64(value: &str) -> Result<Vec<u8>, IllustrationProtocolError> {
    if value.is_empty() || value.len() > 5_592_408 || !value.len().is_multiple_of(4) {
        return Err(IllustrationProtocolError::InvalidEncoding);
    }
    if !value.bytes().all(|byte| {
        byte.is_ascii_uppercase()
            || byte.is_ascii_lowercase()
            || byte.is_ascii_digit()
            || byte == b'+'
            || byte == b'/'
            || byte == b'='
    }) {
        return Err(IllustrationProtocolError::InvalidEncoding);
    }
    let decoded = BASE64_STANDARD
        .decode(value.as_bytes())
        .map_err(|_| IllustrationProtocolError::InvalidEncoding)?;
    if BASE64_STANDARD.encode(&decoded) != value {
        return Err(IllustrationProtocolError::InvalidEncoding);
    }
    Ok(decoded)
}

fn digest_bytes(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}

fn valid_digest(value: &str) -> bool {
    value.len() == SHA256_DIGEST_BYTES
        && value.starts_with("sha256:")
        && value.as_bytes()[7..]
            .iter()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn valid_handle(value: &str) -> bool {
    value.len() == ILLUSTRATION_HANDLE_BYTES
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn valid_public_id(value: &str) -> bool {
    if value.is_empty() || value.len() > ILLUSTRATION_MAX_PUBLIC_ID_BYTES {
        return false;
    }
    let bytes = value.as_bytes();
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    let mut offset = 0;
    while offset < bytes.len() {
        let segment_start = offset;
        while offset < bytes.len()
            && (bytes[offset].is_ascii_lowercase() || bytes[offset].is_ascii_digit())
        {
            offset += 1;
        }
        if offset == segment_start {
            return false;
        }
        if offset == bytes.len() {
            break;
        }
        if !matches!(bytes[offset], b'-' | b'.' | b'_') {
            return false;
        }
        offset += 1;
        if offset == bytes.len()
            || !(bytes[offset].is_ascii_lowercase() || bytes[offset].is_ascii_digit())
        {
            return false;
        }
    }
    !has_illustration_credential_token(value)
}

fn valid_public_token(value: &str) -> bool {
    if value.is_empty() || value.len() > ILLUSTRATION_MAX_PUBLIC_TOKEN_BYTES {
        return false;
    }
    let bytes = value.as_bytes();
    if !bytes[0].is_ascii_alphanumeric()
        || !bytes.iter().all(|byte| {
            byte.is_ascii_alphanumeric()
                || *byte == b'.'
                || *byte == b'_'
                || *byte == b':'
                || *byte == b'-'
        })
        || has_private_token_prefix(value)
        || has_illustration_credential_token(value)
    {
        return false;
    }
    true
}

fn ascii_lower(byte: u8) -> u8 {
    if byte.is_ascii_uppercase() {
        byte.to_ascii_lowercase()
    } else {
        byte
    }
}

fn has_ascii_prefix(value: &[u8], prefix: &[u8]) -> bool {
    value.len() >= prefix.len()
        && value[..prefix.len()]
            .iter()
            .zip(prefix)
            .all(|(value, expected)| ascii_lower(*value) == ascii_lower(*expected))
}

fn has_exact_prefix(value: &[u8], prefix: &[u8]) -> bool {
    value.starts_with(prefix)
}

fn has_private_token_prefix(value: &str) -> bool {
    let bytes = value.as_bytes();
    for prefix in [
        &b"sk"[..],
        &b"pk"[..],
        &b"rk"[..],
        &b"token"[..],
        &b"secret"[..],
        &b"bearer"[..],
    ] {
        if has_ascii_prefix(bytes, prefix)
            && (bytes.len() == prefix.len() || matches!(bytes[prefix.len()], b'-' | b'_'))
        {
            return true;
        }
    }
    for prefix in [&b"api-key"[..], &b"api_key"[..]] {
        if has_ascii_prefix(bytes, prefix)
            && (bytes.len() == prefix.len() || matches!(bytes[prefix.len()], b'-' | b'_'))
        {
            return true;
        }
    }
    false
}

fn credential_boundary(bytes: &[u8], offset: usize) -> bool {
    offset == 0 || !bytes[offset - 1].is_ascii_alphanumeric()
}

fn ascii_run(bytes: &[u8], mut offset: usize, allowed: fn(u8) -> bool) -> usize {
    let start = offset;
    while offset < bytes.len() && allowed(bytes[offset]) {
        offset += 1;
    }
    offset - start
}

fn ascii_alphanumeric_or_dash_or_underscore(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

fn ascii_alphanumeric_or_underscore(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn has_fixed_credential_token(
    bytes: &[u8],
    offset: usize,
    prefix: &[u8],
    minimum: usize,
    allowed: fn(u8) -> bool,
) -> bool {
    has_exact_prefix(&bytes[offset..], prefix)
        && ascii_run(bytes, offset + prefix.len(), allowed) >= minimum
}

fn has_secret_key_token(bytes: &[u8], offset: usize) -> bool {
    if !has_exact_prefix(&bytes[offset..], b"sk-") {
        return false;
    }
    // The optional JS `proj-` prefix can also be consumed by the token run.
    // Count from after `sk-` to preserve that fail-closed source-owner rule.
    ascii_run(bytes, offset + 3, ascii_alphanumeric_or_dash_or_underscore) >= 16
}

fn has_github_token(bytes: &[u8], offset: usize) -> bool {
    [b"ghp_", b"gho_", b"ghu_", b"ghs_", b"ghr_"]
        .iter()
        .any(|prefix| {
            has_fixed_credential_token(bytes, offset, *prefix, 20, |byte| {
                byte.is_ascii_alphanumeric()
            })
        })
}

fn has_jwt_token(bytes: &[u8], offset: usize) -> bool {
    if !has_exact_prefix(&bytes[offset..], b"eyJ") {
        return false;
    }
    let mut cursor = offset + 3;
    let first = ascii_run(bytes, cursor, ascii_alphanumeric_or_dash_or_underscore);
    cursor += first;
    if first == 0 || bytes.get(cursor) != Some(&b'.') {
        return false;
    }
    cursor += 1;
    let second = ascii_run(bytes, cursor, ascii_alphanumeric_or_dash_or_underscore);
    cursor += second;
    if second == 0 || bytes.get(cursor) != Some(&b'.') {
        return false;
    }
    ascii_run(bytes, cursor + 1, ascii_alphanumeric_or_dash_or_underscore) > 0
}

fn has_illustration_credential_token(value: &str) -> bool {
    let bytes = value.as_bytes();
    for offset in 0..bytes.len() {
        if credential_boundary(bytes, offset)
            && (has_secret_key_token(bytes, offset)
                || has_github_token(bytes, offset)
                || has_fixed_credential_token(
                    bytes,
                    offset,
                    b"github_pat_",
                    20,
                    ascii_alphanumeric_or_underscore,
                )
                || has_fixed_credential_token(
                    bytes,
                    offset,
                    b"AIza",
                    30,
                    ascii_alphanumeric_or_dash_or_underscore,
                )
                || has_jwt_token(bytes, offset))
        {
            return true;
        }
    }
    false
}

fn valid_session_nonce(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= ILLUSTRATION_MAX_SESSION_NONCE_BYTES
        && !value.chars().any(char::is_control)
}

fn valid_absolute_directory(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= ILLUSTRATION_MAX_DIRECTORY_BYTES
        && value.starts_with('/')
        && !value.chars().any(char::is_control)
}

#[cfg(test)]
mod tests;
