use super::*;

#[test]
fn illustration_nullable_fields_require_presence_and_accept_explicit_null()
-> Result<(), serde_json::Error> {
    let mut value = snapshot();
    value.provider = None;
    value.model = None;
    value.lineage.parent_digest = None;
    let encoded = serde_json::to_string(&value)?;
    assert!(
        serde_json::from_str::<IllustrationSnapshot>(&encoded)?
            .validate()
            .is_ok()
    );
    for field in [
        "\"provider\":null,",
        "\"model\":null,",
        "\"parentDigest\":null",
    ] {
        let missing = encoded.replace(field, "");
        assert_ne!(missing, encoded);
        assert!(serde_json::from_str::<IllustrationSnapshot>(&missing).is_err());
    }
    value.derivatives.clear();
    assert!(value.validate().is_err());
    Ok(())
}

fn digest(value: &[u8]) -> String {
    digest_bytes(value)
}

fn snapshot() -> IllustrationSnapshot {
    let bytes = b"preview-bytes";
    IllustrationSnapshot {
        schema: ILLUSTRATION_SNAPSHOT_SCHEMA.to_owned(),
        version: ILLUSTRATION_SERVICE_VERSION,
        illustration_handle: "a".repeat(43),
        manifest_digest: digest(b"manifest"),
        record_digest: digest(b"record"),
        illustration_id: "sample-illustration".to_owned(),
        revision: 1,
        operation: IllustrationOperation::Import,
        provider: Some("provider.example".to_owned()),
        model: Some("model-v1".to_owned()),
        source: IllustrationSnapshotSource {
            sha256: digest(b"source"),
            mime: IllustrationMime::Png,
            byte_length: 6,
            dimensions: IllustrationDimensions {
                width: 2,
                height: 3,
            },
            alpha: IllustrationSourceAlpha::Straight,
        },
        lineage: IllustrationLineage {
            parent_digest: None,
        },
        derivatives: vec![IllustrationSnapshotDerivative {
            derivative_handle: "b".repeat(43),
            id: "thumb".to_owned(),
            recipe_digest: digest(b"recipe"),
            sha256: digest(bytes),
            byte_length: bytes.len() as u64,
            mime: IllustrationMime::Png,
            width: 2,
            height: 3,
            alpha: IllustrationDerivativeAlpha::HasAlpha,
            verification: IllustrationVerification::PngPixelsDecoded,
        }],
        capabilities: IllustrationCapabilities {
            snapshot: true,
            preview: true,
            authoring: false,
            export: false,
            install: false,
        },
        state: IllustrationState::Ready,
    }
}

#[test]
fn snapshot_is_closed_and_public_selection_has_no_directory() {
    let result = IllustrationSelectionResult::selected(snapshot());
    assert!(result.is_ok());
    let result = match result {
        Ok(result) => result,
        Err(_) => return,
    };
    assert!(result.illustration.is_some());
    let encoded = serde_json::to_string(&result);
    assert!(encoded.is_ok());
    let encoded = match encoded {
        Ok(encoded) => encoded,
        Err(_) => return,
    };
    assert!(encoded.contains("\"illustration\""));
    assert!(!encoded.contains("directory"));
    assert!(!encoded.contains("/private"));

    let cancelled = IllustrationSelectionResult::cancelled();
    assert!(cancelled.validate().is_ok());
    assert_eq!(
        serde_json::to_string(&cancelled).ok().as_deref(),
        Some("{\"cancelled\":true}")
    );
    assert!(
        serde_json::from_str::<IllustrationSelectionResult>(
            r#"{"cancelled":true,"unexpected":false}"#
        )
        .is_err()
    );
}

#[test]
fn request_shapes_are_private_and_closed() {
    let request = IllustrationOpenRequest::new("nonce", "/private/carrier");
    assert!(request.is_ok());
    let request = match request {
        Ok(request) => request,
        Err(_) => return,
    };
    let debug = format!("{request:?}");
    assert!(!debug.contains("nonce"));
    assert!(!debug.contains("/private"));
    assert_eq!(debug, "IllustrationOpenRequest { redacted: true }");
    let encoded = serde_json::to_string(&request);
    assert!(encoded.is_ok());
    assert!(serde_json::from_str::<IllustrationPreviewRequest>(
        r#"{"sessionNonce":"nonce","derivativeHandle":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","directory":"/private"}"#
    )
    .is_err());
    assert!(IllustrationOpenRequest::new("nonce", "relative").is_err());
}

