# @feralfile/display

`clients/session-recipient/js/` is `@feralfile/display`, the browser library websites embed to pair a visitor's browser with their Art Computer and display a DP-1 playlist on it. It was published as `@feralfile/play` through 0.4.0; see [Renamed from @feralfile/play](#renamed-from-feralfileplay). Internally it is the mint-pairing requester: the browser client that asks the Go token minter embedded in FF1 `feral-controld` for a **display grant**, a display-only controller record of the FF1 control protocol (ffos-user `docs/ff1-control-v1.md` §5.7), and then casts to the FF1 over relay v2 with the keys that grant was issued to. An FF1 on FF OS without display grants answers the same request with a **relayer session** instead, and the library casts with it through the legacy relayer, as 0.4 did; see [Both firmware generations](#both-firmware-generations).

```sh
npm i @feralfile/display
```

With a bundler, import the package entry. Without one, import the self-contained
bundle the package ships as `dist/display.js`: copy it next to your pages, or load
it from a CDN (`https://cdn.jsdelivr.net/npm/@feralfile/display@0.7.1/dist/display.js`;
`unpkg.com` serves the same file for the bare package URL; `esm.sh` bundles the
package entry on the fly instead). `dist/index.js` imports
`jose` and `qrcode-generator` by bare specifier, so a browser given it directly
fails with "Failed to resolve module specifier \"jose\"".

The published package ships compiled ESM + type declarations from `dist/` (`npm run build`). Source stays TypeScript-first in `src/`.

