import { useEffect, useRef, useState } from "react";

import {
  IllustrationPreviewError,
  IllustrationPreviewManager,
} from "./preview";
import {
  previewDescriptorFromSnapshot,
  type PublicIllustrationDerivative,
  type PublicIllustrationSnapshot,
} from "./illustration-snapshot";
import type { IllustrationBridge } from "./illustration-bridge";
import {
  MAX_PREVIEW_BYTES,
  MAX_PREVIEW_DIMENSION,
  MAX_PREVIEW_PIXELS,
} from "./preview";

export interface IllustrationPanelHostStatus {
  readonly state: string;
  readonly selectedProtocolVersion: string | null;
  readonly capabilities: Readonly<{
    readonly illustration?: Readonly<{
      readonly schemaVersion: 1;
      readonly methods: Readonly<{ readonly open: true; readonly previewGet: true }>;
      readonly limits: Readonly<{
        readonly maxPreviewBytes: 4_194_304;
        readonly maxDimension: 1_024;
        readonly maxPixels: 1_048_576;
        readonly maxDerivativeHandles: 4;
      }>;
      readonly state: "read-only";
    }>;
  }> | null;
}

function isIllustrationReady(
  bridge: IllustrationBridge,
  status: IllustrationPanelHostStatus | undefined,
): boolean {
  const capability = status?.capabilities?.illustration;
  return bridge.source === "rust-tauri"
    && status?.state === "ready"
    && status.selectedProtocolVersion === "1.3"
    && capability?.schemaVersion === 1
    && capability.methods.open === true
    && capability.methods.previewGet === true
    && capability.limits.maxPreviewBytes === 4_194_304
    && capability.limits.maxDimension === 1_024
    && capability.limits.maxPixels === 1_048_576
    && capability.limits.maxDerivativeHandles === 4
    && capability.state === "read-only";
}

function isPreviewEligible(derivative: PublicIllustrationDerivative): boolean {
  return derivative.byteLength <= MAX_PREVIEW_BYTES
    && derivative.width <= MAX_PREVIEW_DIMENSION
    && derivative.height <= MAX_PREVIEW_DIMENSION
    && derivative.width * derivative.height <= MAX_PREVIEW_PIXELS
    && !(derivative.mime === "image/png" && derivative.alpha === "unknown");
}

export function IllustrationPanel({
  bridge,
  hostStatus,
}: {
  readonly bridge: IllustrationBridge;
  readonly hostStatus: IllustrationPanelHostStatus | undefined;
}) {
  const ready = isIllustrationReady(bridge, hostStatus);
  const [managerEpoch, setManagerEpoch] = useState(0);
  const managerRef = useRef<IllustrationPreviewManager | undefined>(undefined);
  const requestGeneration = useRef(0);
  const [snapshot, setSnapshot] = useState<PublicIllustrationSnapshot>();
  const [renderedDerivative, setRenderedDerivative] = useState<PublicIllustrationDerivative>();
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [message, setMessage] = useState("No illustration selected.");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const manager = ready ? new IllustrationPreviewManager() : undefined;
    managerRef.current = manager;
    // Selection and the reset effect advance requestGeneration themselves. Not
    // advancing it here keeps a preview requested just before this effect
    // runs from being cancelled with the panel left busy.
    return () => {
      if (managerRef.current === manager) managerRef.current = undefined;
      manager?.dispose();
    };
  }, [bridge, ready, managerEpoch]);

  useEffect(() => {
    requestGeneration.current += 1;
    setSnapshot(undefined);
    setRenderedDerivative(undefined);
    setPreviewUrl(null);
    setMessage("No illustration selected.");
    setBusy(false);
    setManagerEpoch((value) => value + 1);
  }, [bridge, ready]);

  if (!ready) return null;

  const selectIllustration = async () => {
    const generation = ++requestGeneration.current;
    setBusy(true);
    setMessage("Selecting illustration…");
    try {
      const result = await bridge.selectIllustration();
      if (generation !== requestGeneration.current) return;
      if (result.cancelled) {
        setMessage("Illustration selection cancelled.");
        setBusy(false);
        return;
      }
      setSnapshot(result.illustration);
      setRenderedDerivative(undefined);
      setPreviewUrl(null);
      setMessage("Illustration ready. Choose a derivative to preview.");
      setManagerEpoch((value) => value + 1);
      setBusy(false);
    } catch {
      if (generation !== requestGeneration.current) return;
      setMessage("Illustration selection unavailable.");
      setBusy(false);
    }
  };

  const showPreview = async (derivative: PublicIllustrationDerivative) => {
    if (snapshot === undefined || !isPreviewEligible(derivative)) return;
    if (managerRef.current === undefined) return;
    const generation = ++requestGeneration.current;
    setBusy(true);
    setMessage("Loading illustration preview…");
    try {
      const response = await bridge.preview({ derivativeHandle: derivative.derivativeHandle });
      if (generation !== requestGeneration.current) return;
      // Bind to the manager current when the response arrives: the one current
      // at the click may have been replaced for this same snapshot since.
      const manager = managerRef.current;
      if (manager === undefined) return;
      const url = await manager.replace(
        response,
        previewDescriptorFromSnapshot(derivative),
        () => managerRef.current === manager && generation === requestGeneration.current,
      );
      if (generation !== requestGeneration.current) return;
      if (url !== null) {
        setPreviewUrl(url);
        setRenderedDerivative(derivative);
        setMessage("Illustration preview ready.");
      }
      setBusy(false);
    } catch (error) {
      if (generation !== requestGeneration.current) return;
      setMessage(error instanceof IllustrationPreviewError
        ? "Illustration preview unavailable."
        : "Illustration preview request failed.");
      setBusy(false);
    }
  };

  return (
    <section className="illustration-panel" aria-labelledby="illustration-panel-heading" data-testid="illustration-panel">
      <header>
        <h2 id="illustration-panel-heading">Illustration preview</h2>
        <p>Read-only verified carrier access. Authoring, export, and install are unavailable.</p>
      </header>
      <button type="button" onClick={() => { void selectIllustration(); }} disabled={busy}>
        Choose illustration
      </button>
      <p role="status" aria-live="polite" data-testid="illustration-status">{message}</p>
      {snapshot ? (
        <div data-testid="illustration-snapshot">
          <p>{snapshot.illustrationId} · revision {snapshot.revision}</p>
          <p>{snapshot.source.mime} · {snapshot.source.dimensions.width}×{snapshot.source.dimensions.height}</p>
          <ul aria-label="Illustration derivatives">
            {snapshot.derivatives.map((derivative) => (
              <li key={derivative.derivativeHandle}>
                <button
                  type="button"
                  onClick={() => { void showPreview(derivative); }}
                  disabled={busy || !isPreviewEligible(derivative)}
                >
                  Preview {derivative.id}
                </button>
                {!isPreviewEligible(derivative) ? (
                  <span data-testid={`illustration-preview-unavailable-${derivative.id}`}>
                    {derivative.mime === "image/png" && derivative.alpha === "unknown"
                      ? "Preview unavailable: PNG alpha verification is incomplete."
                      : "Preview unavailable: exceeds bounded preview limits."}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {previewUrl && renderedDerivative ? (
        <figure data-testid="illustration-preview">
          <img src={previewUrl} alt={`Illustration derivative ${renderedDerivative.id}`} />
          <figcaption>{renderedDerivative.width}×{renderedDerivative.height} · {renderedDerivative.mime}</figcaption>
        </figure>
      ) : null}
    </section>
  );
}
