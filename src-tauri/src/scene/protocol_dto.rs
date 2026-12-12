use serde::{Deserialize, Serialize};

use super::types::{Artboard, SceneEditOperation, SceneProfile, VectorScene};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneExpected {
    pub session_id: String,
    pub revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft_input_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_snapshot_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_identity: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneMetricsDto {
    pub expanded_element_count: usize,
    pub authored_element_count: usize,
    pub path_segment_count: usize,
    pub glyph_count: usize,
    pub max_nesting_depth: usize,
    pub gradient_stop_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneReceiptDto {
    pub schema: String,
    pub diagnostics: Vec<String>,
    pub source_snapshot_digest: String,
    pub scene_schema: String,
    pub scene_compatibility: u32,
    pub scene_compiler_level: u32,
    pub source_digest: String,
    pub svg_digest: String,
    pub profile: SceneProfile,
    pub artboard: Artboard,
    pub glyph_catalog_digest: String,
    pub token_digest: String,
    pub metrics: SceneMetricsDto,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneDiagnosticDto {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub severity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneCompiledPreview {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub svg: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raster_preview: Option<SceneRasterPreview>,
    pub svg_digest: String,
    pub receipt: SceneReceiptDto,
    pub metrics: SceneMetricsDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneRasterPreview {
    pub mime: String,
    pub width: u32,
    pub height: u32,
    pub bytes: String,
    pub sha256: String,
    pub svg_digest: String,
    pub renderer_build_digest: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneNewRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected: Option<SceneExpected>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replacement_intent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<SceneProfile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artboard: Option<Artboard>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneDraftResponse {
    pub session_id: String,
    pub revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    pub dirty: bool,
    pub scene: VectorScene,
    pub canonical_json: String,
    pub draft_input_digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_snapshot_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compiled: Option<SceneCompiledPreview>,
    #[serde(default)]
    pub diagnostics: Vec<SceneDiagnosticDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneStatusRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected: Option<SceneExpected>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneStatusResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scene: Option<VectorScene>,
    pub session_id: String,
    pub revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_display_name: Option<String>,
    pub dirty: bool,
    pub disposed: bool,
    pub draft_input_digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_snapshot_id: Option<String>,
    pub has_compiled_svg: bool,
    /// What the host found for WebP export; status replies from the scene
    /// state fill it, session snapshots leave it out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub webp_encoder: Option<SceneWebpEncoderStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compiled_svg_digest: Option<String>,
    pub retained_save_plan: bool,
    pub retained_export_plan: bool,
    pub retained_packets_count: usize,
    #[serde(default)]
    pub diagnostics: Vec<SceneDiagnosticDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneDisposeRequest {
    pub expected: SceneExpected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneDisposeResponse {
    pub session_id: String,
    pub disposed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneOpenRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected: Option<SceneExpected>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replacement_intent_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneSelectionResponse {
    pub cancelled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft: Option<SceneDraftResponse>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneImportSvgRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected: Option<SceneExpected>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replacement_intent_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneImportResponse {
    pub cancelled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub classification: Option<String>,
    #[serde(default)]
    pub reason_codes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft: Option<SceneDraftResponse>,
    #[serde(default)]
    pub normalizations: Vec<String>,
    #[serde(default)]
    pub diagnostics: Vec<SceneDiagnosticDto>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneEditRequest {
    pub expected: SceneExpected,
    pub operations: Vec<SceneEditOperation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneSuggestPathRequest {
    pub expected: SceneExpected,
    pub path_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneCompileRequest {
    pub expected: SceneExpected,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dry_run: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneCompileResponse {
    pub session_id: String,
    pub revision: u64,
    pub draft_input_digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub svg: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raster_preview: Option<SceneRasterPreview>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<SceneReceiptDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metrics: Option<SceneMetricsDto>,
    #[serde(default)]
    pub diagnostics: Vec<SceneDiagnosticDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneSavePlanRequest {
    pub expected: SceneExpected,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScenePlanResponse {
    pub cancelled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub byte_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canonical_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at_unix_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneApplyRequest {
    pub expected: SceneExpected,
    pub plan_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScenePublicationResponse {
    pub published: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub byte_count: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneExportPlanRequest {
    pub expected: SceneExpected,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<SceneExportFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sharp_chroma: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_webp_resize_filter"
    )]
    pub resize_filter: Option<SceneWebpResizeFilter>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SceneWebpResizeFilter {
    Lanczos,
    Catrom,
    Mitchell,
}

fn deserialize_webp_resize_filter<'de, D>(
    deserializer: D,
) -> Result<Option<SceneWebpResizeFilter>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    match String::deserialize(deserializer)?.as_str() {
        "Lanczos" => Ok(Some(SceneWebpResizeFilter::Lanczos)),
        "Catrom" => Ok(Some(SceneWebpResizeFilter::Catrom)),
        "Mitchell" => Ok(Some(SceneWebpResizeFilter::Mitchell)),
        _ => Err(serde::de::Error::custom("invalid WebP resize filter")),
    }
}

impl SceneWebpResizeFilter {
    pub(crate) fn worker_argument(self) -> Option<&'static str> {
        match self {
            Self::Lanczos => None,
            Self::Catrom => Some("--resize-filter=Catrom"),
            Self::Mitchell => Some("--resize-filter=Mitchell"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SceneExportFormat {
    Svg,
    Webp,
}

/// Whether WebP export can run, and if not, why. The ImageMagick path is
/// never sent to the page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SceneWebpEncoderState {
    /// An ImageMagick 7 install was found and passed inspection.
    Ready,
    /// No ImageMagick was found in the usual places, and none was chosen.
    Missing,
    /// The chosen or found file is not a usable ImageMagick 7 install.
    Refused,
    /// This build's Scene worker cannot export WebP.
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneWebpEncoderStatus {
    pub state: SceneWebpEncoderState,
    /// True when the install is one the user chose rather than one found.
    pub chosen: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneTokenBindRequest {
    pub expected: SceneExpected,
    pub project_handle: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneBriefRequest {
    pub expected: SceneExpected,
    pub title: String,
    pub objective: String,
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    #[serde(default)]
    pub prohibited_changes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScenePacketResponse {
    pub cancelled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub packet_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub packet_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canonical_json: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub packet_digest: Option<String>,
    #[serde(default)]
    pub sender_claims: Vec<String>,
    #[serde(default)]
    pub diagnostics: Vec<SceneDiagnosticDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScenePacketImportRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected: Option<SceneExpected>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_kind: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScenePacketExportRequest {
    pub expected: SceneExpected,
    pub packet_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneReviewAnnotationDto {
    pub annotation_id: String,
    pub candidate_id: String,
    pub comment: String,
    pub severity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub element_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneReviewRequest {
    pub expected: SceneExpected,
    pub brief_packet_id: String,
    pub candidate_packet_ids: Vec<String>,
    pub overall_disposition: String,
    pub summary: String,
    #[serde(default)]
    pub annotations: Vec<SceneReviewAnnotationDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneVerifyRequest {
    pub expected: SceneExpected,
    pub candidate_packet_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brief_packet_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneVerificationResponse {
    pub valid: bool,
    pub candidate_packet_id: String,
    pub candidate_digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compiled_svg_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metrics: Option<SceneMetricsDto>,
    #[serde(default)]
    pub diagnostics: Vec<SceneDiagnosticDto>,
    pub verification_handle: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneAdoptRequest {
    pub expected: SceneExpected,
    pub verification_handle: String,
}

pub(crate) fn validate_request_size<T: Serialize>(
    request: &T,
    limit: usize,
) -> crate::errors::StudioResult<()> {
    let bytes = serde_json::to_vec(request).map_err(|_| {
        crate::errors::StudioCommandError::new(crate::errors::StudioReasonCode::ProtocolInvalid)
    })?;
    if bytes.len() > limit {
        return Err(crate::errors::StudioCommandError::new(
            crate::errors::StudioReasonCode::ResultTooLarge,
        ));
    }
    Ok(())
}

#[cfg(test)]
mod webp_resize_filter_tests {
    use super::*;

    #[test]
    fn webp_resize_filter_wire_is_closed_and_omission_has_no_argument()
    -> Result<(), serde_json::Error> {
        let base = serde_json::json!({ "expected": {"sessionId": "scene", "revision": 1} });
        let omitted: SceneExportPlanRequest = serde_json::from_value(base.clone())?;
        assert!(omitted.resize_filter.is_none());
        assert_eq!(serde_json::to_value(omitted)?, base);

        for (filter, argument) in [
            ("Lanczos", None),
            ("Catrom", Some("--resize-filter=Catrom")),
            ("Mitchell", Some("--resize-filter=Mitchell")),
        ] {
            let mut request = base.clone();
            request["resizeFilter"] = serde_json::json!(filter);
            let parsed: SceneExportPlanRequest = serde_json::from_value(request.clone())?;
            assert!(parsed.resize_filter.is_some());
            assert_eq!(
                parsed
                    .resize_filter
                    .and_then(SceneWebpResizeFilter::worker_argument),
                argument
            );
            assert_eq!(serde_json::to_value(parsed)?, request);
        }
        for invalid in [
            serde_json::json!(null),
            serde_json::json!("catrom"),
            serde_json::json!("LANCZOS"),
            serde_json::json!(""),
            serde_json::json!("Triangle"),
            serde_json::json!(31),
            serde_json::json!(true),
            serde_json::json!([]),
            serde_json::json!({}),
            serde_json::json!({"Catrom": null}),
            serde_json::json!({"Catrom": {}}),
        ] {
            let mut request = base.clone();
            request["resizeFilter"] = invalid;
            assert!(serde_json::from_value::<SceneExportPlanRequest>(request).is_err());
        }
        Ok(())
    }
}
