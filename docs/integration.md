# Integration Guide

This guide adds a **Display on Art Computer** action to your product: someone
selects works, presses the button, and the works appear on their Feral File
Art Computer (FF1). It is for any product where people encounter art — a
marketplace, an artist's site, a gallery app, an agent. You embed a browser
library; everything else — pairing, approval, encryption, device delivery — is
handled by Feral File infrastructure.

The library targets the web runtime, so it drops into websites, web apps,
Electron, and web views inside native apps. A fully native client can
implement the same flow directly against the documented protocol
([API design](api-design.md), [sequential flow](sequential-flow.md)).

What the visitor experiences:

1. They press **Display on Art Computer** on your site.
2. First time only, a pairing dialog opens:
   - **On a phone or tablet**, it shows **Open the Feral File app**. They tap it, the app
     opens with the request, and they tap **Accept**. Below the button is a
     six-digit code they can type into the app instead; tapping the code
     copies it.
   - **On a desktop or laptop**, it shows a QR code. They scan it with the phone camera
     or the Feral File app, and tap **Accept** in the app. The same six-digit
     code sits under the QR for typing in the app instead.

   The dialog reads "Waiting for your Art Computer…" until the Art Computer
   joins, then "Approve in the Feral File app…". A code lasts five minutes;
   if it runs out, the dialog shows a fresh one, up to twice.
3. The works are on display on their Art Computer. After that, your site
   skips pairing entirely — the display grant is remembered per site origin
   until it expires or is removed.

The visitor never opens a settings page on the Art Computer or carries a code
from it to your site: your site shows the request, and the app that holds the
authority accepts it.

