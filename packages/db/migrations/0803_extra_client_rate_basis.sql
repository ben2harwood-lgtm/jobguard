-- Enterprise R1 F (CC-R1 client projection): the client's claimed figures and rate item follow the request's own price.
-- identity.extra_customer_entitlement (latest body 0787) read `claimed` and `rateItem` only from the SOR revision a server_sor binding names. A
-- free-text extra priced with price-extra.v2 against a selected rate code (or a v2 revision, or a held-price correction) has a v2 rate-code basis on
-- its binding instead, so the client approver saw not_recorded for both while being asked to approve that price.
--   * The one change: when the request's binding has a v2 server_sor basis (app.extra_pricing_basis, basis_version extra-pricing-basis.v2) the claim
--     and the rate item are read from it (code, unit, quantities, stored rate), as app.xa_entitlement_needs_reprice measures it; otherwise as before.
--   * Same refusals, locks, authority checks and output keys; the client still never sees the net, the note or the rationale.
--   * The contractor entitlement context applies the same rule (packages/db/src/extra-commercial-reads-repository.ts).
-- No grant, owner or policy change: app.extra_pricing_basis already has the 0787 lp11_extra_customer_read policy.
BEGIN;

CREATE OR REPLACE FUNCTION identity.extra_customer_entitlement(t uuid,j uuid,c uuid,digest text,input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE s app.extra_client_session; k app.extra_client_link; q app.extra_approval_request; o app.extra_origin; v app.variation;
 sr app.extra_sor_revision; pb app.extra_pricing_basis; prior record; own jsonb:='[]'::jsonb; lines jsonb; claimed jsonb; rate jsonb; decided jsonb;
BEGIN
 PERFORM pg_advisory_xact_lock_shared(hashtextextended(t::text,54));
 PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||j::text,417));
 IF app.lp11_open_extra_customer(t,j,c,digest,'resolve') IS NOT TRUE
  OR identity.extra_customer_use(t,j,c,digest,NULL,'resolve') IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 SELECT * INTO s FROM app.extra_client_session WHERE tenant_id=t AND token_digest=digest;
 SELECT * INTO k FROM app.extra_client_link WHERE tenant_id=t AND id=s.link_id;
 -- Exactly the four keys; the request is the session's own link request, never another one.
 IF k.id IS NULL OR input IS NULL OR jsonb_typeof(input)<>'object' OR input->>'version' IS DISTINCT FROM 'extra-customer.v1' OR input->>'action' IS DISTINCT FROM 'entitlement'
  OR input->>'jobId' IS DISTINCT FROM j::text OR input->>'requestId' IS DISTINCT FROM k.request_id::text
  OR (input-ARRAY['version','jobId','action','requestId'])<>'{}'::jsonb THEN
  RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 -- Current authority for the link's request (client grant, contract binding, current issuer), as the history read applies it.
 PERFORM app.lp6d_client_view_authority(j,k.request_id,c,k.recipient);
 SELECT * INTO q FROM app.extra_approval_request WHERE tenant_id=t AND job_id=j AND id=k.request_id;
 SELECT * INTO o FROM app.extra_origin WHERE tenant_id=t AND job_id=j AND variation_id=q.variation_id;
 SELECT * INTO v FROM app.variation WHERE tenant_id=t AND job_id=j AND id=q.variation_id;
 IF q.id IS NULL OR o.variation_id IS NULL OR v.id IS NULL OR o.work_order_revision_id IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REFUSED' USING ERRCODE='42501'; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('position',l.position,'clientLineReference',l.client_line_reference,'rateCode',l.sor_code,'unit',l.unit,'quantity',l.quantity) ORDER BY l.position),'[]'::jsonb)
  INTO lines FROM app.work_order_line l WHERE l.tenant_id=t AND l.job_id=j AND l.revision_id=o.work_order_revision_id;
 SELECT x.* INTO sr FROM app.extra_approval_revision_binding b JOIN app.extra_sor_revision x ON(x.tenant_id,x.id)=(b.tenant_id,b.sor_revision_id)
  WHERE b.tenant_id=t AND b.job_id=j AND b.id=q.binding_id AND b.source_kind='server_sor';
 -- 0799: a request whose binding carries a v2 rate-code basis (a free-text extra priced against a selected code, a v2 revision or a held-price
 -- correction) is claimed and rated from that basis, as app.xa_entitlement_needs_reprice measures it; otherwise from the bound SOR revision.
 SELECT p.* INTO pb FROM app.extra_pricing_basis p
  WHERE p.tenant_id=t AND p.job_id=j AND p.variation_id=q.variation_id AND p.binding_id=q.binding_id
   AND p.basis_version='extra-pricing-basis.v2' AND p.pricing_basis='server_sor' AND p.sor_code IS NOT NULL;
 claimed:=CASE WHEN pb.binding_id IS NOT NULL THEN jsonb_build_object('coverage',pb.coverage,'rateCode',pb.sor_code,'unit',pb.unit,
  'instructedQuantity',pb.instructed_quantity,'claimedQuantity',pb.claimed_quantity,'pricedQuantity',pb.priced_quantity)
  WHEN sr.id IS NULL THEN jsonb_build_object('status','not_recorded','source','CC-S1') ELSE jsonb_build_object('coverage',sr.coverage,'rateCode',sr.sor_code,'unit',sr.unit,
  'instructedQuantity',sr.instructed_quantity,'claimedQuantity',sr.claimed_quantity,'pricedQuantity',sr.quantity) END;
 -- The rate item is the one the server priced from (code, unit, stored rate of the bound rate-list version).
 rate:=CASE WHEN pb.binding_id IS NOT NULL THEN jsonb_build_object('code',pb.sor_code,'unit',pb.unit,'ratePence',pb.rate_pence)
  WHEN sr.id IS NULL THEN jsonb_build_object('status','not_recorded','source','CC-S1') ELSE jsonb_build_object('code',sr.sor_code,'unit',sr.unit,'ratePence',sr.rate_pence) END;
 -- That client's own earlier decisions on this extra, each under current authority for its own request.
 FOR prior IN SELECT f.request_id,r.request_revision,'approve' decision,f.approved_net_pence net,NULL::text reason,f.server_recorded_at at FROM app.extra_approval_step_fact f
   JOIN app.extra_approval_request r ON(r.tenant_id,r.id)=(f.tenant_id,f.request_id)
   WHERE f.tenant_id=t AND f.job_id=j AND f.variation_id=q.variation_id AND f.actor_membership_id=c AND f.actor_kind='client_approver'
  UNION ALL SELECT x.request_id,r.request_revision,'reject',r.net_pence,x.reason_code,x.server_recorded_at FROM app.extra_approval_outcome x
   JOIN app.extra_approval_request r ON(r.tenant_id,r.id)=(x.tenant_id,x.request_id)
   WHERE x.tenant_id=t AND x.job_id=j AND x.variation_id=q.variation_id AND x.actor_membership_id=c AND x.actor_kind='client_approver' AND x.kind='rejected'
  ORDER BY 6,1 LOOP
  PERFORM app.lp6d_client_view_authority(j,prior.request_id,c,k.recipient);
  own:=own||jsonb_build_array(jsonb_build_object('requestId',prior.request_id,'requestRevision',prior.request_revision,'decision',prior.decision,'netPence',prior.net,
   'reasonCode',prior.reason,'recordedAt',to_char(prior.at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')));
 END LOOP;
 -- EP-CC-S2a: the entitlement decision valid for the request's binding and the order's current revision: outcome and reason code only, never
 -- the rationale. `none` when there is no valid decision (never made, or made against an older binding or order revision).
 SELECT jsonb_build_object('status','recorded','outcome',d.outcome,'reasonCode',d.reason_code) INTO decided FROM app.extra_entitlement_decision d
  JOIN app.work_order_current cur ON(cur.tenant_id,cur.work_order_id)=(d.tenant_id,d.work_order_id) AND cur.revision_id=d.work_order_revision_id
  WHERE d.tenant_id=t AND d.job_id=j AND d.variation_id=q.variation_id AND d.binding_id=q.binding_id ORDER BY d.decision_number DESC LIMIT 1;
 PERFORM app.lp11_close_extra_customer();
 RETURN jsonb_build_object('version','extra-client-entitlement.v1','requestId',q.id,'requestRevision',q.request_revision,'orderLines',lines,'claimed',claimed,'rateItem',rate,
  'inclusionRule',jsonb_build_object('status','not_recorded','source','CC-S2'),'decision',coalesce(decided,jsonb_build_object('status','none')),'ownDecisions',own);
END $$;
COMMIT;
