# Mint Pairing API Design

This document describes the target API contract between the two broker clients:

- Browser library: the token requester library embedded in the NFT display
  website.
- Mint library: the Go ephemeral token minter library embedded in FF1
  `feral-controld`.

The highest goal is end-to-end encryption of all application data transmitted
between these two clients. The Mint Pairing Broker provides channel discovery,
durable message storage, ordering, polling, and expiry. It must not understand
mint requests, approval results, minted token payloads, or DP1 playlist content.

## Protocol Roles

The broker API has only two data-plane roles. Either one may create a channel;
the other joins it. `creatorRole` on the channel records which.

- `browser`: the requester library in the NFT display website.
- `minter`: the Go minter library in FF1 `feral-controld`. It decrypts and
  validates requester binding and sends an encrypted result supplied by
  `feral-controld`.

**Site-initiated pairing (primary).** The browser creates the channel with its
public key; the broker attests the site origin from the HTTP `Origin` header.
The site shows an app link (button on a phone, QR on a desktop) and a six-digit
code. The Feral File app brings the Art Computer to the channel: it sends
`joinMintPairingChannel` to the device, and the minter joins with the pairing
token or the short code. The browser learns the minter key by polling and then
sends the encrypted mint request.

**Device-initiated pairing (legacy).** The minter creates the channel and the FF1
frontend shows its QR/deep-link or short code; the browser joins it. The broker
still serves this path for requester library versions before 0.4.0. A channel
that never sends `creatorRole` behaves exactly as before.

`ff-controller`, the FF1 frontend, and `ff-relayer` are integration points around
the two libraries, not additional broker API parties. `feral-controld`, not the
Go minter library, owns approval orchestration and `ff-relayer` session
creation.

## Shared Crypto Contract

Both libraries generate ephemeral ECDH key pairs per channel. The initial
algorithm remains:

```text
P256-HKDF-SHA256-AES-256-GCM
```

The broker may store public keys and algorithm identifiers, but all message
payloads are encrypted by the sender and decrypted only by the recipient.

Each encrypted message should bind stable public fields as AAD:

```json
{
  "v": 1,
  "channelId": "ch_...",
  "messageId": "msg_...",
  "seq": 12,
  "sender": "browser",
  "recipient": "minter",
  "algorithm": "P256-HKDF-SHA256-AES-256-GCM"
}
```

For messages encrypted before the broker has assigned a sequence number, clients
use `seq: 0` in the AAD and validate the broker-assigned `seq` from the stored
envelope separately. Browser-to-minter envelopes must also include the sender's
P-256 public JWK as public metadata so the minter can derive the ECDH shared
secret; this public key is not application plaintext.

The encrypted plaintext may contain message types such as:

- `mint_request`
- `mint_rejected`
- `mint_succeeded`
- `client_error`

The broker validates the envelope and size. It does not validate encrypted
message type or plaintext fields.

## Broker HTTP API

### Create Channel

```http
POST /v1/channels
Content-Type: application/json
Origin: https://www.artblocks.io        (browser creator; set by the browser)
```

Site-initiated request (browser creator):

```json
{
  "algorithm": "P256-HKDF-SHA256-AES-256-GCM",
  "creatorRole": "browser",
  "browserPublicKeyJwk": { "kty": "EC", "crv": "P-256", "x": "...", "y": "..." },
  "origin": "https://www.artblocks.io",
  "browserInfo": { "name": "Art Blocks", "label": "artblocks.io", "userAgent": "..." },
  "mintRequest": {
    "v": 1,
    "requestMessageId": "msg_...",
    "supportsPersistentSessions": true,
    "requestedExpiresInSeconds": 3600,
    "requestedAt": "2026-09-25T20:55:00.000Z",
    "displayGrant": { "v": 1, "sig": { "kty": "EC", "crv": "P-256", "x": "...", "y": "..." }, "enc": { "kty": "EC", "crv": "P-256", "x": "...", "y": "..." } }
  },
  "idleTtlSeconds": 300,
  "shortCodeRequested": true
}
```

Rules for a browser creator:

- `browserPublicKeyJwk` is required (at most 8 KiB); `minterPublicKeyJwk` must
  be absent.
- **Origin attestation.** The request must carry an `Origin` HTTP header that
  is a serialized `http`/`https` origin (no path; the opaque `null` origin is
  refused). Body `origin` must equal it exactly, or be absent, in which case the
  header value is used. Missing header or mismatch is `400 invalid_request`.
  Browsers set `Origin` on cross-origin `fetch` POSTs and a page cannot forge
  it, so a page on one site cannot present itself as another site in the
  approval sheet. The broker records the value on the channel.
- `browserInfo` is optional, a JSON object of at most 8 KiB.
- `mintRequest` is optional, a JSON object of at most 1 KiB, opaque to the
  broker. It announces the mint request the site will send, so the joining
  minter can ask the owner for approval as soon as it joins instead of when
  the site's page next polls (a phone browser stops polling while the visitor
  is in the Feral File app). The broker stores it and returns it only in the
  minter's join response. It is not secret: the session the device returns
  still travels end-to-end encrypted. A site that sends it still sends the
  encrypted `mint_request`, with `requestMessageId` as its message id, once it
  sees the minter: devices that predate announcing need it, and a device that
  answered from the announcement ignores the copy. The page reads the result
  from the start of the channel, since the answer can precede its own request.
  It must be absent on a minter create.
