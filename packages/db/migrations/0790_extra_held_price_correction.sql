-- EP-CC-S2c follow-up #1158 (Enterprise R1, workstream F1): correct a held pending price. Synthetic practice only; Gate G1 stays closed.
-- Contract: docs/contracts/extra-entitlement-v1.md section 10. Since 0787 a rate-code price worked out against an older order revision is held when pricing
-- the same claim against the CURRENT order would come out different (app.xa_entitlement_needs_reprice); until now it left only by withdrawal, or by a
-- rejection and a revised price (a rules-only held request has no rejection to give, and a revision at the same net was refused).
--   * The one new writer, app.xa_correct_held_price (CorrectHeldExtra: command type ReviseExtra, body correct-held-extra.v1), prices again the extra's
--     latest request when its binding must be priced again: a still-pending request (reasons quantity_corrected, rate_corrected, pricing_error), which it
--     supersedes, or a rejected one (also response_to_rejection), which it answers. The net may stay the same: the old price must be made again.
--   * It names the request and the order revision the surveyor measured against; either moved since is STALE_REVISION, the revision checked under a
--     share lock on the order's current pointer so an import cannot move it before this transaction ends.
--   * Each price keeps its own measurement basis. A price measured against one order line (a capture-time excess price, or an earlier correction of one)
--     is measured against that same line again while the current order still has it under the same code, recorded in app.extra_price_measurement
--     (append-only, written before the basis row). Otherwise against every current line with the code, exactly as app.xa_price_v2 prices; every price
--     before 0790 keeps reading that way (no measurement row). The pricing-basis guard and the reprice check read the same row.
--   * Claims keep their own precision (v2 decimal text, up to 12 integer and 6 fractional digits). app.xa_price_v2 (15 arguments) is unchanged, so
--     running app instances keep working during rollout.
--   * Superseding a pending request dismisses its open Decision, closes its unused client links (kind replaced) and cancels their pending or
--     retryable sends, so the old request can no longer be approved by link.
-- Grants: runtime SELECT on the measurement table only; the writer is SECURITY DEFINER with the LP-6d prefix, owned by jobguard_migration, EXECUTE for
-- jobguard_runtime only. app.ent3c_pricing_basis_guard and app.xa_entitlement_needs_reprice are replaced with the same signature, owner and ACL.
BEGIN;

-- 1. The measurement: which order line a corrected price was measured against (absent = every line with the code).
CREATE TABLE app.extra_price_measurement (
 tenant_id uuid NOT NULL, job_id uuid NOT NULL, variation_id uuid NOT NULL, binding_id uuid NOT NULL,
 work_order_revision_id uuid NOT NULL, scope_item_id uuid NOT NULL, command_id uuid NOT NULL,
 server_recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,binding_id),
 FOREIGN KEY(tenant_id,job_id,variation_id,binding_id) REFERENCES app.extra_approval_revision_binding(tenant_id,job_id,variation_id,id),
 FOREIGN KEY(tenant_id,work_order_revision_id,scope_item_id) REFERENCES app.work_order_line(tenant_id,revision_id,scope_item_id),
 FOREIGN KEY(tenant_id,command_id) REFERENCES app.command_receipt(tenant_id,command_id)
);
ALTER TABLE app.extra_price_measurement OWNER TO jobguard_migration;
ALTER TABLE app.extra_price_measurement ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.extra_price_measurement FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.extra_price_measurement FOR ALL TO jobguard_migration,jobguard_runtime
 USING (tenant_id=nullif((SELECT app.lp11_policy_tenant())::text,'')::uuid)
 WITH CHECK (tenant_id=nullif((SELECT app.lp11_policy_tenant())::text,'')::uuid);
-- The client's approval runs as the migration-owned customer routine with no request binding; its guard reads the reprice check, which must read
-- what the contractor's guard reads (the 0787 pattern): the measurements of the issued variation only. Anything still invisible reads as "measured
-- against every line", which can only hold more.
CREATE POLICY lp11_extra_customer_read ON app.extra_price_measurement FOR SELECT TO jobguard_migration
 USING (tenant_id=app.lp11_extra_customer_tenant('issued_variation',variation_id));
REVOKE ALL ON app.extra_price_measurement FROM PUBLIC,jobguard_runtime,jobguard_identity,jobguard_infrastructure;
GRANT SELECT ON app.extra_price_measurement TO jobguard_runtime;
CREATE TRIGGER extra_price_measurement_immutable BEFORE UPDATE OR DELETE ON app.extra_price_measurement FOR EACH ROW EXECUTE FUNCTION app.reject_immutable_commercial_mutation();
CREATE TRIGGER extra_price_measurement_no_truncate BEFORE TRUNCATE ON app.extra_price_measurement FOR EACH STATEMENT EXECUTE FUNCTION app.reject_immutable_commercial_mutation();

