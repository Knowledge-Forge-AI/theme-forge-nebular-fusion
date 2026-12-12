import React from "react";
import type {
  Artboard, SceneExportFormat, ScenePlanResponse, ScenePresetName, SceneProfile, SceneWebpEncoderStatus,
  SceneWebpQuality, SceneWebpResizeFilter,
} from "../types";

/** An export plan with the WebP options it was asked for, for the confirmation line. */
export type PendingExportPlan = ScenePlanResponse & {
  requestedOutputWidth?: number | undefined;
  requestedQuality?: SceneWebpQuality | undefined;
  sharpChroma?: boolean | undefined;
  requestedResizeFilter?: SceneWebpResizeFilter | undefined;
};

const WEBP_RESIZE_FILTERS = ["Lanczos", "Catrom", "Mitchell"] as const;
const WEBP_RESIZE_FILTER_LABEL = {
  Lanczos: "Lanczos",
  Catrom: "Catmull–Rom",
  Mitchell: "Mitchell",
} satisfies Record<SceneWebpResizeFilter, string>;

const WEBP_QUALITIES = [93, 94, 96] as const;
const WEBP_QUALITY_LABEL = {
  93: "Compact (93)",
  94: "Standard (94)",
  96: "Fine detail (96)",
} satisfies Record<SceneWebpQuality, string>;

export interface ActionToolbarProps {
  revision: number;
  sourceId?: string | undefined;
  sourceDisplayName?: string | undefined;
  dirty: boolean;
  isActionInProgress: boolean;
  canSaveOrExport?: boolean | undefined;
  /** What the host found for WebP export; WebP controls stay hidden without it. */
  webpEncoder?: SceneWebpEncoderStatus | undefined;
  exportArtboard?: Artboard | undefined;
  pendingSavePlan: ScenePlanResponse | null;
  pendingExportPlan: PendingExportPlan | null;
  onNewScene: (preset: ScenePresetName, profile: SceneProfile) => void;
  onOpenScene: () => void;
  onImportSvg: () => void;
  onInitiateSavePlan: () => void;
  onApplySavePlan: (planId: string) => void;
  onCancelSavePlan: () => void;
  onInitiateExportPlan: (
    format?: SceneExportFormat,
    outputWidth?: number,
    quality?: SceneWebpQuality,
    sharpChroma?: boolean,
    resizeFilter?: SceneWebpResizeFilter,
  ) => void;
  onChooseWebpEncoder?: (() => void) | undefined;
  onApplyExportPlan: (planId: string) => void;
  onCancelExportPlan: () => void;
  onBindTokens: () => void;
}

