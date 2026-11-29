----------------------------- MODULE UsageReception -----------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Tenants, Workers, Mutation
VARIABLES snapshots, pending, replies, field, confirmed

vars == <<snapshots, pending, replies, field, confirmed>>
Request == Tenants \X Workers
Record == [tenant: Tenants, source: Tenants, payload: Workers, ordinal: 1..2]

Init == /\ snapshots = {}
        /\ pending = {}
        /\ replies = {}
        /\ field = {}
        /\ confirmed = {}

\* Cafe's transaction stores a receipt and its request together. The CAS on
\* reception_id IS NULL lets only one worker stage a payload for this code.
Stage(t, w) ==
    /\ ~\E previous \in Workers : <<t, previous>> \in snapshots
    /\ snapshots' = snapshots \cup {<<t, w>>}
    /\ UNCHANGED <<pending, replies, field, confirmed>>

\* finish_usage_reception reads a committed snapshot before posting to Field.
Read(t, w) ==
    /\ t \notin confirmed
    /\ \E payload \in Workers : <<t, payload>> \in snapshots
    /\ <<t, w>> \notin pending \cup replies
    /\ pending' = pending \cup {<<t, w>>}
    /\ UNCHANGED <<snapshots, replies, field, confirmed>>

\* Field's (tenant, request_key) transaction accepts a new row or returns
\* the previous one. Every tenant uses the same modeled Cafe receipt ID.
Post(t, w, target, payload) ==
    /\ <<t, w>> \in pending
    /\ <<t, payload>> \in snapshots
    /\ target = t \/ Mutation = "OtherTenant"
    /\ LET prior == {r \in field : r.tenant = target} IN
       field' = IF prior = {} \/ Mutation = "InsertAgain"
                THEN field \cup {[tenant |-> target, source |-> t, payload |-> payload,
                                  ordinal |-> IF prior = {} THEN 1 ELSE 2]}
                ELSE field
    /\ pending' = pending \ {<<t, w>>}
    /\ replies' = replies \cup {<<t, w>>}
    /\ UNCHANGED <<snapshots, confirmed>>

\* A connection failure before a write or after Field commits drops the
\* local work only. The next read still uses the persisted request.
LoseResponse(t, w) ==
    /\ <<t, w>> \in pending \cup replies
    /\ pending' = pending \ {<<t, w>>}
    /\ replies' = replies \ {<<t, w>>}
    /\ UNCHANGED <<snapshots, field, confirmed>>

\* Clearing the request and changing the pre-reception status happen in
\* one Cafe transaction, after a successful Field response.
Finalize(t, w) ==
    /\ <<t, w>> \in replies
       \/ (Mutation = "ConfirmEarly" /\ <<t, w>> \in pending)
    /\ confirmed' = confirmed \cup {t}
    /\ replies' = replies \ {<<t, w>>}
    /\ UNCHANGED <<snapshots, pending, field>>

Next ==
    \E t \in Tenants, w \in Workers :
        Stage(t, w) \/ Read(t, w) \/ LoseResponse(t, w) \/ Finalize(t, w)
        \/ (\E target \in Tenants, payload \in Workers : Post(t, w, target, payload))

TypeOK ==
    /\ snapshots \subseteq Request
    /\ pending \subseteq Request
    /\ replies \subseteq Request
    /\ field \subseteq Record
    /\ confirmed \subseteq Tenants

BeforeConfirmation ==
    \A t \in confirmed : \E r \in field : r.tenant = t
ExactlyOnce ==
    \A t \in Tenants : Cardinality({r \in field : r.tenant = t}) <= 1
OriginalTenantAndPayload ==
    \A r \in field : r.tenant = r.source /\ <<r.source, r.payload>> \in snapshots
=============================================================================
