use super::super::tests::valid_initialize;
use super::SidecarSupervisor;
use crate::sidecar::illustration_protocol::{
    IllustrationCapability, IllustrationCapabilityField, IllustrationCapabilityLimits,
    IllustrationCapabilityMethods, IllustrationCapabilityState,
};

fn capability() -> IllustrationCapability {
    IllustrationCapability {
        schema_version: 1,
        methods: IllustrationCapabilityMethods {
            open: true,
            preview_get: true,
        },
        limits: IllustrationCapabilityLimits {
            max_preview_bytes: 4_194_304,
            max_dimension: 1_024,
            max_pixels: 1_048_576,
            max_derivative_handles: 4,
        },
        state: IllustrationCapabilityState::ReadOnly,
    }
}

#[test]
fn illustration_initialize_requires_exact_negotiated_capability() {
    let mut result = valid_initialize();
    assert!(SidecarSupervisor::validate_initialize(&result).is_ok());
    result.selected_version = "1.3".to_owned();
    assert!(SidecarSupervisor::validate_initialize(&result).is_err());
    result.capabilities.illustration = IllustrationCapabilityField::Present(Some(capability()));
    assert!(SidecarSupervisor::validate_initialize(&result).is_ok());
    let mut wrong = capability();
    wrong.methods.preview_get = false;
    result.capabilities.illustration = IllustrationCapabilityField::Present(Some(wrong));
    assert!(SidecarSupervisor::validate_initialize(&result).is_err());
    let mut wrong_limit = capability();
    wrong_limit.limits.max_preview_bytes += 1;
    result.capabilities.illustration = IllustrationCapabilityField::Present(Some(wrong_limit));
    assert!(SidecarSupervisor::validate_initialize(&result).is_err());
}

#[test]
fn legacy_initialize_does_not_admit_illustration_capability() {
    let mut result = valid_initialize();
    result.capabilities.illustration = IllustrationCapabilityField::Present(Some(capability()));
    assert!(SidecarSupervisor::validate_initialize(&result).is_err());
    result.capabilities.illustration = IllustrationCapabilityField::Absent;
    assert!(SidecarSupervisor::validate_initialize(&result).is_ok());
    result.selected_version = "1.4".to_owned();
    assert!(SidecarSupervisor::validate_initialize(&result).is_err());
}

#[test]
fn explicit_null_is_not_an_absent_legacy_capability() -> Result<(), serde_json::Error> {
    let mut result = valid_initialize();
    result.capabilities.illustration = serde_json::from_str("null")?;
    assert!(!result.capabilities.illustration.is_absent());
    assert!(SidecarSupervisor::validate_initialize(&result).is_err());
    result.selected_version = "1.3".to_owned();
    assert!(SidecarSupervisor::validate_initialize(&result).is_err());
    Ok(())
}
