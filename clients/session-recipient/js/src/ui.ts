import qrcode from "qrcode-generator";
import { displayDp1Playlist, pairingReplacedMessage, relayerUnreachableMessage, tooManyCastsMessage, type DisplayDp1PlaylistOptions, type Dp1Playlist } from "./cast.js";
import {
  readStoredEphemeralBrowserSession,
  requestEphemeralSession,
  validateAppLinkBaseUrl,
  validateRequestedExpiresInSeconds,
  type BrowserInfo,
  type EphemeralBrowserSession,
  type GrantStorageOptions,
  type RequestEphemeralSessionOptions
} from "./client.js";
import type { SocketFactory } from "./control/relay-client.js";
import { DisplayError } from "./errors.js";
import { deleteStoredDisplayGrant, hasIndexedDb } from "./grantStore.js";
import type { PairingMaterial } from "./pairingPayload.js";
import { removeStoredRelayerSession } from "./sessionStore.js";

export type PairingDialogCopy = {
  title: string;
  /** Primary action on a phone: opens the Feral File app through the app link. */
  openAppLabel: string;
  /** Caption under the QR code on a desktop. */
  qrCaption: string;
  /** Accessible name of the QR code image. */
  qrLabel: string;
  /** Line above the six-digit code. */
  codeLabel: string;
  /** Hint under the code; tapping the code copies it. */
  copyHint: string;
  /** Shown in place of the hint once the code is on the clipboard. */
  copiedHint: string;
  /** Status while the channel waits for an Art Computer to join. */
  waitingStatus: string;
  /** Status once the Art Computer has joined and approval is in the app. */
  approveStatus: string;
  /** Status once the session is approved, just before the dialog closes. */
  approvedStatus: string;
  cancelLabel: string;
};

export type PairingDialogClassNames = {
  overlay?: string;
  panel?: string;
  title?: string;
  appLink?: string;
  qr?: string;
  caption?: string;
  codeLabel?: string;
  code?: string;
  status?: string;
  actions?: string;
  secondaryButton?: string;
};

/**
 * `auto` (the default) picks the app-link layout on a touch device (phone or
 * tablet) and the QR layout on pointer devices.
 */
export type PairingDialogLayout = "auto" | "mobile" | "desktop";

export type PairingDialogOptions = {
  copy?: Partial<PairingDialogCopy>;
  classNames?: PairingDialogClassNames;
  document?: Document;
  layout?: PairingDialogLayout;
  /** Called when the visitor cancels; the library stops pairing with `pairing_canceled`. */
  onCancel: () => void;
};

export type PairingDialog = {
  /** Shows the pairing material; called again with fresh material when an expired channel is replaced. */
  show: (material: PairingMaterial) => void;
  setStatus: (text: string) => void;
  close: () => void;
};

type PairingPassThroughOptions = Omit<
  RequestEphemeralSessionOptions,
  "onPairingMaterial" | "onPeerJoined" | "signal" | "channelRegenerations"
>;

export type RequestEphemeralSessionWithPairingUiOptions = PairingPassThroughOptions & {
  /** Reports waiting, approval, and approved dialog progress without pairing material. */
  onStatusChange?: (message: string) => void;
  createDialog?: (options: PairingDialogOptions) => PairingDialog;
  dialog?: Omit<PairingDialogOptions, "onCancel">;
};

export type ValueProvider<T> = T | (() => T | Promise<T>);

