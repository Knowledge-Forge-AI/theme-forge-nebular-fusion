use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[cfg(test)]
pub(crate) static DISTRIBUTION_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

use crate::sidecar::framing::validate_strict_object;

use crate::platform::O_NOFOLLOW;
const MAX_AGGREGATE_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_FILES: usize = 10_000;
const MAX_MANIFEST_BYTES: u64 = 2 * 1024 * 1024;
const MAX_PATH_BYTES: usize = 512;
const RASTER_PACKAGE_PATH: &str = "node_modules/@knowledge-forge-ai/tfsb-raster-resvg/package.json";
const WASM_PATH: &str = "node_modules/@resvg/resvg-wasm/index_bg.wasm";
const ENTRYPOINT: &str = "dist/service-protocol/server-cli.js";

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    core: CoreIdentity,
    entrypoint: String,
    files: Vec<ManifestFile>,
    manifest_digest: String,
    native: NativeIdentity,
    protocol: BTreeMap<String, ProtocolIdentity>,
    raster: RasterIdentity,
    resvg: ResvgIdentity,
    runtime: RuntimeIdentity,
    runtime_kind: String,
    schema: String,
    schema_version: u8,
    source: SourceIdentity,
    target: String,
    totals: Totals,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct CoreIdentity {
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tarball: Option<TarballIdentity>,
    version: String,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct TarballIdentity {
    sha1: String,
    sha256: String,
    size: u64,
    sri: String,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimeIdentity {
    mode: u32,
    sha256: String,
    size: u64,
    target: String,
    v8: String,
    version: String,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SourceIdentity {
    actual_input_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_commit: Option<String>,
    model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_candidate: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProtocolIdentity {
    inventory_sha256: String,
    requests_sha256: String,
    results_sha256: String,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct NativeIdentity {
    abi: u8,
    backend: String,
    sha256: String,
    size: u64,
    target: String,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RasterIdentity {
    name: String,
    package_json_sha256: String,
    version: String,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResvgIdentity {
    name: String,
    version: String,
    wasm_sha256: String,
    wasm_size: u64,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct ManifestFile {
    mode: u32,
    path: String,
    sha256: String,
    size: u64,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Totals {
    bytes: u64,
    file_count: usize,
    inventory_digest: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ActualInputIdentity<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    core_tarball: Option<&'a TarballIdentity>,
    files: &'a [ManifestFile],
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileIdentity {
    device: u64,
    inode: u64,
    length: u64,
    mode: u32,
    modified_seconds: i64,
    modified_nanoseconds: i64,
}

impl FileIdentity {
    fn from(metadata: &fs::Metadata) -> Self {
        Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            length: metadata.len(),
            mode: metadata.mode(),
            modified_seconds: metadata.mtime(),
            modified_nanoseconds: metadata.mtime_nsec(),
        }
    }
}

#[derive(Debug)]
struct RetainedFile {
    path: PathBuf,
    file: File,
    identity: FileIdentity,
    sha256: String,
}

#[derive(Debug)]
struct RetainedDirectory {
    path: PathBuf,
    file: File,
    identity: FileIdentity,
}

#[derive(Debug)]
struct TreeInventory {
    files: Vec<CurrentFile>,
    directories: Vec<RetainedDirectory>,
}

#[derive(Debug, PartialEq, Eq)]
struct CurrentFile {
    path: PathBuf,
    identity: FileIdentity,
    sha256: String,
}

#[derive(Debug, PartialEq, Eq)]
struct CurrentDirectory {
    path: PathBuf,
    identity: FileIdentity,
}

#[derive(Debug)]
struct CurrentTree {
    files: Vec<CurrentFile>,
    directories: Vec<CurrentDirectory>,
}

#[derive(Debug)]
pub(crate) struct VerifiedDistribution {
    pub(crate) binary: PathBuf,
    pub(crate) payload: PathBuf,
    pub(crate) manifest_digest: String,
    runtime: RetainedFile,
    payload_root: File,
    payload_root_identity: FileIdentity,
    files: Vec<CurrentFile>,
    directories: Vec<RetainedDirectory>,
    manifest: RetainedFile,
}

fn open_nofollow(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(O_NOFOLLOW)
        .open(path)
}

fn named_identity(path: &Path, regular: bool, maximum: u64) -> io::Result<FileIdentity> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink()
        || (regular && !metadata.is_file())
        || (!regular && !metadata.is_dir())
        || metadata.len() > maximum
    {
        return Err(io::Error::other("distribution object identity"));
    }
    Ok(FileIdentity::from(&metadata))
}

fn open_directory(path: &Path) -> io::Result<(File, FileIdentity)> {
    let before = named_identity(path, false, u64::MAX)?;
    let file = open_nofollow(path)?;
    let opened = FileIdentity::from(&file.metadata()?);
    let after = named_identity(path, false, u64::MAX)?;
    if before != opened || opened != after {
        return Err(io::Error::other("distribution directory changed"));
    }
    Ok((file, opened))
}

fn open_retained(path: &Path, maximum: u64) -> io::Result<RetainedFile> {
    let before = named_identity(path, true, maximum)?;
    let mut file = open_nofollow(path)?;
    let opened = FileIdentity::from(&file.metadata()?);
    if before != opened {
        return Err(io::Error::other("distribution file changed before read"));
    }
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let post_read = FileIdentity::from(&file.metadata()?);
    let final_named = named_identity(path, true, maximum)?;
    if opened != post_read || post_read != final_named {
        return Err(io::Error::other("distribution file changed during read"));
    }
    file.seek(SeekFrom::Start(0))?;
    Ok(RetainedFile {
        path: path.to_path_buf(),
        file,
        identity: opened,
        sha256: format!("{:x}", hasher.finalize()),
    })
}

impl RetainedFile {
    fn revalidate_named(&self, maximum: u64) -> io::Result<()> {
        let current = open_retained(&self.path, maximum)?;
        if self.identity != current.identity || self.sha256 != current.sha256 {
            return Err(io::Error::other(
                "distribution file changed after verification",
            ));
        }
        Ok(())
    }
}

impl RetainedDirectory {
    fn revalidate_named(&self) -> io::Result<()> {
        let (current, identity) = open_directory(&self.path)?;
        if self.identity != identity || FileIdentity::from(&self.file.metadata()?) != self.identity
        {
            return Err(io::Error::other(
                "distribution directory changed after verification",
            ));
        }
        drop(current);
        Ok(())
    }
}

fn safe_relative(path: &str) -> bool {
    if path.is_empty() || path.len() > MAX_PATH_BYTES || !path.is_ascii() || path.contains('\\') {
        return false;
    }
    let candidate = Path::new(path);
    if candidate.is_absolute() {
        return false;
    }
    candidate.components().all(|component| match component {
        Component::Normal(value) => {
            let text = value.to_string_lossy();
            !text.is_empty()
                && text != "."
                && text != ".."
                && text.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric()
                        || matches!(byte, b'/' | b'.' | b'_' | b'-' | b'@' | b'+')
                })
        }
        _ => false,
    })
}

fn enumerate(root: &Path) -> io::Result<TreeInventory> {
    fn visit(
        root: &Path,
        directory: &Path,
        files: &mut Vec<CurrentFile>,
        directories: &mut Vec<RetainedDirectory>,
    ) -> io::Result<()> {
        let (directory_file, before) = open_directory(directory)?;
        let mut entries = fs::read_dir(directory)?.collect::<Result<Vec<_>, _>>()?;
        entries.sort_by_key(fs::DirEntry::file_name);
        let mut names = BTreeSet::new();
        for entry in entries {
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| io::Error::other("non-UTF-8 distribution name"))?;
            if !name.is_ascii() || !names.insert(name.to_ascii_lowercase()) {
                return Err(io::Error::other("distribution name collision"));
            }
            let path = entry.path();
            let kind = fs::symlink_metadata(&path)?.file_type();
            if kind.is_symlink() {
                return Err(io::Error::other("distribution symlink"));
            }
            if kind.is_dir() {
                visit(root, &path, files, directories)?;
            } else if kind.is_file() {
                let relative = path
                    .strip_prefix(root)
                    .map_err(|_| io::Error::other("distribution path escape"))?
                    .to_string_lossy()
                    .replace('\\', "/");
                if relative != "manifest.json" {
                    if files.len() >= MAX_FILES {
                        return Err(io::Error::other("distribution file count"));
                    }
                    let retained = open_retained(&path, MAX_FILE_BYTES)?;
                    files.push(CurrentFile {
                        path,
                        identity: retained.identity,
                        sha256: retained.sha256,
                    });
                }
            } else {
                return Err(io::Error::other("distribution special file"));
            }
        }
        if before != named_identity(directory, false, u64::MAX)? {
            return Err(io::Error::other(
                "distribution directory changed during enumeration",
            ));
        }
        if directory != root {
            if directories.len() >= MAX_FILES {
                return Err(io::Error::other("distribution directory count"));
            }
            directories.push(RetainedDirectory {
                path: directory.to_path_buf(),
                file: directory_file,
                identity: before,
            });
        }
        Ok(())
    }
    let mut files = Vec::new();
    let mut directories = Vec::new();
    visit(root, root, &mut files, &mut directories)?;
    files.sort_by(|left, right| left.path.cmp(&right.path));
    directories.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(TreeInventory { files, directories })
}

fn snapshot_tree(root: &Path) -> io::Result<CurrentTree> {
    fn visit(
        root: &Path,
        directory: &Path,
        files: &mut Vec<CurrentFile>,
        directories: &mut Vec<CurrentDirectory>,
    ) -> io::Result<()> {
        let (directory_file, before) = open_directory(directory)?;
        let mut entries = fs::read_dir(directory)?.collect::<Result<Vec<_>, _>>()?;
        entries.sort_by_key(fs::DirEntry::file_name);
        let mut names = BTreeSet::new();
        for entry in entries {
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| io::Error::other("non-UTF-8 distribution name"))?;
            if !name.is_ascii() || !names.insert(name.to_ascii_lowercase()) {
                return Err(io::Error::other("distribution name collision"));
            }
            let path = entry.path();
            let kind = fs::symlink_metadata(&path)?.file_type();
            if kind.is_symlink() {
                return Err(io::Error::other("distribution symlink"));
            }
            if kind.is_dir() {
                visit(root, &path, files, directories)?;
            } else if kind.is_file() {
                let relative = path
                    .strip_prefix(root)
                    .map_err(|_| io::Error::other("distribution path escape"))?
                    .to_string_lossy()
                    .replace('\\', "/");
                if relative != "manifest.json" {
                    if files.len() >= MAX_FILES {
                        return Err(io::Error::other("distribution file count"));
                    }
                    let retained = open_retained(&path, MAX_FILE_BYTES)?;
                    files.push(CurrentFile {
                        path,
                        identity: retained.identity,
                        sha256: retained.sha256,
                    });
                }
            } else {
                return Err(io::Error::other("distribution special file"));
            }
        }
        if before != named_identity(directory, false, u64::MAX)? {
            return Err(io::Error::other(
                "distribution directory changed during enumeration",
            ));
        }
        if directory != root {
            if directories.len() >= MAX_FILES {
                return Err(io::Error::other("distribution directory count"));
            }
            directories.push(CurrentDirectory {
                path: directory.to_path_buf(),
                identity: before,
            });
        }
        drop(directory_file);
        Ok(())
    }
    let mut files = Vec::new();
    let mut directories = Vec::new();
    visit(root, root, &mut files, &mut directories)?;
    files.sort_by(|left, right| left.path.cmp(&right.path));
    directories.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(CurrentTree { files, directories })
}

fn verify_self_digest(raw: &str, digest: &str) -> bool {
    if !valid_hex(digest, 64) {
        return false;
    }
    let needle = format!("\"manifestDigest\":\"{digest}\",");
    if raw.matches(&needle).count() != 1 {
        return false;
    }
    let unsigned = raw.replacen(&needle, "", 1);
    format!("{:x}", Sha256::digest(unsigned.as_bytes())) == digest
}

fn valid_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

#[cfg(not(nebular_source_build))]
fn valid_sri(value: &str) -> bool {
    let Some(encoded) = value.strip_prefix("sha512-") else {
        return false;
    };
    !encoded.is_empty()
        && encoded.len() <= 128
        && encoded
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
        && !encoded.trim_end_matches('=').contains('=')
}

fn required<'a>(
    files: &'a BTreeMap<&str, &'a ManifestFile>,
    path: &str,
) -> io::Result<&'a ManifestFile> {
    files
        .get(path)
        .copied()
        .ok_or_else(|| io::Error::other("required payload file"))
}

fn protocol_file(version: &str, kind: &str) -> String {
    let suffix = match version {
        "1.0" => "",
        "1.1" => "-1.1",
        "1.2" => "-1.2",
        "1.3" => "-1.3",
        _ => return String::new(),
    };
    let schema = if kind == "inventory" { "" } else { ".schema" };
    format!("protocol/tfsb-studio-v1/{kind}{suffix}{schema}.json")
}

fn native_path_for_target(target: &str) -> io::Result<String> {
    let addon = match target {
        "aarch64-apple-darwin" => "darwin-arm64",
        "aarch64-unknown-linux-gnu" => "linux-arm64-gnu",
        "x86_64-unknown-linux-gnu" => "linux-x64-gnu",
        _ => return Err(io::Error::other("unsupported target triple")),
    };
    Ok(format!(
        "native/directory-snapshot/prebuilds/{addon}/native-addon-posix-openat-v1.node"
    ))
}

/// Reviewed closed-input identities per build target. The runtime is the official Node 22.23.5
/// executable of the embedded runtime authority (tools/node-runtime-authority.mjs); the native addon
/// is the prebuild shipped in the authenticated Stellar Burst 0.6.1 core package. A binary accepts only
/// a payload prepared for the target it was compiled for.
#[cfg(not(nebular_source_build))]
struct ClosedInputPins {
    target: &'static str,
    runtime_sha256: &'static str,
    runtime_size: u64,
    native_sha256: &'static str,
    native_size: u64,
}

#[cfg(not(nebular_source_build))]
const CLOSED_INPUT_PINS: [ClosedInputPins; 3] = [
    ClosedInputPins {
        target: "aarch64-apple-darwin",
        runtime_sha256: "ff9365ccf73e95b7ac69867418124973addde63043650c0db96bd6a722c53cd8",
        runtime_size: 113_024_160,
        native_sha256: "2f842ce43f62c76b04884a92980037067c8e55dfd183c86e788f1c3ac8a533c8",
        native_size: 53_344,
    },
    ClosedInputPins {
        target: "aarch64-unknown-linux-gnu",
        runtime_sha256: "bb71f797d1b3d156d012c59b152c413cf7d4940156cafcde28f1731201ceaf1c",
        runtime_size: 122_295_568,
        native_sha256: "67fb6b85f339a7c2f43ababa20434b26a3ea9bb65b17e70257a03c07810beb79",
        native_size: 73_336,
    },
    ClosedInputPins {
        target: "x86_64-unknown-linux-gnu",
        runtime_sha256: "2f822d544601dfff107f57d945b649d15c5bf6302595735a6bd9cdc7ee9669bd",
        runtime_size: 124_909_296,
        native_sha256: "a2999fc9ac1b1f0a31600595f7069e10aadb032f01059b4d7e64ed80cd8a38a8",
        native_size: 27_240,
    },
];

#[cfg(not(nebular_source_build))]
const COMPILED_TARGET: &str = if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    "aarch64-apple-darwin"
} else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
    "aarch64-unknown-linux-gnu"
} else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
    "x86_64-unknown-linux-gnu"
} else {
    "unsupported"
};