-- 2. The reprice check reads a v2 price's measurement (latest body 0787; only the v2 branch's scope item changes, NULL for every earlier price).
CREATE OR REPLACE FUNCTION app.xa_entitlement_needs_reprice(p_tenant uuid,p_job uuid,p_variation uuid,p_binding uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 WITH b AS(SELECT x.* FROM app.extra_approval_revision_binding x WHERE(x.tenant_id,x.job_id,x.variation_id,x.id)=(p_tenant,p_job,p_variation,p_binding)),
 priced AS(
  SELECT p.sor_code,p.unit,p.work_order_revision_id,p.claimed_quantity::numeric claimed,p.net_pence net,
   (SELECT m.scope_item_id FROM app.extra_price_measurement m WHERE(m.tenant_id,m.binding_id)=(b.tenant_id,b.id)) scope_item FROM app.extra_pricing_basis p
   JOIN b ON(p.tenant_id,p.job_id,p.variation_id,p.binding_id)=(b.tenant_id,b.job_id,b.variation_id,b.id)
   WHERE p.basis_version='extra-pricing-basis.v2' AND p.pricing_basis='server_sor'
  UNION ALL
  SELECT s.sor_code,s.unit,s.work_order_revision_id,s.claimed_quantity::numeric,s.net_pence,s.excess_of_scope_item_id FROM app.extra_sor_revision s
   JOIN b ON b.source_kind='server_sor' AND s.tenant_id=b.tenant_id AND s.job_id=b.job_id AND s.id=b.sor_revision_id),
 cur AS(SELECT r.* FROM app.work_order w JOIN app.work_order_current c ON(c.tenant_id,c.work_order_id)=(w.tenant_id,w.id)
  JOIN app.work_order_revision r ON(r.tenant_id,r.work_order_id,r.id)=(c.tenant_id,c.work_order_id,c.revision_id) WHERE w.tenant_id=p_tenant AND w.job_id=p_job),
 -- Fail closed: a missing current revision or rate item (unreadable or gone), a cancelled order, a changed unit, a claimed line no longer on the
 -- order, an amount out of range or nothing left to bill all count as "must be priced again". The LEFT JOINs keep a priced row whose current
 -- revision cannot be read.
 now AS(SELECT priced.net old_net,cur.id cur_id,cur.status,i.rate_pence,cur.adjustment_numerator n,cur.adjustment_denominator d,
   i.unit IS DISTINCT FROM priced.unit unit_changed,
   (priced.scope_item IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app.work_order_line l WHERE l.tenant_id=p_tenant AND l.revision_id=cur.id
    AND l.scope_item_id=priced.scope_item AND l.sor_code=priced.sor_code)) line_gone,
   greatest(priced.claimed-coalesce((SELECT sum(l.quantity::numeric) FROM app.work_order_line l WHERE l.tenant_id=p_tenant AND l.revision_id=cur.id
    AND l.sor_code=priced.sor_code AND (priced.scope_item IS NULL OR l.scope_item_id=priced.scope_item)),0),0) qty
  FROM priced LEFT JOIN cur ON true
  LEFT JOIN app.sor_item i ON i.tenant_id=p_tenant AND i.version_id=cur.sor_version_id AND i.code=priced.sor_code
  WHERE priced.work_order_revision_id IS DISTINCT FROM cur.id)
 -- CASE, not OR, so the net is computed only for an in-range amount (app.sor_line_net_pence raises MONEY_OUT_OF_RANGE). The range test is exact
 -- (multiplied out, no division): qty x rate x (d+n)/d rounds half-even to at most 1,000,000,000,000 exactly when 2 x qty x rate x (d+n) is at most
 -- 2,000,000,000,001 x d (a tie at .5 rounds to the even maximum).
 SELECT EXISTS(SELECT 1 FROM now WHERE CASE WHEN now.cur_id IS NULL OR now.status IS DISTINCT FROM 'ordered' OR now.qty=0 OR now.rate_pence IS NULL
   OR now.unit_changed OR now.line_gone OR now.n IS NULL OR now.d IS NULL OR now.d<=0 OR now.d+now.n<0
   OR 2*now.qty*now.rate_pence*(now.d+now.n)>2000000000001::numeric*now.d THEN true
  ELSE app.sor_line_net_pence(trim_scale(now.qty)::text,now.rate_pence,now.n,now.d) IS DISTINCT FROM now.old_net END)
$$;
-- A repriced extra is a new binding with no decisions of its own. A hold on the binding it replaced must not fall away with the price: the latest
-- decision on the nearest earlier binding (walking predecessor_binding_id) that has any decision is inherited, so an included or unclear hold