export type DisplayOnArtComputerButtonOptions = {
  container: HTMLElement | string;
  playlist: ValueProvider<Dp1Playlist>;
  brokerBaseUrl: ValueProvider<string>;
  /**
   * The legacy relayer a relayer session (from an Art Computer on FF OS
   * without display grants) casts to when the session names none. No default;
   * see `DisplayDp1PlaylistOptions.relayerBaseUrl`.
   */
  relayerBaseUrl?: ValueProvider<string | undefined>;
  /**
   * Base of the link that brings the visitor's Art Computer to the pairing
   * channel. Defaults to `https://link.feralfile.com/pair`.
   */
  appLinkBaseUrl?: string;
  browserInfo?: BrowserInfo;
  storage?: GrantStorageOptions;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  /**
   * Grant lifetime this site asks for, in whole seconds, from 1 to
   * 31536000 (one year). Leave unset to take the device default. The device
   * owner decides: if they keep this site paired until removed, the requested
   * lifetime is ignored and the grant has no expiry.
   */
  requestedExpiresInSeconds?: number;
  fetchImpl?: typeof fetch;
  /** Opens the relay WebSocket; defaults to the browser's `WebSocket`. */
  socketFactory?: SocketFactory;
  /** Deadline for one cast's relay round trip; see `DisplayDp1PlaylistOptions.timeoutMs`. */
  castTimeoutMs?: number;
  document?: Document;
  buttonLabel?: string;
  busyLabel?: string;
  /**
   * Label after the FF1 no longer recognizes this site's pairing (a factory
   * reset, or the site was removed on the device). The next click pairs
   * again; nothing is cleared until the visitor asks.
   */
  pairAgainLabel?: string;
  className?: string;
  statusClassName?: string;
  dialog?: Omit<PairingDialogOptions, "onCancel">;
  createDialog?: (options: PairingDialogOptions) => PairingDialog;
  onStatusChange?: (message: string) => void;
  onSuccess?: () => void;
  onError?: (error: unknown) => void;
};

export type DisplayOnArtComputerButtonHandle = {
  element: HTMLButtonElement;
  statusElement: HTMLElement;
  destroy: () => void;
};

type OptionalBrowserGlobals = {
  document?: Document;
  location?: { origin?: unknown };
};

const dialogStyleElementId = "ff-art-computer-pairing-ui-style";
const defaultButtonLabel = "Display on Art Computer";
const defaultPairAgainLabel = "Pair again?";
const svgNamespace = "http://www.w3.org/2000/svg";
/** Expired channels the wrapped flow replaces before giving up. */
const wrappedChannelRegenerations = 2;
const qrQuietZoneModules = 4;

export const defaultPairingDialogCopy: PairingDialogCopy = {
  title: "Display on your Art Computer",
  openAppLabel: "Open the Feral File app",
  qrCaption: "Scan with your phone camera or the Feral File app",
  qrLabel: "QR code that opens the Feral File app",
  codeLabel: "Or enter this code in the app",
  copyHint: "Tap to copy",
  copiedHint: "Copied",
  waitingStatus: "Waiting for your Art Computer…",
  approveStatus: "Approve in the Feral File app…",
  approvedStatus: "Approved. Sending the playlist…",
  cancelLabel: "Cancel"
};

export function pairingErrorMessage(error: unknown): string {
  if (error instanceof DisplayError && error.code !== undefined) {
    switch (error.code) {
      case "pairing_code_expired":
        return "The pairing code expired. Try again to get a new one.";
      case "pairing_canceled":
        return "Pairing canceled.";
      case "mint_rejected":
        return "The browser session was not approved in Feral File.";
      case "approval_timeout":
        return "Timed out waiting for your Art Computer. Try again.";
      case "session_rejected":
        return "The pairing with your Art Computer has ended. Pair again.";
      case "device_unsupported":
        return "This Art Computer needs an FF OS update before this site can display art on it.";
      case "device_unrecognized":
        return error.message === relayerUnreachableMessage
          ? error.message
          : "Your Art Computer no longer recognizes this site. Pair again?";
      case "storage_unavailable":
        return "This browser cannot store the pairing. Allow site data and try again.";
      case "too_many_sites":
        return "Your Art Computer has as many paired sites as it allows. Remove one in the Feral File app first.";
      case "display_failed":
        return error.message === tooManyCastsMessage || error.message === pairingReplacedMessage
          ? error.message
          : "Could not reach your Art Computer. Check that it is online and try again.";
      case "display_rejected":
        return "Your Art Computer refused the playlist.";
      case "playlist_too_large":
        return "This playlist is too large for your Art Computer.";
      default:
        break;
    }
  }
  return error instanceof Error ? error.message : "request failed";
}

