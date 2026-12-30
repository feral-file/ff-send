# Changelog

## Unreleased

- **An unsigned playlist is signed before it is sent.** An Art Computer that
  checks signatures refuses a DP-1 document without a `feed` or `curator`
  signature. The library now adds a `curator` signature, made with a one-time
  key, to a playlist that has none. A playlist that already carries a signature
  is sent unchanged. No change is needed on your site beyond upgrading. A
  browser without Ed25519 (Chrome before 137, Firefox before 129, Safari before
  17) sends the playlist unsigned, as before.
- `canonicalJson` sorts members by UTF-16 code unit (RFC 8785) instead of by
  the browser's locale.

## 0.7.1

- **Large casts go to the Art Computer alone, two chunks at a time**
  (feral-file/feral-file#3597), ported from ff-cli. All the requests of one
  cast share one relay v2 connection, closed when the cast ends. The status
  read pins the Art Computer, so the playlist that follows goes only to it,
  not to every connection on the channel (the Feral File app's included)
  waiting on each one's acknowledgement. A cast that crosses the relay in
  several chunks reads the status first even when the grant holds the
  answer. That read only pins: it leaves the cached capabilities and the plan
  made from them as they are. An upload to the pinned Art Computer keeps up to
  min(2, the relay's `perSourceMessages`) chunks unacknowledged, 1 when the
  relay announces no limits, with chunk 0 still sent alone. On a simulated
  relay at a 250 ms round trip, a 48-chunk compressed series (about 1.5 MB
  sealed) drops from 12 s to 6–7 s, and no longer stretches to 38–59 s when an
  app connection on the same channel is slow or silent. A playlist of one
  chunk is sent as before.

## 0.7.0

- **Large playlists: compressed casts and the Art Computer's limits**
  (feral-file/feral-file#3597). A display grant's playlist of 16 KiB or more
  is sent gzip-compressed (`dp1_call_gz`, FF1 control protocol v1 §10) when
  the Art Computer lists the feature in its `getDeviceStatus` reply, which
  the library now reads once and keeps on the stored grant (new optional
  `capabilities` member, which older releases ignore and keep). A series of
  thousands of works that was over the 4 MiB sealed request now fits. A
  playlist over the Art Computer's advertised `limits`, or too large for any
  form it takes, fails with the new error code `playlist_too_large` before
  anything is sent, and a refusal of the compressed form is answered by one
  plain resend. Browsers without `CompressionStream` and firmware that does
  not advertise the feature get plain casts, as before. `pairingErrorMessage`
  maps the new code to "This playlist is too large for your Art Computer."
- **A relayer session refuses a playlist over FF OS 2.0.x's frame.** The
  FF1 reads at most 4 MiB from the legacy relayer and drops a larger frame,
  so the cast paired, sent and timed out. It now fails at once with
  `playlist_too_large`, and nothing is posted.
- **A player refusal inside a verified reply is a refusal.** FF OS with the
  native player answers a refused playlist as `{"message":{"ok":false,…}}`;
  a display grant's cast read only a top-level `ok` and reported success.
  It now reads both, as a relayer session's cast already did, and fails with
  `display_rejected` (or `playlist_too_large`, as above). On both paths a
  nested `error` other than `contentBlocked` (the player could not be
  reached, or its result is unknown) is `display_failed`, worth a retry, as
  the FF1's reply contract says.
- **A refused compressed value is read again.** When an Art Computer that
  listed `dp1_call_gz` refuses the value (it inflates less than it said, as
  just after a reboot), its status is read again and the playlist sent once
  more in the form that read allows.
- **The device-ID fallback needs 250 ms left.** A keyed attempt that used
  up its deadline could leave a millisecond on the clock (its timer can fire
  just before `Date.now()` reaches the deadline), and the fallback was then
  tried with no time to connect. It is now tried only with at least 250 ms
  left.
- **The default deadline follows the request as sent**, so a compressed
  playlist is not given the time its plain form would need. `timeoutMs` is
  the deadline of each round trip; the status read takes at most 10 s.

- **A display grant's request goes to the keyed relay channel first.** Each
  request (`displayDp1Playlist`, `getDeviceStatus`, the self-revoke in
  `unpairArtComputer`) now connects to
  `/v2/channels/<thumb(profile.sig)>/connections`, the channel named by the
  thumbprint of the Art Computer's signing key that the grant pins, instead
  of `/v2/channels/<deviceId>/connections`. The device ID is short and
  guessable; the keyed channel takes the pinned profile to find. Only when
  that attempt provably reached no one (no peer on the channel, the relay
  refused the request for every peer, or the relay refused the connection) is
  the request sent once more, as a fresh envelope under the next counter (a self-revoke keeps its one counter), on
  the device-ID channel, where FF OS from before the keyed channel listens. A
  request that may have been delivered, timed out or was answered is never
  sent on the other channel. Both attempts share the one `timeoutMs`. No API,
  grant or storage change, and the relay host is the same, so a
  `Content-Security-Policy` needs no edit. Against older FF OS a request
  opens two relay connections and uses two counters. Not covered: when the
  keyed channel lists a connection that is not the Art Computer while the Art
  Computer is only on the device-ID channel, the request ends at its deadline
  instead of falling back.

## 0.6.2

No code changes. The repository moved from `feral-file/play` to
`feral-file/ff-send`, and the package's `repository` address follows, so the
link on npm and the release's provenance name the repository as it is. The
package name stays `@feralfile/display`.

## 0.6.1

Three fixes for pairing on a phone, where the visitor leaves the page for the
Feral File app and the browser suspends the tab (seen 2026-11-23 on Android,
feral-file/feral-file#3644).

- **The pairing dialog can be tapped over a host page's modal.** A page with a
  modal open (Radix and similar) sets `pointer-events: none` on `<body>`; the
  overlay is appended to `<body>` and inherited it, so the app link, the code
  and Cancel did nothing. The overlay now sets `pointer-events: auto` inline
  (a host stylesheet needs `!important` to override it). Not covered: a host
  modal that traps keyboard focus or marks the rest of the page `inert` still
  keeps the keyboard out of the dialog.
- **The approval is collected when the visitor returns.** A poll in flight
  when the tab was suspended fails on wake, fails while its body is read, or
  hangs (13 s seen) before answering. Such a poll is now dropped and asked
  again the moment the page is visible, and the waits between polls end then
  too. Before, the dialog sat on "Waiting" after the return, long enough to
  send the visitor back to the app for a code already used.
- **A display request cut off by suspension is sent again.** A request that
  goes unanswered (deadline, dropped connection, empty channel, unreachable
  relayer) while the page was hidden at some point on the way is sent once
  more when the page is visible, as a fresh request, for a display grant and
  for a relayer session alike. A verified reply, refusal or not, settles the
  request and is never followed by a resend, and a page that stayed visible
  reports the failure as before. Nothing is resent once the page has begun a
  newer display request (checked on the return and again just before the copy
  is transmitted), or more than ten minutes after the first attempt began,
  time spent frozen included. If the first copy did arrive, the Art Computer starts the same
  playlist again; a request another tab sent in between would be replaced.

## 0.6.0

One release for every Art Computer in the field.

- **A browser-ready entry.** The self-contained bundle (`dist/display.js`,
  the file every release attaches) is now reachable from the package: the
  `./display.js` subpath export (typed from `index.d.ts`) and the `unpkg` and
  `jsdelivr` fields point at it, so `https://unpkg.com/@feralfile/display` and
  `https://cdn.jsdelivr.net/npm/@feralfile/display/dist/display.js` load in a
  page with no build step. The package entry `dist/index.js` still imports
  `jose` and `qrcode-generator` by bare specifier and needs a bundler; the
  README and integration guide now say which file to use when.

- **Both firmware generations.** The pairing request is the one 0.5 sends. An
  FF1 on FF OS with display grants answers with a grant (relay v2, as in
  0.5); an FF1 on older FF OS answers with a relayer session, which 0.5
  discarded with `device_unsupported` and 0.6 keeps and casts with, through
  the legacy relayer's HTTPS `POST /api/cast`, as 0.4 did.
- **`EphemeralBrowserSession` is a union** discriminated by `kind`:
  `"displayGrant"` (`{ deviceId, ctl, expiresAt?, persistent }`) or
  `"relayerSession"` (`{ sessionId, expiresAt?, persistent, relayerBaseUrl? }`).
  The session's token stays in `localStorage` and is never returned.
- **Storage precedence.** A stored grant first (IndexedDB), then a stored
  session (`localStorage`, under `ephemeralBrowserSessionStorageKey(origin)`,
  the 0.4 key and record), else pair. A new grant replaces a stored session.
  Sessions 0.4 stored are used, no longer removed.
- **`relayerBaseUrl`** is an option again on `DisplayDp1PlaylistOptions` and
  `mountDisplayOnArtComputerButton` (a value or a function), with no default;
  the session's own `relayerBaseUrl` wins. `DisplayDp1PlaylistOptions` takes
  `fetchImpl` again.
- **Relayer answers.** `400 {"error":{"id":1003}}` (no FF1 on the session's
  channel: the FF1 updated, or it is off) is `device_unrecognized`: the
  session is kept and the button offers "Pair again?". `401`/`403` is
  `session_rejected`, and the session is deleted.
- `unpairArtComputer()` and `clearStoredEphemeralBrowserSession(origin)` also
  forget a stored session.
- **Removed** the 0.5 deprecated aliases: `mountPlayOnArtComputerButton`,
  `PlayOnArtComputerButtonOptions`, `PlayOnArtComputerButtonHandle`,
  `PlayError`, `PlayErrorCode`, the `ff-ac-play`, `ff-ac-play-button` and
  `ff-ac-play-status` class names, and the `play.js` release asset. Use the
  `Display` names and `ff-ac-display*` classes.
- **Removed** `legacySessionStorageKey`: use `ephemeralBrowserSessionStorageKey`
  (the same key).
- On a session's 1003 the button says "Could not reach your Art Computer. If
  it is on and was updated recently, pair again." and its "Pair again?" pairs
  without deleting the session first: if that pairing fails, the session
  still works once the FF1 is back. A storage-less browser (no IndexedDB)
  still casts with a stored session; only a new pairing needs IndexedDB.

## 0.5.0

Breaking release: renamed from `@feralfile/play` (`@feralfile/play` stops at
0.4.0) and casts with a device-issued display grant over relay v2.

- **Package & UI rename.** Package is `@feralfile/display`; default button label
  is `"Display on Art Computer"`, dialog title `"Display on your Art Computer"`,
  error `name` is `"DisplayError"`, and self-hosted bundle is `display.js`
  (`play.js` and `Play*` aliases kept as deprecated aliases in 0.5.x only;
  removed in 0.6.0). The IndexedDB database keeps the name `ff-play`.
- **Display-grant transport.** Casts only with a display grant over relay v2
  (no relayer token, `/api/cast`, or `relayerBaseUrl`; older FF OS without
  display grants fails with `device_unsupported`). `EphemeralBrowserSession` is
  `{ deviceId, ctl, expiresAt?, persistent }`. `DisplayDp1PlaylistOptions`
  removes `fetchImpl` and `relayerBaseUrl` and adds `socketFactory` and
  `timeoutMs`. *(0.6.0 restores legacy relayer-session support, `relayerBaseUrl`,
  `fetchImpl`, and `ephemeralBrowserSessionStorageKey`.)*
- **Storage API.** Grants live in origin-scoped IndexedDB; `storage` is a
  `GrantStorageOptions` boolean (`false` makes pairing fail with
  `storage_unavailable`). `hasStoredEphemeralBrowserSession(origin)` and
  `readStoredEphemeralBrowserSession(origin)` are now async and take only
  `origin`; `clearStoredEphemeralBrowserSession(origin)` also takes only
  `origin` (and returns `void`). Removed `storeEphemeralBrowserSession`,
  `ephemeralBrowserSessionStorageKey`, `TokenStorage`, and
  `TokenStorageOptions`. Stored 0.4 session records are removed on first use
  *(reversed in 0.6.0, which keeps and uses stored 0.4 sessions)*.