#[cfg(not(nebular_source_build))]
fn closed_input_pins(target: &str) -> io::Result<&'static ClosedInputPins> {
    CLOSED_INPUT_PINS
        .iter()
        .find(|pins| pins.target == target)
        .ok_or_else(|| io::Error::other("manifest identity"))
}

#[cfg(nebular_source_build)]
static SOURCE_PINS_JSON: &str = include_str!(concat!(env!("OUT_DIR"), "/source-build-pins.json"));

#[cfg(nebular_source_build)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code)]
struct CompiledPins {
    source_candidate: String,
    target: String,
    sidecar_manifest: Manifest,
    scene: PinnedSceneBinding,
    loom: PinnedLoomBinding,
}

#[cfg(nebular_source_build)]
#[derive(Debug, Deserialize)]
#[serde(tag = "schema", deny_unknown_fields)]
enum PinnedSceneBinding {
    #[serde(rename = "tfsb.nebular-scene-binding-v1")]
    Stock(PinnedStockSceneBinding),
    #[serde(rename = "tfsb.nebular-framed-scene-binding-v1")]
    Framed(PinnedFramedSceneBinding),
}

#[cfg(nebular_source_build)]
impl PinnedSceneBinding {
    fn node(&self) -> &PinnedSceneRuntimeIdentity {
        match self {
            Self::Stock(binding) => &binding.node,
            Self::Framed(binding) => &binding.node,
        }
    }
}