export function ActionToolbar({
  revision,
  sourceId,
  sourceDisplayName,
  dirty,
  isActionInProgress,
  canSaveOrExport = true,
  webpEncoder,
  exportArtboard,
  pendingSavePlan,
  pendingExportPlan,
  onNewScene,
  onOpenScene,
  onImportSvg,
  onInitiateSavePlan,
  onApplySavePlan,
  onCancelSavePlan,
  onInitiateExportPlan,
  onApplyExportPlan,
  onCancelExportPlan,
  onChooseWebpEncoder,
  onBindTokens,
}: ActionToolbarProps) {
  const [showNewModal, setShowNewModal] = React.useState(false);
  const [newPreset, setNewPreset] = React.useState<ScenePresetName>("hero");
  const [newProfile, setNewProfile] = React.useState<SceneProfile>("illustration");
  const [webpWidth, setWebpWidth] = React.useState<number>(0);
  const [webpQuality, setWebpQuality] = React.useState<SceneWebpQuality>(94);
  const [sharpChroma, setSharpChroma] = React.useState(false);
  const [resizeFilter, setResizeFilter] = React.useState<SceneWebpResizeFilter>("Lanczos");
  const canExportWebp = webpEncoder?.state === "ready";
  const needsEncoder = webpEncoder?.state === "missing" || webpEncoder?.state === "refused";
  const responsiveWidths = exportArtboard && Number.isInteger(exportArtboard.width)
    && Number.isInteger(exportArtboard.height) && exportArtboard.height > 0
    ? [384, 512, 768].filter(width => width < exportArtboard.width
      && (exportArtboard.height * width) % exportArtboard.width === 0)
    : [];
  const selectedWidth = responsiveWidths.includes(webpWidth) ? webpWidth : 0;

  return (
    <header className="action-toolbar" data-testid="action-toolbar">
      <div className="toolbar-left">
        <h2 className="toolbar-title">Vector Graphics Lab</h2>
        <span className="revision-badge">Revision {revision}</span>
        <span className="source-label" title={sourceId ?? "Unsaved new scene"}>
          {sourceDisplayName ?? (sourceId ? sourceId.split("/").pop() : "Untitled Scene")}
        </span>
        {dirty ? (
          <span className="dirty-badge" aria-label="Unsaved modified indicator">
            * Modified (Unsaved)
          </span>
        ) : (
          <span className="saved-badge">
            Saved
          </span>
        )}
      </div>

      <div className="toolbar-actions">
        {/* New Scene Button */}
        <button
          type="button"
          className="toolbar-btn"
          onClick={() => setShowNewModal(true)}
          disabled={isActionInProgress}
          aria-label="New Scene"
        >
          + New…
        </button>

        {/* Native Open Button */}
        <button
          type="button"
          className="toolbar-btn"
          onClick={onOpenScene}
          disabled={isActionInProgress}
          aria-label="Open Scene JSON"
        >
          📂 Open…
        </button>

        {/* Native SVG Import Button */}
        <button
          type="button"
          className="toolbar-btn"
          onClick={onImportSvg}
          disabled={isActionInProgress}
          aria-label="Import SVG"
        >
          📥 Import SVG…
        </button>

        {/* Save As Plan / Apply Workflow */}
        {!pendingSavePlan ? (
          <button
            type="button"
            className="toolbar-btn primary"
            onClick={onInitiateSavePlan}
            disabled={isActionInProgress || !canSaveOrExport}
            aria-label="Save As Plan"
            title={!canSaveOrExport ? "Compilation evidence required before publishing" : undefined}
          >
            💾 Save As Plan…
          </button>
        ) : (
          <div className="plan-confirmation-box" data-testid="save-plan-box">
            <span className="plan-label">
              Save to: {pendingSavePlan.targetDisplayName ?? "target.json"}
            </span>
            <button
              type="button"
              className="toolbar-btn confirm-btn"
              onClick={() => pendingSavePlan.planId && onApplySavePlan(pendingSavePlan.planId)}
              disabled={isActionInProgress || !pendingSavePlan.planId}
              aria-label="Confirm Save Plan"
            >
              ✓ Confirm Save
            </button>
            <button
              type="button"
              className="toolbar-btn cancel-btn"
              onClick={onCancelSavePlan}
              disabled={isActionInProgress}
              aria-label="Cancel Save Plan"
            >
              ✕
            </button>
          </div>
        )}

        {/* Export plan and confirmation */}
        {!pendingExportPlan ? (
          <button
            type="button"
            className="toolbar-btn"
            onClick={() => onInitiateExportPlan()}
            disabled={isActionInProgress || !canSaveOrExport}
            aria-label="Export SVG Plan"
            title={!canSaveOrExport ? "Compilation evidence required before publishing" : undefined}
          >
            📤 Export SVG…
          </button>
        ) : (
          <div className="plan-confirmation-box" data-testid="export-plan-box">
            <span className="plan-label">
              Export to: {pendingExportPlan.targetDisplayName
                ?? (pendingExportPlan.targetKind === "webp" ? "scene.webp" : "scene.svg")}
            </span>
            {pendingExportPlan.targetKind === "webp" && (
              <span className="plan-label">
                {pendingExportPlan.requestedOutputWidth === undefined
                  ? "Original width"
                  : `${pendingExportPlan.requestedOutputWidth} px wide`}
                {" · "}
                {WEBP_QUALITY_LABEL[pendingExportPlan.requestedQuality ?? 94]}
                {pendingExportPlan.sharpChroma && " · Sharp chroma"}
                {pendingExportPlan.requestedResizeFilter && (
                  <>{" · "}{WEBP_RESIZE_FILTER_LABEL[pendingExportPlan.requestedResizeFilter]}</>
                )}
              </span>
            )}
            <button
              type="button"
              className="toolbar-btn confirm-btn"
              onClick={() => pendingExportPlan.planId && onApplyExportPlan(pendingExportPlan.planId)}
              disabled={isActionInProgress || !pendingExportPlan.planId}
              aria-label="Confirm Export Plan"
            >
              ✓ Confirm Export
            </button>
            <button
              type="button"
              className="toolbar-btn cancel-btn"
              onClick={onCancelExportPlan}
              disabled={isActionInProgress}
              aria-label="Cancel Export Plan"
            >
              ✕
            </button>
          </div>
        )}

        {canExportWebp && !pendingExportPlan && (
          <>
            {responsiveWidths.length > 0 && (
              <select
                className="toolbar-btn"
                aria-label="WebP width"
                value={selectedWidth}
                onChange={event => setWebpWidth(Number(event.currentTarget.value))}
                disabled={isActionInProgress || !canSaveOrExport}
              >
                <option value={0}>Original width</option>
                {responsiveWidths.map(width => <option key={width} value={width}>{width} px</option>)}
              </select>
            )}
            {selectedWidth > 0 && (
              <select
                className="toolbar-btn"
                aria-label="WebP resize filter"
                value={resizeFilter}
                onChange={event => {
                  const selected = event.currentTarget.value;
                  const filter = WEBP_RESIZE_FILTERS.find(option => option === selected);
                  if (filter !== undefined) setResizeFilter(filter);
                }}
                disabled={isActionInProgress || !canSaveOrExport}
              >
                {WEBP_RESIZE_FILTERS.map(filter => (
                  <option key={filter} value={filter}>{WEBP_RESIZE_FILTER_LABEL[filter]}</option>
                ))}
              </select>
            )}
            <select
              className="toolbar-btn"
              aria-label="WebP quality"
              value={webpQuality}
              onChange={event => {
                const selected = Number(event.currentTarget.value);
                setWebpQuality(WEBP_QUALITIES.find(quality => quality === selected) ?? 94);
              }}
              disabled={isActionInProgress || !canSaveOrExport}
            >
              {WEBP_QUALITIES.map(quality => (
                <option key={quality} value={quality}>{WEBP_QUALITY_LABEL[quality]}</option>
              ))}
            </select>
            <label>
              <input
                type="checkbox"
                checked={sharpChroma}
                onChange={event => setSharpChroma(event.currentTarget.checked)}
                disabled={isActionInProgress || !canSaveOrExport}
              />
              Sharp chroma
            </label>
            <button
              type="button"
              className="toolbar-btn"
              onClick={() => onInitiateExportPlan(
                "webp", selectedWidth || undefined, webpQuality === 94 ? undefined : webpQuality, sharpChroma || undefined,
                selectedWidth > 0 && resizeFilter !== "Lanczos" ? resizeFilter : undefined,
              )}
              disabled={isActionInProgress || !canSaveOrExport}
              aria-label="Export WebP Plan"
              title={webpEncoder?.version ? `ImageMagick ${webpEncoder.version}` : undefined}
            >
              Export WebP…
            </button>
          </>
        )}

        {needsEncoder && !pendingExportPlan && (
          <span className="plan-label" role="status" data-testid="webp-encoder-message">
            {webpEncoder?.message}
            {onChooseWebpEncoder && (
              <button
                type="button"
                className="toolbar-btn"
                onClick={onChooseWebpEncoder}
                disabled={isActionInProgress}
                aria-label="Choose ImageMagick"
              >
                Choose ImageMagick…
              </button>
            )}
          </span>
        )}

        {/* Token Bind */}
        <button
          type="button"
          className="toolbar-btn"
          onClick={onBindTokens}
          disabled={isActionInProgress}
          aria-label="Bind Brand Tokens"
        >
          🎨 Bind Tokens
        </button>
      </div>

      {/* New Scene Modal */}
      {showNewModal && (
        <div className="modal-backdrop" data-testid="new-scene-modal">
          <div className="modal-dialog">
            <h3>Create New Vector Scene</h3>
            <div className="inspector-row">
              <label htmlFor="new-profile-select">Profile</label>
              <select
                id="new-profile-select"
                value={newProfile}
                onChange={(e) => setNewProfile(e.target.value as SceneProfile)}
              >
                <option value="illustration">Illustration</option>
                <option value="diagram">Diagram</option>
                <option value="editorial">Editorial</option>
                <option value="promotional">Promotional</option>
                <option value="pattern">Pattern</option>
              </select>
            </div>
            <div className="inspector-row">
              <label htmlFor="new-preset-select">Preset</label>
              <select
                id="new-preset-select"
                value={newPreset}
                onChange={(e) => setNewPreset(e.target.value as ScenePresetName)}
              >
                <option value="hero">Hero (1440×720)</option>
                <option value="section">Section (1200×600)</option>
                <option value="diagram">Diagram (800×600)</option>
                <option value="figure">Figure (600×400)</option>
                <option value="social">Social (1200×630)</option>
              </select>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="toolbar-btn primary"
                onClick={() => {
                  setShowNewModal(false);
                  onNewScene(newPreset, newProfile);
                }}
              >
                Create
              </button>
              <button
                type="button"
                className="toolbar-btn"
                onClick={() => setShowNewModal(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
