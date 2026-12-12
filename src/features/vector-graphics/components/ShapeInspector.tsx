import React from "react";
import type {
  ArrowheadType,
  CardinalAnchor,
  ChildGroupOperation,
  ConnectorEndpoint,
  ConnectorRouting,
  GroupElement,
  LabelElement,
  PathElement,
  Presentation,
  SceneDefinitions,
  SceneElement,
  ScenePathSuggestions,
  SplitPathOperation,
  TransformOperation,
} from "../types";
import { PresentationEditor } from "./PresentationEditor";
import { TransformEditor } from "./TransformEditor";
import { validateSceneElement } from "../vector-graphics-bridge";

export interface ShapeInspectorProps {
  element: SceneElement | null;
  onChange: (updated: SceneElement) => void;
  /** Group editors appear only when both of these are given. */
  onReplaceGroup?: ((replacement: GroupElement) => Promise<boolean>) | undefined;
  onEditChildGroup?: ((operation: ChildGroupOperation) => Promise<boolean>) | undefined;
  /** Resolves false when Studio refuses the cut; the form then keeps its inputs. */
  onSplitPath?: ((operation: SplitPathOperation) => Promise<boolean>) | undefined;
  suggestionBasis?: string | undefined;
  onSuggestPathSplits?: ((pathId: string) => Promise<ScenePathSuggestions | null>) | undefined;
  definitions?: SceneDefinitions | undefined;
  onUpdateDefinitions?: ((definitions: SceneDefinitions) => void) | undefined;
}

function namedPaths(elements: readonly SceneElement[]): (PathElement & { id: string })[] {
  return elements.flatMap(element => {
    if (element.type === "group") return namedPaths(element.children);
    return element.type === "path" && element.id ? [{ ...element, id: element.id }] : [];
  });
}

function replacePath(elements: readonly SceneElement[], id: string, d: string): SceneElement[] {
  return elements.map(element => {
    if (element.type === "group") return { ...element, children: replacePath(element.children, id, d) };
    return element.type === "path" && element.id === id ? { ...element, d } : element;
  });
}

function GroupPathEditor({
  group,
  onApply,
}: {
  group: GroupElement;
  onApply: (replacement: GroupElement) => Promise<boolean>;
}) {
  const fieldsId = React.useId();
  const [selectedId, setSelectedId] = React.useState("");
  const [draft, setDraft] = React.useState<{ id: string; original: string; value: string } | null>(null);
  const [applyFailed, setApplyFailed] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const paths = namedPaths(group.children);
  if (!group.id || (paths.length === 0 && !draft)) return null;

  const path = paths.find(candidate => candidate.id === selectedId);
  const value = draft?.value ?? path?.d ?? "";
  const stale = draft !== null && (draft.id !== path?.id || draft.original !== path?.d);
  const canApply = path !== undefined && !stale && value.trim().length > 0 && value !== path.d;

  function resetDraft() {
    setDraft(null);
    setApplyFailed(false);
  }

  async function apply() {
    if (!path || !canApply || saving) return;
    setSaving(true);
    setApplyFailed(false);
    try {
      const replacement = { ...group, children: replacePath(group.children, path.id, value) };
      if (await onApply(replacement)) setDraft(null);
      else setApplyFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <fieldset className="inspector-group" disabled={saving}>
      <legend className="inspector-legend">Paths in group</legend>
      <div className="inspector-row">
        <label htmlFor={`${fieldsId}-select`}>Group path</label>
        <select id={`${fieldsId}-select`} value={path?.id ?? ""} onChange={event => {
          setSelectedId(event.target.value);
          resetDraft();
        }}>
          <option value="">Select a path</option>
          {paths.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.id}</option>)}
        </select>
      </div>
      {(path || draft) && (
        <>
          <div className="inspector-row">
            <label htmlFor={`${fieldsId}-data`}>Group path data</label>
            <textarea id={`${fieldsId}-data`} rows={4} value={value} readOnly={stale} onChange={event => {
              if (!path || stale) return;
              const next = event.target.value;
              setDraft(next === path.d ? null : { id: path.id, original: path.d, value: next });
              setApplyFailed(false);
            }} />
          </div>
          {stale && <p role="status">The path changed. Reload its data before applying another edit.</p>}
          {applyFailed && <p role="alert">Studio could not apply the path. Your draft is still here.</p>}
          <button type="button" disabled={!canApply} className="toolbar-btn" onClick={() => void apply()}>
            Apply path edit
          </button>
          {stale && <button type="button" className="toolbar-btn" onClick={resetDraft}>Reload path data</button>}
        </>
      )}
    </fieldset>
  );
}