- `mintRequest.displayGrant` (requester library 0.5.0 and later) announces the
  public P-256 keys, each stripped to exactly `kty`, `crv`, `x`, `y`, that the
  site asks the FF1 to issue a display grant to. The same member, with the
  same keys, is inside the encrypted `mint_request`; a device that reads both
  copies issues a grant only when they match. Its presence marks a 0.5
  request; a request without it is a 0.4 request and gets a session. The keys
  are public, so announcing them trusts the broker for nothing new beyond the
  announced lifetime; the grant itself still travels end-to-end encrypted.
- Creates are rate limited per source host with the same window and thresholds
  as the short-code resolve aggregate limit (8 per minute, then a 5-minute
  lockout); over the limit is `429 rate_limited`. Minter creates are exempt.

Response (browser creator):

```json
{
  "channelId": "ch_...",
  "creatorRole": "browser",
  "browserToken": "bt_...",
  "pairingToken": "pt_...",
  "shortCode": "123456",
  "expiresAt": "2026-09-25T21:00:00.000Z",
  "qrPayload": {
    "v": 2,
    "type": "ff-mint-pairing",
    "creatorRole": "browser",
    "brokerBaseUrl": "https://handoff.feralfile.com",
    "channelId": "ch_...",
    "pairingToken": "pt_...",
    "shortCode": "123456",
    "expiresAt": "2026-09-25T21:00:00.000Z",
    "algorithm": "P256-HKDF-SHA256-AES-256-GCM",
    "browserPublicKeyJwk": {},
    "origin": "https://www.artblocks.io"
  }
}
```

Device-initiated request (minter creator, legacy): `creatorRole` absent or
`"minter"`, `minterPublicKeyJwk` required, and `browserPublicKeyJwk`, `origin`
and `browserInfo` absent.

```json
{
  "algorithm": "P256-HKDF-SHA256-AES-256-GCM",
  "minterPublicKeyJwk": {},
  "idleTtlSeconds": 300,
  "shortCodeRequested": true
}
```

Response (minter creator): as before, plus a self-describing `creatorRole`.

```json
{
  "channelId": "ch_...",
  "creatorRole": "minter",
  "minterToken": "mt_...",
  "pairingToken": "pt_...",
  "shortCode": "123456",
  "expiresAt": "2026-06-16T10:00:00.000Z",
  "qrPayload": {
    "v": 1,
    "type": "ff-mint-pairing",
    "brokerBaseUrl": "https://pairing.example",
    "channelId": "ch_...",
    "pairingToken": "pt_...",
    "shortCode": "123456",
    "expiresAt": "2026-06-16T10:00:00.000Z",
    "algorithm": "P256-HKDF-SHA256-AES-256-GCM",
    "minterPublicKeyJwk": {}
  }
}
```

`pairingToken`, `shortCode`, and the creator's participant token are returned
once. The server stores only hashes. The pairing token is single-use and dies
with the channel.

### Resolve Short Code

```http
POST /v1/pairing-codes/resolve
Content-Type: application/json
```

```json
{ "shortCode": "123456" }
```

Resolution returns the `channelId`, `creatorRole` and the creator's public
fields; the joiner still joins the channel. For a browser-created channel:

```json
{
  "channelId": "ch_...",
  "creatorRole": "browser",
  "algorithm": "P256-HKDF-SHA256-AES-256-GCM",
  "browserPublicKeyJwk": {},
  "origin": "https://www.artblocks.io",
  "browserInfo": {},
  "expiresAt": "2026-09-25T21:00:00.000Z"
}
```

For a minter-created channel it returns `minterPublicKeyJwk` instead of the
three browser fields. Resolve attempts are rate limited per code and per source
host with durable state.

### Join Channel

```http
POST /v1/channels/{channelId}/join
Content-Type: application/json
```

The joiner is always the opposite of `creatorRole`. The credential is exactly
one of `pairingToken` or `shortCode`; short-code joins are rate limited per
channel. A join consumes the pairing token and short code (`waiting` →
`paired`) and renews `expiresAt` to a full idle TTL from the join; a second
join is `401 unauthorized`. Sending the other role's key field is
`400 invalid_request`.

Minter joining a browser-created channel (site-initiated):

```json
{
  "pairingToken": "pt_...",
  "minterPublicKeyJwk": {}
}
```

`browserPublicKeyJwk`, `origin` and `browserInfo` must be absent: they were fixed
when the browser created the channel. Response:

```json
{
  "channelId": "ch_...",
  "role": "minter",
  "minterToken": "mt_...",
  "algorithm": "P256-HKDF-SHA256-AES-256-GCM",
  "browserPublicKeyJwk": {},
  "origin": "https://www.artblocks.io",
  "browserInfo": {},
  "mintRequest": {},
  "expiresAt": "2026-09-25T21:00:00.000Z",
  "nextSeq": 1
}
```