#[test]
fn preview_digest_and_canonical_base64_are_bound() {
    let bytes = b"preview-bytes";
    let preview = IllustrationPreview {
        schema: ILLUSTRATION_PREVIEW_SCHEMA.to_owned(),
        version: ILLUSTRATION_SERVICE_VERSION,
        derivative_handle: "a".repeat(43),
        mime: IllustrationMime::Png,
        bytes_base64: BASE64_STANDARD.encode(bytes),
        byte_length: bytes.len() as u64,
        sha256: digest(bytes),
        width: 2,
        height: 3,
        alpha: IllustrationDerivativeAlpha::HasAlpha,
        verification: IllustrationVerification::PngPixelsDecoded,
    };
    assert!(preview.validate().is_ok());

    let mut wrong_digest = preview.clone();
    wrong_digest.sha256 = digest(b"other");
    assert_eq!(
        wrong_digest.validate(),
        Err(IllustrationProtocolError::DigestMismatch)
    );

    let mut wrong_length = preview.clone();
    wrong_length.byte_length += 1;
    assert_eq!(
        wrong_length.validate(),
        Err(IllustrationProtocolError::InvalidPreview)
    );

    let mut noncanonical = preview;
    noncanonical.bytes_base64.push('\n');
    assert_eq!(
        noncanonical.validate(),
        Err(IllustrationProtocolError::InvalidEncoding)
    );
}

#[test]
fn bounds_and_semantic_labels_are_closed() {
    assert!(valid_public_id("sample.v2_name-3"));
    assert!(valid_public_token("Provider.v2_model:beta-1"));
    for value in [
        "SK_test",
        "api_key_token",
        "provider.sk-abcdefghijklmnop",
        "provider.ghp_abcdefghijklmnopqrst",
        "provider.eyJabc.def.ghi",
    ] {
        assert!(!valid_public_token(value));
    }
    assert!(!valid_public_id("sample.ghp_abcdefghijklmnopqrst"));

    let mut private_provider = snapshot();
    private_provider.provider = Some(format!("ghp_{}", "x".repeat(20)));
    assert_eq!(
        private_provider.validate(),
        Err(IllustrationProtocolError::InvalidSnapshot)
    );

    let mut source_too_large = snapshot();
    source_too_large.source.dimensions = IllustrationDimensions {
        width: ILLUSTRATION_MAX_IMAGE_DIMENSION,
        height: ILLUSTRATION_MAX_IMAGE_DIMENSION,
    };
    assert_eq!(
        source_too_large.validate(),
        Err(IllustrationProtocolError::LimitExceeded)
    );

    let mut derivative_too_large = snapshot();
    derivative_too_large.derivatives[0].width = ILLUSTRATION_MAX_PREVIEW_DIMENSION + 1;
    assert!(derivative_too_large.validate().is_ok());
    derivative_too_large.derivatives[0].width = ILLUSTRATION_MAX_IMAGE_DIMENSION + 1;
    assert_eq!(
        derivative_too_large.validate(),
        Err(IllustrationProtocolError::LimitExceeded)
    );

    let mut wrong_verification = snapshot();
    wrong_verification.derivatives[0].mime = IllustrationMime::Webp;
    assert_eq!(
        wrong_verification.validate(),
        Err(IllustrationProtocolError::InvalidSnapshot)
    );

    let mut too_many = snapshot();
    let derivative_template = too_many.derivatives[0].clone();
    too_many.derivatives = (0..=ILLUSTRATION_MAX_DERIVATIVE_HANDLES)
        .map(|index| IllustrationSnapshotDerivative {
            derivative_handle: format!("{}{}", "c".repeat(42), index),
            id: format!("thumb-{index}"),
            ..derivative_template.clone()
        })
        .collect();
    assert_eq!(
        too_many.validate(),
        Err(IllustrationProtocolError::LimitExceeded)
    );
}

#[test]
fn credential_detector_preserves_prefix_lengths_and_boundaries() {
    for prefix in ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"] {
        assert!(!has_illustration_credential_token(&format!(
            "{prefix}{}",
            "x".repeat(19)
        )));
        assert!(has_illustration_credential_token(&format!(
            "{prefix}{}",
            "x".repeat(20)
        )));
        assert!(!has_illustration_credential_token(&format!(
            "a{prefix}{}",
            "x".repeat(20)
        )));
        assert!(has_illustration_credential_token(&format!(
            "a.{prefix}{}",
            "x".repeat(20)
        )));
    }
    assert!(!has_illustration_credential_token(&format!(
        "sk-{}",
        "x".repeat(15)
    )));
    assert!(has_illustration_credential_token(&format!(
        "sk-{}",
        "x".repeat(16)
    )));
    assert!(!has_illustration_credential_token(&format!(
        "sk-proj-{}",
        "x".repeat(10)
    )));
    assert!(has_illustration_credential_token(&format!(
        "sk-proj-{}",
        "x".repeat(11)
    )));
    assert!(!has_illustration_credential_token(&format!(
        "ask-proj-{}",
        "x".repeat(11)
    )));
    assert!(has_illustration_credential_token(&format!(
        "a.sk-proj-{}",
        "x".repeat(11)
    )));
    assert!(!has_illustration_credential_token(&format!(
        "AIza{}",
        "x".repeat(29)
    )));
    assert!(has_illustration_credential_token(&format!(
        "AIza{}",
        "x".repeat(30)
    )));
    assert!(!has_illustration_credential_token("eyJ.a.b"));
    assert!(!has_illustration_credential_token("eyJa..b"));
    assert!(!has_illustration_credential_token("eyJa.b."));
    assert!(has_illustration_credential_token("eyJa.b.c"));
}