-- 3. The pricing-basis guard (latest body 0784): a measured correction is checked against its one line, and a correction may answer a still-pending
-- request whose binding must be priced again. Everything else is unchanged.
CREATE OR REPLACE FUNCTION app.ent3c_pricing_basis_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE r app.extra_sor_revision; receipt app.command_receipt; b app.extra_approval_revision_binding; vr app.variation_revision; wor app.work_order_revision; latest app.extra_approval_request;
 outcome text; instructed numeric; v_lines integer; measured uuid; values_to_hash text[]; value_text text; encoded text:='extra-pricing-basis-hash.v2'||chr(10);
BEGIN
 IF NEW.basis_version IS NULL THEN
  IF NEW.pricing_basis IS DISTINCT FROM 'server_sor' OR NEW.revision IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514'; END IF;
  SELECT x.* INTO r FROM app.extra_sor_revision x WHERE x.tenant_id=NEW.tenant_id AND x.job_id=NEW.job_id AND x.variation_id=NEW.variation_id AND x.revision=NEW.revision;
  IF r.id IS NULL OR r.content_hash IS DISTINCT FROM NEW.revision_content_hash OR r.command_id IS DISTINCT FROM NEW.command_id OR r.raising_membership_id IS DISTINCT FROM NEW.actor_membership_id THEN
   RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514';
  END IF;
  SELECT x.* INTO receipt FROM app.command_receipt x WHERE x.tenant_id=NEW.tenant_id AND x.command_id=NEW.command_id;
  IF receipt.command_id IS NULL OR receipt.status IS DISTINCT FROM 'processing' OR receipt.command_type IS DISTINCT FROM 'LogSiteExtra'
   OR receipt.actor_membership_id IS DISTINCT FROM NEW.actor_membership_id THEN
   RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514';
  END IF;
  NEW.server_recorded_at:=r.server_recorded_at;
  RETURN NEW;
 END IF;
 -- v2: only inside its own still-processing PriceExtra/ReviseExtra command, for the same actor.
 SELECT x.* INTO receipt FROM app.command_receipt x WHERE x.tenant_id=NEW.tenant_id AND x.command_id=NEW.command_id;
 IF receipt.command_id IS NULL OR receipt.status IS DISTINCT FROM 'processing' OR receipt.actor_membership_id IS DISTINCT FROM NEW.actor_membership_id
  OR receipt.command_type IS DISTINCT FROM (CASE NEW.command_version WHEN 'price-extra.v2' THEN 'PriceExtra' WHEN 'revise-extra.v2' THEN 'ReviseExtra' END) THEN
  RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514';
 END IF;
 -- Beside exactly its own ordinary binding: same extra, logical revision, hash, command and actor; the binding's revision carries this net.
 SELECT x.* INTO b FROM app.extra_approval_revision_binding x WHERE(x.tenant_id,x.job_id,x.variation_id,x.id)=(NEW.tenant_id,NEW.job_id,NEW.variation_id,NEW.binding_id);
 IF b.id IS NULL OR b.source_kind IS DISTINCT FROM 'ordinary' OR b.logical_revision IS DISTINCT FROM NEW.revision OR b.source_hash IS DISTINCT FROM NEW.revision_content_hash
  OR b.command_id IS DISTINCT FROM NEW.command_id OR b.actor_membership_id IS DISTINCT FROM NEW.actor_membership_id THEN
  RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514';
 END IF;
 SELECT x.* INTO vr FROM app.variation_revision x WHERE(x.tenant_id,x.job_id,x.id)=(NEW.tenant_id,NEW.job_id,b.variation_revision_id);
 IF vr.id IS NULL OR vr.signed_delta_pence IS DISTINCT FROM NEW.net_pence OR vr.content_hash IS DISTINCT FROM NEW.revision_content_hash THEN RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514'; END IF;
 IF NEW.pricing_basis='server_sor' THEN
  -- The job's own current, ordered work-order revision supplies the rate list and the tendered adjustment.
  SELECT x.* INTO wor FROM app.work_order_current c JOIN app.work_order_revision x ON(x.tenant_id,x.work_order_id,x.id)=(c.tenant_id,c.work_order_id,c.revision_id)
   WHERE c.tenant_id=NEW.tenant_id AND c.work_order_id=NEW.work_order_id;
  IF wor.id IS DISTINCT FROM NEW.work_order_revision_id OR wor.status IS DISTINCT FROM 'ordered' OR wor.sor_version_id IS DISTINCT FROM NEW.sor_version_id
   OR wor.adjustment_numerator IS DISTINCT FROM NEW.adjustment_numerator OR wor.adjustment_denominator IS DISTINCT FROM NEW.adjustment_denominator THEN
   RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514';
  END IF;
  -- EP-CC-S2c #1158: a correction of a price measured against one order line is measured against that line again (app.extra_price_measurement,
  -- written before this row by app.xa_correct_held_price); every other price against every line with the code, as before.
  SELECT m.scope_item_id INTO measured FROM app.extra_price_measurement m WHERE(m.tenant_id,m.binding_id)=(NEW.tenant_id,NEW.binding_id);
  IF measured IS NULL THEN
   SELECT count(*),sum(l.quantity::numeric) INTO v_lines,instructed FROM app.work_order_line l WHERE l.tenant_id=NEW.tenant_id AND l.revision_id=wor.id AND l.sor_code=NEW.sor_code;
  ELSE
   SELECT count(*),sum(l.quantity::numeric) INTO v_lines,instructed FROM app.work_order_line l WHERE l.tenant_id=NEW.tenant_id AND l.revision_id=wor.id AND l.sor_code=NEW.sor_code
    AND l.scope_item_id=measured;
   IF v_lines<>1 THEN RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514'; END IF;
  END IF;
  IF (v_lines>0) IS DISTINCT FROM (NEW.coverage='excess')
   OR (NEW.coverage='excess' AND (NEW.instructed_quantity::numeric IS DISTINCT FROM instructed OR NEW.claimed_quantity::numeric-instructed IS DISTINCT FROM NEW.priced_quantity::numeric))
   OR (NEW.coverage='new' AND NEW.claimed_quantity::numeric IS DISTINCT FROM NEW.priced_quantity::numeric)
   OR NEW.priced_quantity::numeric<=0
   OR NEW.net_pence IS DISTINCT FROM app.sor_line_net_pence(NEW.priced_quantity,NEW.rate_pence,NEW.adjustment_numerator,NEW.adjustment_denominator) THEN
   RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514';
  END IF;
 ELSIF NEW.pricing_basis='surveyor_quoted' THEN
  IF NEW.basis_evidence_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app.evidence_object e WHERE e.tenant_id=NEW.tenant_id AND e.job_id=NEW.job_id AND e.id=NEW.basis_evidence_id AND e.kind='original'
    AND EXISTS(SELECT 1 FROM app.evidence_upload u WHERE(u.tenant_id,u.job_id,u.id)=(e.tenant_id,e.job_id,e.upload_id) AND u.state='verified' AND u.object_version_id=e.object_version_id)
    AND NOT EXISTS(SELECT 1 FROM app.evidence_invalidation i WHERE(i.tenant_id,i.evidence_id)=(e.tenant_id,e.id))) THEN
   RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514';
  END IF;
 ELSE
  RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514';
 END IF;
 IF NEW.command_version='revise-extra.v2' THEN
  -- The answered request is the extra's latest request, and it is decided (a revision answers an outcome), or (EP-CC-S2c #1158) it is still pending on
  -- a binding that must be priced again (app.xa_entitlement_needs_reprice), corrected for a reason other than a rejection by app.xa_correct_held_price.
  SELECT q.* INTO latest FROM app.extra_approval_request q WHERE q.tenant_id=NEW.tenant_id AND q.variation_id=NEW.variation_id ORDER BY q.request_revision DESC LIMIT 1;
  SELECT o.kind INTO outcome FROM app.extra_approval_outcome o WHERE(o.tenant_id,o.request_id)=(NEW.tenant_id,latest.id);
  IF latest.id IS DISTINCT FROM NEW.answers_request_id
   OR (outcome IN('approved','rejected') OR (outcome IS NULL AND NEW.revision_reason IN('quantity_corrected','rate_corrected','pricing_error') AND latest.binding_id IS NOT NULL
    AND app.xa_entitlement_needs_reprice(latest.tenant_id,latest.job_id,latest.variation_id,latest.binding_id))) IS NOT TRUE
   OR (NEW.revision_reason='response_to_rejection' AND outcome IS DISTINCT FROM 'rejected') THEN
   RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514';
  END IF;
 END IF;
 NEW.server_recorded_at:=clock_timestamp();
 values_to_hash:=ARRAY[NEW.tenant_id::text,NEW.id::text,NEW.job_id::text,NEW.variation_id::text,NEW.revision::text,NEW.binding_id::text,NEW.pricing_basis,NEW.command_version,
  NEW.revision_content_hash::text,NEW.net_pence::text,NEW.work_order_id::text,NEW.work_order_revision_id::text,NEW.sor_version_id::text,NEW.sor_code,NEW.unit,NEW.rate_pence::text,
  NEW.adjustment_numerator::text,NEW.adjustment_denominator::text,NEW.coverage,NEW.instructed_quantity,NEW.claimed_quantity,NEW.priced_quantity,NEW.quote_method,NEW.basis_note,
  NEW.basis_evidence_id::text,NEW.revision_reason,NEW.revision_note,NEW.answers_request_id::text,NEW.command_id::text,NEW.actor_membership_id::text];
 FOREACH value_text IN ARRAY values_to_hash LOOP
  encoded:=encoded||(CASE WHEN value_text IS NULL THEN 'N;' ELSE 'S'||octet_length(convert_to(value_text,'UTF8'))::text||':'||value_text||';' END);
 END LOOP;
 NEW.basis_hash:=encode(sha256(convert_to(encoded,'UTF8')),'hex');
 RETURN NEW;
