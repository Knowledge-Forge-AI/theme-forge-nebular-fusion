//! Finds the ImageMagick 7 install WebP export uses, and remembers the one
//! the user chose. Nebular doesn't bundle ImageMagick; see
//! docs/specs/maintained-studio-port.md, step 4.
//!
//! The path stays in the host: the page only learns whether export can run,
//! the version, and why not.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use serde::{Deserialize, Serialize};

use crate::errors::{StudioCommandError, StudioReasonCode, StudioResult};
use crate::scene::protocol_dto::{SceneWebpEncoderState, SceneWebpEncoderStatus};
use crate::scene::runner::SceneRunner;
use crate::scene::webp::{InspectedEncoder, Inspection};

const SETTINGS_SCHEMA: &str = "nebular-webp-encoder-v1";
const SETTINGS_FILE: &str = "webp-encoder.json";
const MAX_SETTINGS_BYTES: u64 = 8 * 1024;
const MAX_PATH_BYTES: usize = 4096;

/// Where ImageMagick 7 is usually installed: a path baked into this build
/// (nix-source builds pin their own), Homebrew on Apple silicon and Intel,
/// MacPorts, and the Linux system path.
fn usual_locations() -> Vec<PathBuf> {
    let mut locations = Vec::new();
    if let Some(pinned) = option_env!("NEBULAR_WEBP_MAGICK") {
        locations.push(PathBuf::from(pinned));
    }
    locations.extend(
        [
            "/opt/homebrew/bin/magick",
            "/usr/local/bin/magick",
            "/opt/local/bin/magick",
            "/usr/bin/magick",
        ]
        .map(PathBuf::from),
    );
    locations
}

const INSTALL_MESSAGE: &str = "WebP export needs ImageMagick 7. Install it (for example with \
`brew install imagemagick`), then check again, or choose your magick executable.";
const CHOSEN_MISSING_MESSAGE: &str =
    "The ImageMagick you chose is no longer there. Choose it again, or install ImageMagick 7.";
const UNSUPPORTED_MESSAGE: &str = "This build's Scene worker can't export WebP.";

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SettingsRecord {
    schema: String,
    path: String,
}

/// The encoder search result, kept until a choice or a failed encode.
#[derive(Debug, Clone, Default)]
pub(crate) struct EncoderSlot {
    found: Option<Found>,
}

#[derive(Debug, Clone)]
struct Found {
    status: SceneWebpEncoderStatus,
    encoder: Option<InspectedEncoder>,
}

impl EncoderSlot {
    /// Forgets the search result, so the next status looks again.
    pub(crate) fn forget(&mut self) {
        self.found = None;
    }

    pub(crate) fn encoder(&self) -> Option<&InspectedEncoder> {
        self.found.as_ref().and_then(|found| found.encoder.as_ref())
    }

    /// Returns the kept result, or searches: the saved choice first, then the
    /// usual locations.
    pub(crate) fn status(
        &mut self,
        runner: &SceneRunner,
        settings: Option<&Path>,
        cancel: &AtomicBool,
    ) -> SceneWebpEncoderStatus {
        if let Some(found) = &self.found {
            return found.status.clone();
        }
        let found = search(runner, settings, cancel);
        let status = found.status.clone();
        self.found = Some(found);
        status
    }

    /// Inspects the file the user picked. A usable install replaces the
    /// current one and is saved; anything else leaves both as they were.
    pub(crate) fn choose(
        &mut self,
        runner: &SceneRunner,
        settings: Option<&Path>,
        picked: &Path,
        cancel: &AtomicBool,
    ) -> StudioResult<SceneWebpEncoderStatus> {
        if !runner.webp_worker_available() {
            return Ok(status(
                SceneWebpEncoderState::Unsupported,
                false,
                None,
                UNSUPPORTED_MESSAGE,
            ));
        }
        let picked_text = picked
            .to_str()
            .filter(|text| picked.is_absolute() && text.len() <= MAX_PATH_BYTES)
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SelectionRejected))?;
        let Ok(resolved) = fs::canonicalize(picked) else {
            return Ok(status(
                SceneWebpEncoderState::Missing,
                true,
                None,
                CHOSEN_MISSING_MESSAGE,
            ));
        };
        let inspected = match runner.inspect_webp_encoder(&resolved, cancel)? {
            Inspection::Available(encoder) => encoder,
            Inspection::Unavailable(reason) | Inspection::Untrusted(reason) => {
                return Ok(status(SceneWebpEncoderState::Refused, true, None, &reason));
            }
        };
        if let Some(settings) = settings {
            save_choice(settings, picked_text)
                .map_err(|_| StudioCommandError::new(StudioReasonCode::DomainFailed))?;
        }
        let found = Found {
            status: status(
                SceneWebpEncoderState::Ready,
                true,
                Some(inspected.version.clone()),
                "",
            ),
            encoder: Some(inspected),
        };
        let result = found.status.clone();
        self.found = Some(found);
        Ok(result)
    }
}

fn status(
    state: SceneWebpEncoderState,
    chosen: bool,
    version: Option<String>,
    message: &str,
) -> SceneWebpEncoderStatus {
    SceneWebpEncoderStatus {
        state,
        chosen,
        version,
        message: (!message.is_empty()).then(|| message.to_owned()),
    }
}