#[cfg(nebular_source_build)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code)]
struct PinnedStockSceneBinding {
    engine_schema: String,
    capability: String,
    compatibility: u64,
    compiler_level: u64,
    metadata_version: String,
    sha256: String,
    bytes: u64,
    source_tree_digest: String,
    source_identity: String,
    runtime: PinnedSceneRuntimeIdentity,
    node: PinnedSceneRuntimeIdentity,
    adapter_sha256: String,
    files: Vec<PinnedFileRecord>,
    inventory: Vec<PinnedFileRecord>,
    file_count: u64,
}

#[cfg(nebular_source_build)]
#[derive(Debug, Deserialize)]
enum PinnedFramedWireProtocol {
    #[serde(rename = "dense-frame-v1")]
    DenseFrameV1,
}

#[cfg(nebular_source_build)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code)]
struct PinnedFramedSceneBinding {
    wire_protocol: PinnedFramedWireProtocol,
    source_identity: String,
    manifest_sha256: String,
    core_archive_sha256: String,
    node: PinnedSceneRuntimeIdentity,
    runtime: PinnedSceneRuntimeIdentity,
    adapter_sha256: String,
    files: Vec<PinnedFileRecord>,
    inventory: Vec<PinnedFileRecord>,
    file_count: u64,
    bytes: u64,
    sha256: String,
}

#[cfg(nebular_source_build)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code)]
struct PinnedLoomBinding {
    node: PinnedRuntimeIdentity,
    files: Vec<PinnedFileRecord>,
}

#[cfg(nebular_source_build)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code)]
struct PinnedSceneRuntimeIdentity {
    version: String,
    target: String,
    sha256: String,
    bytes: u64,
}

#[cfg(nebular_source_build)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code)]
struct PinnedRuntimeIdentity {
    sha256: String,
    bytes: u64,
}

#[cfg(nebular_source_build)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code)]
struct PinnedFileRecord {
    path: String,
    sha256: String,
    bytes: u64,
}

