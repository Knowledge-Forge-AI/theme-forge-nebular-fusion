//! Fixed read-only illustration requests. Carrier semantics remain in TFSB.

use super::SidecarSupervisor;
use crate::errors::{StudioCommandError, StudioReasonCode, StudioResult};
use crate::sidecar::illustration_protocol::{
    ILLUSTRATION_OPEN_METHOD, ILLUSTRATION_PREVIEW_METHOD, IllustrationOpenRequest,
    IllustrationPreview, IllustrationPreviewRequest, IllustrationSnapshot,
};
use crate::sidecar::protocol::HostLifecycleState;

#[cfg(test)]
mod tests;

impl SidecarSupervisor {
    fn require_illustration_session(&self) -> StudioResult<()> {
        if !matches!(self.state, HostLifecycleState::Ready) || self.process.is_none() {
            return Err(StudioCommandError::new(StudioReasonCode::SidecarCrashed));
        }
        if self.selected_protocol_version != Some("1.3") {
            return Err(StudioCommandError::new(
                StudioReasonCode::CapabilityUnavailable,
            ));
        }
        Ok(())
    }

    pub(crate) fn illustration_selection_generation(&self) -> StudioResult<u64> {
        self.require_illustration_session()?;
        Ok(self.session_generation)
    }

    pub(crate) fn open_illustration(
        &mut self,
        directory: &str,
        generation: u64,
    ) -> StudioResult<IllustrationSnapshot> {
        self.require_illustration_session()?;
        if self.session_generation != generation {
            return Err(StudioCommandError::new(StudioReasonCode::SelectionRejected));
        }
        let nonce = self
            .process
            .as_ref()
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?
            .nonce
            .clone();
        let params = IllustrationOpenRequest::new(nonce, directory)
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SelectionRejected))?;
        let id = self.take_id();
        let timeout = self.request_timeout();
        let mut process = self
            .process
            .take()
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        let response: Result<IllustrationSnapshot, StudioReasonCode> =
            Self::request(&mut process, id, ILLUSTRATION_OPEN_METHOD, params, timeout);
        let result = match response.and_then(|value| {
            value
                .validate()
                .map_err(|_| StudioReasonCode::SidecarProtocolInvalid)?;
            Ok(value)
        }) {
            Ok(result) => result,
            Err(reason) if Self::is_remote_reason(reason) => {
                // A refused replacement does not retire the last-good carrier.
                self.process = Some(process);
                return Err(StudioCommandError::new(reason));
            }
            Err(reason) => {
                let reason =
                    self.terminate_with_reason(process, reason, Self::transport_reason(reason));
                return Err(StudioCommandError::new(reason));
            }
        };
        self.illustration_snapshot = Some(result.clone());
        self.process = Some(process);
        Ok(result)
    }

    pub(crate) fn preview_illustration(
        &mut self,
        handle: &str,
    ) -> StudioResult<IllustrationPreview> {
        self.require_illustration_session()?;
        let expected = self
            .illustration_snapshot
            .as_ref()
            .and_then(|snapshot| {
                snapshot
                    .derivatives
                    .iter()
                    .find(|item| item.derivative_handle == handle)
            })
            .cloned()
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SelectionRejected))?;
        let nonce = self
            .process
            .as_ref()
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?
            .nonce
            .clone();
        let params = IllustrationPreviewRequest::new(nonce, handle)
            .map_err(|_| StudioCommandError::new(StudioReasonCode::SelectionRejected))?;
        let id = self.take_id();
        let timeout = self.request_timeout();
        let mut process = self
            .process
            .take()
            .ok_or_else(|| StudioCommandError::new(StudioReasonCode::SidecarCrashed))?;
        let response: Result<IllustrationPreview, StudioReasonCode> = Self::request(
            &mut process,
            id,
            ILLUSTRATION_PREVIEW_METHOD,
            params,
            timeout,
        );
        let result = match response.and_then(|value| {
            value
                .validate()
                .map_err(|_| StudioReasonCode::SidecarProtocolInvalid)?;
            if value.derivative_handle != expected.derivative_handle
                || value.mime != expected.mime
                || value.sha256 != expected.sha256
                || value.byte_length != expected.byte_length
                || value.width != expected.width
                || value.height != expected.height
                || value.alpha != expected.alpha
                || value.verification != expected.verification
            {
                return Err(StudioReasonCode::SidecarProtocolInvalid);
            }
            Ok(value)
        }) {
            Ok(result) => result,
            Err(reason) if Self::is_remote_reason(reason) => {
                // A stale/revalidated-away source must not keep host handles live.
                self.illustration_snapshot = None;
                self.process = Some(process);
                return Err(StudioCommandError::new(reason));
            }
            Err(reason) => {
                let reason =
                    self.terminate_with_reason(process, reason, Self::transport_reason(reason));
                return Err(StudioCommandError::new(reason));
            }
        };
        self.process = Some(process);
        Ok(result)
    }
}