fn search(runner: &SceneRunner, settings: Option<&Path>, cancel: &AtomicBool) -> Found {
    if !runner.webp_worker_available() {
        return Found {
            status: status(
                SceneWebpEncoderState::Unsupported,
                false,
                None,
                UNSUPPORTED_MESSAGE,
            ),
            encoder: None,
        };
    }
    let chosen = settings.and_then(read_choice);
    let mut candidates: Vec<(PathBuf, bool)> =
        chosen.iter().map(|path| (path.clone(), true)).collect();
    candidates.extend(usual_locations().into_iter().map(|path| (path, false)));

    let mut refusal: Option<(bool, String)> = None;
    for (candidate, is_chosen) in candidates {
        let Ok(resolved) = fs::canonicalize(&candidate) else {
            continue;
        };
        match runner.inspect_webp_encoder(&resolved, cancel) {
            Ok(Inspection::Available(encoder)) => {
                return Found {
                    status: status(
                        SceneWebpEncoderState::Ready,
                        is_chosen,
                        Some(encoder.version.clone()),
                        "",
                    ),
                    encoder: Some(encoder),
                };
            }
            Ok(Inspection::Unavailable(reason) | Inspection::Untrusted(reason)) => {
                refusal.get_or_insert((is_chosen, reason));
            }
            Err(_) => {
                refusal.get_or_insert((is_chosen, "ImageMagick could not be checked.".to_owned()));
            }
        }
    }
    let status = match (refusal, chosen.is_some()) {
        (Some((is_chosen, reason)), _) => {
            status(SceneWebpEncoderState::Refused, is_chosen, None, &reason)
        }
        (None, true) => status(
            SceneWebpEncoderState::Missing,
            true,
            None,
            CHOSEN_MISSING_MESSAGE,
        ),
        (None, false) => status(SceneWebpEncoderState::Missing, false, None, INSTALL_MESSAGE),
    };
    Found {
        status,
        encoder: None,
    }
}

fn read_choice(settings: &Path) -> Option<PathBuf> {
    let file = settings.join(SETTINGS_FILE);
    let metadata = fs::symlink_metadata(&file).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_SETTINGS_BYTES {
        return None;
    }
    let record: SettingsRecord = serde_json::from_slice(&fs::read(&file).ok()?).ok()?;
    let path = PathBuf::from(&record.path);
    (record.schema == SETTINGS_SCHEMA
        && path.is_absolute()
        && record.path.len() <= MAX_PATH_BYTES
        && path.file_name().and_then(|name| name.to_str()) == Some("magick"))
    .then_some(path)
}

fn save_choice(settings: &Path, path: &str) -> std::io::Result<()> {
    fs::create_dir_all(settings)?;
    let record = SettingsRecord {
        schema: SETTINGS_SCHEMA.to_owned(),
        path: path.to_owned(),
    };
    let bytes = serde_json::to_vec_pretty(&record).map_err(std::io::Error::other)?;
    let temporary = settings.join(format!(".{SETTINGS_FILE}.{}.tmp", std::process::id()));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&temporary, settings.join(SETTINGS_FILE))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_choice_round_trips_and_bad_records_are_ignored() -> std::io::Result<()> {
        let root =
            std::env::temp_dir().join(format!("nebular-webp-settings-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        assert_eq!(read_choice(&root), None);
        save_choice(&root, "/opt/homebrew/bin/magick")?;
        assert_eq!(
            read_choice(&root),
            Some(PathBuf::from("/opt/homebrew/bin/magick"))
        );
        save_choice(&root, "/opt/local/bin/magick")?;
        assert_eq!(
            read_choice(&root),
            Some(PathBuf::from("/opt/local/bin/magick"))
        );

        for invalid in [
            r#"{"schema":"nebular-webp-encoder-v1","path":"relative/magick"}"#,
            r#"{"schema":"nebular-webp-encoder-v1","path":"/usr/bin/convert"}"#,
            r#"{"schema":"other","path":"/usr/bin/magick"}"#,
            r#"{"schema":"nebular-webp-encoder-v1","path":"/usr/bin/magick","extra":1}"#,
            "not json",
        ] {
            fs::write(root.join(SETTINGS_FILE), invalid)?;
            assert_eq!(read_choice(&root), None, "{invalid}");
        }
        fs::write(root.join(SETTINGS_FILE), vec![b' '; 9 * 1024])?;
        assert_eq!(read_choice(&root), None);
        fs::remove_dir_all(&root)?;
        Ok(())
    }

    #[test]
    fn an_unverified_scene_payload_reports_webp_unsupported() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let runner = SceneRunner::new(
            crate::platform::prepared_runtime(root),
            root.join("missing-scene-payload/bin/scene-batch.js"),
        );
        let cancel = AtomicBool::new(false);
        let mut slot = EncoderSlot::default();
        let found = slot.status(&runner, None, &cancel);
        assert_eq!(found.state, SceneWebpEncoderState::Unsupported);
        assert!(slot.encoder().is_none());
        let chosen = slot.choose(&runner, None, Path::new("/usr/bin/magick"), &cancel);
        assert!(matches!(chosen, Ok(status) if status.state == SceneWebpEncoderState::Unsupported));
    }
}
