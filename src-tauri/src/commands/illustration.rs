use serde::Deserialize;
use tauri::{AppHandle, State};

use crate::errors::StudioResult;
use crate::sidecar::illustration_protocol::{IllustrationPreview, IllustrationSelectionResult};
use crate::state::host::HostState;

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum IllustrationSelectKind {
    CarrierDirectory,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationPreviewCommand {
    derivative_handle: String,
}

#[tauri::command(async)]
pub(crate) fn studio_select_illustration(
    kind: IllustrationSelectKind,
    app: AppHandle,
    state: State<'_, HostState>,
) -> StudioResult<IllustrationSelectionResult> {
    match kind {
        IllustrationSelectKind::CarrierDirectory => {}
    }
    // Do not open a picker for an unavailable protocol. Release the lock before
    // the modal interaction and reject a result if the host restarted meanwhile.
    let generation = state.lock()?.illustration_selection_generation()?;
    let selected = super::selection::select_illustration_directory(&app)?;
    let Some(directory) = selected else {
        return Ok(IllustrationSelectionResult::cancelled());
    };
    let snapshot = state.lock()?.open_illustration(&directory, generation)?;
    IllustrationSelectionResult::selected(snapshot).map_err(|_| {
        crate::errors::StudioCommandError::new(
            crate::errors::StudioReasonCode::SidecarProtocolInvalid,
        )
    })
}

#[tauri::command(async)]
pub(crate) fn studio_illustration_preview(
    request: IllustrationPreviewCommand,
    state: State<'_, HostState>,
) -> StudioResult<IllustrationPreview> {
    state
        .lock()?
        .preview_illustration(&request.derivative_handle)
}

#[cfg(test)]
mod tests {
    use super::{IllustrationPreviewCommand, IllustrationSelectKind};

    #[test]
    fn illustration_command_inputs_have_no_path_or_method_authority() {
        assert!(serde_json::from_str::<IllustrationSelectKind>("\"carrier-directory\"").is_ok());
        assert!(serde_json::from_str::<IllustrationSelectKind>("\"arbitrary-path\"").is_err());
        assert!(
            serde_json::from_str::<IllustrationPreviewCommand>(
                "{\"derivativeHandle\":\"synthetic\",\"directory\":\"/synthetic\"}"
            )
            .is_err()
        );
        assert!(
            serde_json::from_str::<IllustrationPreviewCommand>(
                "{\"derivativeHandle\":\"synthetic\",\"method\":\"arbitrary\"}"
            )
            .is_err()
        );
    }
}