fn verify_manifest(
    manifest: &Manifest,
    raw: &str,
    actual: &[CurrentFile],
    root: &Path,
) -> io::Result<()> {
    if serde_json::to_string(manifest).map_err(|_| io::Error::other("manifest serialization"))?
        != raw
        || !verify_self_digest(raw, &manifest.manifest_digest)
        || manifest.schema != "tfsb.studio-sidecar-distribution"
        || manifest.entrypoint != ENTRYPOINT
        || manifest.runtime_kind != "node-runtime-payload-v1"
        || manifest.core.name != "@knowledge-forge-ai/theme-forge-stellar-burst"
        || (manifest.core.version != "0.5.0"
            && manifest.core.version != "0.6.1"
            && manifest.core.version != "0.7.0"
            && manifest.core.version != "0.8.0")
        || !valid_hex(&manifest.source.actual_input_digest, 64)
    {
        return Err(io::Error::other("manifest identity"));
    }

    #[cfg(nebular_source_build)]
    {
        if manifest.schema_version != 2
            || manifest.source.model != "source-candidate-v2"
            || manifest.source.base_commit.is_some()
            || manifest.core.tarball.is_some()
            || manifest.runtime.target != manifest.target
            || manifest.native.target != manifest.target
            || manifest.native.backend != "native-addon-posix-openat-v1"
            || manifest.native.abi != 1
            || manifest.runtime.mode != 0o755
            || (manifest.core.version != "0.6.1"
                && manifest.core.version != "0.7.0"
                && manifest.core.version != "0.8.0")
        {
            return Err(io::Error::other("manifest identity"));
        }
        let pins: CompiledPins = serde_json::from_str(SOURCE_PINS_JSON)
            .map_err(|_| io::Error::other("compiled pins deserialization"))?;
        if !valid_hex(&pins.source_candidate, 64)
            || manifest.source.source_candidate.as_deref() != Some(&pins.source_candidate)
            || manifest.target != pins.target
            || manifest != &pins.sidecar_manifest
            || pins.scene.node().sha256 != manifest.runtime.sha256
            || pins.scene.node().bytes != manifest.runtime.size
            || pins.loom.node.sha256 != manifest.runtime.sha256
            || pins.loom.node.bytes != manifest.runtime.size
        {
            return Err(io::Error::other(
                "manifest does not match compiled source pins",
            ));
        }
    }

    #[cfg(not(nebular_source_build))]
    {
        let pins = closed_input_pins(COMPILED_TARGET)?;
        if manifest.schema_version != 1
            || manifest.target != pins.target
            || manifest.source.model != "closed-input-digest-v1"
            || manifest.source.source_candidate.is_some()
            || manifest
                .source
                .base_commit
                .as_ref()
                .is_none_or(|c| !valid_hex(c, 40))
        {
            return Err(io::Error::other("manifest identity"));
        }
        let tarball = manifest
            .core
            .tarball
            .as_ref()
            .ok_or_else(|| io::Error::other("manifest core tarball"))?;
        if !valid_hex(&tarball.sha1, 40)
            || !valid_hex(&tarball.sha256, 64)
            || tarball.size > MAX_FILE_BYTES
            || !valid_sri(&tarball.sri)
            || manifest.runtime.version != "22.23.5"
            || manifest.runtime.v8 != "12.4.254.21-node.57"
            || manifest.runtime.target != pins.target
            || manifest.runtime.mode != 0o755
            || manifest.runtime.sha256 != pins.runtime_sha256
            || manifest.runtime.size != pins.runtime_size
            || manifest.native.backend != "native-addon-posix-openat-v1"
            || manifest.native.abi != 1
            || manifest.native.target != pins.target
            || manifest.native.sha256 != pins.native_sha256
            || manifest.native.size != pins.native_size
            || manifest.raster.name != "@knowledge-forge-ai/tfsb-raster-resvg"
            || manifest.raster.version != "0.0.0-tfsb47f"
            || manifest.raster.package_json_sha256
                != "14b741e56d9823f82318e8a9d062a02884258eccfae6266138be2a6aaf9acd12"
            || manifest.resvg.name != "@resvg/resvg-wasm"
            || manifest.resvg.version != "2.6.2"
            || manifest.resvg.wasm_sha256
                != "22bf6e9f9a100d972da0411a69c5ba504367fc1fa87b3b64e3f35e53926d2d70"
            || manifest.resvg.wasm_size != 2_478_606
        {
            return Err(io::Error::other("manifest nested identity"));
        }
    }

    if manifest.files.len() > MAX_FILES || manifest.files.len() != actual.len() {
        return Err(io::Error::other("payload file count"));
    }
    let mut by_path = BTreeMap::new();
    let mut collision = BTreeSet::new();
    let mut total = 0_u64;
    let mut previous = None;
    for expected in &manifest.files {
        if !safe_relative(&expected.path)
            || !valid_hex(&expected.sha256, 64)
            || expected.size > MAX_FILE_BYTES
            || previous.is_some_and(|value: &str| value >= expected.path.as_str())
            || !collision.insert(expected.path.to_ascii_lowercase())
        {
            return Err(io::Error::other("manifest file record"));
        }
        previous = Some(&expected.path);
        total = total
            .checked_add(expected.size)
            .filter(|value| *value <= MAX_AGGREGATE_BYTES)
            .ok_or_else(|| io::Error::other("payload aggregate size"))?;
        by_path.insert(expected.path.as_str(), expected);
    }
    for retained in actual {
        let relative = retained
            .path
            .strip_prefix(root)
            .map_err(|_| io::Error::other("payload path escape"))?
            .to_string_lossy()
            .replace('\\', "/");
        let expected = required(&by_path, &relative)?;
        if retained.sha256 != expected.sha256
            || retained.identity.length != expected.size
            || !installed_mode_matches(retained.identity.mode & 0o777, expected.mode)
        {
            return Err(io::Error::other("payload identity"));
        }
    }
    let inventory = serde_json::to_string(&manifest.files)
        .map_err(|_| io::Error::other("payload inventory serialization"))?;
    let actual_input = serde_json::to_string(&ActualInputIdentity {
        core_tarball: manifest.core.tarball.as_ref(),
        files: &manifest.files,
    })
    .map_err(|_| io::Error::other("actual input serialization"))?;
    if manifest.totals.file_count != manifest.files.len()
        || manifest.totals.bytes != total
        || manifest.totals.inventory_digest != format!("{:x}", Sha256::digest(inventory.as_bytes()))
        || manifest.source.actual_input_digest
            != format!("{:x}", Sha256::digest(actual_input.as_bytes()))
    {
        return Err(io::Error::other("payload totals"));
    }
    let native_path = native_path_for_target(&manifest.target)?;
    let native = required(&by_path, &native_path)?;
    let raster = required(&by_path, RASTER_PACKAGE_PATH)?;
    let wasm = required(&by_path, WASM_PATH)?;
    required(&by_path, ENTRYPOINT)?;
    if native.sha256 != manifest.native.sha256
        || native.size != manifest.native.size
        || raster.sha256 != manifest.raster.package_json_sha256
        || wasm.sha256 != manifest.resvg.wasm_sha256
        || wasm.size != manifest.resvg.wasm_size
    {
        return Err(io::Error::other("manifest consequence identity"));
    }
    // A payload carries either the legacy 1.0-1.2 schemas or 1.0-1.3; Studio
    // only offers the illustration panel when the sidecar negotiates 1.3.
    let expected_protocol: &[(&str, &str, &str, &str)] = match manifest.protocol.len() {
        3 => &[
            (
                "1.0",
                "96fdbcf0c56c1890d44363c34c80d8dacfccb37196de8050ab2d1afc7a3e0f70",
                "5fa687ed6434b4f0ec6288bf4285f4109ab63afe55e2235d52f04f8ed77a8827",
                "5b8f0f057d0dbcabf1b5d83765e476baececd5e7cdb5696bfcb1ac1826f84ff1",
            ),
            (
                "1.1",
                "9d58e954e62169e87648814372a381653e9e69df5a0ce722251e6e46951dfe8a",
                "b5a10078862c8e03e951a67a8e7cd125c5d4d23619c3d32a9fb41a762629d54f",
                "dee9513c61ed767e260d6dd16a13420c26f745850c7a6055cf6213e52571be60",
            ),
            (
                "1.2",
                "b620544ad644a7293313212a9585cd9e07af93608f2beac4e36b4bc99d812638",
                "e63252413eaebc2f5a73ad0973d48a51908f8d0604b09440774948bd935daf89",
                "d6259a45a4da2185761098ebf6f8d0f5ff80f08f41d3e34a4a3d69f792760fd1",
            ),
        ],
        4 => &[
            (
                "1.0",
                "96fdbcf0c56c1890d44363c34c80d8dacfccb37196de8050ab2d1afc7a3e0f70",
                "5fa687ed6434b4f0ec6288bf4285f4109ab63afe55e2235d52f04f8ed77a8827",
                "5b8f0f057d0dbcabf1b5d83765e476baececd5e7cdb5696bfcb1ac1826f84ff1",
            ),
            (
                "1.1",
                "9d58e954e62169e87648814372a381653e9e69df5a0ce722251e6e46951dfe8a",
                "b5a10078862c8e03e951a67a8e7cd125c5d4d23619c3d32a9fb41a762629d54f",
                "dee9513c61ed767e260d6dd16a13420c26f745850c7a6055cf6213e52571be60",
            ),
            (
                "1.2",
                "b620544ad644a7293313212a9585cd9e07af93608f2beac4e36b4bc99d812638",
                "e63252413eaebc2f5a73ad0973d48a51908f8d0604b09440774948bd935daf89",
                "d6259a45a4da2185761098ebf6f8d0f5ff80f08f41d3e34a4a3d69f792760fd1",
            ),
            (
                "1.3",
                "781f4d9d5578e69fa7b76f60b94fe47b39a3beeea9144c4f2d678b30f0bcd409",
                "8c3ffaa3dc6c6fd2a25da30e6902436a9e4171c6070fa20caea6df9b58dfac81",
                "e579b3fecb11487688ab9d58961f13f36a3ee4acdfe888be40efaa0863d0d71f",
            ),
        ],
        _ => return Err(io::Error::other("protocol inventory")),
    };
    for &(version, inventory_digest, requests_digest, results_digest) in expected_protocol {
        let identity = manifest
            .protocol
            .get(version)
            .ok_or_else(|| io::Error::other("protocol version"))?;
        if identity.inventory_sha256 != inventory_digest
            || identity.requests_sha256 != requests_digest
            || identity.results_sha256 != results_digest
        {
            return Err(io::Error::other("protocol fixed identity"));
        }
        for (kind, digest) in [
            ("inventory", &identity.inventory_sha256),
            ("requests", &identity.requests_sha256),
            ("results", &identity.results_sha256),
        ] {
            if required(&by_path, &protocol_file(version, kind))?.sha256 != *digest {
                return Err(io::Error::other("protocol schema identity"));
            }
        }
    }
    Ok(())
}

fn verify_no_symlink_ancestors(path: &Path) -> io::Result<()> {
    let mut current = PathBuf::new();
    for component in path.components() {
        current.push(component);
        if fs::symlink_metadata(&current).is_ok_and(|metadata| metadata.file_type().is_symlink()) {
            return Err(io::Error::other("symlink in distribution ancestry"));
        }
    }
    Ok(())
}

impl VerifiedDistribution {
    /// Revalidates every named object immediately before process creation. Safe Rust cannot
    /// execute the retained Mach-O descriptor, so signing/notarization remains the final
    /// authority for the pathname-to-exec interval after this check.
    pub(crate) fn revalidate_for_spawn(&self) -> io::Result<()> {
        if self.payload_root_identity != named_identity(&self.payload, false, u64::MAX)? {
            return Err(io::Error::other("payload root changed after verification"));
        }
        self.runtime.revalidate_named(MAX_FILE_BYTES)?;
        self.manifest.revalidate_named(MAX_MANIFEST_BYTES)?;
        for directory in &self.directories {
            directory.revalidate_named()?;
        }
        let current = snapshot_tree(&self.payload)?;
        if current.files.len() != self.files.len()
            || current.directories.len() != self.directories.len()
            || self
                .files
                .iter()
                .zip(&current.files)
                .any(|(expected, actual)| {
                    expected.path != actual.path
                        || expected.identity != actual.identity
                        || expected.sha256 != actual.sha256
                })
            || self
                .directories
                .iter()
                .zip(&current.directories)
                .any(|(expected, actual)| {
                    expected.path != actual.path || expected.identity != actual.identity
                })
        {
            return Err(io::Error::other(
                "distribution tree changed after verification",
            ));
        }
        let opened_root = FileIdentity::from(&self.payload_root.metadata()?);
        if opened_root != self.payload_root_identity {
            return Err(io::Error::other("retained payload root changed"));
        }
        Ok(())
    }
}

// Package stores may remove write permissions while preserving the exact
// authenticated bytes and executable/read bits. Accept only that complete
// read-only normalization or the manifest mode itself. Retained identity
// revalidation still rejects any later permission or object change.
fn installed_mode_matches(actual: u32, expected: u32) -> bool {
    expected & !0o777 == 0 && (actual == expected || actual == (expected & 0o555))
}