END $$;

-- 4. The one writer: CorrectHeldExtra. Refusal order: binding, receipt, pricing grant, extra, basis shape, reason, state (latest request named, its binding
-- current and must be priced again), order revision, evidence, rate. Same pricing as app.xa_price_v2 except the measurement and the equal net.
CREATE FUNCTION app.xa_correct_held_price(p_job uuid, p_variation uuid, p_command uuid, p_actor uuid, p_answers_request uuid, p_order_revision uuid, p_kind text,
 p_sor_code text, p_claimed_quantity text, p_net bigint, p_method text, p_note text, p_evidence uuid, p_reason text, p_reason_note text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 -- LP6D_BOUND: run before original DECLARE initializers and business locks.
 PERFORM app.current_actor();
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
  OR p_actor IS DISTINCT FROM app.current_actor() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
DECLARE lp5_result jsonb; v_tenant uuid; v_origin app.extra_origin; v_var app.variation; v_prev app.extra_approval_revision_binding; v_req app.extra_approval_request; v_outcome text; v_latest text;
 v_rev_id uuid:=pg_catalog.gen_random_uuid(); v_rev_no integer; v_prev_rev uuid; v_hash text; v_bid uuid:=pg_catalog.gen_random_uuid(); v_ref text; v_old_n integer; v_pending boolean;
 v_net bigint; v_wo app.work_order; v_wor app.work_order_revision; v_item app.sor_item; v_claimed numeric; v_instructed numeric; v_lines integer; v_priced text; v_cover text;
 v_basis_id uuid:=pg_catalog.gen_random_uuid(); v_basis_hash text; v_basis jsonb; v_seen uuid; v_line uuid; v_measured uuid; v_cancelled jsonb:='[]'::jsonb; v_link record;
BEGIN
 v_tenant:=app.xa_begin(p_job,p_command,ARRAY['ReviseExtra'],p_actor);
 IF app.xa_covers(p_actor,ARRAY['surveyor'],p_job,'extra.price') IS NULL THEN RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
 SELECT x.* INTO v_origin FROM app.extra_origin x WHERE(x.tenant_id,x.job_id,x.variation_id)=(v_tenant,p_job,p_variation);
 IF v_origin.variation_id IS NULL OR v_origin.job_track IS DISTINCT FROM 'contractor' OR v_origin.provenance IS DISTINCT FROM 'command' THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 IF p_kind IS NULL OR p_kind NOT IN('server_sor','surveyor_quoted') THEN RAISE EXCEPTION 'BASIS_REQUIRED' USING ERRCODE='23514'; END IF;
 IF p_kind='server_sor' THEN
  IF p_sor_code IS NULL OR length(p_sor_code) NOT BETWEEN 1 AND 80 OR p_claimed_quantity IS NULL OR p_net IS NOT NULL OR p_method IS NOT NULL OR p_note IS NOT NULL OR p_evidence IS NOT NULL THEN
   RAISE EXCEPTION 'INVALID_BASIS' USING ERRCODE='23514';
  END IF;
  IF p_claimed_quantity !~ '^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$' THEN RAISE EXCEPTION 'INVALID_QUANTITY' USING ERRCODE='22023'; END IF;
  v_claimed:=p_claimed_quantity::numeric;
  IF v_claimed=0 THEN RAISE EXCEPTION 'INVALID_QUANTITY' USING ERRCODE='22023'; END IF;
 ELSE
  IF p_sor_code IS NOT NULL OR p_claimed_quantity IS NOT NULL OR p_method IS NULL OR p_method NOT IN('dayworks','quotation','agreed_lump_sum','materials_plus')
   OR p_note IS NULL OR char_length(p_note) NOT BETWEEN 1 AND 500 OR btrim(p_note)='' THEN
   RAISE EXCEPTION 'INVALID_BASIS' USING ERRCODE='23514';
  END IF;
  IF p_net IS NULL OR p_net NOT BETWEEN 1 AND 1000000000000 THEN RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514'; END IF;
 END IF;
 IF p_reason IS NULL OR p_reason NOT IN('response_to_rejection','quantity_corrected','rate_corrected','pricing_error') OR p_answers_request IS NULL OR p_order_revision IS NULL THEN
  RAISE EXCEPTION 'REVISION_REASON_REQUIRED' USING ERRCODE='23514';
 END IF;
 IF p_reason_note IS NOT NULL AND (char_length(p_reason_note) NOT BETWEEN 1 AND 500 OR btrim(p_reason_note)='') THEN RAISE EXCEPTION 'INVALID_BASIS' USING ERRCODE='23514'; END IF;
 v_latest:=app.xa_latest_kind(v_tenant,p_job,p_variation);
 SELECT b.* INTO v_prev FROM app.extra_approval_revision_binding b WHERE(b.tenant_id,b.job_id,b.variation_id)=(v_tenant,p_job,p_variation) ORDER BY b.logical_revision DESC LIMIT 1;
 SELECT q.* INTO v_req FROM app.extra_approval_request q WHERE q.tenant_id=v_tenant AND q.variation_id=p_variation ORDER BY q.request_revision DESC LIMIT 1;
 IF v_req.id IS NULL THEN RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE='23514'; END IF;
 -- The correction answers the request on screen; any other (older or unknown) request is stale.
 IF p_answers_request IS DISTINCT FROM v_req.id THEN RAISE EXCEPTION 'STALE_REVISION' USING ERRCODE='40001'; END IF;
 SELECT o.kind INTO v_outcome FROM app.extra_approval_outcome o WHERE(o.tenant_id,o.request_id)=(v_tenant,v_req.id);
 v_pending:=v_outcome IS NULL AND v_latest='awaiting_approval';
 -- Only a held price: the request's binding is the extra's current one and must be priced again. Anything else is revised (revise-extra.v2) or withdrawn.
 IF NOT(v_pending OR (v_outcome='rejected' AND v_latest='rejected')) OR v_req.binding_id IS NULL OR v_req.binding_id IS DISTINCT FROM v_prev.id
  OR NOT app.xa_entitlement_needs_reprice(v_tenant,p_job,p_variation,v_req.binding_id) THEN
  RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE='23514';
 END IF;
 IF p_reason='response_to_rejection' AND v_outcome IS DISTINCT FROM 'rejected' THEN RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE='23514'; END IF;
 -- The order revision the surveyor measured against, under a share lock on the order's current pointer.
 SELECT w.* INTO v_wo FROM app.work_order w WHERE w.tenant_id=v_tenant AND w.job_id=p_job;
 SELECT c.revision_id INTO v_seen FROM app.work_order_current c WHERE(c.tenant_id,c.work_order_id)=(v_tenant,v_wo.id) FOR SHARE OF c;
 IF v_seen IS NULL OR v_seen IS DISTINCT FROM p_order_revision THEN RAISE EXCEPTION 'STALE_REVISION' USING ERRCODE='40001'; END IF;
 IF p_evidence IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app.evidence_object e WHERE e.tenant_id=v_tenant AND e.job_id=p_job AND e.id=p_evidence AND e.kind='original'
   AND EXISTS(SELECT 1 FROM app.evidence_upload u WHERE(u.tenant_id,u.job_id,u.id)=(e.tenant_id,e.job_id,e.upload_id) AND u.state='verified' AND u.object_version_id=e.object_version_id)
   AND NOT EXISTS(SELECT 1 FROM app.evidence_invalidation i WHERE(i.tenant_id,i.evidence_id)=(e.tenant_id,e.id))) THEN
  RAISE EXCEPTION 'EVIDENCE_NOT_FOUND' USING ERRCODE='23514';
 END IF;
 IF p_kind='server_sor' THEN
  SELECT r.* INTO v_wor FROM app.work_order_revision r WHERE(r.tenant_id,r.work_order_id,r.id)=(v_tenant,v_wo.id,v_seen);
  IF v_wor.id IS NULL OR v_wor.status IS DISTINCT FROM 'ordered' OR v_wor.sor_version_id IS NULL THEN RAISE EXCEPTION 'RATE_NOT_FOUND' USING ERRCODE='23514'; END IF;
  SELECT i.* INTO v_item FROM app.sor_item i WHERE i.tenant_id=v_tenant AND i.version_id=v_wor.sor_version_id AND i.code=p_sor_code;
  IF v_item.code IS NULL THEN RAISE EXCEPTION 'RATE_NOT_FOUND' USING ERRCODE='23514'; END IF;
  -- The line the held price was measured against: its own measurement (an earlier correction), or its capture-time excess line.
  v_line:=coalesce((SELECT m.scope_item_id FROM app.extra_price_measurement m WHERE(m.tenant_id,m.binding_id)=(v_tenant,v_prev.id)),
   (SELECT s.excess_of_scope_item_id FROM app.extra_sor_revision s WHERE v_prev.source_kind='server_sor' AND(s.tenant_id,s.job_id,s.id)=(v_tenant,p_job,v_prev.sor_revision_id)));
  IF v_line IS NOT NULL AND EXISTS(SELECT 1 FROM app.work_order_line l WHERE l.tenant_id=v_tenant AND l.revision_id=v_wor.id AND l.scope_item_id=v_line AND l.sor_code=p_sor_code) THEN
   v_measured:=v_line;
   SELECT count(*),sum(l.quantity::numeric) INTO v_lines,v_instructed FROM app.work_order_line l WHERE l.tenant_id=v_tenant AND l.revision_id=v_wor.id AND l.scope_item_id=v_line;
  ELSE
   SELECT count(*),sum(l.quantity::numeric) INTO v_lines,v_instructed FROM app.work_order_line l WHERE l.tenant_id=v_tenant AND l.revision_id=v_wor.id AND l.sor_code=p_sor_code;
  END IF;
  IF v_lines>0 THEN
   IF v_claimed<=v_instructed THEN RAISE EXCEPTION 'ALREADY_ON_ORDER' USING ERRCODE='23514'; END IF;
   v_cover:='excess'; v_priced:=trim_scale(v_claimed-v_instructed)::text;
  ELSE
   v_cover:='new'; v_priced:=trim_scale(v_claimed)::text; v_instructed:=NULL;
  END IF;
  v_net:=app.sor_line_net_pence(v_priced,v_item.rate_pence,v_wor.adjustment_numerator,v_wor.adjustment_denominator);
  IF v_net IS NULL OR v_net<1 THEN RAISE EXCEPTION 'EXTRA_NOT_POSITIVE' USING ERRCODE='23514'; END IF;
 ELSE
  v_net:=p_net;
 END IF;
 -- An equal net is allowed: the old price must be made again (another unit, line or order), so an equal total is a new measurement.
 SELECT v.* INTO v_var FROM app.variation v WHERE(v.tenant_id,v.job_id,v.id)=(v_tenant,p_job,p_variation);
 SELECT r.revision,r.id INTO v_rev_no,v_prev_rev FROM app.variation_revision r WHERE(r.tenant_id,r.variation_id)=(v_tenant,p_variation) ORDER BY r.revision DESC LIMIT 1;
 v_rev_no:=coalesce(v_rev_no,0)+1;
 v_ref:='extra-price-v2:'||p_command::text;
 v_hash:=encode(sha256(convert_to(jsonb_build_array('extra-priced-revision.v2',v_tenant,v_rev_id,p_job,p_variation,v_rev_no,v_prev_rev,v_net,p_actor,p_command,p_kind,v_basis_id)::text,'UTF8')),'hex');
 INSERT INTO app.variation_revision(id,tenant_id,job_id,variation_id,scope_item_id,revision,previous_revision_id,description,quantity_decimal,unit,unit_rate_pence,signed_delta_pence,content_hash,confirmed_by_membership_id,rate_provenance_kind,rate_source_ref,rate_source_hash,rate_version)
 VALUES(v_rev_id,v_tenant,p_job,p_variation,v_var.scope_item_id,v_rev_no,v_prev_rev,v_var.description,'1','item',v_net,v_net,v_hash,p_actor,'human_entered',v_ref,encode(sha256(convert_to(v_ref,'UTF8')),'hex'),'extra-price-rules.v2');
 INSERT INTO app.extra_approval_revision_binding(tenant_id,id,job_id,variation_id,logical_revision,source_kind,source_revision_id,variation_revision_id,source_hash,predecessor_binding_id,command_id,actor_membership_id)
 VALUES(v_tenant,v_bid,p_job,p_variation,coalesce(v_prev.logical_revision,0)+1,'ordinary',v_rev_id,v_rev_id,v_hash,v_prev.id,p_command,p_actor);
 IF v_measured IS NOT NULL THEN
  INSERT INTO app.extra_price_measurement(tenant_id,job_id,variation_id,binding_id,work_order_revision_id,scope_item_id,command_id) VALUES(v_tenant,p_job,p_variation,v_bid,v_wor.id,v_measured,p_command);
 END IF;
 INSERT INTO app.extra_pricing_basis(tenant_id,id,job_id,variation_id,revision,pricing_basis,revision_content_hash,command_id,actor_membership_id,basis_version,binding_id,command_version,net_pence,
  work_order_id,work_order_revision_id,sor_version_id,sor_code,unit,rate_pence,adjustment_numerator,adjustment_denominator,coverage,instructed_quantity,claimed_quantity,priced_quantity,
  quote_method,basis_note,basis_evidence_id,revision_reason,revision_note,answers_request_id)
 VALUES(v_tenant,v_basis_id,p_job,p_variation,coalesce(v_prev.logical_revision,0)+1,p_kind,v_hash,p_command,p_actor,'extra-pricing-basis.v2',v_bid,'revise-extra.v2',v_net,
  CASE WHEN p_kind='server_sor' THEN v_wo.id END,CASE WHEN p_kind='server_sor' THEN v_wor.id END,CASE WHEN p_kind='server_sor' THEN v_item.version_id END,CASE WHEN p_kind='server_sor' THEN v_item.code END,
  CASE WHEN p_kind='server_sor' THEN v_item.unit END,CASE WHEN p_kind='server_sor' THEN v_item.rate_pence END,CASE WHEN p_kind='server_sor' THEN v_wor.adjustment_numerator END,
  CASE WHEN p_kind='server_sor' THEN v_wor.adjustment_denominator END,v_cover,CASE WHEN v_cover='excess' THEN trim_scale(v_instructed)::text END,
  CASE WHEN p_kind='server_sor' THEN trim_scale(v_claimed)::text END,v_priced,
  CASE WHEN p_kind='surveyor_quoted' THEN p_method END,CASE WHEN p_kind='surveyor_quoted' THEN p_note END,p_evidence,p_reason,p_reason_note,p_answers_request)
 RETURNING basis_hash INTO v_basis_hash;
 v_basis:=jsonb_build_object('basisId',v_basis_id,'basisHash',v_basis_hash,'pricingBasis',p_kind,'netPence',v_net)
  ||CASE WHEN p_kind='server_sor' THEN jsonb_build_object('sorCode',v_item.code,'unit',v_item.unit,'ratePence',v_item.rate_pence,'adjustment',jsonb_build_object('numerator',v_wor.adjustment_numerator::text,'denominator',v_wor.adjustment_denominator::text),
   'coverage',v_cover,'instructedQuantity',CASE WHEN v_cover='excess' THEN trim_scale(v_instructed)::text END,'claimedQuantity',trim_scale(v_claimed)::text,'pricedQuantity',v_priced,
   'measuredScopeItemId',v_measured) ELSE jsonb_build_object('method',p_method) END
  ||jsonb_build_object('reason',p_reason,'answersRequestId',p_answers_request);
 IF v_pending THEN
  -- The held request is superseded by the new request revision: its open Decision is dismissed, its unused client links are closed and their
  -- pending or retryable sends cancelled, so the old amount can no longer be approved.
  SELECT count(*) INTO v_old_n FROM app.extra_approval_step_fact f WHERE(f.tenant_id,f.request_id)=(v_tenant,v_req.id);
  PERFORM app.xa_resolve_decision(v_tenant,v_req.id,v_old_n,'dismissed',p_actor);
  FOR v_link IN SELECT k.id,k.outbox_action_id FROM app.extra_client_link k WHERE(k.tenant_id,k.request_id)=(v_tenant,v_req.id)
    AND NOT EXISTS(SELECT 1 FROM app.extra_client_link_closure c WHERE(c.tenant_id,c.link_id)=(k.tenant_id,k.id)) ORDER BY k.server_recorded_at,k.id LOOP
   INSERT INTO app.extra_client_link_closure(tenant_id,id,link_id,kind,actor_membership_id,command_id) VALUES(v_tenant,pg_catalog.gen_random_uuid(),v_link.id,'replaced',p_actor,p_command);
   UPDATE app.action_outbox SET status='cancelled',updated_at=clock_timestamp() WHERE(tenant_id,id)=(v_tenant,v_link.outbox_action_id) AND status IN('pending','retryable');
   v_cancelled:=v_cancelled||jsonb_build_array(v_link.id);
  END LOOP;
 END IF;
 lp5_result:=app.xa_open_request(v_tenant,p_job,p_variation,p_command,p_actor,v_bid,v_rev_id,v_hash,v_net)||jsonb_build_object('bindingId',v_bid,'revisionId',v_rev_id,'basis',v_basis)
  ||CASE WHEN v_pending THEN jsonb_build_object('supersededRequestId',v_req.id,'closedLinkIds',v_cancelled) ELSE '{}'::jsonb END;
 PERFORM app.lp5_bind_effect(p_command,NULL,'extra_chain',jsonb_build_object('result',lp5_result)); RETURN lp5_result;
END;
END
$$;

ALTER FUNCTION app.xa_correct_held_price(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text,bigint,text,text,uuid,text,text) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.xa_correct_held_price(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text,bigint,text,text,uuid,text,text) FROM PUBLIC,jobguard_identity,jobguard_infrastructure;
GRANT EXECUTE ON FUNCTION app.xa_correct_held_price(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text,bigint,text,text,uuid,text,text) TO jobguard_runtime;
COMMIT;
