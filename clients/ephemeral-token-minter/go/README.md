# Go Ephemeral Token Minter

This package is the FF1 `feral-controld` side of browser session mint pairing. It joins Mint Pairing Broker channels that sites create, decrypts browser mint requests, and sends encrypted success or rejection responses back to the requester.

## Site-initiated pairing

The site creates the channel and the Feral File app brings the device to it. `feral-controld` receives `joinMintPairingChannel` with `{channelId, pairingToken}` or `{shortCode}` and calls:

```go
channel, err := client.JoinChannel(ctx, minter.JoinChannelOptions{
    BrokerBaseURL: configuredBroker, // never taken from the app
    ChannelID:     channelID,        // with PairingToken
    PairingToken:  pairingToken,     // or ShortCode, resolved first
})
requester := channel.Requester()     // origin and browser info attested by the broker
```

The joined channel's `PollMintRequest`, `SendMintSuccess`, `SendMintRejection` and `Close` work as for a created channel; `PairingDisplay` is empty. `PollMintRequest` returns `ErrOriginMismatch` when the decrypted request names another origin than the attested one, and `ErrBrowserKeyMismatch` when it was encrypted with another browser key than the one returned at join. Broker failures are `*BrokerError` with the HTTP status and the broker's error code (`not_found`, `expired`, `unauthorized`, `rate_limited`, ...).

## Display grants

A requester from `@feralfile/display` 0.5.0 sends `displayGrant: {"v":1,"sig":<JWK>,"enc":<JWK>}` in both its create-call request and its encrypted `mint_request`. `MintRequest.DisplayGrant` carries that member raw (nil when absent) from `PollMintRequest` and from `JoinedMintRequest`; it is never validated there, so a malformed one never fails a poll or a join. `ParseDisplayGrantKeys` validates it when the host decides whether to issue a grant: each key must be a P-256 public EC JWK with exactly `kty`, `crv`, `x` and `y` on the curve, and every failure wraps `ErrInvalidDisplayGrant`.

`SendMintSuccessResult(ctx, request, MintSuccess{Session, DisplayGrant})` sends a session, a display grant (`DisplayGrantResult`, the payload's top-level `displayGrant`), or both; a grant may only answer a request that sent `displayGrant`. `SendMintSuccess(ctx, request, MintResult)` is unchanged and sends the same bytes as before. `MintResult` JSON never carries a grant.

## Persistent sessions

`MintResult.Persistent` marks an owner-kept session: the encrypted payload carries `"persistent": true` with a `null` `expiresAt`, and `MintResult.ExpiresAt` is ignored.

Persistent session results are gated on the requester's `supportsPersistentSessions` capability flag (sent by the browser library from 0.3.0; absent in earlier clients, which require a string `expiresAt`). When `supportsPersistentSessions` is absent, `MintRequest.SupportsPersistentSessions` decodes as `false`, and `SendMintSuccess` / `SendMintSuccessResult` rejects any `MintResult` with `Persistent: true` before sending a message — the host must fall back to a timed session with a non-zero `ExpiresAt` instead. The wire version stays `v: 1`.

## Legacy device-initiated pairing

`StartChannel` creates a channel and returns display material for the FF1 frontend; the site joins it. The broker still serves this path for requester library versions before 0.4.0.

The package deliberately does not implement or abstract `ff-controller` approval behavior or `ff-relayer` session creation. `feral-controld` owns those integrations and passes only the final success or rejection payload back into this broker/E2EE library.

## Protocol Notes

- Crypto: `P256-HKDF-SHA256-AES-256-GCM`.
- Public keys use JSON/JWK-compatible P-256 coordinates.
- Encrypted envelopes include channel-binding AAD.
- Browser-to-minter envelopes must carry the browser public JWK as public envelope metadata so the minter can derive the ECDH shared secret without exposing plaintext to the broker.
- Session tokens must not be logged and are sent to the browser only inside encrypted `mint_succeeded` payloads.
- `SendMintSuccess` and `SendMintRejection` send terminal encrypted results but deliberately do not close the broker channel immediately, because the browser must still poll the accepted message. Host code should call `Close` after result delivery, timeout, cancellation, or local cleanup policy permits channel removal.

## Test

```sh
test -z "$(gofmt -l .)"
go vet ./...
go test ./...
```
