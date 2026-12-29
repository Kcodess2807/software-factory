# ADR-0017: The webhook relay

- **Status:** proposed
- **Date:** 2026-11-25 (revised in P2-00b after the P2-R0 review, and in P2-00c after the P2-R0b re-check, to match P2-05 as built)
- **Task:** P2-00, P2-00b, P2-00c · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §5.9 (webhooks in local or peer mode, option 4), §5.1 (relay), §10 (webhook ingress risk)
- **Related:** ADR-0016 (intake adapters)

## Question

A coordinator on a Mac mini or a laptop has no public address, and it sleeps. Polling covers GitHub and Linear; Socket Mode covers Slack. Sentry and PagerDuty can only push. How does a relay accept their webhooks, keep them while the coordinator is away, and hand them over, so that a relay can't make the factory act on something the provider never sent?

## What the first design got wrong

It promised more than it could keep (P2-R0 H11):

- **The relay reads every delivery.** The provider posts plaintext over TLS to the relay. HPKE sealing happened after the relay had read the body, so it protected only the stored copy. It never kept the relay operator from reading it.
- **The relay's metadata proves nothing.** Anyone with the coordinator's public key, the relay included, can seal a once-valid provider body with any `receivedAt` and sequence number. Freshness judged by the sealed `receivedAt` was therefore freshness by the relay's word.
- **Acks weren't bound to their request.** The pull signature covered the method, the path and a timestamp, but not the query or the body, so `through` could be changed.

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **A trusted store-and-forward relay; the coordinator pulls with signed requests and checks every provider signature itself** (chosen) | No inbound port anywhere. Deliveries wait while the coordinator sleeps. The relay can't forge what the provider signs, and the coordinator holds no trust in the relay's metadata. Simple to build and to self-host | The relay operator can read deliveries, and can delay, drop or withhold them. Teams choose a relay they trust |
| The same, sealed with HPKE to the coordinator's key (the first design) | A leaked relay database reveals nothing | The relay still reads plaintext on the way in, so the end-to-end claim was false. The remaining benefit, at-rest protection, doesn't justify HPKE's code and test vectors for a self-hosted relay. Revisit for the hosted one |
| Encrypt at an ingress the customer controls (an edge function they deploy) before the hosted relay | The hosted relay never sees plaintext | A second thing for each team to deploy. Phase 3, with the hosted relay |
| The relay verifies provider signatures itself | It could reject junk early | It would hold every customer's webhook secrets |
| Tailscale Funnel or Cloudflare Tunnel straight to the coordinator | No relay | Nothing is buffered while the coordinator sleeps. Funnel needs Tailscale's hosted control plane (ADR-0005: Headscale has none) |

## Decision

**GO to build it, and to let teams self-host it (`factory relay serve`). The hosted deployment waits for the owner** (hosting, domain, abuse policy, privacy terms).

### Trust

- **The relay is trusted with confidentiality.** It sees each delivery in plaintext and stores it until it is acknowledged or expires. Teams self-host it, or use the hosted relay under its privacy terms. Phase 2 makes no end-to-end encryption claim.
- **The relay is not trusted with integrity or freshness:**
  - the coordinator checks the provider's signature over the original bytes (ADR-0016), so the relay can't forge a delivery;
  - freshness comes only from times the provider signed, or from the event's maximum age;
  - dedupe is by delivery id, scoped to the source, against the log, forever;
  - the relay's `receivedAt` and sequence numbers are shown, never trusted.
- **Which providers use it.** Only Sentry and PagerDuty need it. Slack uses Socket Mode, and Linear is polled when its webhooks can't reach the coordinator (ADR-0016).

### Endpoints

- **The coordinator makes one endpoint per source,** with an Ed25519 key pair to authenticate its pulls and acks. It registers the public key with the relay (`POST /v1/endpoints`). It gets back an endpoint id (128 random bits) and the URL to give the provider, `https://<relay>/h/<endpointId>`. The coordinator records which source the endpoint serves, so every delivery it pulls is addressed to that one source (`InboundDelivery.sourceId`).
- **One endpoint per source** keeps a leaked URL or key to one source.
- **Registering needs a relay account token,** to limit abuse. How tokens are issued is the owner's hosting decision.

### Accepting a delivery

`POST /h/<endpointId>`, at most 1 MiB:

1. **Store** `{ seq, receivedAt, headers, body }`, with headers lowercased, hop-by-hop headers dropped, and the body's bytes kept exactly.
2. **Answer 200.** Nothing is echoed. Slack's URL verification doesn't apply, because Slack doesn't use the relay.

### Handing over

- **Pull:** `GET /v1/endpoints/<id>/deliveries?after=<seq>&waitMs=<ms>`. It is a long-poll, and the answer is `{ deliveries: [{ seq, receivedAt, headers, body }], next, missing, dropped }`, bodies in base64:
  - `next` is the highest sequence number the page accounts for, delivered or missing;
  - `missing` is a list of `{ from, through }` ranges, inclusive, of relay sequence numbers this endpoint lost to retention between the ack floor and the end of the page. The relay keeps its sequence counter, its ack floor and its retention deletions in one transaction, so every absent number between the floor and the counter is a known eviction, even after a relay restart (P2-05's SQLite store). A pull whose `after` is below the ack floor (for example after the coordinator's state dir is reset) also gets `{ after + 1, ack floor }`: deliveries acknowledged earlier, whose rows the ack deleted;
  - `dropped` is the endpoint's total of evicted deliveries, for display only.