pub(crate) fn verify_distribution(
    binary: &Path,
    payload: &Path,
) -> io::Result<VerifiedDistribution> {
    verify_no_symlink_ancestors(binary)?;
    verify_no_symlink_ancestors(payload)?;
    let runtime = open_retained(binary, MAX_FILE_BYTES)?;
    let (payload_root, payload_root_identity) = open_directory(payload)?;
    let manifest_path = payload.join("manifest.json");
    let manifest_file = open_retained(&manifest_path, MAX_MANIFEST_BYTES)?;
    let mut raw_with_newline = String::new();
    let mut manifest_reader = &manifest_file.file;
    manifest_reader.read_to_string(&mut raw_with_newline)?;
    let raw = raw_with_newline
        .strip_suffix('\n')
        .filter(|value| !value.contains('\n') && !value.contains('\r'))
        .ok_or_else(|| io::Error::other("manifest newline"))?;
    validate_strict_object(raw).map_err(|_| io::Error::other("manifest JSON"))?;
    let manifest: Manifest =
        serde_json::from_str(raw).map_err(|_| io::Error::other("manifest shape"))?;
    if runtime.sha256 != manifest.runtime.sha256
        || runtime.identity.length != manifest.runtime.size
        || !installed_mode_matches(runtime.identity.mode & 0o777, manifest.runtime.mode)
    {
        return Err(io::Error::other("runtime identity"));
    }
    let tree = enumerate(payload)?;
    verify_manifest(&manifest, raw, &tree.files, payload)?;
    if payload_root_identity != named_identity(payload, false, u64::MAX)? {
        return Err(io::Error::other("payload root changed during verification"));
    }
    let verified = VerifiedDistribution {
        binary: binary.to_path_buf(),
        payload: payload.to_path_buf(),
        manifest_digest: manifest.manifest_digest,
        runtime,
        payload_root,
        payload_root_identity,
        files: tree.files,
        directories: tree.directories,
        manifest: manifest_file,
    };
    verified.revalidate_for_spawn()?;
    Ok(verified)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::os::unix::net::UnixListener;
    use std::path::{Path, PathBuf};

    use serde::Deserialize;
    use sha2::{Digest, Sha256};

    use super::{ActualInputIdentity, Manifest};
    use super::{
        installed_mode_matches, safe_relative, valid_hex, verify_distribution, verify_self_digest,
    };

    #[test]
    fn installed_modes_allow_only_exact_or_complete_write_bit_removal() {
        for (actual, expected) in [
            (0o755, 0o755),
            (0o555, 0o755),
            (0o644, 0o644),
            (0o444, 0o644),
        ] {
            assert!(installed_mode_matches(actual, expected));
        }
        for (actual, expected) in [
            (0o775, 0o755),
            (0o777, 0o755),
            (0o655, 0o755),
            (0o554, 0o755),
            (0o555, 0o644),
            (0o664, 0o644),
            (0o444, 0o755),
            (0o400, 0o644),
            (0o644, 0o1644),
            (0o444, 0o1644),
        ] {
            assert!(!installed_mode_matches(actual, expected));
        }
    }

    // Unlike copied_fixture(), this owns an independent runtime inode as well
    // as an independent payload. Never chmod or rewrite a hard-linked fixture.
    struct ModeFixture {
        root: PathBuf,
        binary: PathBuf,
        payload: PathBuf,
    }

    impl Drop for ModeFixture {
        fn drop(&mut self) {
            // Also clean on assertion unwinding and partially completed copies.
            if self.root.exists() {
                let _ = fs::remove_dir_all(&self.root);
            }
        }
    }

    fn mode_fixture(name: &str) -> io::Result<ModeFixture> {
        let runtime_name = if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
            "tfsb-studio-service-aarch64-apple-darwin"
        } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
            "tfsb-studio-service-aarch64-unknown-linux-gnu"
        } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
            "tfsb-studio-service-x86_64-unknown-linux-gnu"
        } else {
            return Err(io::Error::other("unsupported mode-fixture target"));
        };
        let source_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let root = source_root.join("target").join(format!(
            "tfsb-installed-modes-{}-{name}",
            std::process::id()
        ));
        if root.exists() {
            fs::remove_dir_all(&root)?;
        }
        fs::create_dir_all(&root)?;
        let fixture = ModeFixture {
            binary: root.join("sidecar"),
            payload: root.join("payload"),
            root,
        };
        let source_binary = source_root.join("binaries").join(runtime_name);
        fs::copy(&source_binary, &fixture.binary)?;
        let original = fs::metadata(&source_binary)?;
        let independent = fs::metadata(&fixture.binary)?;
        if (original.dev(), original.ino()) == (independent.dev(), independent.ino()) {
            return Err(io::Error::other("mode fixture runtime is not independent"));
        }
        copy_tree(&source_root.join("sidecar-payload"), &fixture.payload)?;
        Ok(fixture)
    }

    fn with_mode_fixture(
        name: &str,
        body: impl FnOnce(&ModeFixture) -> io::Result<()>,
    ) -> io::Result<()> {
        let fixture = mode_fixture(name)?;
        let result = body(&fixture);
        // Attempt cleanup even on ordinary Result failure, and surface a
        // cleanup failure on otherwise successful tests. Drop covers unwinding.
        let cleanup = fs::remove_dir_all(&fixture.root);
        result.and(cleanup)
    }

    fn set_file_mode(path: &Path, mode: u32) -> io::Result<()> {
        fs::set_permissions(path, fs::Permissions::from_mode(mode))
    }

    fn read_mode_manifest(fixture: &ModeFixture) -> io::Result<Manifest> {
        serde_json::from_slice(&fs::read(fixture.payload.join("manifest.json"))?)
            .map_err(io::Error::other)
    }

    fn readonly_payload(root: &Path) -> io::Result<()> {
        for entry in fs::read_dir(root)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            if kind.is_dir() {
                readonly_payload(&entry.path())?;
            } else if kind.is_file() {
                set_file_mode(&entry.path(), 0o444)?;
            } else {
                return Err(io::Error::other("unexpected mode-fixture object"));
            }
        }
        Ok(())
    }

    fn normalize_readonly(fixture: &ModeFixture) -> io::Result<()> {
        set_file_mode(&fixture.binary, 0o555)?;
        readonly_payload(&fixture.payload)
    }

    fn change_owned_bytes(path: &Path, append: bool, mode: u32) -> io::Result<()> {
        let mut bytes = fs::read(path)?;
        if append {
            bytes.push(0);
        } else {
            let first = bytes
                .first_mut()
                .ok_or_else(|| io::Error::other("empty mode-fixture file"))?;
            *first ^= 1;
        }
        set_file_mode(path, 0o600)?;
        fs::write(path, bytes)?;
        set_file_mode(path, mode)
    }

    #[test]
    fn installed_modes_accept_exact_and_readonly_verification() -> io::Result<()> {
        let _guard = super::DISTRIBUTION_TEST_LOCK
            .lock()
            .map_err(|_| io::Error::other("distribution test lock"))?;
        with_mode_fixture("accept", |fixture| {
            let manifest = read_mode_manifest(fixture)?;
            assert_eq!(manifest.runtime.mode, 0o755);
            set_file_mode(&fixture.binary, manifest.runtime.mode)?;
            set_file_mode(&fixture.payload.join("manifest.json"), 0o644)?;
            for file in &manifest.files {
                set_file_mode(&fixture.payload.join(&file.path), file.mode)?;
            }
            verify_distribution(&fixture.binary, &fixture.payload)?.revalidate_for_spawn()?;
            normalize_readonly(fixture)?;
            verify_distribution(&fixture.binary, &fixture.payload)?.revalidate_for_spawn()?;
            Ok(())
        })
    }

    #[test]
    fn installed_modes_reject_other_modes_bytes_and_inventory() -> io::Result<()> {
        let _guard = super::DISTRIBUTION_TEST_LOCK
            .lock()
            .map_err(|_| io::Error::other("distribution test lock"))?;
        for case in [
            "runtime-exec",
            "runtime-partial-write",
            "payload-exec",
            "payload-write",
            "runtime-content",
            "runtime-size",
            "payload-content",
            "payload-size",
            "unlisted",
            "symlink",
            "declared-runtime-mode",
        ] {
            with_mode_fixture(case, |fixture| {
                normalize_readonly(fixture)?;
                verify_distribution(&fixture.binary, &fixture.payload)?;
                let entrypoint = fixture.payload.join(super::ENTRYPOINT);
                match case {
                    "runtime-exec" => set_file_mode(&fixture.binary, 0o554)?,
                    "runtime-partial-write" => set_file_mode(&fixture.binary, 0o575)?,
                    "payload-exec" => set_file_mode(&entrypoint, 0o544)?,
                    "payload-write" => set_file_mode(&entrypoint, 0o464)?,
                    "runtime-content" => change_owned_bytes(&fixture.binary, false, 0o555)?,
                    "runtime-size" => change_owned_bytes(&fixture.binary, true, 0o555)?,
                    "payload-content" => change_owned_bytes(&entrypoint, false, 0o444)?,
                    "payload-size" => change_owned_bytes(&entrypoint, true, 0o444)?,
                    "unlisted" => {
                        let extra = fixture.payload.join("extra-unlisted");
                        fs::write(&extra, b"extra")?;
                        set_file_mode(&extra, 0o444)?;
                    }
                    "symlink" => {
                        std::os::unix::fs::symlink(
                            "manifest.json",
                            fixture.payload.join("extra-link"),
                        )?;
                    }
                    "declared-runtime-mode" => {
                        let mut manifest = read_mode_manifest(fixture)?;
                        manifest.runtime.mode = 0o555;
                        let path = fixture.payload.join("manifest.json");
                        set_file_mode(&path, 0o644)?;
                        write_closed_manifest(&fixture.payload, &mut manifest, false)?;
                        set_file_mode(&path, 0o444)?;
                    }
                    _ => return Err(io::Error::other("unknown readonly fixture")),
                }
                assert!(
                    verify_distribution(&fixture.binary, &fixture.payload).is_err(),
                    "{case}"
                );
                Ok(())
            })?;
        }
        Ok(())
    }

    #[test]
    fn installed_modes_revalidate_retained_identity() -> io::Result<()> {
        let _guard = super::DISTRIBUTION_TEST_LOCK
            .lock()
            .map_err(|_| io::Error::other("distribution test lock"))?;
        for case in ["runtime", "payload"] {
            with_mode_fixture(case, |fixture| {
                normalize_readonly(fixture)?;
                let verified = verify_distribution(&fixture.binary, &fixture.payload)?;
                if case == "runtime" {
                    set_file_mode(&fixture.binary, 0o755)?;
                } else {
                    set_file_mode(&fixture.payload.join(super::ENTRYPOINT), 0o644)?;
                }
                // A fresh verification accepts each new mode; the previously
                // retained object must reject the intervening mode change.
                verify_distribution(&fixture.binary, &fixture.payload)?;
                assert!(verified.revalidate_for_spawn().is_err());
                Ok(())
            })?;
        }
        Ok(())
    }

    fn hard_link_tree(source: &Path, destination: &Path) -> io::Result<()> {
        fs::create_dir(destination)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            let source_path = entry.path();
            let destination_path = destination.join(entry.file_name());
            let kind = entry.file_type()?;
            if kind.is_dir() {
                hard_link_tree(&source_path, &destination_path)?;
            } else if kind.is_file() {
                fs::hard_link(source_path, destination_path)?;
            } else {
                return Err(io::Error::other("unexpected source fixture object"));
            }
        }
        Ok(())
    }

    fn fixture(name: &str) -> io::Result<(PathBuf, PathBuf, PathBuf)> {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let source_binary = root.join("binaries/tfsb-studio-service-aarch64-apple-darwin");
        let source_payload = root.join("sidecar-payload");
        let fixture = root
            .join("target")
            .join(format!("tfsb-tree-race-{}-{name}", std::process::id()));
        if fixture.exists() {
            fs::remove_dir_all(&fixture)?;
        }
        fs::create_dir_all(&fixture)?;
        let binary = fixture.join("sidecar");
        let payload = fixture.join("payload");
        fs::hard_link(source_binary, &binary)?;
        hard_link_tree(&source_payload, &payload)?;
        Ok((fixture, binary, payload))
    }

    fn copy_tree(source: &Path, destination: &Path) -> io::Result<()> {
        fs::create_dir(destination)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            let source_path = entry.path();
            let destination_path = destination.join(entry.file_name());
            if entry.file_type()?.is_dir() {
                copy_tree(&source_path, &destination_path)?;
            } else {
                fs::copy(source_path, destination_path)?;
            }
        }
        Ok(())
    }

    fn copied_fixture(name: &str) -> io::Result<(PathBuf, PathBuf, PathBuf)> {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let source_binary = root.join("binaries/tfsb-studio-service-aarch64-apple-darwin");
        let source_payload = root.join("sidecar-payload");
        let fixture = root
            .join("target")
            .join(format!("tfsb-parity-{}-{name}", std::process::id()));
        if fixture.exists() {
            fs::remove_dir_all(&fixture)?;
        }
        fs::create_dir_all(&fixture)?;
        let binary = fixture.join("sidecar");
        let payload = fixture.join("payload");
        fs::hard_link(source_binary, &binary)?;
        copy_tree(&source_payload, &payload)?;
        Ok((fixture, binary, payload))
    }

    fn write_closed_manifest(
        payload: &Path,
        manifest: &mut Manifest,
        preserve_actual_input: bool,
    ) -> io::Result<()> {
        if !preserve_actual_input {
            let actual = serde_json::to_string(&ActualInputIdentity {
                core_tarball: manifest.core.tarball.as_ref(),
                files: &manifest.files,
            })
            .map_err(|_| io::Error::other("test actual input serialization"))?;
            manifest.source.actual_input_digest = format!("{:x}", Sha256::digest(actual));
        }
        manifest.manifest_digest = "0".repeat(64);
        let raw = serde_json::to_string(manifest)
            .map_err(|_| io::Error::other("test manifest serialization"))?;
        let needle = format!("\"manifestDigest\":\"{}\",", "0".repeat(64));
        let unsigned = raw.replacen(&needle, "", 1);
        manifest.manifest_digest = format!("{:x}", Sha256::digest(unsigned));
        let closed = serde_json::to_string(manifest)
            .map_err(|_| io::Error::other("test manifest serialization"))?;
        fs::write(payload.join("manifest.json"), format!("{closed}\n"))
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct VectorCorpus {
        schema_version: u8,
        vectors: Vec<Vector>,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Vector {
        accept: bool,
        class: String,
        name: String,
    }

    #[test]
    fn manifest_helpers_reject_ambiguous_paths_and_bad_digests() {
        assert!(safe_relative("dist/server.js"));
        for path in ["", "../server.js", "a/../b", "a\\b", "café"] {
            assert!(!safe_relative(path));
        }
        assert!(valid_hex(&"a".repeat(64), 64));
        assert!(!valid_hex(&"A".repeat(64), 64));
        assert!(!verify_self_digest("{}", "bad"));
    }

    #[test]
    fn complete_tree_is_revalidated_immediately_before_spawn() -> io::Result<()> {
        let _guard = super::DISTRIBUTION_TEST_LOCK
            .lock()
            .map_err(|_| io::Error::other("distribution test lock"))?;
        for case in [
            "dist-package",
            "nested-package",
            "extra-directory",
            "recreated-directory",
            "symlink",
            "special",
            "missing-file",
            "replaced-file",
            "content-change",
            "mode-change",
            "manifest-replace",
            "runtime-replace",
            "root-replace",
        ] {
            let (root, binary, payload) = fixture(case)?;
            let verified = verify_distribution(&binary, &payload)?;
            match case {
                "dist-package" => {
                    fs::write(payload.join("dist/package.json"), b"{}\n")?;
                }
                "nested-package" => {
                    let path = payload.join("dist/node_modules/injected");
                    fs::create_dir_all(&path)?;
                    fs::write(path.join("index.js"), b"export {};\n")?;
                }
                "extra-directory" => {
                    fs::create_dir(payload.join("dist/empty-extra"))?;
                }
                "recreated-directory" => {
                    let original = payload.join("dist/service-protocol");
                    fs::rename(&original, payload.join("dist/service-protocol-old"))?;
                    fs::create_dir(&original)?;
                }
                "symlink" => {
                    std::os::unix::fs::symlink(
                        "../manifest.json",
                        payload.join("dist/injected-link"),
                    )?;
                }
                "special" => {
                    let short =
                        PathBuf::from(format!("/tmp/tfsb-r2-tree-{}.sock", std::process::id()));
                    if short.exists() {
                        fs::remove_file(&short)?;
                    }
                    let _listener = UnixListener::bind(&short)?;
                    fs::rename(&short, payload.join("dist/injected-socket"))?;
                    assert!(verified.revalidate_for_spawn().is_err());
                    drop(verified);
                    fs::remove_dir_all(root)?;
                    continue;
                }
                "missing-file" => {
                    fs::remove_file(payload.join(super::ENTRYPOINT))?;
                }
                "replaced-file" => {
                    let entrypoint = payload.join(super::ENTRYPOINT);
                    fs::remove_file(&entrypoint)?;
                    fs::write(&entrypoint, b"console.log('replaced');\n")?;
                }
                "content-change" => {
                    let entrypoint = payload.join(super::ENTRYPOINT);
                    let mut content = fs::read(&entrypoint)?;
                    content.push(b'\n');
                    fs::remove_file(&entrypoint)?;
                    fs::write(&entrypoint, content)?;
                }
                "mode-change" => {
                    let entrypoint = payload.join(super::ENTRYPOINT);
                    let content = fs::read(&entrypoint)?;
                    fs::remove_file(&entrypoint)?;
                    fs::write(&entrypoint, content)?;
                    let mut permissions = fs::metadata(&entrypoint)?.permissions();
                    std::os::unix::fs::PermissionsExt::set_mode(&mut permissions, 0o777);
                    fs::set_permissions(&entrypoint, permissions)?;
                }
                "manifest-replace" => {
                    let manifest = payload.join("manifest.json");
                    fs::remove_file(&manifest)?;
                    fs::write(&manifest, b"{}\n")?;
                }
                "runtime-replace" => {
                    fs::remove_file(&binary)?;
                    fs::write(&binary, b"fake-runtime")?;
                }
                "root-replace" => {
                    let backup = root.join("backup-payload");
                    let _ = fs::remove_dir_all(&backup);
                    fs::rename(&payload, &backup)?;
                    fs::create_dir(&payload)?;
                }
                _ => return Err(io::Error::other("unknown tree-race fixture")),
            }
            assert!(verified.revalidate_for_spawn().is_err());
            drop(verified);
            fs::remove_dir_all(root)?;
        }
        Ok(())
    }

    #[test]
    fn shared_corpus_exercises_the_actual_rust_verifier() -> io::Result<()> {
        let _guard = super::DISTRIBUTION_TEST_LOCK
            .lock()
            .map_err(|_| io::Error::other("distribution test lock"))?;
        let corpus: VectorCorpus =
            serde_json::from_str(include_str!("../../../tests/sidecar-verifier-vectors.json"))
                .map_err(|_| io::Error::other("shared verifier corpus"))?;
        if corpus.schema_version != 1 {
            return Err(io::Error::other("shared verifier corpus version"));
        }
        for vector in corpus.vectors {
            let (root, binary, payload) = copied_fixture(&vector.name)?;
            let manifest_path = payload.join("manifest.json");
            let raw = fs::read_to_string(&manifest_path)?;
            let mut manifest: Manifest = serde_json::from_str(raw.trim_end())
                .map_err(|_| io::Error::other("fixture manifest"))?;
            let first_path = manifest
                .files
                .first()
                .map(|file| file.path.clone())
                .ok_or_else(|| io::Error::other("fixture file"))?;
            match vector.class.as_str() {
                "positive" => {}
                "unknown-fields" => {
                    fs::write(&manifest_path, raw.replacen('{', "{\"unknown\":true,", 1))?;
                }
                "missing-fields" => {
                    fs::write(
                        &manifest_path,
                        raw.replacen("\"entrypoint\":", "\"removed\":", 1),
                    )?;
                }
                "duplicate-fields" => {
                    fs::write(
                        &manifest_path,
                        raw.replacen('{', "{\"schemaVersion\":1,", 1),
                    )?;
                }
                "noncanonical-manifest" => fs::write(&manifest_path, format!(" {raw}"))?,
                "self-digest" => {
                    manifest.manifest_digest = "0".repeat(64);
                    fs::write(
                        &manifest_path,
                        format!(
                            "{}\n",
                            serde_json::to_string(&manifest)
                                .map_err(|_| io::Error::other("test manifest"))?
                        ),
                    )?;
                }
                "source-identity" => {
                    manifest.source.base_commit = Some("wrong".to_owned());
                    write_closed_manifest(&payload, &mut manifest, false)?;
                }
                "core-identity" => {
                    manifest.core.version = "wrong".to_owned();
                    write_closed_manifest(&payload, &mut manifest, false)?;
                }
                "runtime-identity" => {
                    manifest.runtime.version = "wrong".to_owned();
                    write_closed_manifest(&payload, &mut manifest, false)?;
                }
                "protocol-identity" => {
                    let identity = manifest
                        .protocol
                        .get_mut("1.1")
                        .ok_or_else(|| io::Error::other("fixture protocol"))?;
                    identity.inventory_sha256 = "0".repeat(64);
                    write_closed_manifest(&payload, &mut manifest, false)?;
                }
                "native-identity" => {
                    manifest.native.abi = 2;
                    write_closed_manifest(&payload, &mut manifest, false)?;
                }
                "raster-resvg-identity" => {
                    manifest.raster.version = "wrong".to_owned();
                    write_closed_manifest(&payload, &mut manifest, false)?;
                }
                "file-ordering" => {
                    manifest.files.swap(0, 1);
                    write_closed_manifest(&payload, &mut manifest, false)?;
                }
                "file-collision" => {
                    let collision = manifest.files[0].path.to_ascii_uppercase();
                    manifest.files[1].path = collision;
                    write_closed_manifest(&payload, &mut manifest, false)?;
                }
                "totals" => {
                    manifest.totals.bytes += 1;
                    write_closed_manifest(&payload, &mut manifest, false)?;
                }
                "inventory-digest" => {
                    manifest.totals.inventory_digest = "0".repeat(64);
                    write_closed_manifest(&payload, &mut manifest, false)?;
                }
                "actual-input-digest" => {
                    manifest.source.actual_input_digest = "0".repeat(64);
                    write_closed_manifest(&payload, &mut manifest, true)?;
                }
                "missing-file" => fs::remove_file(payload.join(&first_path))?,
                "extra-file" => fs::write(payload.join("extra"), b"extra")?,
                "tampered-file" => fs::write(payload.join(&first_path), b"tampered")?,
                "mode-and-size" => {
                    let path = payload.join(&first_path);
                    let mut permissions = fs::metadata(&path)?.permissions();
                    std::os::unix::fs::PermissionsExt::set_mode(&mut permissions, 0o600);
                    fs::set_permissions(path, permissions)?;
                }
                "symlink-or-special" => {
                    std::os::unix::fs::symlink(&first_path, payload.join("injected-link"))?
                }
                "required-consequence-file" => {
                    fs::remove_file(payload.join(super::ENTRYPOINT))?;
                }
                _ => return Err(io::Error::other("unknown shared verifier vector")),
            }
            let accepted = verify_distribution(&binary, &payload).is_ok();
            if accepted != vector.accept {
                return Err(io::Error::other(format!(
                    "shared verifier vector disagreed: {}",
                    vector.name
                )));
            }
            fs::remove_dir_all(root)?;
        }
        Ok(())
    }

    #[test]
    fn source_candidate_v2_manifest_roundtrip_and_actual_input() -> io::Result<()> {
        let manifest_str = r#"{"core":{"name":"@knowledge-forge-ai/theme-forge-stellar-burst","version":"0.5.0"},"entrypoint":"dist/service-protocol/server-cli.js","files":[],"manifestDigest":"0000000000000000000000000000000000000000000000000000000000000000","native":{"abi":1,"backend":"native-addon-posix-openat-v1","sha256":"2f842ce43f62c76b04884a92980037067c8e55dfd183c86e788f1c3ac8a533c8","size":53344,"target":"aarch64-apple-darwin"},"protocol":{},"raster":{"name":"@knowledge-forge-ai/tfsb-raster-resvg","packageJsonSha256":"14b741e56d9823f82318e8a9d062a02884258eccfae6266138be2a6aaf9acd12","version":"0.0.0-tfsb47f"},"resvg":{"name":"@resvg/resvg-wasm","version":"2.6.2","wasmSha256":"22bf6e9f9a100d972da0411a69c5ba504367fc1fa87b3b64e3f35e53926d2d70","wasmSize":2478606},"runtime":{"mode":493,"sha256":"18e387c90ab8a8400183e8bdd396376e1e875b91b4c874b894dcade7b35bf572","size":112937728,"target":"aarch64-apple-darwin","v8":"12.4.254.21-node.56","version":"22.23.2"},"runtimeKind":"node-runtime-payload-v1","schema":"tfsb.studio-sidecar-distribution","schemaVersion":2,"source":{"actualInputDigest":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855","model":"source-candidate-v2","sourceCandidate":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"},"target":"aarch64-apple-darwin","totals":{"bytes":0,"fileCount":0,"inventoryDigest":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}}"#;
        let manifest: Manifest =
            serde_json::from_str(manifest_str).map_err(|e| io::Error::other(e.to_string()))?;
        if manifest.schema_version != 2
            || manifest.source.model != "source-candidate-v2"
            || manifest.source.base_commit.is_some()
            || manifest.source.source_candidate.as_deref()
                != Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
            || manifest.core.tarball.is_some()
        {
            return Err(io::Error::other("unexpected manifest fields"));
        }
        let serialized =
            serde_json::to_string(&manifest).map_err(|e| io::Error::other(e.to_string()))?;
        if serialized != manifest_str {
            return Err(io::Error::other("serialization mismatch"));
        }
        let actual_input = serde_json::to_string(&ActualInputIdentity {
            core_tarball: manifest.core.tarball.as_ref(),
            files: &manifest.files,
        })
        .map_err(|e| io::Error::other(e.to_string()))?;
        if actual_input != r#"{"files":[]}"# {
            return Err(io::Error::other("actual input mismatch"));
        }
        Ok(())
    }

    #[cfg(nebular_source_build)]
    #[test]
    fn source_build_scene_and_loom_pins_use_closed_typed_bindings() -> io::Result<()> {
        let scene = serde_json::json!({
            "schema": "tfsb.nebular-scene-binding-v1",
            "engineSchema": "tfsb.vector-scene-v1",
            "capability": "0.5-development",
            "compatibility": 1,
            "compilerLevel": 1,
            "metadataVersion": "0.7.0",
            "sha256": "a".repeat(64),
            "bytes": 954002,
            "sourceTreeDigest": "b".repeat(64),
            "sourceIdentity": "b".repeat(64),
            "runtime": {
                "version": "22.23.3",
                "target": "aarch64-apple-darwin",
                "sha256": "c".repeat(64),
                "bytes": 112925600,
            },
            "node": {
                "version": "22.23.3",
                "target": "aarch64-apple-darwin",
                "sha256": "c".repeat(64),
                "bytes": 112925600,
            },
            "adapterSha256": "d".repeat(64),
            "files": [{"path": "bin/scene-batch.js", "sha256": "e".repeat(64), "bytes": 1}],
            "inventory": [{"path": "bin/scene-batch.js", "sha256": "e".repeat(64), "bytes": 1}],
            "fileCount": 1,
        });
        let parsed: super::PinnedSceneBinding =
            serde_json::from_value(scene.clone()).map_err(io::Error::other)?;
        let super::PinnedSceneBinding::Stock(parsed) = parsed else {
            return Err(io::Error::other("stock scene pin parsed as framed"));
        };
        assert_eq!(parsed.file_count, 1);
        assert_eq!(parsed.files.len(), 1);
        assert_eq!(parsed.inventory.len(), 1);

        let mut unknown = scene.clone();
        unknown
            .as_object_mut()
            .ok_or_else(|| io::Error::other("scene object"))?
            .insert("unexpected".to_owned(), serde_json::json!(true));
        assert!(serde_json::from_value::<super::PinnedSceneBinding>(unknown).is_err());

        let mut wrong_type = scene.clone();
        wrong_type["node"]["bytes"] = serde_json::json!("112925600");
        assert!(serde_json::from_value::<super::PinnedSceneBinding>(wrong_type).is_err());

        let mut framed = scene.clone();
        let framed_map = framed
            .as_object_mut()
            .ok_or_else(|| io::Error::other("scene object"))?;
        for stock_field in [
            "engineSchema",
            "capability",
            "compatibility",
            "compilerLevel",
            "metadataVersion",
            "sourceTreeDigest",
        ] {
            assert!(framed_map.remove(stock_field).is_some());
        }
        framed["schema"] = serde_json::json!("tfsb.nebular-framed-scene-binding-v1");
        framed["wireProtocol"] = serde_json::json!("dense-frame-v1");
        framed["manifestSha256"] = serde_json::json!("a".repeat(64));
        framed["coreArchiveSha256"] = serde_json::json!("b".repeat(64));
        let actual: super::PinnedSceneBinding =
            serde_json::from_value(framed.clone()).map_err(io::Error::other)?;
        assert!(matches!(actual, super::PinnedSceneBinding::Framed(_)));
        assert_eq!(actual.node().bytes, 112925600);
        for (key, value) in [
            ("unexpected", serde_json::json!(true)),
            ("schema", serde_json::json!("unknown")),
            ("wireProtocol", serde_json::json!("json")),
            ("manifestSha256", serde_json::json!(0)),
        ] {
            let mut invalid = framed.clone();
            invalid[key] = value;
            assert!(serde_json::from_value::<super::PinnedSceneBinding>(invalid).is_err());
        }
        framed
            .as_object_mut()
            .ok_or_else(|| io::Error::other("framed scene object"))?
            .remove("coreArchiveSha256");
        assert!(serde_json::from_value::<super::PinnedSceneBinding>(framed).is_err());

        let mut missing_required = scene;
        missing_required
            .as_object_mut()
            .ok_or_else(|| io::Error::other("scene object"))?
            .remove("adapterSha256");
        assert!(serde_json::from_value::<super::PinnedSceneBinding>(missing_required).is_err());

        let loom = serde_json::json!({
            "node": {"sha256": "c".repeat(64), "bytes": 112925600},
            "files": [{"path": "dist/server.js", "sha256": "f".repeat(64), "bytes": 1}],
        });
        let parsed_loom: super::PinnedLoomBinding =
            serde_json::from_value(loom.clone()).map_err(io::Error::other)?;
        assert_eq!(parsed_loom.files.len(), 1);
        let mut loom_extra = loom;
        loom_extra["node"]["version"] = serde_json::json!("22.23.3");
        assert!(serde_json::from_value::<super::PinnedLoomBinding>(loom_extra).is_err());
        Ok(())
    }

    #[cfg(nebular_source_build)]
    #[test]
    fn source_build_compiled_pins_reject_resealed_native_identity() -> io::Result<()> {
        let _guard = super::DISTRIBUTION_TEST_LOCK
            .lock()
            .map_err(|_| io::Error::other("distribution test lock"))?;
        let (root, binary, payload) = copied_fixture("source-pins")?;
        verify_distribution(&binary, &payload)?;
        let pins: super::CompiledPins =
            serde_json::from_str(super::SOURCE_PINS_JSON).map_err(io::Error::other)?;
        let mut manifest: Manifest =
            serde_json::from_slice(&fs::read(payload.join("manifest.json"))?)
                .map_err(io::Error::other)?;
        assert_eq!(manifest, pins.sidecar_manifest);
        manifest.native.sha256 = "0".repeat(64);
        write_closed_manifest(&payload, &mut manifest, false)?;
        assert!(verify_distribution(&binary, &payload).is_err());
        let mut manifest = pins.sidecar_manifest;
        manifest.core.version = "0.5.0".into();
        write_closed_manifest(&payload, &mut manifest, false)?;
        assert!(verify_distribution(&binary, &payload).is_err());
        fs::remove_dir_all(root)?;
        Ok(())
    }
}