/**
 * Forgets this origin's pairing, a display grant with its keys or a relayer
 * session, without telling the FF1 (`unpairArtComputer` also revokes a
 * grant). Synchronous: the delete is issued and the next read waits behind it.
 */
export function clearStoredEphemeralBrowserSession(origin: string): void {
  removeStoredRelayerSession(origin);
  if (hasIndexedDb()) {
    void deleteStoredDisplayGrant(origin).catch(() => undefined);
  }
}

export async function hasStoredEphemeralBrowserSession(origin: string): Promise<boolean> {
  return (await readStoredEphemeralBrowserSession(origin)) !== undefined;
}

/**
 * True on a touch device (coarse pointer or touch points), whatever its
 * viewport. A phone or tablet cannot scan a QR shown on its own screen and can
 * hold the Feral File app, so the dialog offers the app link as a button;
 * pointer devices get the QR.
 */
export function isTouchDevice(view: Window | null | undefined): boolean {
  if (view === null || view === undefined) {
    return false;
  }
  const coarsePointer = typeof view.matchMedia === "function" && view.matchMedia("(pointer: coarse)").matches;
  const touchPoints = typeof view.navigator === "object" && view.navigator.maxTouchPoints > 0;
  return coarsePointer || touchPoints;
}

/** Renders `text` as an inline SVG QR code, locally, with no network fetch. */
export function renderQrSvg(ownerDocument: Document, text: string, label: string): SVGSVGElement {
  const code = qrcode(0, "M");
  code.addData(text, "Byte");
  code.make();
  const modules = code.getModuleCount();
  const size = modules + qrQuietZoneModules * 2;
  let path = "";
  for (let row = 0; row < modules; row += 1) {
    for (let col = 0; col < modules; col += 1) {
      if (code.isDark(row, col)) {
        path += `M${String(col + qrQuietZoneModules)} ${String(row + qrQuietZoneModules)}h1v1h-1z`;
      }
    }
  }
  const svg = ownerDocument.createElementNS(svgNamespace, "svg");
  svg.setAttribute("viewBox", `0 0 ${String(size)} ${String(size)}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  svg.setAttribute("shape-rendering", "crispEdges");
  const background = ownerDocument.createElementNS(svgNamespace, "rect");
  background.setAttribute("width", String(size));
  background.setAttribute("height", String(size));
  background.setAttribute("fill", "#ffffff");
  const dark = ownerDocument.createElementNS(svgNamespace, "path");
  dark.setAttribute("d", path);
  dark.setAttribute("fill", "#000000");
  svg.append(background, dark);
  return svg;
}

export function createPairingDialog(options: PairingDialogOptions): PairingDialog {
  const ownerDocument = options.document ?? requiredDocument();
  ensureDefaultStyles(ownerDocument);
  const copy = { ...defaultPairingDialogCopy, ...options.copy };
  const layout = options.layout ?? "auto";
  const mobile = layout === "mobile" || (layout === "auto" && isTouchDevice(ownerDocument.defaultView));

  const overlay = ownerDocument.createElement("div");
  overlay.className = className("ff-ac-pairing-overlay", options.classNames?.overlay);
  overlay.setAttribute("role", "presentation");
  // A host page with a modal open (a Radix or similar dialog) sets
  // `pointer-events: none` on <body>, and the overlay, appended to <body>,
  // would inherit it: nothing in the dialog could be tapped. Set inline so it
  // holds under a host's own overlay class too.
  overlay.style.pointerEvents = "auto";

  const panel = ownerDocument.createElement("section");
  panel.className = className("ff-ac-pairing-panel", options.classNames?.panel);
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-labelledby", "ff-ac-pairing-title");
  panel.setAttribute("data-layout", mobile ? "mobile" : "desktop");
  overlay.append(panel);

  const title = ownerDocument.createElement("h2");
  title.id = "ff-ac-pairing-title";
  title.className = className("ff-ac-pairing-title", options.classNames?.title);
  title.textContent = copy.title;

  // Filled by show(): the app-link button (phone) or the QR (desktop).
  const primary = ownerDocument.createElement("div");
  primary.className = "ff-ac-pairing-primary-area";

  const codeLabel = ownerDocument.createElement("p");
  codeLabel.className = className("ff-ac-pairing-code-label", options.classNames?.codeLabel);
  codeLabel.textContent = copy.codeLabel;

  const code = ownerDocument.createElement("button");
  code.type = "button";
  code.className = className("ff-ac-pairing-code", options.classNames?.code);

  const copyHint = ownerDocument.createElement("p");
  copyHint.className = "ff-ac-pairing-copy-hint";
  copyHint.setAttribute("aria-live", "polite");
  copyHint.textContent = copy.copyHint;

  const status = ownerDocument.createElement("p");
  status.className = className("ff-ac-pairing-status", options.classNames?.status);
  status.setAttribute("aria-live", "polite");

  const actions = ownerDocument.createElement("div");
  actions.className = className("ff-ac-pairing-actions", options.classNames?.actions);

  const cancel = ownerDocument.createElement("button");
  cancel.className = className("ff-ac-pairing-secondary", options.classNames?.secondaryButton);
  cancel.type = "button";
  cancel.textContent = copy.cancelLabel;
  actions.append(cancel);

  panel.append(title, primary, codeLabel, code, copyHint, status, actions);

  let currentCode = "";

  function renderPrimary(material: PairingMaterial): void {
    for (const child of Array.from(primary.children)) {
      child.remove();
    }
    if (mobile) {
      const appLink = ownerDocument.createElement("a");
      appLink.className = className("ff-ac-pairing-app-link", options.classNames?.appLink);
      appLink.href = material.appLink;
      appLink.target = "_self";
      appLink.textContent = copy.openAppLabel;
      primary.append(appLink);
      return;
    }
    const qr = ownerDocument.createElement("div");
    qr.className = className("ff-ac-pairing-qr", options.classNames?.qr);
    qr.append(renderQrSvg(ownerDocument, material.appLink, copy.qrLabel));
    const caption = ownerDocument.createElement("p");
    caption.className = className("ff-ac-pairing-caption", options.classNames?.caption);
    caption.textContent = copy.qrCaption;
    primary.append(qr, caption);
  }

  function setStatus(text: string): void {
    status.textContent = text;
  }

  function close(): void {
    overlay.remove();
  }

  code.addEventListener("click", () => {
    const clipboard = ownerDocument.defaultView?.navigator.clipboard;
    if (currentCode.length === 0 || clipboard === undefined) {
      return;
    }
    const copied = currentCode;
    clipboard.writeText(copied).then(() => {
      if (currentCode === copied) {
        copyHint.textContent = copy.copiedHint;
      }
    }, () => {
      // Clipboard refused (permissions, insecure context): the code stays on
      // screen to read and type.
    });
  });

  cancel.addEventListener("click", () => {
    close();
    options.onCancel();
  });

  return {
    show: (material) => {
      currentCode = material.shortCode;
      renderPrimary(material);
      code.textContent = material.shortCode;
      code.setAttribute("aria-label", `${copy.codeLabel}: ${material.shortCode.split("").join(" ")}. ${copy.copyHint}`);
      copyHint.textContent = copy.copyHint;
      setStatus(copy.waitingStatus);
      if (!ownerDocument.body.contains(overlay)) {
        ownerDocument.body.append(overlay);
        // Move focus into the modal: the app link on a phone, the code on a desktop.
        const appLink = primary.querySelector("a");
        (appLink ?? code).focus();
      }
    },
    setStatus,
    close
  };
}

export async function requestEphemeralSessionWithPairingUi(
  options: RequestEphemeralSessionWithPairingUiOptions,
  /** @internal See `requestEphemeralSession`. */
  internal: { skipStoredSession?: boolean } = {}
): Promise<EphemeralBrowserSession> {
  validateRequestedExpiresInSeconds(options.requestedExpiresInSeconds);
  validateAppLinkBaseUrl(options.appLinkBaseUrl);
  const origin = currentOriginForUi();
  const existingSession = options.storage === false ? undefined : await readStoredEphemeralBrowserSession(origin);
  if (existingSession !== undefined && !(internal.skipStoredSession === true && existingSession.kind === "relayerSession")) {
    return existingSession;
  }

  const copy = { ...defaultPairingDialogCopy, ...options.dialog?.copy };
  const cancelController = new AbortController();
  const { createDialog: createDialogOption, dialog: dialogOptions, onStatusChange, ...requestOptions } = options;
  const createDialog = createDialogOption ?? createPairingDialog;
  const dialog = createDialog({
    ...dialogOptions,
    onCancel: () => {
      cancelController.abort();
    }
  });
  try {
    const session = await requestEphemeralSession({
      ...requestOptions,
      channelRegenerations: wrappedChannelRegenerations,
      signal: cancelController.signal,
      onPairingMaterial: (material) => {
        dialog.show(material);
        dialog.setStatus(copy.waitingStatus);
        onStatusChange?.(copy.waitingStatus);
      },
      onPeerJoined: () => {
        dialog.setStatus(copy.approveStatus);
        onStatusChange?.(copy.approveStatus);
      }
    }, internal);
    dialog.setStatus(copy.approvedStatus);
    onStatusChange?.(copy.approvedStatus);
    dialog.close();
    return session;
  } catch (error) {
    dialog.close();
    throw error;
  }
}

const buttonWrapperClassNames = "ff-ac-display";
const buttonClassNames = "ff-ac-display-button";
const buttonStatusClassNames = "ff-ac-display-status";

export function mountDisplayOnArtComputerButton(options: DisplayOnArtComputerButtonOptions): DisplayOnArtComputerButtonHandle {
  validateRequestedExpiresInSeconds(options.requestedExpiresInSeconds);
  validateAppLinkBaseUrl(options.appLinkBaseUrl);
  const ownerDocument = options.document ?? requiredDocument();
  ensureDefaultStyles(ownerDocument);
  const container = resolveContainer(ownerDocument, options.container);
  const wrapper = ownerDocument.createElement("div");
  wrapper.className = buttonWrapperClassNames;

  const button = ownerDocument.createElement("button");
  button.type = "button";
  button.className = className(buttonClassNames, options.className);
  button.textContent = options.buttonLabel ?? defaultButtonLabel;

  const status = ownerDocument.createElement("p");
  status.className = className(buttonStatusClassNames, options.statusClassName);
  status.setAttribute("aria-live", "polite");
  wrapper.append(button, status);
  container.append(wrapper);

  const clickController = new AbortController();
  // Set after `device_unrecognized`: the stored pairing is kept until the
  // visitor taps again, since any channel peer can forge that answer (a
  // grant) or an old FF1 that is only off gives it too (a session).
  const state: PairAgainState = { pairAgain: false };
  button.addEventListener("click", () => {
    void displayFromButton(options, ownerDocument, button, status, state);
  }, { signal: clickController.signal });

  return {
    element: button,
    statusElement: status,
    destroy: () => {
      clickController.abort();
      wrapper.remove();
    }
  };
}

/**
 * `grant`: the FF1 answered a grant's cast with an unverified unknown
 * controller; the tap clears the grant and pairs. `session`: the legacy
 * relayer answered a session's cast with 1003; the tap pairs past the session
 * without deleting it, so a pairing that fails (the FF1 was only off) leaves
 * it working, and a pairing that succeeds replaces it.
 */
type PairAgainState = { pairAgain: false | "grant" | "session" };

async function displayFromButton(
  options: DisplayOnArtComputerButtonOptions,
  ownerDocument: Document,
  button: HTMLButtonElement,
  status: HTMLElement,
  state: PairAgainState
): Promise<void> {
  const idleLabel = options.buttonLabel ?? defaultButtonLabel;
  button.disabled = true;
  button.textContent = options.busyLabel ?? "Preparing...";
  try {
    setStatus(options, status, "Checking pairing.");
    const brokerBaseUrl = await resolveProvider(options.brokerBaseUrl);
    const origin = currentOriginForUi();
    const skipStoredSession = state.pairAgain === "session";
    if (state.pairAgain === "grant") {
      // Only the visitor's tap clears a grant the FF1 said it did not know.
      clearStoredEphemeralBrowserSession(origin);
    }
    state.pairAgain = false;
    if (skipStoredSession || options.storage === false || !(await hasStoredEphemeralBrowserSession(origin))) {
      setStatus(options, status, "Waiting for your Art Computer.");
    }
    const session = await requestEphemeralSessionWithPairingUi({
      brokerBaseUrl,
      onStatusChange: (message) => { setStatus(options, status, message); },
      ...(options.appLinkBaseUrl === undefined ? {} : { appLinkBaseUrl: options.appLinkBaseUrl }),
      browserInfo: options.browserInfo ?? defaultButtonBrowserInfo(ownerDocument),
      ...(options.storage === undefined ? {} : { storage: options.storage }),
      ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
      ...(options.maxWaitMs === undefined ? {} : { maxWaitMs: options.maxWaitMs }),
      ...(options.requestedExpiresInSeconds === undefined ? {} : { requestedExpiresInSeconds: options.requestedExpiresInSeconds }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.socketFactory === undefined ? {} : { socketFactory: options.socketFactory }),
      ...(options.createDialog === undefined ? {} : { createDialog: options.createDialog }),
      dialog: {
        document: ownerDocument,
        ...options.dialog
      }
    }, { skipStoredSession });
    setStatus(options, status, "Sending playlist to Art Computer.");
    await displayDp1Playlist(displayOptions(options, session, await resolveProvider(options.playlist), await resolveOptionalProvider(options.relayerBaseUrl)));
    setStatus(options, status, "Playlist sent to Art Computer.");
    options.onSuccess?.();
  } catch (error) {
    // session_rejected needs no clearing here: the library already deleted
    // the rejected grant by its ctl (or session by its id), and an
    // unconditional clear would remove a newer one another tab stored
    // meanwhile.
    if (error instanceof DisplayError && error.code === "device_unrecognized") {
      state.pairAgain = error.message === relayerUnreachableMessage ? "session" : "grant";
    }
    setStatus(options, status, pairingErrorMessage(error));
    options.onError?.(error);
  } finally {
    button.disabled = false;
    button.textContent = state.pairAgain === false ? idleLabel : options.pairAgainLabel ?? defaultPairAgainLabel;
  }
}

function displayOptions(
  buttonOptions: DisplayOnArtComputerButtonOptions,
  session: EphemeralBrowserSession,
  playlist: Dp1Playlist,
  relayerBaseUrl: string | undefined
): DisplayDp1PlaylistOptions {
  return {
    session,
    playlist,
    ...(relayerBaseUrl === undefined ? {} : { relayerBaseUrl }),
    ...(buttonOptions.fetchImpl === undefined ? {} : { fetchImpl: buttonOptions.fetchImpl }),
    ...(buttonOptions.socketFactory === undefined ? {} : { socketFactory: buttonOptions.socketFactory }),
    ...(buttonOptions.castTimeoutMs === undefined ? {} : { timeoutMs: buttonOptions.castTimeoutMs })
  };
}

function defaultButtonBrowserInfo(ownerDocument: Document): BrowserInfo {
  return ownerDocument.title.length > 0 ? { label: ownerDocument.title } : {};
}

function setStatus(options: DisplayOnArtComputerButtonOptions, status: HTMLElement, message: string): void {
  status.textContent = message;
  options.onStatusChange?.(message);
}

async function resolveProvider<T>(provider: ValueProvider<T>): Promise<T> {
  if (typeof provider === "function") {
    return (provider as () => T | Promise<T>)();
  }
  return provider;
}

async function resolveOptionalProvider<T>(provider: ValueProvider<T | undefined> | undefined): Promise<T | undefined> {
  return provider === undefined ? undefined : resolveProvider(provider);
}


function resolveContainer(ownerDocument: Document, container: HTMLElement | string): HTMLElement {
  if (typeof container !== "string") {
    return container;
  }
  const element = ownerDocument.querySelector(container);
  if (element instanceof HTMLElement) {
    return element;
  }
  throw new Error(`container not found: ${container}`);
}

function requiredDocument(): Document {
  const documentValue = (globalThis as unknown as OptionalBrowserGlobals).document;
  if (documentValue === undefined) {
    throw new Error("document is required");
  }
  return documentValue;
}

function currentOriginForUi(): string {
  const origin = (globalThis as unknown as OptionalBrowserGlobals).location?.origin;
  if (typeof origin === "string" && origin.length > 0) {
    return origin;
  }
  throw new Error("origin is required");
}

function className(base: string, extra: string | undefined): string {
  return extra === undefined || extra.length === 0 ? base : `${base} ${extra}`;
}

function ensureDefaultStyles(ownerDocument: Document): void {
  if (ownerDocument.getElementById(dialogStyleElementId) !== null) {
    return;
  }
  const style = ownerDocument.createElement("style");
  style.id = dialogStyleElementId;
  style.textContent = `
.ff-ac-pairing-overlay {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgba(18, 18, 18, 0.72);
}
.ff-ac-pairing-panel {
  box-sizing: border-box;
  display: grid;
  justify-items: center;
  gap: 12px;
  width: min(420px, 100%);
  max-height: calc(100vh - 32px);
  overflow: auto;
  border: 1px solid #d7d2c8;
  border-radius: 8px;
  background: #fbfaf7;
  color: #1d1d1b;
  padding: 24px;
  box-shadow: 0 24px 80px rgba(0, 0, 0, 0.28);
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  text-align: center;
}
.ff-ac-pairing-title {
  margin: 0;
  font-size: 22px;
  line-height: 1.25;
}
.ff-ac-pairing-primary-area {
  display: grid;
  justify-items: center;
  gap: 8px;
  width: 100%;
}
.ff-ac-pairing-app-link {
  box-sizing: border-box;
  display: block;
  width: 100%;
  min-height: 48px;
  border-radius: 6px;
  padding: 14px 16px;
  background: #df3f2d;
  color: #ffffff;
  font-weight: 800;
  line-height: 20px;
  text-decoration: none;
}
.ff-ac-pairing-qr {
  width: min(240px, 100%);
  aspect-ratio: 1;
}
.ff-ac-pairing-qr svg {
  display: block;
  width: 100%;
  height: 100%;
}
.ff-ac-pairing-caption,
.ff-ac-pairing-code-label,
.ff-ac-pairing-copy-hint,
.ff-ac-pairing-status,
.ff-ac-display-status {
  line-height: 1.5;
}
.ff-ac-pairing-caption,
.ff-ac-pairing-code-label {
  margin: 0;
  color: #56534d;
}
.ff-ac-pairing-code {
  border: 1px dashed #bdb7ac;
  border-radius: 6px;
  padding: 6px 16px;
  background: #ffffff;
  color: #171614;
  cursor: copy;
  font: 700 36px/1.2 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.12em;
}
.ff-ac-pairing-copy-hint {
  min-height: 21px;
  margin: 0;
  color: #6c675f;
  font-size: 14px;
}
.ff-ac-pairing-status {
  min-height: 24px;
  margin: 4px 0 0;
  font-weight: 700;
}
.ff-ac-pairing-actions {
  display: flex;
  justify-content: center;
  width: 100%;
}
.ff-ac-pairing-secondary,
.ff-ac-display-button {
  min-height: 42px;
  border-radius: 6px;
  padding: 0 16px;
  font-weight: 800;
  cursor: pointer;
}
.ff-ac-display-button {
  border: 1px solid #df3f2d;
  background: #df3f2d;
  color: #ffffff;
}
.ff-ac-pairing-secondary {
  border: 1px solid #bdb7ac;
  background: #ffffff;
  color: #2b2a27;
}
.ff-ac-display-button:disabled {
  cursor: wait;
  border-color: #8f8b83;
  background: #8f8b83;
}
.ff-ac-display {
  display: inline-grid;
  gap: 10px;
}
.ff-ac-display-status {
  min-height: 20px;
  margin: 0;
  color: currentColor;
  font-size: 14px;
}
`;
  ownerDocument.head.append(style);
}