- **Ack:** `POST /v1/endpoints/<id>/ack` with `{ through }`. It deletes everything up to that sequence number.
- **Every pull and ack is signed** with the endpoint's Ed25519 key, over this text:

  ```
  agentrail-relay/v1
  <METHOD>
  <path>
  <query, its parameters sorted by name, percent-encoded>
  <hex SHA-256 of the body; of the empty string for a GET>
  <x-relay-timestamp, ms since the epoch>
  <x-relay-nonce, 128 random bits, base64url>
  ```

  The headers are `x-relay-key` (the endpoint id), `x-relay-timestamp`, `x-relay-nonce` and `x-relay-signature` (base64url).
- **The relay checks the request before acting on it:**
  - the signature against the endpoint's key;
  - the timestamp within 5 minutes of its clock;
  - the nonce unseen within that window. It keeps the nonces for the window, so a captured request can't be replayed.

  The body digest covers `through`, so an ack can't be changed in transit.
- **Ack only after durable, contiguous processing.** The coordinator keeps a durable cursor per endpoint, and acks `through = n` only once every sequence number up to `n` is accounted for:
  - a delivery is accounted for once intake's durable admission for it is persisted (ADR-0016). A rejected delivery is still recorded as rejected, and so counts;
  - a lost range is accounted for once its loss is recorded (below).

  A crash before the ack means a re-pull and an idempotent re-run (ADR-0016). An unexplained gap, a missing number the relay didn't report as `missing`, stops acknowledgement there: the client never skips past it.
- **A loss is recorded durably, then passed** (problem 10). For each `missing` range that starts at the cursor, the coordinator records it through intake before moving on (`commitLoss` in P2-05's client):
  - `recordIntake` with `outcome: "rejected"`, `reason: "relay_lost"`, `deliveryId: "<source id>:relay-lost:<from>-<through>"`, and the source's type;
  - idempotent by that id, so a crash and a re-pull record it once.

  The cursor then moves to `through`, processing resumes at `through + 1`, and the next ack may pass the range. The Intake page and the source's status show the loss: "the relay lost deliveries 41–43 of `sentry_prod` before the coordinator could fetch them". Before P2-00c, a cumulative `dropped` count couldn't say which range was gone, and an evicted next delivery made every later ack impossible.
- **Retention:** 7 days, or 1,000 deliveries and 50 MiB per endpoint. The oldest are dropped first, reported in `missing` and counted in `dropped`. Each delivery is deleted on ack.

### Threats

| Threat | Outcome |
| --- | --- |
| The relay operator reads deliveries | **Yes.** The relay is trusted with confidentiality. Self-host it, or accept the hosted relay's terms |
| The relay forges a delivery | No: it doesn't hold the provider's secret, and the coordinator checks the signature over the original bytes |
| The relay replays a delivery the coordinator processed | Dropped: delivery ids are scoped to the source and deduplicated against the log, forever |
| The relay withholds a genuine delivery, then releases it late | Accepted if the event is within its maximum age (PagerDuty's signed `occurred_at`; Sentry's signed body time where there is one), refused as `stale` otherwise. A Sentry resource without a signed time is accepted late: it is still a genuine, deduplicated alert |
| The relay delays, drops or reorders | Possible, as on any webhook path. Retention drops arrive as `missing` ranges and are recorded as losses. A gap the relay doesn't report stops acknowledgement, and the source's status says so |
| Someone replays a captured pull or ack | Refused: the nonce and the timestamp window |
| A leaked endpoint URL | Anyone can post junk to it; it fails verification at the coordinator. The relay rate-limits each endpoint |
| A leaked endpoint key | Anyone holding it can pull and ack that endpoint's deliveries, and so read or delete them. Register a new endpoint and change the provider's URL |

### Implementation

- **A new package, `packages/relay`** (P2-05):
  - the server (Hono, runtime-neutral);
  - a storage interface with memory and SQLite adapters;
  - the coordinator client (register, pull, ack, and `process`, which commits each delivery and each loss before acking), with the request signing;
  - the nonce cache.

  P2-05 is merged. `InboundDelivery` didn't change.
- **The crypto** is Ed25519 signing and SHA-256, through `node:crypto`, which Node and Bun both provide. A WebCrypto adapter twin is the fallback, as AGENTS.md requires.

## Consequences

- **A team can run its own relay** on a $5 VM with `factory relay serve`. The hosted relay is the same code.
- **The architecture plan's §5.9, option 4,** should read: "Our relay: stores provider-signed webhooks and forwards them when the coordinator pulls. It is trusted with their contents; the coordinator checks every provider signature itself."
- **The architecture plan already lists the relay** as possibly commercial (§10, decision 1). It ships in this repository under Apache-2.0 unless the owner decides otherwise.

## Not verified

- **Bun's `node:crypto` Ed25519 support.** Assumed; the adapter twin is the fallback.
- **Providers' delivery size limits and retry schedules** against the 1 MiB cap and the 7-day retention.
- **Hosting cost and abuse handling.** No deployment exists.

## Open questions

- **Hosting:** domain, provider, budget, account issuance, terms and privacy notice.
- **At-rest encryption, or a customer-controlled ingress, for the hosted relay.** A condition of hosting it, for the owner to decide. Phase 3.
- **Retention:** should the relay keep deliveries for longer than 7 days for coordinators that are off for long?
