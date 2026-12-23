# AGENTS.md — ff-send

Sender-side components for **Display on Art Computer**: the `@feralfile/display` browser library, the Mint Pairing Broker, and the Go ephemeral token minter embedded in FF1 `feral-controld`.

## Engineering principles

Follow [Canon's engineering principles](https://github.com/feral-file/canon/blob/main/reference/engineering-principles.md) (the 5-step algorithm: question requirements, delete, simplify, shorten the cycle, automate last) and Canon's Error Correction Culture: PRs have no named approver or merge gate; safety comes from checks, harnesses, and fast correction.

## Layout and contracts

- `server/`: Go Mint Pairing Broker backed by durable bbolt state (`server/AGENTS.md`).
- `clients/session-recipient/js/`: `@feralfile/display` TypeScript browser library (`clients/session-recipient/js/AGENTS.md`).
- `clients/ephemeral-token-minter/go/`: Go ephemeral token minter embedded by FF1 `feral-controld` (`clients/ephemeral-token-minter/go/AGENTS.md`).
- `integration/`: Vitest cross-component integration tests and sample site (`integration/AGENTS.md`).
- `docs/`: `integration.md`, `sequential-flow.md`, `server-design.md`, `api-design.md`.
- `.github/workflows/`: `ci.yml` (checks + Docker build), `build-image.yml` (manual DOCR image build), `publish-npm.yml` (npm publish on GitHub Release).

Primary flow is site-initiated pairing (browser creates channel on the broker; FF1 joins and issues a display grant over E2EE; browser casts over relay v2). The broker retains wire compatibility for legacy device-initiated pairing (clients before 0.4.0). `feral-controld`, not the Go minter library, owns mobile-app approval and session/grant issuance.

## Security and architectural invariants

1. DP1 playlist content never travels through `ff-controller`, the Go token minter, or the Mint Pairing Broker.
2. Ephemeral browser session tokens, pairing tokens, and display-grant private keys are credentials and must never be logged or exposed in errors.
3. Browser storage is scoped to the current website origin (`window.location.origin`, attested by the `Origin` header).
4. `ff-relayer` enforces session expiry and revocation; browser sessions authorize only the intended display/cast path, never API-key or session-management access.
5. `ff-controller` approves or rejects mint requests and never receives raw browser session tokens.
6. Store token hashes rather than raw tokens wherever persistence is required.
7. Server state lives in durable embedded bbolt — never replace it with process-local in-memory maps or add external broker/database dependencies (Redis, Postgres, WebSockets, SSE) without revisiting the broker design.
8. Keep strict payload and request-body size limits.
9. Use maintained standard-library or reviewed crypto packages; never hand-roll elliptic-curve math.
10. Keep TypeScript strict mode, `noUncheckedIndexedAccess`, and type-aware ESLint rules enabled; keep public APIs free of website-specific concepts.
11. Never hardcode production credentials in tests.

## Verification

Commands match `.github/workflows/ci.yml`:

```sh
cd server && test -z "$(gofmt -l .)" && go vet ./... && go test ./... && go build ./...
cd clients/ephemeral-token-minter/go && test -z "$(gofmt -l .)" && go vet ./... && go test ./...
cd clients/session-recipient/js && npm ci && npm run build && npm run lint && npm run typecheck && npm test
cd integration && npm ci && npm run sample:build && npm run lint && npm run typecheck && npm test
```

Use Conventional Commits.

## Interfaces with other repositories

Before changing something another repository may use (an HTTP route, a message or event, a schema, a config key, a published package), read this repository's entries in Canon's interface map. Each entry names the other repository and one file on each side. The map is a lead, not the answer: open both files before acting.

```sh
gh api repos/feral-file/canon/contents/reference/interface-map.json -H 'Accept: application/vnd.github.raw' \
  | jq -c '.relationships[] | select(.status != "retired") | select(.producer == "feral-file/ff-send" or .consumer == "feral-file/ff-send") | {producer, consumer, kind, contract, status, producer_evidence, consumer_evidence}'
```
