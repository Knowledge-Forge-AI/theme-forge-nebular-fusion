import { invoke } from "@tauri-apps/api/core";

import {
  validateIllustrationPreview,
  validateIllustrationSelection,
  type IllustrationSelectionResult,
  type PublicIllustrationPreview,
} from "./illustration-snapshot";

export const ILLUSTRATION_COMMANDS = Object.freeze({
  select: "studio_select_illustration",
  preview: "studio_illustration_preview",
} as const);

export interface IllustrationBridge {
  readonly source: "rust-tauri" | "fixture-test";
  selectIllustration(): Promise<IllustrationSelectionResult>;
  preview(request: { readonly derivativeHandle: string }): Promise<PublicIllustrationPreview>;
  close(): void;
}

export class IllustrationBridgeValidationError extends Error {
  constructor() {
    super("The bounded illustration host operation failed.");
    this.name = "IllustrationBridgeValidationError";
  }
}

function closedRequest(value: unknown): { readonly derivativeHandle: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new IllustrationBridgeValidationError();
  let keys: readonly (string | symbol)[];
  let descriptor: PropertyDescriptor | undefined;
  let prototype: object | null;
  try {
    keys = Reflect.ownKeys(value);
    descriptor = Object.getOwnPropertyDescriptor(value, "derivativeHandle");
    prototype = Object.getPrototypeOf(value);
  } catch {
    throw new IllustrationBridgeValidationError();
  }
  if (prototype !== Object.prototype && prototype !== null
      || keys.length !== 1 || keys[0] !== "derivativeHandle"
      || descriptor === undefined || !Object.hasOwn(descriptor, "value")
      || typeof descriptor.value !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(descriptor.value)) {
    throw new IllustrationBridgeValidationError();
  }
  return Object.freeze({ derivativeHandle: descriptor.value });
}

export class TauriIllustrationBridge implements IllustrationBridge {
  readonly source = "rust-tauri" as const;
  #closed = false;

  async selectIllustration(): Promise<IllustrationSelectionResult> {
    if (this.#closed) throw new IllustrationBridgeValidationError();
    try {
      const result = await invoke<unknown>(ILLUSTRATION_COMMANDS.select, { kind: "carrier-directory" });
      if (this.#closed) throw new IllustrationBridgeValidationError();
      return validateIllustrationSelection(result);
    } catch (error) {
      if (error instanceof IllustrationBridgeValidationError) throw error;
      throw new IllustrationBridgeValidationError();
    }
  }

  async preview(request: { readonly derivativeHandle: string }): Promise<PublicIllustrationPreview> {
    if (this.#closed) throw new IllustrationBridgeValidationError();
    const safeRequest = closedRequest(request);
    try {
      const result = await invoke<unknown>(ILLUSTRATION_COMMANDS.preview, { request: safeRequest });
      if (this.#closed) throw new IllustrationBridgeValidationError();
      return validateIllustrationPreview(result);
    } catch (error) {
      if (error instanceof IllustrationBridgeValidationError) throw error;
      throw new IllustrationBridgeValidationError();
    }
  }

  close(): void {
    this.#closed = true;
  }
}

/** Explicit fixture-only seam; main never selects this without the fixture flag. */
export class FixtureIllustrationBridge implements IllustrationBridge {
  readonly source = "fixture-test" as const;

  async selectIllustration(): Promise<IllustrationSelectionResult> {
    return { cancelled: true };
  }

  async preview(): Promise<PublicIllustrationPreview> {
    throw new IllustrationBridgeValidationError();
  }

  close(): void { return undefined; }
}