Your site never receives device API keys or account credentials. The FF1
issues the visitor's browser a **display grant**: a display-only controller
record of the FF1 control protocol, bound to keys the browser generates and
never exports, that can do one thing — display a playlist — and that the owner
can revoke in the app. It is short-lived by default, or kept until the owner
removes it when they choose that. The mint request and the returned grant
travel end-to-end encrypted between the visitor's browser and their FF1, and
every cast is a signed, encrypted envelope the FF1 verifies, so neither the
broker nor the relay in the middle sees playlist content or can forge a cast. The broker does see what channel creation
sends in the clear: your site's origin, the browser metadata you supply in
`browserInfo`, and the pairing code it issues. Your origin is attested, not
claimed: the broker takes it from the `Origin` header your visitor's browser
sets, so the approval sheet in the app names the site that actually asked. The
full model is in [Sequential Flow](sequential-flow.md). An FF1 on older FF OS
issues a relayer session instead of a grant
([Relayer sessions](#relayer-sessions)); with a session, the legacy relayer
receives the playlist over HTTPS and forwards it to the FF1.

## What you need

- The requester library: [`@feralfile/display`](https://www.npmjs.com/package/@feralfile/display)
  (`npm i @feralfile/display`), source in this repo at
  [`clients/session-recipient/js`](../clients/session-recipient/js). For a
  site with no build step, use the self-contained ESM bundle the package ships
  as `dist/display.js` (also attached to every
  [release](https://github.com/feral-file/ff-send/releases/latest) as `display.js`):
  host it next to your pages and
  `import { mountDisplayOnArtComputerButton } from "./display.js"`, or import it
  straight from a CDN, `https://cdn.jsdelivr.net/npm/@feralfile/display@0.7.1/dist/display.js`
  (`https://unpkg.com/@feralfile/display` serves the same file; `esm.sh`
  instead bundles the package entry on the fly, which also works). The
  package entry, `dist/index.js`, imports its dependencies (`jose`,
  `qrcode-generator`) by bare specifier and needs a bundler; a browser given it
  directly fails with "Failed to resolve module specifier \"jose\"".
  Self-hosting keeps your integration free of infrastructure that neither of us
  operates.
- A [DP-1](https://github.com/display-protocol/dp1) playlist document for the
  works the visitor selected. DP-1 is an open spec; each playlist item points
  at a URL the FF1 can render (artwork pages, media files, generative works).
- Nothing server-side. No API key, no registration, no backend changes. The
  hosted Mint Pairing Broker at `https://handoff.feralfile.com` is the default
  and is open for integration use.

Your visitor needs an FF1 (any FF OS version: see
[Both firmware generations](#both-firmware-generations)), the Feral File mobile
app with their FF1 added, and a browser with IndexedDB (every evergreen
browser; a private window that blocks site data fails with
`storage_unavailable`).

## Quickest path: mount the button

```ts
import { mountDisplayOnArtComputerButton } from "@feralfile/display";

mountDisplayOnArtComputerButton({
  container: "#display-on-art-computer",
  playlist: () => buildDp1PlaylistFromSelection(),
  brokerBaseUrl: "https://handoff.feralfile.com",
  relayerBaseUrl: "https://tv-cast-coordination.autonomy-system.workers.dev"
});
```

This renders the button, and on click: checks origin-scoped storage for a
valid pairing (a display grant first, then a relayer session); when there is
none, creates a pairing channel and shows the pairing dialog (app button on a
phone, QR on a desktop, the six-digit code on both); waits for the Art
Computer to join and the owner to approve in the app; then sends the playlist:
sealed under the grant's keys over relay v2, or, for a relayer session, with
one HTTPS `POST /api/cast` to the legacy relayer.

`playlist` and `brokerBaseUrl` accept either a value or a (possibly async)
function, so you can build the DP-1 document at click time from the visitor's
current selection.

Useful options (see `DisplayOnArtComputerButtonOptions` in
[`ui.ts`](../clients/session-recipient/js/src/ui.ts) for the full set):

- `buttonLabel`, `busyLabel`, `className`, `statusClassName` — restyle the
  button to match your site.
- `dialog.copy`, `dialog.classNames` — override the dialog's copy and styling
  while keeping the pairing sequence (`PairingDialogCopy` and
  `PairingDialogClassNames` in [`ui.ts`](../clients/session-recipient/js/src/ui.ts)).
  `dialog.layout` forces `"mobile"` or `"desktop"`; the default, `"auto"`,
  picks the app button on any touch device (a phone or tablet cannot scan a
  QR on its own screen) and the QR on pointer devices.
- `appLinkBaseUrl` — where the app link points. Defaults to
  `https://link.feralfile.com/pair`; the library appends
  `?channel=<id>&token=<pairingToken>`. That page opens the Feral File app
  when it is installed and offers the install otherwise. The link carries no
  broker URL: the Art Computer joins on the broker it is configured for.
- `onStatusChange`, `onSuccess`, `onError` — drive your own status UI.
- `pairAgainLabel` — the button label after `device_unrecognized` (default
  "Pair again?"); the next click clears the grant and pairs again.
- `socketFactory`, `castTimeoutMs` — a custom `WebSocket` opener and the
  per-cast relay deadline, passed through to `displayDp1Playlist`.
- `relayerBaseUrl` — the legacy relayer a relayer session casts to when the
  FF1 names none in the session (a value or a function). No default; without
  it such a cast fails. Grants never use it.
- `browserInfo` — `{ name, userAgent, label }` shown to the user in the
  mobile-app approval prompt. Set `label` to something the visitor will
  recognize, e.g. your site name.
- `requestedExpiresInSeconds` — grant lifetime your site asks for, a whole
  number of seconds from 1 to 31536000; a value outside that throws where you
  set it, stored grant or not. The Art Computer clamps every timed grant to
  86400 seconds (one day), so a longer request gets one day, and the approval
  sheet shows the clamped duration. Leave it unset to take the device default.
  The device owner decides: if they keep your site paired, the request is
  ignored and the grant has no expiry.

## Custom UI path

If the wrapped button does not fit, compose the pieces yourself:

```ts
import {
  requestEphemeralSessionWithPairingUi,
  displayDp1Playlist,
  hasStoredEphemeralBrowserSession,
  clearStoredEphemeralBrowserSession,
  unpairArtComputer
} from "@feralfile/display";

const session = await requestEphemeralSessionWithPairingUi({
  brokerBaseUrl: "https://handoff.feralfile.com",
  browserInfo: { label: "My Gallery" }
});

await displayDp1Playlist({ session, playlist });
```

- `requestEphemeralSessionWithPairingUi` reuses a stored grant when one
  exists, otherwise creates a channel, shows the pairing dialog, and waits for
  the Art Computer and the approval. It replaces an expired channel up to
  twice, then fails with `approval_timeout`. Pass `createDialog` to replace
  the dialog entirely: implement `PairingDialog`
  (`{ show(material), setStatus(text), close() }`), and call the
  `onCancel` you are handed when the visitor cancels. `show` is called again
  with fresh material when a channel is replaced.
- `requestEphemeralSession` is the headless core. It takes `brokerBaseUrl`
  and hands you the pairing material through
  `onPairingMaterial({ appLink, shortCode, expiresAt })`: open or encode
  `appLink`, show `shortCode`. `onPeerJoined` fires when the Art Computer has
  joined and approval has moved to the app. Pass an `AbortSignal` as `signal`
  to cancel (`pairing_canceled`). It throws `pairing_code_expired` when the
  channel expires before an Art Computer joins; set `channelRegenerations`
  (up to 5) to have it replace the channel instead, calling
  `onPairingMaterial` again each time.

  ```ts
  const session = await requestEphemeralSession({
    brokerBaseUrl: "https://handoff.feralfile.com",
    browserInfo: { label: "My Gallery" },
    onPairingMaterial: ({ appLink, shortCode }) => showMyPairingUi(appLink, shortCode),
    onPeerJoined: () => showMyStatus("Approve in the Feral File app…")
  });
  ```

  The app link carries the channel's single-use pairing token. It dies with
  the channel after five minutes idle, but until then it admits one Art
  Computer: show it to the visitor, do not log it or send it to analytics.
- `displayDp1Playlist` owns the control envelope (sealing, the relay v2
  round trip, reply verification against the FF1's pinned profile). Website
  code never constructs envelopes or relay frames directly. It opens one relay
  socket per cast and closes it right after. For a relayer session it sends
  the `/api/cast` request itself; pass `relayerBaseUrl` (and optionally
  `fetchImpl`) for that case.
- `unpairArtComputer()` sends a best-effort self-revoke to the FF1 with the
  stored keys, then deletes the grant; a relayer session is only forgotten.
  `clearStoredEphemeralBrowserSession(origin)` only deletes either
  (synchronously) and tells the FF1 nothing;
  `hasStoredEphemeralBrowserSession(origin)` is async.

## Both firmware generations

One pairing request serves every FF1, and the FF1 decides what it answers
with. `EphemeralBrowserSession` says which by its `kind`:

| Art Computer | Answer | `kind` | Credential kept in | Cast |
| :-- | :-- | :-- | :-- | :-- |
| FF OS with display grants (3.0.0 and later) | display grant | `"displayGrant"` | IndexedDB (keys, non-extractable) | sealed envelope over relay v2 (`wss:`) |
| FF OS without display grants (2.0.x) | relayer session | `"relayerSession"` | `localStorage` (bearer token) | HTTPS `POST /api/cast` on the legacy relayer |

On each display request the library uses a stored grant first, then a stored
session, and pairs only when neither is valid. A grant that arrives replaces
any stored session. The two FF1 generations need no code of yours to tell
apart.

## Relayer sessions

- A relayer session is `{ kind: "relayerSession", sessionId, expiresAt?,
  persistent, relayerBaseUrl? }`. Its token is a bearer credential: it is
  stored in `localStorage` under `ephemeralBrowserSessionStorageKey(origin)`
  (the key and record `@feralfile/play` 0.4 wrote, so a visitor's 0.4 session
  keeps working after your site upgrades) and never appears in what the
  library returns or throws.
- The cast goes to the session's `relayerBaseUrl` when the FF1 named one,
  else to the `relayerBaseUrl` option; there is no default, and without either
  the cast throws. A network failure is retried once.
- `401` or `403` from the relayer: the session was revoked or expired; the
  library deletes it and throws `session_rejected`.
- `400 {"error":{"id":1003}}`: the relayer has no FF1 on the session's
  channel. That is what an FF1 answers after it updates to FF OS with display
  grants, and also what an old FF1 that is switched off answers, so the
  library throws `device_unrecognized` and **keeps** the session. The wrapped
  button says "Could not reach your Art Computer. If it is on and was updated
  recently, pair again." and offers "Pair again?". That click pairs without
  deleting the session first: pairing an updated FF1 yields a grant, which
  replaces the session, and a pairing that fails or is canceled leaves the
  session in place for when the FF1 is back on.
- A relayer session stops working when Feral File retires the legacy relayer.
  FF1s still on 2.0.x by then update on their own; their visitors pair again.

## Display grants

- A grant pairing is `{ kind: "displayGrant", deviceId, ctl, expiresAt?, persistent }`: the FF1 that
  issued the grant, the grant's controller id, and its lifetime. There is no
  token. The grant's P-256 keys are generated non-extractable in the browser,
  never leave it, and are stored with the grant and its request counter as one
  IndexedDB record (database `ff-play`, a name kept from `@feralfile/play` so
  stored grants survive the rename; store `displayGrants`, keyed by your
  site's origin). Every pairing generates fresh keys.
- IndexedDB is required: without it, or with `storage: false`, pairing fails
  with `storage_unavailable`.
- Approving in the app, the device owner can keep your site paired until they
  remove it (Settings → Art Computers → the FF1 → Paired sites). Such a grant
  comes back with `persistent: true` and no `expiresAt`: it does not expire,
  and any `requestedExpiresInSeconds` your site asked for is ignored. Grants
  the owner does not keep carry an `expiresAt` and expire as before.
- A grant can only display a playlist: the FF1 refuses any other command from it.
  Expiry and revocation are enforced by the FF1 itself; the owner can remove
  the site in the app at any time, and the site can `unpairArtComputer()`.
- On a cast the FF1 answers with a verified `access_revoked` or `expired`, or
  with the grant past its `expiresAt`, the library throws a `DisplayError` with
  code `session_rejected` and deletes the grant; the wrapped button then
  re-pairs on the next click. Custom integrations should prompt to pair again.
- A playlist of 16 KiB or more is sent compressed where the FF1 accepts that,
  after one status read whose answer is kept on the grant; one over the FF1's
  advertised limits fails with `playlist_too_large` before it is sent. See
  "Large playlists" in the library README.
- On a cast some channel peer answers with an unverified `unknown_controller`
  or `bad_envelope` and nothing verified arrives, the library throws
  `device_unrecognized` and **keeps** the grant: anyone on the public channel
  can send that body. The wrapped button offers "Pair again?" and clears the
  grant only on the visitor's next click. This is how a site recovers after
  the FF1 was factory reset or the site was removed on the device.

## Errors

Errors are `DisplayError` instances carrying a stable `code`. Match on
`error.code` — messages are for humans and may change between versions;
codes will not. `pairingErrorMessage(error)` maps them to user-facing text.

| `error.code` | Meaning |
| :-- | :-- |
| `pairing_code_expired` | The channel expired before an Art Computer joined (headless `requestEphemeralSession` with no `channelRegenerations`). Try again for a fresh code. |
| `mint_rejected` | The owner declined the approval in the mobile app, or the FF1 refused the request for another reason. |
| `approval_timeout` | Nobody approved: no answer within `maxWaitMs` (default 5 minutes) after the Art Computer joined, the FF1's own 5-minute approval deadline passed (`mint_rejected` reason `approval_expired`, mapped to this code), or every replacement channel expired before one joined. |
| `device_unsupported` | The FF1 refused to issue a display grant (`display_grant_unavailable`: FF OS with display grants but no relay v2 endpoint configured). Tell the visitor to update the Art Computer. Older FF OS answers with a relayer session instead, not this. |
| `too_many_sites` | The FF1 holds as many paired sites as it allows (16). The owner removes one under Paired sites first. |
| `storage_unavailable` | IndexedDB is unavailable (or `storage: false`), so the grant and its keys cannot be kept; or an FF1 answered with a relayer session and `localStorage` is unavailable. |
| `session_rejected` | The grant expired or was revoked (a verified FF1 reply), or the relayer refused a session (`401`/`403`) — the library deletes it and the wrapped button re-pairs on the next click; custom integrations prompt to pair again. |
| `device_unrecognized` | The FF1 answered that it does not know this grant, but unverified; or the legacy relayer has no FF1 for a session (`400`, error id `1003`: the FF1 updated, or it is off). The pairing is kept; the wrapped button offers "Pair again?", custom integrations ask the visitor before clearing. |
| `pairing_canceled` | User closed the pairing dialog, or your `signal` aborted. |
| `display_rejected` | The FF1 verified the request and refused it (`permission_denied`), or its player refused the playlist or its content. A player that could not take the playlist at that moment is `display_failed`. |
| `playlist_too_large` | The playlist is larger than this Art Computer can take: over the item count or size it advertises, too large for any request form it accepts, or refused by its player for its size. Refused before sending wherever that is known in advance. See "Large playlists" in the library README. |
| `display_failed` | This page's pairing was replaced by another tab's (reload and try again), the FF1 is offline (no peer on its relay channel), the relay refused the connection (its per-address cap: more than 6 tabs casting at once from one network answer "Too many casts at once…"), no verified reply arrived before the deadline, the relay dropped the connection after the send, the FF1 reported a replayed request, or its player could not take the playlist at that moment (unavailable, or the outcome unknown). Nothing is resent automatically: the visitor tries again. |

## Network endpoints

The visitor's browser talks to three hosts. If your site sets a
`Content-Security-Policy`, allow them in `connect-src`:

- the Mint Pairing Broker (`https://handoff.feralfile.com`) — channel
  creation, encrypted message send/poll, channel close
- the relay v2 host (`wss://relayer.feralfile.io`) — a grant's cast, as a
  WebSocket (`wss://<relay host>/v2/channels/<channel>/connections`; the
  channel is the thumbprint of the Art Computer's signing key, or its device
  ID for FF OS that predates that channel; same host either way), so
  allow it with the `wss:` scheme. The FF1 names the host in the grant it
  issues (`relayV2Endpoint`), and the library uses only that; you write the
  policy before any grant exists, so allow the host Feral File announces in
  the release notes for `@feralfile/display`.
- the legacy relayer's `https:` origin
  (`https://tv-cast-coordination.autonomy-system.workers.dev`, the value to
  pass as `relayerBaseUrl`) — a relayer session's cast, `POST /api/cast`. A
  session may name its own relayer; allow that origin too if Feral File
  announces one.

```
Content-Security-Policy: connect-src 'self' https://handoff.feralfile.com wss://relayer.feralfile.io https://tv-cast-coordination.autonomy-system.workers.dev
```

`https://link.feralfile.com` needs no entry. The app link is a navigation (the
visitor taps it, or scans its QR with another device), never a `fetch`, and the
QR is drawn in the page from the bundled library, with no image request.

With a display grant, playlist content is readable by neither the broker nor
the relay: the browser sends the DP-1 document to the FF1 inside the encrypted
envelope the relay forwards. With a relayer session the legacy relayer
receives the document over HTTPS, as with 0.4. Either way, artwork media is
fetched directly by the FF1 from the URLs inside the playlist.

## Try it against the sample

The [integration sample](../integration/sample) is this exact flow as a
minimal page — paste a DP-1 payload, press **Display on Art Computer**. From
the repo root:

```sh
cd integration && npm ci && npm run sample:dev
```

Pairing against real hardware requires an FF1 and the mobile app; the sample
uses the hosted broker by default, so no local server is needed.

## Status

This guide documents `@feralfile/display` 0.7.1. 0.5.0 was the library's
first release under its new name; through 0.4.0 it was `@feralfile/play`.
Moving from `@feralfile/play` 0.4 means changing the package name and import
specifier and taking the 0.5 changes below, less what 0.6 brings back. The `Play` names
(`mountPlayOnArtComputerButton`, `PlayOnArtComputerButtonOptions`,
`PlayOnArtComputerButtonHandle`, `PlayError`, `PlayErrorCode`, and the
`ff-ac-play*` CSS classes) were deprecated aliases of the `Display` names in
0.5.x and are gone in 0.6.0; the library's
[README](../clients/session-recipient/js/README.md#renamed-from-feralfileplay)
lists them. The default button label is "Display on Art Computer" and an
error's `name` is `"DisplayError"`.

0.6.0 serves both FF1 generations from one pairing request
([Both firmware generations](#both-firmware-generations)). Against 0.5:

- `EphemeralBrowserSession` is a union discriminated by `kind`:
  `"displayGrant"` (`{ deviceId, ctl, expiresAt?, persistent }`, as in 0.5)
  or `"relayerSession"` (`{ sessionId, expiresAt?, persistent,
  relayerBaseUrl? }`; the token stays in storage).
- An FF1 without display grants pairs with a relayer session instead of
  failing with `device_unsupported`.
- `relayerBaseUrl` is an option again on `DisplayDp1PlaylistOptions` and the
  button, with no default; `DisplayDp1PlaylistOptions` takes `fetchImpl`
  again; `ephemeralBrowserSessionStorageKey` is exported again.
- A session 0.4 stored is kept and used, no longer removed.

0.5.0 cast only with a device-issued display grant over relay v2. It was a
breaking 0.x release:

- `EphemeralBrowserSession` is `{ deviceId, ctl, expiresAt?, persistent }`;
  `token`, `sessionId` and `relayerBaseUrl` are gone, as is the
  `relayerBaseUrl` option everywhere.
- `storage` is a boolean (`GrantStorageOptions`); the grant lives in IndexedDB,
  not `localStorage`, and there is no custom storage adapter:
  `TokenStorage`, `TokenStorageOptions`, `ephemeralBrowserSessionStorageKey`
  and `storeEphemeralBrowserSession` are gone.
  `hasStoredEphemeralBrowserSession(origin)` and
  `readStoredEphemeralBrowserSession(origin)` are async and take only the
  origin, as does `clearStoredEphemeralBrowserSession(origin)`;
  `unpairArtComputer()` is new.
- `DisplayDp1PlaylistOptions` loses `fetchImpl` (there is no HTTP cast) and
  gains `socketFactory` (a custom `WebSocket` opener) and `timeoutMs`.
- New error codes: `device_unsupported`, `device_unrecognized`,
  `storage_unavailable`, `too_many_sites`.
- Stored 0.4 session records were removed on first use (0.6 keeps them).

Which library works with which Art Computer:

0.4 is `@feralfile/play`; 0.5 and later are `@feralfile/display`.

| Art Computer | Library | Result |
| :-- | :-- | :-- |
| FF OS without display grants | 0.4 | relayer session |
| FF OS without display grants | 0.5 | `device_unsupported` (the device mints a session, which 0.5 discards; the row stays under Paired sites until it expires or is removed) |
| FF OS without display grants | 0.6, 0.7 | relayer session, cast through the legacy relayer |
| FF OS with display grants | 0.4 | broken: the legacy relayer has no device on the session's channel |
| FF OS with display grants | 0.5, 0.6, 0.7 | display grant, cast over relay v2; 0.7 sends large playlists compressed where the FF1 accepts that |
| FF OS with display grants, after an update from older FF OS, with a 0.4 session stored | 0.6, 0.7 | the cast gets `device_unrecognized` ("Pair again?"); pairing again yields a grant |
| FF OS with display grants, not yet secured (no owner) | 0.5, 0.6, 0.7 | existing grants keep casting; a new pairing does not complete (no owner can approve it) until the owner secures the FF1 in the app |

Use 0.7: it works with every Art Computer in the field, as 0.6 does, and sends large playlists to the ones that accept them compressed. One honest caveat
while this is pre-1.0: expect API change between 0.x versions. A display grant
or a relayer session authorizes the display/cast path only — that is by
design, and the scope will stay narrow.

Tell us what is unclear, impractical, or missing — open an issue on this repo.
Integration questions and API-shape feedback are exactly what this stage is
for.
