//! Independently compiled scene payload pins; no manifest self-authentication.
use std::collections::BTreeSet;
use std::fs;
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};

use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::errors::{StudioCommandError, StudioReasonCode, StudioResult};

/// The Scene worker's wire protocol. Only the dense worker exists: a binding
/// that names another protocol does not parse, and a Scene binding that names
/// none is refused by `verify`.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum SceneWireProtocol {
    DenseFrameV1,
}

#[derive(Deserialize)]
struct Binding {
    // Scene bindings name their wire protocol; the Loom binding names none.
    #[serde(default, rename = "wireProtocol")]
    wire_protocol: Option<SceneWireProtocol>,
    node: Runtime,
    files: Vec<Member>,
}
#[derive(Deserialize)]
struct Runtime {
    sha256: String,
    bytes: u64,
}
#[derive(Deserialize)]
struct Member {
    path: String,
    sha256: String,
    bytes: u64,
}

fn invalid() -> StudioCommandError {
    StudioCommandError::new(StudioReasonCode::SidecarArtifactUnavailable)
}

fn authenticate_file(path: &Path, bytes: u64, digest: &str) -> StudioResult<()> {
    let before = fs::symlink_metadata(path).map_err(|_| invalid())?;
    if !before.is_file() || before.file_type().is_symlink() || before.len() != bytes {
        return Err(invalid());
    }
    let mut file = fs::File::open(path).map_err(|_| invalid())?;
    let opened = file.metadata().map_err(|_| invalid())?;
    if (before.dev(), before.ino(), before.len()) != (opened.dev(), opened.ino(), opened.len()) {
        return Err(invalid());
    }
    let mut hasher = Sha256::new();
    let count =
        std::io::copy(&mut file.by_ref().take(bytes + 1), &mut hasher).map_err(|_| invalid())?;
    let after = fs::symlink_metadata(path).map_err(|_| invalid())?;
    if (after.dev(), after.ino(), after.len()) != (opened.dev(), opened.ino(), opened.len())
        || count != bytes
        || !after.is_file()
        || after.file_type().is_symlink()
        || before.modified().ok() != after.modified().ok()
        || format!("{:x}", hasher.finalize()) != digest
    {
        return Err(invalid());
    }
    Ok(())
}

fn inventory(root: &Path, directory: &Path, files: &mut BTreeSet<String>) -> StudioResult<()> {
    inventory_bounded(root, directory, files, 256)
}

fn inventory_bounded(
    root: &Path,
    directory: &Path,
    files: &mut BTreeSet<String>,
    limit: usize,
) -> StudioResult<()> {
    if files.len() > limit {
        return Err(invalid());
    }
    for entry in fs::read_dir(directory).map_err(|_| invalid())? {
        let entry = entry.map_err(|_| invalid())?;
        let kind = entry.file_type().map_err(|_| invalid())?;
        let path = entry.path();
        if kind.is_dir() {
            inventory_bounded(root, &path, files, limit)?;
        } else if kind.is_file() {
            let name = path
                .strip_prefix(root)
                .map_err(|_| invalid())?
                .to_str()
                .ok_or_else(invalid)?
                .to_owned();
            files.insert(name);
        } else {
            return Err(invalid());
        }
    }
    Ok(())
}

#[cfg(nebular_source_build)]
#[derive(Deserialize)]
struct SourceBuildPins {
    scene: Binding,
    loom: Binding,
}

#[cfg(nebular_source_build)]
static SOURCE_PINS_JSON: &str = include_str!(concat!(env!("OUT_DIR"), "/source-build-pins.json"));

#[cfg(nebular_source_build)]
fn scene_binding() -> StudioResult<Binding> {
    let pins: SourceBuildPins = serde_json::from_str(SOURCE_PINS_JSON).map_err(|_| invalid())?;
    Ok(pins.scene)
}

// Tarball builds: the maintained protocol bindings pin the payload files, and the runtime pin is the
// embedded Node that the prepared sidecar payload records for this build target (build.rs). Without a
// prepared payload the protocol binding's own runtime pin applies.
#[cfg(all(not(nebular_source_build), nebular_runtime_pin))]
static RUNTIME_PIN_JSON: &str = include_str!(concat!(env!("OUT_DIR"), "/runtime-pin.json"));

#[cfg(all(not(nebular_source_build), nebular_runtime_pin))]
fn target_runtime(binding: Binding) -> StudioResult<Binding> {
    let node: Runtime = serde_json::from_str(RUNTIME_PIN_JSON).map_err(|_| invalid())?;
    Ok(Binding {
        node,
        files: binding.files,
        wire_protocol: binding.wire_protocol,
    })
}

#[cfg(all(not(nebular_source_build), not(nebular_runtime_pin)))]
fn target_runtime(binding: Binding) -> StudioResult<Binding> {
    Ok(binding)
}

// An archive build for a target without a committed dense binding has no Scene
// worker: the workbench reports the artifact unavailable, as for an absent payload.
#[cfg(all(not(nebular_source_build), not(nebular_release_scene)))]
fn scene_binding() -> StudioResult<Binding> {
    Err(invalid())
}