`mintRequest` is present only when the site sent one at create.

Trust: on a site-created channel the broker is already the distributor of the
browser's public key (the minter refuses an encrypted request under any other
key, and encrypts the result to that key), so a minter that answers from the
announcement trusts the broker for nothing new except the announced lifetime
and the persistent-session capability. Those were end-to-end encrypted in the
request; announced, the broker could alter them. The owner's approval on the
sheet still decides, and the device still clamps the lifetime.

Browser joining a minter-created channel (device-initiated, legacy):

```json
{
  "pairingToken": "pt_...",
  "browserPublicKeyJwk": {},
  "origin": "https://nft.example",
  "browserInfo": { "name": "Chrome", "userAgent": "Mozilla/5.0 ..." }
}
```

Response:

```json
{
  "channelId": "ch_...",
  "role": "browser",
  "browserToken": "bt_...",
  "algorithm": "P256-HKDF-SHA256-AES-256-GCM",
  "minterPublicKeyJwk": {},
  "expiresAt": "2026-06-16T10:00:00.000Z",
  "nextSeq": 1
}
```

### Send Message

Used by both libraries. Each accepted message extends channel TTL; the only other operation that does is a successful join, once.

```http
POST /v1/channels/{channelId}/messages
Authorization: Bearer <browserToken | minterToken>
Content-Type: application/json
```

Request:

```json
{
  "messageId": "msg_...",
  "sender": "browser",
  "recipient": "minter",
  "algorithm": "P256-HKDF-SHA256-AES-256-GCM",
  "senderPublicKeyJwk": {},
  "aad": "...",
  "nonce": "...",
  "ciphertext": "..."
}
```

Response:

```json
{
  "channelId": "ch_...",
  "seq": 12,
  "expiresAt": "2026-06-16T10:04:30.000Z"
}
```

The server assigns `seq` and persists the message in the same transaction that
updates `lastMessageAt` and `expiresAt`.

A message with `sender: "browser"` must carry `senderPublicKeyJwk` equal to the
browser key on the channel, whichever way the browser got into it (at create or
at join). Messages are accepted only once the channel is `paired`.

### Poll Messages

Used by both libraries.

```http
GET /v1/channels/{channelId}/messages?afterSeq=12
Authorization: Bearer <browserToken | minterToken>
```

Response:

```json
{
  "channelId": "ch_...",
  "status": "paired",
  "expiresAt": "2026-06-16T10:04:30.000Z",
  "peer": { "role": "minter", "publicKeyJwk": {} },
  "messages": [
    {
      "seq": 13,
      "messageId": "msg_...",
      "sender": "minter",
      "recipient": "browser",
      "algorithm": "P256-HKDF-SHA256-AES-256-GCM",
      "senderPublicKeyJwk": {},
      "aad": "...",
      "nonce": "...",
      "ciphertext": "..."
    }
  ]
}
```

`status` is `waiting` or `paired`. `peer` is the other participant's role and
public key once it has joined, else `null`. The creator may poll while the
channel is `waiting`: messages stay empty, and this is how the browser creator
learns the minter key before it sends `mint_request`. Polling does not extend
TTL.

### Close Channel

Used by either library after success, rejection, cancellation, or local timeout.

```http
DELETE /v1/channels/{channelId}
Authorization: Bearer <browserToken | minterToken>
```

The server persists a closed or consumed state and removes usable pairing
indexes.

## Client Libraries

Public client APIs live beside their implementations rather than here:

- **Browser requester (`@feralfile/display`)**: see [Integration Guide](integration.md) and [`clients/session-recipient/js/README.md`](../clients/session-recipient/js/README.md).
- **Go minter (`feral-controld`)**: see [`clients/ephemeral-token-minter/go/README.md`](../clients/ephemeral-token-minter/go/README.md) (including display grants, `supportsPersistentSessions` gating, and `ErrOriginMismatch` / `ErrBrowserKeyMismatch` validation).

## Error Model

Broker-visible errors should be generic:

- `invalid_request`
- `unauthorized`
- `not_found`
- `expired`
- `closed`
- `payload_too_large`
- `rate_limited`

Application-specific rejection reasons should be encrypted inside the minter to
browser message. The broker should not receive plaintext user approval decisions
except for coarse transport state such as a closed channel.

## Non-Goals

- The broker does not mint `ff-relayer` sessions.
- The broker does not call `ff-controller`.
- The broker does not parse DP1 feeds or playlist content.
- The browser library does not receive API keys or topic-management authority.
- The mint library does not call `ff-relayer` or `ff-controller`; `feral-controld`
  performs those integrations and passes final result payloads into the library.
- The mint library does not send raw browser session tokens outside the E2EE
  broker response to the browser.

## Not served by the Cloudflare relayer

The Cloudflare relayer (`feral-file/ff-relayer`) does not serve this
`/v1/*` contract; its generic-channel Worker answers `/v1/channels` and
`/v1/pairing-codes` with 410. The
broker for mint pairing stays the bbolt server in this repo. Do not point
broker clients at the Worker.
