# ADR-020: Channel Affinity and Regional Metering Topology

**Status:** Accepted
**Date:** 2026-12-17
**Deciders:** Backend Engineering, Platform
**Issue:** #1475
**Related ADRs:** [ADR-005](./ADR-005-payment-channels-for-renewals.md), [ADR-016](./ADR-016-metering-core-typescript-promotion.md)

---

## Context

Agents are global, while each paid call has a tight admission budget: 10 ms p99
for meter reserve and 50 ms p99 for the complete admission path
(`docs/ADMISSION_ARCHITECTURE.md`). Channel state and balances must remain
consistent across regions, but a gateway selected only for geographic proximity
would otherwise need to coordinate with a distant copy of the channel counter
store for every call.

The available implementations include:

- An in-process or regional meter, backed by a shared counter store.
- A globally replicated counter store.
- Channel affinity, where a channel's state and its gateway traffic are owned by
a home region.

Channel affinity does not change the cryptographic authority of a channel. A
channel state nonce, signed update, receipt, and settlement record remain globally
verifiable. It changes only where admission mutates the state and which replica
is authoritative during normal operation.

## Latency Measurement

The repository benchmark at `scripts/measure-channel-topology.ts` measured the
local in-process baseline and controlled store RTT models. Network RTT values
were explicitly modeled and are not live cloud-region measurements.

Command: `node --experimental-strip-types scripts/measure-channel-topology.ts`

| Admission store | p50 | p95 | p99 | Reserve 10 ms p99 | Admission 50 ms p99 |
|---|---:|---:|---:|---|---|
| Local in-process reserve | 0.000 ms | 0.004 ms | 0.028 ms | PASS | PASS |
| Same-region store, modeled 2 ms RTT | 15.270 ms | 17.838 ms | 20.762 ms | FAIL | PASS |
| Near cross-region, modeled 30 ms RTT | 32.898 ms | 43.767 ms | 44.964 ms | FAIL | PASS |
| Distant cross-region, modeled 70 ms RTT | 76.620 ms | 85.158 ms | 87.157 ms | FAIL | FAIL |
| Intercontinental, modeled 140 ms RTT | 145.598 ms | 155.052 ms | 155.804 ms | FAIL | FAIL |

The local machine run used 100 iterations. Controlled RTT values include only a
store round-trip delay plus local process timing; upstream call time and identity,
scope, and cap checks are separate from this reserve-only measurement.

## Options Considered

| Option | Description | Pros | Cons |
|---|---|---|---|
| A - Global gateway routing | Route every agent to the nearest gateway, which always coordinates with one global strongly consistent store | Simple deployment | Every distant region pays cross-region reserve and commit cost |
| B - Channel affinity with regional stores | Route a channel to a home-region gateway and meter from a regional store | Lowest normal-path latency; simple failover | Regional state must have a lease, replication, and replay protocol |
| C - Channel affinity with global replicated store | Route to the home region, while a globally replicated store remains authoritative | Strong consistency and regional ingress affinity | Replication and authoritative writes still need bounded semantics |
| D - Affinity plus regional projection | Route to the home region, use a regional reserve projection, asynchronously reconcile to the global ledger | Lowest latency and high availability | Requires reconciliation, lease fencing, and no-overlap or overage rules |

## Decision

Use **channel affinity with a regional ownership projection and a globally
replicated, strongly consistent counter store** as the target topology.

1. Map each channel to one home region using an append-only channel-affinity
   record. The gateway routes subsequent calls to that region when the channel
   owner is healthy.
2. Perform reserve and commit against a regional gateway projection that mirrors
the same channel balance and lease. The projection is the hot-path read/write
surface, not an independent source of funds.
3. Keep the counter store authoritative for balance mutations. Replicate channel
   counters and reservations globally using a strong consistency mode for writes
   and bounded stale-read rules for metrics.
4. Fence channel ownership by `(channelId, ownerRegion, stateNonce, leaseEpoch)`.
Only the current owner may reserve or commit. An ownership transfer must fence old
leases and replay the unapplied reservation log exactly once.
5. Use DNS or routing metadata to send an agent with a channel to the channel's
home region. A region outage fails over to another region only after the lease
is transferred and reflected globally.
6. Do not count a replayed reservation or refund more than once. Every mutation
uses `channelId + stateNonce + reservationId` as its idempotency key.

This topology keeps normal admission near the same region as the channel and
removes the 70-140 ms cross-region hop from the default paid-call path. It also
retains one logical global balance, rather than creating independent regional
balances that can double-spend.

## Consequences

### Positive

- Normal-path reserve and commit stay near the channel owner.
- Global balance invariants remain shared across regions.
- Channel affinity gives providers predictable routing and lower tail latency.
- Ownership leases prevent concurrent regions from committing conflicting state.
- Region failure is recoverable through an explicit lease transfer rather than
  optimistic fallback writes.

### Negative / Trade-offs

- A cold channel-affinity lookup or stale routing entry adds a lookup dependency.
- Cross-region failover can add state-transfer latency and is not intended for
  normal paid calls.
- A regional projection introduces a cache-consistency surface that must be fenced.
- Global strong consistency may still add cross-region cost during failover,
  affinity changes, or rare authoritative balance repair.

## Latency and SLO Follow-up

Before production rollout:

- Run the benchmark from the actual home-region and remote-region network locations.
- Record p50/p95/p99 for reserve, commit, and complete admission with at least
  10,000 samples per topology.
- Publish the live results in `docs/architecture.md` and update this ADR's
  measurement section.
- Require both the 10 ms meter-reserve p99 budget and 50 ms admission p99 budget
  on the deployed regional topology.
- Alert on stale affinity mappings, lease fencing failures, and replication lag.

## Domain Naming & Data Model Compliance

| Domain Term / Entity | Layer Affected | Proposed Representation | Alignment |
|---|---|---|---|
| Channel | DB, Backend, Settlement | `(channelId, ownerRegion, stateNonce, leaseEpoch)` | Channel state stays canonical across regions |
| Charge | Meter, Gateway | Regional reserve projection plus globally authoritative counter | No duplicate charge under failover |
| Refund | Meter, Settlement | Idempotent by refund and original receipt IDs | Preserves net-zero reversal semantics |
| Receipt | API, Gateway | Globally signed receipt containing channel and state nonce | Region-independent verification |
| Settlement | Settlement Worker | One logical global settlement stream for home-region settlements | Prevents duplicate regional settlement |

## Compliance Checklist

- [ ] Domain terminology follows `docs/DOMAIN_GLOSSARY_AND_DATA_MODEL.md`
- [ ] Channel affinity migration includes a region and lease epoch column
- [ ] Global counter-write semantics are documented and tested
- [ ] Failover lease transfer is fenced and replayed idempotently
- [ ] Live cross-region p50/p95/p99 measurements are published
- [ ] Admission budget CI remains at 10 ms reserve and 50 ms total p99
