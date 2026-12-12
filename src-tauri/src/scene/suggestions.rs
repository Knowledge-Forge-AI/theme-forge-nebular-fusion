use serde::{Deserialize, Serialize};
use std::cmp::Reverse;

// Compact JSON for two 16-entry axes with maximum-width safe coordinates,
// u32 counts and a 128-byte path ID fits within this bound.
pub(super) const MAX_REPLY_BYTES: usize = 8 * 1024;
const MAX_CANDIDATES: usize = 16;
const MAX_SAFE_COORDINATE: i64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CutCandidate {
    pub coordinate: i64,
    pub range: [i64; 2],
    pub before_contours: u32,
    pub after_contours: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CutAxis {
    pub available: u32,
    pub candidates: Vec<CutCandidate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScenePathSuggestions {
    pub path_id: String,
    pub vertical: CutAxis,
    pub horizontal: CutAxis,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SuggestionRefusal {
    SceneRequestInvalid,
    SceneInputLimit,
    SceneSuggestionSceneInvalid,
    SceneSuggestionPathUnavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SuggestionReplyError {
    Invalid,
    WorkerRefused(SuggestionRefusal),
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum SuggestionAction {
    SuggestPathSplits,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum ReplyStatus {
    Success,
    Error,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum ErrorSeverity {
    Error,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkerDiagnostic {
    code: SuggestionRefusal,
    #[serde(rename = "message")]
    _message: String,
    #[serde(rename = "severity")]
    _severity: ErrorSeverity,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkerReply {
    status: ReplyStatus,
    #[serde(rename = "action")]
    _action: SuggestionAction,
    valid: bool,
    diagnostics: Vec<WorkerDiagnostic>,
    suggestions: Option<ScenePathSuggestions>,
}

impl CutCandidate {
    fn order(&self) -> (Reverse<i64>, i64) {
        (Reverse(self.range[1] - self.range[0]), self.coordinate)
    }
}

impl CutAxis {
    // A single path has the same number of contours along both axes.
    // An axis with no reported gap gives no independent contour count.
    fn contour_count(&self) -> Result<Option<u32>, SuggestionReplyError> {
        let invalid = SuggestionReplyError::Invalid;
        let expected = self.available.min(MAX_CANDIDATES as u32) as usize;
        if self.candidates.len() != expected {
            return Err(invalid);
        }
        let mut total = None;
        for candidate in &self.candidates {
            let [start, end] = candidate.range;
            let safe = -MAX_SAFE_COORDINATE..=MAX_SAFE_COORDINATE;
            if !safe.contains(&start)
                || !safe.contains(&end)
                || start > end
                || candidate.coordinate != start + (end - start) / 2
                || candidate.before_contours == 0
                || candidate.after_contours == 0
            {
                return Err(invalid);
            }
            let count = candidate
                .before_contours
                .checked_add(candidate.after_contours)
                .ok_or(invalid)?;
            if self.available >= count || total.is_some_and(|previous| previous != count) {
                return Err(invalid);
            }
            total = Some(count);
        }
        if self
            .candidates
            .windows(2)
            .any(|pair| pair[0].order() >= pair[1].order())
        {
            return Err(invalid);
        }
        let mut by_position: Vec<_> = self.candidates.iter().collect();
        by_position.sort_unstable_by_key(|candidate| candidate.range[0]);
        if by_position.windows(2).any(|pair| {
            pair[0].range[1] >= pair[1].range[0]
                || pair[0].before_contours >= pair[1].before_contours
        }) {
            return Err(invalid);
        }
        Ok(total)
    }
}

/// Validate one reply against the path ID from the native request.
/// Revision and resource ownership checks belong to the caller.
pub fn decode_scene_path_suggestions(
    bytes: &[u8],
    expected_path: &str,
) -> Result<ScenePathSuggestions, SuggestionReplyError> {
    let invalid = SuggestionReplyError::Invalid;
    if bytes.len() > MAX_REPLY_BYTES {
        return Err(invalid);
    }
    let reply: WorkerReply = serde_json::from_slice(bytes).map_err(|_| invalid)?;
    match (
        reply.status,
        reply.valid,
        reply.diagnostics.as_slice(),
        reply.suggestions,
    ) {
        (ReplyStatus::Success, true, [], Some(suggestions))
            if suggestions.path_id == expected_path =>
        {
            let vertical = suggestions.vertical.contour_count()?;
            let horizontal = suggestions.horizontal.contour_count()?;
            if matches!((vertical, horizontal), (Some(x), Some(y)) if x != y) {
                return Err(invalid);
            }
            Ok(suggestions)
        }
        (ReplyStatus::Error, false, [diagnostic], None) => {
            Err(SuggestionReplyError::WorkerRefused(diagnostic.code))
        }
        _ => Err(invalid),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn success() -> Value {
        json!({
            "status": "success",
            "action": "suggest_path_splits",
            "valid": true,
            "diagnostics": [],
            "suggestions": {
                "pathId": "compound",
                "vertical": {"available": 1, "candidates": [
                    {"coordinate": 14, "range": [10, 19], "beforeContours": 1, "afterContours": 1}
                ]},
                "horizontal": {"available": 0, "candidates": []}
            }
        })
    }

    type TestResult = Result<(), Box<dyn std::error::Error>>;

    fn decode(value: &Value) -> Result<ScenePathSuggestions, SuggestionReplyError> {
        let bytes = serde_json::to_vec(value).map_err(|_| SuggestionReplyError::Invalid)?;
        decode_scene_path_suggestions(&bytes, "compound")
    }

    fn decoded(value: &Value) -> Result<ScenePathSuggestions, Box<dyn std::error::Error>> {
        decode(value).map_err(|error| format!("{error:?}").into())
    }

    #[test]
    fn lower_midpoint_and_no_cut_results_round_trip() -> TestResult {
        let mut value = success();
        assert_eq!(decoded(&value)?.vertical.candidates[0].coordinate, 14);
        value["suggestions"]["vertical"] = value["suggestions"]["horizontal"].clone();
        assert!(decoded(&value)?.vertical.candidates.is_empty());
        Ok(())
    }

    #[test]
    fn rejects_malformed_candidates_and_envelopes() -> TestResult {
        for (pointer, replacement) in [
            ("/action", json!("compile")),
            ("/valid", json!(false)),
            ("/suggestions/pathId", json!("other")),
            ("/suggestions/vertical/available", json!(2)),
            ("/suggestions/vertical/candidates/0/coordinate", json!(15)),
            ("/suggestions/vertical/candidates/0/range", json!([19, 10])),
            (
                "/suggestions/vertical/candidates/0/range",
                json!([10, 9007199254740992_i64]),
            ),
            (
                "/suggestions/vertical/candidates/0/beforeContours",
                json!(0),
            ),
            (
                "/suggestions/vertical/candidates/0/beforeContours",
                json!(u32::MAX),
            ),
            (
                "/suggestions/horizontal",
                json!({"available": 1, "candidates": [
                    {"coordinate": -5, "range": [-6, -3], "beforeContours": 1, "afterContours": 2}
                ]}),
            ),
        ] {
            let mut value = success();
            *value.pointer_mut(pointer).ok_or(pointer)? = replacement;
            assert_eq!(
                decode(&value),
                Err(SuggestionReplyError::Invalid),
                "{pointer}"
            );
        }
        assert_eq!(
            decode_scene_path_suggestions(&vec![b' '; MAX_REPLY_BYTES + 1], "compound"),
            Err(SuggestionReplyError::Invalid),
        );
        Ok(())
    }

    #[test]
    fn checks_order_and_consistency_across_multiple_gaps() -> TestResult {
        let mut value = success();
        let candidates = json!([
            {"coordinate": 14, "range": [10, 19], "beforeContours": 1, "afterContours": 2},
            {"coordinate": 22, "range": [22, 23], "beforeContours": 2, "afterContours": 1}
        ]);
        value["suggestions"]["vertical"] = json!({"available": 2, "candidates": candidates});
        assert_eq!(decoded(&value)?.vertical.candidates.len(), 2);
        for replacement in [
            json!([candidates[1], candidates[0]]),
            json!([candidates[0], candidates[0]]),
            json!([candidates[0], {"coordinate": 18, "range": [18, 19],
                "beforeContours": 2, "afterContours": 1}]),
            json!([candidates[0], {"coordinate": 22, "range": [22, 23],
                "beforeContours": 1, "afterContours": 2}]),
        ] {
            value["suggestions"]["vertical"]["candidates"] = replacement;
            assert_eq!(decode(&value), Err(SuggestionReplyError::Invalid));
        }
        Ok(())
    }

    #[test]
    fn reports_only_the_typed_worker_refusal() {
        let value = json!({"status": "error", "action": "suggest_path_splits", "valid": false,
            "diagnostics": [{"code": "SCENE_SUGGESTION_PATH_UNAVAILABLE", "severity": "error", "message": "discard"}]});
        assert_eq!(
            decode(&value),
            Err(SuggestionReplyError::WorkerRefused(
                SuggestionRefusal::SceneSuggestionPathUnavailable,
            ))
        );
        let mut unknown = value;
        unknown["diagnostics"][0]["code"] = json!("UNCLASSIFIED");
        assert_eq!(decode(&unknown), Err(SuggestionReplyError::Invalid));
    }
}