function GroupJsonEditor({
  group,
  onApply,
}: {
  group: GroupElement;
  onApply: (replacement: GroupElement) => Promise<boolean>;
}) {
  const fieldId = React.useId();
  const [draft, setDraft] = React.useState<{ source: string; text: string } | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const isOpen = draft !== null;
  const currentSource = React.useMemo(() => isOpen ? JSON.stringify(group, null, 2) : null, [group, isOpen]);

  function loadGroup() {
    const source = JSON.stringify(group, null, 2);
    setDraft({ source, text: source });
    setError(null);
  }

  if (!draft) {
    return <button type="button" className="toolbar-btn" onClick={loadGroup}>Edit group JSON</button>;
  }

  const stale = draft.source !== currentSource;
  const canApply = !stale && draft.text.trim().length > 0 && draft.text !== draft.source;

  async function apply() {
    if (!draft || !canApply || saving) return;
    let replacement: SceneElement;
    try {
      replacement = validateSceneElement(JSON.parse(draft.text));
    } catch {
      setError("Enter valid JSON for a scene group.");
      return;
    }
    if (replacement.type !== "group" || replacement.id !== group.id || replacement.children.length === 0) {
      setError("Keep the selected group’s ID and include at least one child.");
      return;
    }

    setSaving(true);
    setError(null);
    try {
      if (await onApply(replacement)) setDraft(null);
      else setError("Studio could not apply the group. Your draft is still here.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <fieldset className="inspector-group" disabled={saving}>
      <legend className="inspector-legend">Edit entire group</legend>
      <div className="inspector-row">
        <label htmlFor={fieldId}>Group JSON</label>
        <textarea id={fieldId} rows={10} value={draft.text} onChange={event => {
          setDraft({ source: draft.source, text: event.target.value });
          setError(null);
        }} />
      </div>
      {stale && <p role="status">The group changed. Reload its JSON before applying another edit.</p>}
      {error && <p role="alert">{error}</p>}
      <button type="button" className="toolbar-btn" disabled={!canApply} onClick={() => void apply()}>
        Apply group edit
      </button>
      {stale && <button type="button" className="toolbar-btn" onClick={loadGroup}>Reload group JSON</button>}
      <button type="button" className="toolbar-btn" onClick={() => setDraft(null)}>Cancel group edit</button>
    </fieldset>
  );
}

function ChildGroupEditor({ group, parentGroupId, onEdit }: {
  group: GroupElement;
  parentGroupId: string;
  onEdit: (operation: ChildGroupOperation) => Promise<boolean>;
}) {
  const fieldId = React.useId();
  const [draft, setDraft] = React.useState<{ parent: GroupElement; text: string } | null>(null);
  const [selectedId, setSelectedId] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const stale = draft !== null && draft.parent !== group;
  const childGroups = group.children.filter(child => child.type === "group" && child.id);
  const selected = childGroups.some(child => child.id === selectedId);

  async function apply(operation: ChildGroupOperation) {
    setSaving(true);
    setError(null);
    try {
      if (await onEdit(operation)) {
        setDraft(null);
        setSelectedId("");
      } else {
        setError("Studio could not apply the child group edit. Your draft is still here.");
      }
    } finally {
      setSaving(false);
    }
  }

  function append() {
    if (!draft || stale || saving) return;
    try {
      if (new TextEncoder().encode(draft.text).byteLength > 1024 * 1024) {
        setError("Child group JSON exceeds the 1 MiB edit limit.");
        return;
      }
      const child = validateSceneElement(JSON.parse(draft.text));
      if (child.type !== "group" || !child.id || child.children.length === 0) {
        setError("Enter a named group with at least one child.");
        return;
      }
      void apply({ type: "appendChildGroup", parentGroupId, group: child });
    } catch {
      setError("Enter valid JSON for a child group.");
    }
  }

  return (
    <fieldset className="inspector-group" disabled={saving}>
      <legend className="inspector-legend">Child groups</legend>
      {draft ? <>
        <label htmlFor={fieldId}>Child group JSON</label>
        <textarea id={fieldId} rows={6} value={draft.text} onChange={event => {
          setDraft({ ...draft, text: event.target.value });
          setError(null);
        }} />
        {stale && <>
          <p role="status">The parent group changed. Review the draft before applying it.</p>
          <button type="button" className="toolbar-btn" onClick={() => setDraft({ ...draft, parent: group })}>
            Review against current group
          </button>
        </>}
        <button type="button" className="toolbar-btn" disabled={stale || !draft.text.trim()} onClick={append}>
          Append child group
        </button>
        <button type="button" className="toolbar-btn" onClick={() => { setDraft(null); setError(null); }}>
          Cancel child group edit
        </button>
      </> : <>
        <button type="button" className="toolbar-btn" onClick={() => {
          setDraft({ parent: group, text: "" });
          setError(null);
        }}>Add child group</button>
        {childGroups.length > 0 && group.children.length > 1 && <>
          <label htmlFor={`${fieldId}-remove`}>Child group to remove</label>
          <select id={`${fieldId}-remove`} value={selected ? selectedId : ""} onChange={event => setSelectedId(event.target.value)}>
            <option value="">Select a child group</option>
            {childGroups.map(child => <option key={child.id} value={child.id}>{child.id}</option>)}
          </select>
          <button type="button" className="toolbar-btn" disabled={!selected || saving} onClick={() =>
            void apply({ type: "removeChildGroup", parentGroupId, groupId: selectedId })}>
            Remove child group
          </button>
        </>}
      </>}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  );
}

const OUTDATED_CUT_SUGGESTIONS = "The scene changed. Find cut suggestions again.";
const UNAVAILABLE_CUT_SUGGESTIONS = "Cut suggestions are unavailable. You can still enter a cut manually.";

function cutSuggestionFailure(error: unknown): string {
  if (typeof error === "object" && error !== null &&
      "schemaVersion" in error && error.schemaVersion === 1 && "reasonCode" in error) {
    switch (error.reasonCode) {
      case "request-busy":
      case "sidecar-busy":
        return "The scene worker is busy. Try again when the current operation finishes.";
      case "stale":
      case "context-stale":
        return OUTDATED_CUT_SUGGESTIONS;
    }
  }
  return UNAVAILABLE_CUT_SUGGESTIONS;
}

function PathPartitionEditor({ pathId, onApply, suggestionBasis, onSuggest }: {
  pathId: string;
  onApply: (request: SplitPathOperation) => Promise<boolean>;
  suggestionBasis: string | undefined;
  onSuggest: ShapeInspectorProps["onSuggestPathSplits"];
}) {
  const fieldsId = React.useId();
  const [axis, setAxis] = React.useState<"x" | "y">("x");
  const [manualCut, setManualCut] = React.useState("");
  const [suggestedCut, setSuggestedCut] = React.useState<{ basis: string; value: string } | null>(null);
  const [lookup, setLookup] = React.useState<{ basis: string; result: ScenePathSuggestions } | null>(null);
  const [lookupNotice, setLookupNotice] = React.useState<{ basis: string; text: string } | null>(null);
  const lookupInFlight = React.useRef(false);
  const [lookingUp, setLookingUp] = React.useState(false);
  const cut = suggestedCut && suggestedCut.basis === suggestionBasis ? suggestedCut.value : manualCut;
  const currentLookup = lookup && lookup.basis === suggestionBasis ? lookup : null;
  const suggestions = currentLookup?.result[axis === "x" ? "vertical" : "horizontal"];
  const currentNotice = lookupNotice?.basis === suggestionBasis ? lookupNotice : null;
  const lastLookupBasis = lookupNotice?.basis ?? lookup?.basis;
  const outdatedLookup = lastLookupBasis !== undefined && lastLookupBasis !== suggestionBasis;

  function setCut(value: string) {
    setSuggestedCut(null);
    setManualCut(value);
  }

  async function findCuts() {
    if (!onSuggest || suggestionBasis === undefined || lookupInFlight.current || pending) return;
    lookupInFlight.current = true;
    setLookingUp(true);
    setLookupNotice(null);
    try {
      const result = await onSuggest(pathId);
      if (result) setLookup({ basis: suggestionBasis, result });
      else setLookupNotice({ basis: suggestionBasis, text: UNAVAILABLE_CUT_SUGGESTIONS });
    } catch (error) {
      setLookupNotice({ basis: suggestionBasis, text: cutSuggestionFailure(error) });
    } finally {
      lookupInFlight.current = false;
      setLookingUp(false);
    }
  }
  const [newId, setNewId] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const [refused, setRefused] = React.useState(false);
  const coordinate = Number(cut);
  const id = newId.trim();
  const ready = /^-?\d+$/.test(cut.trim()) && Number.isSafeInteger(coordinate) && id.length > 0 && id !== pathId;

  async function apply() {
    if (!ready || pending || lookupInFlight.current) return;
    setPending(true);
    setRefused(false);
    try {
      const position = axis === "x" ? { cutX: coordinate } : { cutY: coordinate };
      if (await onApply({ type: "splitPath", id: pathId, newId: id, ...position })) {
        setCut("");
        setNewId("");
      } else {
        setRefused(true);
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <fieldset className="inspector-group" disabled={pending}>
      <legend className="inspector-legend">Split contours</legend>
      <div className="inspector-row">
        <label htmlFor={`${fieldsId}-axis`}>Cut orientation</label>
        <select id={`${fieldsId}-axis`} value={axis} onChange={event => {
          setSuggestedCut(null);
          setAxis(event.target.value === "y" ? "y" : "x");
        }}>
          <option value="x">Vertical</option>
          <option value="y">Horizontal</option>
        </select>
      </div>
      <div className="inspector-row">
        <label htmlFor={`${fieldsId}-cut`}>{axis === "x" ? "Vertical cut (x)" : "Horizontal cut (y)"}</label>
        <input id={`${fieldsId}-cut`} type="number" step="1" value={cut}
          onChange={event => setCut(event.target.value)} />
      </div>
      <div className="inspector-row">
        <label htmlFor={`${fieldsId}-new-id`}>{axis === "x" ? "Left path ID" : "Upper path ID"}</label>
        <input id={`${fieldsId}-new-id`} value={newId} onChange={event => setNewId(event.target.value)} />
      </div>
      {onSuggest && suggestionBasis !== undefined && (
        <div aria-busy={lookingUp}>
          <button type="button" className="toolbar-btn" disabled={lookingUp} onClick={() => void findCuts()}>
            Find cut suggestions
          </button>
          <div role="status">
            {lookingUp ? "Finding gaps…" : currentNotice?.text ?? (suggestions
              ? (suggestions.available === 0 ? "No gaps for this direction." :
                `Showing ${suggestions.candidates.length} of ${suggestions.available} gaps.`)
              : outdatedLookup ? OUTDATED_CUT_SUGGESTIONS : null)}
          </div>
          {suggestions && suggestions.candidates.length > 0 && (
            <ul aria-label="Suggested cuts">
              {suggestions.candidates.map(candidate => (
                <li key={candidate.coordinate}>
                  <button type="button" className="toolbar-btn" disabled={lookingUp} onClick={() => {
                    setManualCut("");
                    setSuggestedCut({ basis: suggestionBasis, value: String(candidate.coordinate) });
                    setRefused(false);
                  }}>
                    Use cut {candidate.coordinate}
                  </button>
                  <span>{` Range ${candidate.range[0]} to ${candidate.range[1]}. ${candidate.beforeContours} and ${candidate.afterContours} contours.`}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <button type="button" className="toolbar-btn" disabled={!ready || lookingUp} onClick={() => void apply()}>Split path</button>
      {refused && <p role="alert">The split was refused. Choose a gap between contours and a new path ID.</p>}
    </fieldset>
  );
}

export function ShapeInspector({
  element,
  onChange,
  onReplaceGroup,
  onEditChildGroup,
  onSplitPath,
  suggestionBasis,
  onSuggestPathSplits,
  definitions,
  onUpdateDefinitions,
}: ShapeInspectorProps) {
  if (!element) {
    return (
      <div className="shape-inspector-panel empty" data-testid="shape-inspector">
        <p className="empty-message">Select a layer to view and edit its properties.</p>
      </div>
    );
  }

  const update = (patch: Partial<SceneElement>) => {
    onChange({ ...element, ...patch } as SceneElement);
  };

  const updateId = (id: string) => {
    update({ id: id.trim() || undefined });
  };

  const updatePresentation = (presentation: Presentation) => {
    update({ presentation });
  };

  const updateTransforms = (transform: readonly TransformOperation[]) => {
    update({ transform });
  };

  return (
    <div className="shape-inspector-panel" data-testid="shape-inspector">
      <header className="inspector-header">
        <h3 className="section-kicker">Inspector: {element.type.toUpperCase()}</h3>
      </header>

      {/* ID Field */}
      <div className="inspector-row">
        <label htmlFor="elem-id">Element ID</label>
        <input
          type="text"
          id="elem-id"
          aria-label="Element ID"
          placeholder="e.g. hero-title"
          value={element.id ?? ""}
          onChange={(e) => updateId(e.target.value)}
        />
      </div>

      {/* 1. Rect */}
      {element.type === "rect" && (
        <fieldset className="inspector-group">
          <legend className="inspector-legend">Geometry</legend>
          <div className="inspector-coord-row">
            <label>
              X:
              <input
                type="number"
                aria-label="Rectangle X"
                value={element.x}
                onChange={(e) => update({ x: parseFloat(e.target.value) || 0 })}
              />
            </label>
            <label>
              Y:
              <input
                type="number"
                aria-label="Rectangle Y"
                value={element.y}
                onChange={(e) => update({ y: parseFloat(e.target.value) || 0 })}
              />
            </label>
          </div>
          <div className="inspector-coord-row">
            <label>
              Width:
              <input
                type="number"
                aria-label="Rectangle Width"
                min="0"
                value={element.width}
                onChange={(e) => update({ width: parseFloat(e.target.value) || 0 })}
              />
            </label>
            <label>
              Height:
              <input
                type="number"
                aria-label="Rectangle Height"
                min="0"
                value={element.height}
                onChange={(e) => update({ height: parseFloat(e.target.value) || 0 })}
              />
            </label>
          </div>
          <div className="inspector-coord-row">
            <label>
              Rx:
              <input
                type="number"
                aria-label="Rectangle Rx"
                min="0"
                value={element.rx ?? 0}
                onChange={(e) => update({ rx: parseFloat(e.target.value) || 0 })}
              />
            </label>
            <label>
              Ry:
              <input
                type="number"
                aria-label="Rectangle Ry"
                min="0"
                value={element.ry ?? 0}
                onChange={(e) => update({ ry: parseFloat(e.target.value) || 0 })}
              />
            </label>
          </div>
        </fieldset>
      )}

      {/* 2. Circle */}
      {element.type === "circle" && (
        <fieldset className="inspector-group">
          <legend className="inspector-legend">Geometry</legend>
          <div className="inspector-coord-row">
            <label>
              CX:
              <input
                type="number"
                aria-label="Circle CX"
                value={element.cx}
                onChange={(e) => update({ cx: parseFloat(e.target.value) || 0 })}
              />
            </label>
            <label>
              CY:
              <input
                type="number"
                aria-label="Circle CY"
                value={element.cy}
                onChange={(e) => update({ cy: parseFloat(e.target.value) || 0 })}
              />
            </label>
          </div>
          <div className="inspector-coord-row">
            <label>
              Radius:
              <input
                type="number"
                aria-label="Circle Radius"
                min="0"
                value={element.r}
                onChange={(e) => update({ r: parseFloat(e.target.value) || 0 })}
              />
            </label>
          </div>
        </fieldset>
      )}

      {/* 3. Ellipse */}
      {element.type === "ellipse" && (
        <fieldset className="inspector-group">
          <legend className="inspector-legend">Geometry</legend>
          <div className="inspector-coord-row">
            <label>
              CX:
              <input
                type="number"
                aria-label="Ellipse CX"
                value={element.cx}
                onChange={(e) => update({ cx: parseFloat(e.target.value) || 0 })}
              />
            </label>
            <label>
              CY:
              <input
                type="number"
                aria-label="Ellipse CY"
                value={element.cy}
                onChange={(e) => update({ cy: parseFloat(e.target.value) || 0 })}
              />
            </label>
          </div>
          <div className="inspector-coord-row">
            <label>
              RX:
              <input
                type="number"
                aria-label="Ellipse RX"
                min="0"
                value={element.rx}
                onChange={(e) => update({ rx: parseFloat(e.target.value) || 0 })}
              />
            </label>
            <label>
              RY:
              <input
                type="number"
                aria-label="Ellipse RY"
                min="0"
                value={element.ry}
                onChange={(e) => update({ ry: parseFloat(e.target.value) || 0 })}
              />
            </label>
          </div>
        </fieldset>
      )}

      {/* 4. Line */}
      {element.type === "line" && (
        <fieldset className="inspector-group">
          <legend className="inspector-legend">Line Coordinates</legend>
          <div className="inspector-coord-row">
            <label>
              X1:
              <input
                type="number"
                aria-label="Line X1"
                value={element.x1}
                onChange={(e) => update({ x1: parseFloat(e.target.value) || 0 })}
              />
            </label>
            <label>
              Y1:
              <input
                type="number"
                aria-label="Line Y1"
                value={element.y1}
                onChange={(e) => update({ y1: parseFloat(e.target.value) || 0 })}
              />
            </label>
          </div>
          <div className="inspector-coord-row">
            <label>
              X2:
              <input
                type="number"
                aria-label="Line X2"
                value={element.x2}
                onChange={(e) => update({ x2: parseFloat(e.target.value) || 0 })}
              />
            </label>
            <label>
              Y2:
              <input
                type="number"
                aria-label="Line Y2"
                value={element.y2}
                onChange={(e) => update({ y2: parseFloat(e.target.value) || 0 })}
              />
            </label>
          </div>
        </fieldset>
      )}

      {/* 5. Polyline & 6. Polygon */}
      {(element.type === "polyline" || element.type === "polygon") && (
        <fieldset className="inspector-group">
          <legend className="inspector-legend">
            Points ({element.points.length})
          </legend>
          <div className="points-editor-list">
            {element.points.map(([px, py], pIdx) => (
              <div key={pIdx} className="point-item-row">
                <span>P{pIdx}:</span>
                <input
                  type="number"
                  aria-label={`Point ${pIdx} X`}
                  value={px}
                  onChange={(e) => {
                    const nextPoints = element.points.map((pt, i) =>
                      i === pIdx ? ([parseFloat(e.target.value) || 0, pt[1]] as const) : pt,
                    );
                    update({ points: nextPoints });
                  }}
                />
                <input
                  type="number"
                  aria-label={`Point ${pIdx} Y`}
                  value={py}
                  onChange={(e) => {
                    const nextPoints = element.points.map((pt, i) =>
                      i === pIdx ? ([pt[0], parseFloat(e.target.value) || 0] as const) : pt,
                    );
                    update({ points: nextPoints });
                  }}
                />
                <button
                  type="button"
                  className="remove-op-btn"
                  onClick={() => {
                    const nextPoints = element.points.filter((_, i) => i !== pIdx);
                    update({ points: nextPoints });
                  }}
                  aria-label={`Remove point ${pIdx}`}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            className="action-btn-xs"
            onClick={() => {
              const last = element.points[element.points.length - 1] ?? [0, 0];
              update({ points: [...element.points, [last[0] + 20, last[1] + 20]] });
            }}
          >
            + Add Point
          </button>
        </fieldset>
      )}

      {/* 7. Path */}
      {element.type === "path" && (
        <fieldset className="inspector-group">
          <legend className="inspector-legend">SVG Path Data</legend>
          <div className="inspector-row">
            <label htmlFor="path-d">Path Data (d)</label>
            <textarea
              id="path-d"
              aria-label="Path d attribute"
              rows={4}
              value={element.d}
              onChange={(e) => update({ d: e.target.value })}
            />
          </div>
        </fieldset>
      )}

      {element.type === "path" && element.id && onSplitPath && !element.transform?.length &&
        element.bounds === undefined && element.presentation?.fill?.type === "solid" &&
        Object.keys(element.presentation).every(key => key === "fill" || key === "fillRule") && (
          <PathPartitionEditor key={element.id} pathId={element.id} onApply={onSplitPath}
            suggestionBasis={suggestionBasis} onSuggest={onSuggestPathSplits} />
      )}

      {/* 8. Group */}
      {element.type === "group" && (
        <fieldset className="inspector-group" data-testid="group-children-editor">
          <legend className="inspector-legend">Group Children ({element.children.length})</legend>
          {element.children.length === 0 ? (
            <p className="empty-message">No children in this group.</p>
          ) : (
            <ul className="group-children-list" style={{ listStyle: "none", padding: 0, margin: "0 0 8px 0" }}>
              {element.children.map((child, idx) => (
                <li
                  key={child.id ?? idx}
                  className="group-child-item"
                  style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "4px" }}
                >
                  <span className="child-type-badge" style={{ fontWeight: "bold", fontSize: "11px", minWidth: "50px" }}>
                    {child.type}
                  </span>
                  <span className="child-id-label" style={{ fontSize: "11px", color: "#b8a9ff", flex: 1 }}>
                    {child.id || `child-${idx}`}
                  </span>
                  <button
                    type="button"
                    className="toolbar-btn btn-xs"
                    style={{ padding: "2px 6px", fontSize: "10px" }}
                    aria-label={`Move child ${idx} up`}
                    disabled={idx === 0}
                    onClick={() => {
                      const newChildren = [...element.children];
                      const [moved] = newChildren.splice(idx, 1);
                      if (moved) {
                        newChildren.splice(idx - 1, 0, moved);
                        update({ children: newChildren });
                      }
                    }}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="toolbar-btn btn-xs"
                    style={{ padding: "2px 6px", fontSize: "10px" }}
                    aria-label={`Move child ${idx} down`}
                    disabled={idx === element.children.length - 1}
                    onClick={() => {
                      const newChildren = [...element.children];
                      const [moved] = newChildren.splice(idx, 1);
                      if (moved) {
                        newChildren.splice(idx + 1, 0, moved);
                        update({ children: newChildren });
                      }
                    }}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="toolbar-btn btn-xs"
                    style={{ padding: "2px 6px", fontSize: "10px", color: "#f87171" }}
                    aria-label={`Remove child ${idx}`}
                    onClick={() => {
                      const newChildren = element.children.filter((_, i) => i !== idx);
                      update({ children: newChildren });
                    }}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="inspector-row" style={{ marginTop: "6px" }}>
            <button
              type="button"
              className="toolbar-btn"
              style={{ fontSize: "11px", padding: "4px 8px" }}
              aria-label="Add child to group"
              onClick={() => {
                const newChild: SceneElement = {
                  type: "rect",
                  id: `rect-${Date.now()}`,
                  x: 0,
                  y: 0,
                  width: 50,
                  height: 50,
                  presentation: { fill: { type: "solid", color: "#38bdf8" } },
                };
                update({ children: [...element.children, newChild] });
              }}
            >
              + Add Child Rect
            </button>
          </div>
        </fieldset>
      )}

      {element.type === "group" && onReplaceGroup && onEditChildGroup && (
        <>
          <GroupPathEditor key={`paths:${element.id}`} group={element} onApply={onReplaceGroup} />
          {element.id && <GroupJsonEditor key={`json:${element.id}`} group={element} onApply={onReplaceGroup} />}
          {element.id && <ChildGroupEditor key={`children:${element.id}`} group={element} parentGroupId={element.id} onEdit={onEditChildGroup} />}
        </>
      )}

      {/* 9. Use */}
      {element.type === "use" && (
        <fieldset className="inspector-group">
          <legend className="inspector-legend">Symbol Instance (Use)</legend>
          {definitions?.symbols && definitions.symbols.length > 0 && (
            <div className="inspector-row">
              <label htmlFor="use-symbol-select">Symbol Reference</label>
              <select
                id="use-symbol-select"
                aria-label="Select symbol reference"
                value={element.href.startsWith("#") ? element.href.slice(1) : ""}
                onChange={(e) => {
                  if (e.target.value) {
                    update({ href: `#${e.target.value}` });
                  }
                }}
              >
                <option value="">-- Choose local symbol --</option>
                {definitions.symbols.map((sym) => (
                  <option key={sym.id} value={sym.id}>
                    {sym.id}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="inspector-row">
            <label htmlFor="use-href">Symbol Href</label>
            <input
              type="text"
              id="use-href"
              aria-label="Use href"
              value={element.href}
              onChange={(e) => update({ href: e.target.value })}
            />
          </div>
          <div className="inspector-coord-row">
            <label>
              X:
              <input
                type="number"
                aria-label="Use X"
                value={element.x ?? 0}
                onChange={(e) => update({ x: parseFloat(e.target.value) || 0 })}
              />
            </label>
            <label>
              Y:
              <input
                type="number"
                aria-label="Use Y"
                value={element.y ?? 0}
                onChange={(e) => update({ y: parseFloat(e.target.value) || 0 })}
              />
            </label>
          </div>
        </fieldset>
      )}

      {/* 10. Diagram Node */}
      {element.type === "diagramNode" && (
        <fieldset className="inspector-group">
          <legend className="inspector-legend">Diagram Node</legend>
          <div className="inspector-row">
            <label htmlFor="node-label">Label</label>
            <input
              type="text"
              id="node-label"
              aria-label="Diagram node label"
              value={element.label ?? ""}
              onChange={(e) => update({ label: e.target.value })}
            />
          </div>
          <div className="inspector-coord-row">
            <label>
              X:
              <input
                type="number"
                aria-label="Node X"
                value={element.x}
                onChange={(e) => update({ x: parseFloat(e.target.value) || 0 })}
              />
            </label>
            <label>
              Y:
              <input
                type="number"
                aria-label="Node Y"
                value={element.y}
                onChange={(e) => update({ y: parseFloat(e.target.value) || 0 })}
              />
            </label>
          </div>
          <div className="inspector-coord-row">
            <label>
              Width:
              <input
                type="number"
                aria-label="Node Width"
                value={element.width}
                onChange={(e) => update({ width: parseFloat(e.target.value) || 0 })}
              />
            </label>
            <label>
              Height:
              <input
                type="number"
                aria-label="Node Height"
                value={element.height}
                onChange={(e) => update({ height: parseFloat(e.target.value) || 0 })}
              />
            </label>
          </div>
          <div className="inspector-coord-row">
            <label>
              Label Scale:
              <input
                type="number"
                step="0.1"
                aria-label="Node label scale"
                value={element.labelScale ?? 1}
                onChange={(e) => update({ labelScale: parseFloat(e.target.value) || 1 })}
              />
            </label>
          </div>
        </fieldset>
      )}

      {/* 11. Connector */}
      {element.type === "connector" && (
        <fieldset className="inspector-group">
          <legend className="inspector-legend">Connector</legend>
          <div className="inspector-row">
            <label htmlFor="connector-routing">Routing</label>
            <select
              id="connector-routing"
              aria-label="Connector routing"
              value={element.routing}
              onChange={(e) => update({ routing: e.target.value as ConnectorRouting })}
            >
              <option value="straight">Straight</option>
              <option value="orthogonal">Orthogonal</option>
            </select>
          </div>

          <div className="inspector-row">
            <label htmlFor="start-arrowhead">Start Arrowhead</label>
            <select
              id="start-arrowhead"
              aria-label="Start arrowhead"
              value={element.startArrowhead ?? "none"}
              onChange={(e) => update({ startArrowhead: e.target.value as ArrowheadType })}
            >
              <option value="none">None</option>
              <option value="triangle">Triangle</option>
              <option value="chevron">Chevron</option>
            </select>
          </div>

          <div className="inspector-row">
            <label htmlFor="end-arrowhead">End Arrowhead</label>
            <select
              id="end-arrowhead"
              aria-label="End arrowhead"
              value={element.endArrowhead ?? "none"}
              onChange={(e) => update({ endArrowhead: e.target.value as ArrowheadType })}
            >
              <option value="none">None</option>
              <option value="triangle">Triangle</option>
              <option value="chevron">Chevron</option>
            </select>
          </div>

          <div className="inspector-coord-row">
            <label>
              Arrowhead Size:
              <input
                type="number"
                aria-label="Arrowhead size"
                value={element.arrowheadSize ?? 8}
                onChange={(e) => update({ arrowheadSize: parseFloat(e.target.value) || 8 })}
              />
            </label>
          </div>
        </fieldset>
      )}

      {/* 12. Label */}
      {element.type === "label" && (
        <fieldset className="inspector-group">
          <legend className="inspector-legend">Text Label</legend>
          <div className="inspector-row">
            <label htmlFor="label-text">Text</label>
            <input
              type="text"
              id="label-text"
              aria-label="Label text"
              value={element.text}
              onChange={(e) => update({ text: e.target.value })}
            />
          </div>
          <div className="inspector-coord-row">
            <label>
              X:
              <input
                type="number"
                aria-label="Label X"
                value={element.x}
                onChange={(e) => update({ x: parseFloat(e.target.value) || 0 })}
              />
            </label>
            <label>
              Y:
              <input
                type="number"
                aria-label="Label Y"
                value={element.y}
                onChange={(e) => update({ y: parseFloat(e.target.value) || 0 })}
              />
            </label>
          </div>
          <div className="inspector-coord-row">
            <label>
              Font Scale (px):
              <input
                type="number"
                aria-label="Label scale"
                min="6"
                value={element.scale ?? 16}
                onChange={(e) => update({ scale: parseFloat(e.target.value) || 16 })}
              />
            </label>
            <label>
              Align:
              <select
                aria-label="Label alignment"
                value={element.align ?? "left"}
                onChange={(e) => update({ align: e.target.value as LabelElement["align"] })}
              >
                <option value="left">Left</option>
                <option value="center">Center</option>
                <option value="right">Right</option>
              </select>
            </label>
          </div>
        </fieldset>
      )}

      {/* Presentation Editor */}
      <PresentationEditor
        presentation={element.presentation}
        onChange={updatePresentation}
        definitions={definitions}
        onUpdateDefinitions={onUpdateDefinitions}
      />

      {/* Transform Editor */}
      <TransformEditor
        transforms={element.transform}
        onChange={updateTransforms}
      />
    </div>
  );
}