// Release builds for a target with a committed dense binding ship the dense
// worker; build.rs copies that binding for the build target.
#[cfg(all(not(nebular_source_build), nebular_release_scene))]
static RELEASE_SCENE_BINDING_JSON: &str =
    include_str!(concat!(env!("OUT_DIR"), "/release-scene-binding.json"));

#[cfg(all(not(nebular_source_build), nebular_release_scene))]
fn scene_binding() -> StudioResult<Binding> {
    target_runtime(serde_json::from_str(RELEASE_SCENE_BINDING_JSON).map_err(|_| invalid())?)
}

#[cfg(nebular_source_build)]
fn loom_binding() -> StudioResult<Binding> {
    let pins: SourceBuildPins = serde_json::from_str(SOURCE_PINS_JSON).map_err(|_| invalid())?;
    Ok(pins.loom)
}

#[cfg(not(nebular_source_build))]
fn loom_binding() -> StudioResult<Binding> {
    target_runtime(
        serde_json::from_str(include_str!(
            "../../../protocol/theme-lab-v2/payload-binding.json"
        ))
        .map_err(|_| invalid())?,
    )
}

pub(crate) fn verify(node: &Path, adapter: &Path) -> StudioResult<SceneWireProtocol> {
    let binding: Binding = scene_binding()?;
    let wire_protocol = binding.wire_protocol.ok_or_else(invalid)?;
    let root = adapter
        .parent()
        .and_then(Path::parent)
        .ok_or_else(invalid)?;
    if adapter != root.join("bin/scene-batch.js") {
        return Err(invalid());
    }
    for ancestor in root.ancestors() {
        let meta = fs::symlink_metadata(ancestor).map_err(|_| invalid())?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err(invalid());
        }
    }
    authenticate_file(node, binding.node.bytes, &binding.node.sha256)?;
    let mut actual = BTreeSet::new();
    inventory(root, root, &mut actual)?;
    let expected: BTreeSet<_> = binding.files.iter().map(|m| m.path.clone()).collect();
    if actual != expected || expected.len() != binding.files.len() {
        return Err(invalid());
    }
    for member in binding.files {
        if member.bytes > 8 * 1024 * 1024
            || Path::new(&member.path)
                .components()
                .any(|p| !matches!(p, Component::Normal(_)))
        {
            return Err(invalid());
        }
        authenticate_file(&root.join(member.path), member.bytes, &member.sha256)?;
    }
    Ok(wire_protocol)
}

/// The WebP helper in a verified framed Scene payload. A binding without the
/// helper reports the capability unavailable.
pub(crate) fn authenticate_webp_worker(node: &Path, adapter: &Path) -> StudioResult<PathBuf> {
    const MEMBER: &str = "bin/scene-webp-worker.mjs";
    verify(node, adapter)?;
    if !scene_binding()?
        .files
        .iter()
        .any(|file| file.path == MEMBER)
    {
        return Err(StudioCommandError::new(
            StudioReasonCode::SidecarArtifactUnavailable,
        ));
    }
    let root = adapter
        .parent()
        .and_then(Path::parent)
        .ok_or_else(invalid)?;
    Ok(root.join(MEMBER))
}

pub(crate) const THEME_ADAPTER_BYTES: &[u8] =
    include_bytes!("../../loom-adapter/theme-adapter.mjs");

pub(crate) fn authenticate_theme_adapter(path: &Path) -> StudioResult<()> {
    for ancestor in path.ancestors().skip(1) {
        let meta = fs::symlink_metadata(ancestor).map_err(|_| invalid())?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err(invalid());
        }
    }
    let digest = format!("{:x}", Sha256::digest(THEME_ADAPTER_BYTES));
    authenticate_file(path, THEME_ADAPTER_BYTES.len() as u64, &digest)
}

/// Authenticate the separately pinned Loom payload without requiring Burst resources.
pub(crate) fn authenticate_theme_payload(node: &Path, adapter: &Path) -> StudioResult<()> {
    let binding: Binding = loom_binding()?;
    let root = adapter
        .parent()
        .and_then(Path::parent)
        .ok_or_else(invalid)?;
    if adapter != root.join("bin/tfsl-batch.js") {
        return Err(invalid());
    }
    for ancestor in root.ancestors() {
        let meta = fs::symlink_metadata(ancestor).map_err(|_| invalid())?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err(invalid());
        }
    }
    authenticate_file(node, binding.node.bytes, &binding.node.sha256)?;
    // Check the fixed package inventory, including declarations and non-executable resources.
    let mut actual = BTreeSet::new();
    inventory_bounded(root, root, &mut actual, 512)?;
    let expected: BTreeSet<_> = binding.files.iter().map(|m| m.path.clone()).collect();
    if actual != expected || expected.len() != binding.files.len() {
        return Err(invalid());
    }
    for member in binding.files {
        if member.bytes > 8 * 1024 * 1024
            || Path::new(&member.path)
                .components()
                .any(|p| !matches!(p, Component::Normal(_)))
        {
            return Err(invalid());
        }
        authenticate_file(&root.join(member.path), member.bytes, &member.sha256)?;
    }
    Ok(())
}