Browser runtimes check IndexedDB (database `ff-play`, a name kept so stored grants survive the rename; store `displayGrants`, keyed by the current website origin) for an existing display grant. If one is missing or expired, `requestEphemeralSession` generates fresh non-extractable P-256 keys, creates a Mint Pairing Broker channel as the browser (`creatorRole: "browser"`, with the origin from `window.location.origin`, which the broker checks against the `Origin` header the browser sets), hands the visitor the app link `https://link.feralfile.com/pair?channel=<id>&token=<pairingToken>` and a six-digit code through `onPairingMaterial`, and polls until the visitor's Art Computer joins the channel. It then sends an end-to-end encrypted `mint_request` carrying the public keys to the joined device's key, polls for the encrypted result, validates the channel binding, stores the grant with its keys and request counter as one IndexedDB record, and returns the pairing metadata. `displayDp1Playlist` seals a `displayPlaylist` command under those keys and sends it over relay v2, opening a socket per cast and closing it when the cast ends (a large cast's status read and the playlist share it, so the playlist goes to the Art Computer that answered alone), without exposing the envelope to website code. The socket goes to the Art Computer's keyed channel, `wss://<relayV2Endpoint>/v2/channels/<thumb(profile.sig)>/connections`, named by the RFC 7638 thumbprint of the signing key the grant pins; see [Relay channels](#relay-channels) for the one fallback to `/v2/channels/<deviceId>/connections`. See [Sequential Flow](../../../docs/sequential-flow.md) for the end-to-end model.

```ts
import {
  displayDp1Playlist,
  requestEphemeralSession
} from "@feralfile/display";

const session = await requestEphemeralSession({
  brokerBaseUrl: "https://handoff.feralfile.com",
  browserInfo: { name: "Chrome", label: "Gallery wall browser" },
  // Show the link (button or QR) and the code; do not log them.
  onPairingMaterial: ({ appLink, shortCode, expiresAt }) => showPairing(appLink, shortCode, expiresAt)
});

await displayDp1Playlist({ session, playlist: dp1Playlist });
```

## Wrapped Pairing UI

For a standard integration, mount the provided **Display on Art Computer** button.
It checks the origin's grant store first, opens the pairing dialog only when
there is no valid grant, waits for the Art Computer to join and the owner to
approve in the app, and then sends the DP1 playlist to the FF1 over relay v2.

```ts
import { mountDisplayOnArtComputerButton } from "@feralfile/display";

mountDisplayOnArtComputerButton({
  container: "#display-on-art-computer",
  playlist: dp1Playlist,
  brokerBaseUrl: "https://handoff.feralfile.com",
  // Where a relayer session casts when the FF1 names no relayer of its own;
  // only FF1s on FF OS without display grants use it.
  relayerBaseUrl: "https://tv-cast-coordination.autonomy-system.workers.dev",
  // Optional; this is the default.
  appLinkBaseUrl: "https://link.feralfile.com/pair"
});
```

The relay v2 endpoint arrives inside the grant (`relayV2Endpoint`) and is the
only one a grant uses, so never hard-code a relay v2 host in display code. A
`Content-Security-Policy` still has to be written before any pairing exists,
so `connect-src` needs the hosts up front: the
[Integration Guide](../../../docs/integration.md#network-endpoints) lists them.

On a touch device (phone or tablet) the dialog shows an
**Open the Feral File app** link and, below it, the six-digit code, which
copies on tap. On a pointer device it shows a QR code of the app link, drawn in the
page with the bundled `qrcode-generator` (no image request), captioned "Scan
with your phone camera or the Feral File app", with the code below. A status
line reads "Waiting for your Art Computer…" and then "Approve in the Feral
File app…". If the channel expires before an Art Computer joins, the dialog
shows fresh material, up to twice, and then the button fails with
`approval_timeout`.

When the FF1 answers a cast with an unverified `unknown_controller` or
`bad_envelope` (a factory reset, or the site was removed on the device), the
button fails with `device_unrecognized`, keeps the stored grant, and reads
"Pair again?"; only the visitor's next click clears it and pairs again. When
the legacy relayer answers a relayer session's cast with
`400 {"error":{"id":1003}}` (no FF1 on the session's channel: updated, or
off), the button also reads "Pair again?", but that click pairs without
deleting the session; only a successful pairing replaces it.

For custom UI, use `createPairingDialog`,
`requestEphemeralSessionWithPairingUi`, `hasStoredEphemeralBrowserSession`,
`clearStoredEphemeralBrowserSession` and `unpairArtComputer`. The dialog accepts copy, class-name, and
layout overrides so a website can keep its own styling while preserving the
pairing sequence and approval handoff; `createDialog` replaces it with any
implementation of `PairingDialog` (`{ show, setStatus, close }`).

## Both firmware generations

One pairing request serves every FF1. It carries the display-grant keys, and
the FF1 answers with what its firmware can issue:

- **FF OS with display grants**: a display grant. `EphemeralBrowserSession` is
  `{ kind: "displayGrant", deviceId, ctl, expiresAt?, persistent }`, the grant
  and its keys live in IndexedDB, and casts go over relay v2.
- **FF OS without display grants** (2.0.x): its minter ignores the keys and
  mints a relayer session. `EphemeralBrowserSession` is
  `{ kind: "relayerSession", sessionId, expiresAt?, persistent, relayerBaseUrl? }`;
  the token is stored in `localStorage` under
  `ephemeralBrowserSessionStorageKey(origin)` (the 0.4 key and record, so a
  session 0.4 stored keeps working) and never appears in the returned value.
  A cast is one HTTPS `POST /api/cast` on the session's `relayerBaseUrl`, or
  the `relayerBaseUrl` option when the session names none; with neither, the
  cast throws.

On each display request the library takes a stored grant first, then a stored
session, and pairs only when neither is valid. A grant replaces any stored
session. When an FF1 that paired on 2.0.x moves to FF OS with display grants,
the legacy relayer answers the old session's cast with
`400 {"error":{"id":1003}}`; the library throws `device_unrecognized` and keeps
the session, because an old FF1 that is only switched off answers the same.
The button then reads "Pair again?", and that pairing yields a grant.

## Renamed from @feralfile/play

The verb for putting art on a display is display, not play, so the package is
`@feralfile/display` from 0.5.0 and the button reads **Display on Art
Computer**. `@feralfile/play` stops at 0.4.0. To move, change the dependency
and the import specifier, then follow [Upgrading from 0.4.x](#upgrading-from-04x).
The old names were deprecated aliases in 0.5.x and are gone in 0.6.0:

| Removed in 0.6.0 | Use |
| :-- | :-- |
| `mountPlayOnArtComputerButton` | `mountDisplayOnArtComputerButton` |
| `PlayOnArtComputerButtonOptions` | `DisplayOnArtComputerButtonOptions` |
| `PlayOnArtComputerButtonHandle` | `DisplayOnArtComputerButtonHandle` |
| `PlayError` | `DisplayError` |
| `PlayErrorCode` | `DisplayErrorCode` |
| CSS classes `ff-ac-play`, `ff-ac-play-button`, `ff-ac-play-status` | `ff-ac-display`, `ff-ac-display-button`, `ff-ac-display-status` |

What reads differently: the default button label is "Display on Art
Computer", the dialog title "Display on your Art Computer", the messages that
told the visitor to press play now say try again, and an error's `name` is
`"DisplayError"`. `buttonLabel` and `dialog.copy` overrides work as before, and
error codes are unchanged. The IndexedDB database keeps the name `ff-play`. The
self-hosted bundle is `display.js`; only 0.5.x releases also attached it as
`play.js`.

## Upgrading from 0.5.x

0.6.0 pairs with every FF1 instead of failing older firmware with
`device_unsupported`. `EphemeralBrowserSession` is a union discriminated by
`kind` (`"displayGrant"` or `"relayerSession"`); code that reads `deviceId` or
`ctl` checks `kind === "displayGrant"` first. `relayerBaseUrl` is an option
again on `DisplayDp1PlaylistOptions` and the button (no default), and
`DisplayDp1PlaylistOptions` takes `fetchImpl` again for the relayer cast. A
stored 0.4 session is kept and used, no longer removed. The deprecated
`Play` aliases, the `ff-ac-play*` class names and the `play.js` release asset
are gone ([table above](#renamed-from-feralfileplay)). See
[CHANGELOG.md](CHANGELOG.md).

## Upgrading from 0.4.x

Move straight to 0.6: it keeps the visitor's stored 0.4 session, and an FF1 on
FF OS with display grants is paired again with a grant the first time the old
session stops reaching it. What changed against 0.4 is below (written for
0.5.0; 0.6.0 brings back the relayer session, `relayerBaseUrl`,
`fetchImpl` and `ephemeralBrowserSessionStorageKey` described above).

0.5.0 is a breaking release. The library casts only with
a device-issued display grant over relay v2; there is no relayer token, no
`/api/cast` and no `relayerBaseUrl`. `EphemeralBrowserSession` is now
`{ deviceId, ctl, expiresAt?, persistent }`, the grant lives in IndexedDB
(the `storage` option is a boolean; `false` makes pairing fail with
`storage_unavailable`), `hasStoredEphemeralBrowserSession(origin)` and
`readStoredEphemeralBrowserSession(origin)` are async and take only the
origin, as does `clearStoredEphemeralBrowserSession(origin)`;
`storeEphemeralBrowserSession`, `ephemeralBrowserSessionStorageKey`,
`TokenStorage` and `TokenStorageOptions` are gone (`storage` is a
`GrantStorageOptions` boolean). `DisplayDp1PlaylistOptions` loses `fetchImpl`
and `relayerBaseUrl` and gains `socketFactory` and `timeoutMs`. Stored 0.4 session records are removed
on first use, so each visitor pairs once more. 0.5 needs an FF1 on FF OS with
display grants; older firmware fails with `device_unsupported`.

## Commands

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm run bundle
```

`npm test` runs the FF1 control protocol v1 fixtures vendored under
`test/fixtures/ff1-control-v1` (see `SOURCE.md` there) against the codec, and
casts against a stub relay v2 channel with a stub FF1 that opens every
envelope with the fixture device keys.

## Read screen rotation

After pairing, call `getDeviceStatus({ session })` to read `screenRotation`
from a verified relay v2 reply. It returns `landscape`, `portrait`,
`landscapeReverse`, or `portraitReverse`. A legacy relayer session or FF OS
that refuses the query raises `device_unsupported`.

## Large playlists

A display grant sends a playlist in whichever form the Art Computer takes
(feral-file/feral-file#3597; FF1 control protocol v1 §10, §11):

- **Playlists under 16 KiB** go plain (`dp1_call`), with nothing read first.
- **Larger ones** are planned from what the Art Computer advertises in its
  `getDeviceStatus` reply: `features` (the request forms it accepts) and
  `limits` (the item count and size it plays). The answer is kept on the
  stored grant. A read that found compression is kept until the site pairs
  again; one that found none is asked again after a day.
- **Too large for it:** a playlist over the advertised `limits`, or one that
  no form fits in the 4 MiB sealed request, fails with `playlist_too_large`
  before anything is sent. A refusal on a kept answer is checked with a fresh
  read first, since the Art Computer may have been updated since.
- **Compressed** (`dp1_call_gz`: gzip, standard base64) when the Art Computer
  lists the feature, the browser has `CompressionStream` (Chrome 80, Firefox
  113, Safari 16.4), the playlist is within the advertised `inlineBytes`, and
  the compressed form is shorter. A series of thousands of works compresses
  about 13 times. Otherwise **plain**.
- **If the Art Computer refuses the compressed form** it advertised, the
  library stops compressing for it and sends the playlist once more, plain,
  in a new request.
- **If the Art Computer refuses the compressed value** (it inflates less
  than it said, as just after a reboot), it is read again and the playlist
  sent once more in the form that read allows.
- **If its player refuses the playlist**, the cast fails with
  `playlist_too_large` when the playlist is past the sizes a status read
  reported (or past 4,096 works or 1 MiB, when the read found firmware that
  advertises none), and `display_rejected` otherwise. A player that could not
  take the playlist at that moment is `display_failed`, worth a retry.

The status read costs one round trip on the first large cast, with a
deadline of at most 10 s. It never stops a cast that could go plain: firmware
that does not answer it (FF OS 3.0.0) or lists no compression (3.0.1) gets plain casts, as before 0.7.0, and
a read that gets no answer, or is refused for a passing reason, sends that
cast plain and is tried again on the next one. A playlist that fits only
compressed cannot go plain, so then the cast fails with the read's own error
(`display_failed`), not `playlist_too_large`. Only what would stop the cast
anyway stops it there: a revoked or expired grant, a pairing another tab
replaced, or a channel answer that the Art Computer does not know this site. A
relayer session (FF OS 2.0.x) always sends plain, and a playlist over that
firmware's 4 MiB frame fails with `playlist_too_large` instead of pairing and
then timing out. A display grant cannot send a playlist by URL: it may only
send the document itself (§5.7).

## Relay channels

A display grant's request (`displayDp1Playlist`, `getDeviceStatus`, the
self-revoke in `unpairArtComputer`) connects to one relay v2 channel at a
time, in a fixed order:

1. The keyed channel, `/v2/channels/<thumb(profile.sig)>/connections`: the
   43-character thumbprint of the Art Computer's signing key, which the grant
   already pins. Current FF OS listens there.
2. Only when that attempt provably reached no one (the channel had no peer,
   the relay refused the request for every peer, or the relay refused the
   connection), once more on the device-ID channel,
   `/v2/channels/<deviceId>/connections`, where FF OS from before the keyed
   channel listens. The second attempt is a fresh envelope under the next
   counter (a self-revoke keeps its one counter) and runs within what is left of the same `timeoutMs`, when at least 250 ms of it is left.

There is no fallback after anything else. A request that may have reached a
peer, timed out, or got an answer is never sent on the other channel, since
the Art Computer could then run it twice. One case this leaves: if the keyed
channel lists a connection that is not the Art Computer while the Art Computer
is only on the device-ID channel, the request ends at its deadline.

Nothing in the grant or the stored record selects the channel, both are on
the grant's one `relayV2Endpoint` host (no `Content-Security-Policy` change),
and the public API is unchanged. Against FF OS from before the keyed channel,
each request opens two relay connections and uses two counters.

## Boundaries

- Keep a grant's private keys non-extractable and only in origin-scoped IndexedDB, together with the grant and its request counter.
- Keep a relayer session's token only in origin-scoped `localStorage`; never return it from the public API or put it in a thrown error.
- Do not expose key material or the pairing token through logs, thrown errors, analytics, or public callbacks. The one exception is the channel's pairing token inside the app link, which `onPairingMaterial` hands over because the visitor has to open or scan it; it is single-use and dies with the channel.
- A grant can cast `displayPlaylist` in the Play shape, read screen rotation with `getDeviceStatus` over relay v2, and revoke itself with `revokeController`.
- Connect to relay v2 per cast and close at once; never hold an idle socket.
- Keep API names requester-oriented rather than tied to a specific website.

The wrapped button's `onStatusChange` callback also reports the pairing dialog's
waiting, approval, and approved stages (including customized dialog copy), so a
host page can keep its own status panel in sync. These callbacks contain UI
text, never pairing credentials. Use `getDeviceStatus({ session })` for a fresh,
read-only device query after pairing; the sample demonstrates visible-page
polling and displays the response time. Each query opens and closes its own
relay connection and never starts pairing.
