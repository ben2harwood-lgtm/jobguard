-- EP-CC-S2a (Enterprise R1, workstream F1): the contract's inclusion rule, entitlement flags, a reasoned entitlement decision bound to the exact
-- binding and work-order revision it was made against, and its guard on every approval path. Synthetic practice only; Gate G1 stays closed.
-- Contract: docs/contracts/extra-entitlement-v1.md (ENTERPRISE-R1-F §4.2). CC-S2b (request evidence list, rejection reasons) follows separately.
--   * Inclusion rule: an optional `inclusionRule` on the client-contract.v1 document of a contract version ({ratesIncludeAncillaries: yes|no|unknown,
--     clause?: 1..1000 characters}), typed by the contractor through the existing contract.revise command (app.valid_client_contract now accepts it).
--     A version without one reads `unknown`.
--   * Flags (app.xa_entitlement_flags), from rows already held, for one binding: no_rate_code (captured as free text), manual_price (an ordinary binding
--     whose basis is not a v2 server_sor basis: surveyor_quoted, or a legacy v1 price with no recorded basis), excess_over_order (coverage excess) and
--     ancillary_rule (the job's contract version rule is yes or unknown AND the current order revision has a line) and order_revised (the binding was
--     priced against an order revision that is no longer current: the order may now instruct the work). Missing information is never
--     treated as evidence of entitlement. Duplicate candidates are not a flag.
--   * Decision (app.extra_entitlement_decision, append-only): outcome, reason code, rationale (1..500 characters, tenant table only; audit carries its hash),
--     recorded by a covered surveyor (extra.price grant) through app.xa_decide_entitlement against the extra's CURRENT binding and the order's CURRENT
--     revision, with the flags it saw. It counts only while both are still current. Once a request on that binding is approved: REQUEST_DECIDED.
--   * Guard: a flagged binding without a valid `additional` decision cannot receive any approval step fact (human, client or rule) or an approved outcome
--     (ENTITLEMENT_UNDECIDED, enforced by triggers on both tables for every writer). app.xa_open_request no longer auto-approves it: the request opens and its
--     contract-rule step is held. Recording `additional` resumes only the current, still-pending request on that binding: it records the held rule step and,
--     when no other step remains, the approved outcome. A client step stays pending. A withdrawn, rejected or superseded request is never revived.
--   * `included_in_rate` joins the withdrawal reasons. Rejection, withdrawal, origin, fees, duplicates, export and billing are unchanged.
-- Grants: the runtime gets SELECT on the decision table only; the one writer app.xa_decide_entitlement is SECURITY DEFINER with the LP-6d prefix, owned
-- by jobguard_migration, EXECUTE for jobguard_runtime only. The flag, validity and guard routines are ungranted.
BEGIN;

INSERT INTO app.command_type_registry VALUES
 ('DecideExtraEntitlement','repository-command.v1','contractor','route_before_begin','extra_chain','operational',NULL);

-- 1. The contract's inclusion rule, on the immutable contract-version document. Existing versions have none and read as unknown. The 0054 document
-- check is unchanged and applies to the document without the optional key. Same function, owner and ACL: no new routine is exposed.
CREATE OR REPLACE FUNCTION app.valid_client_contract(d jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE item jsonb; r jsonb; BEGIN
 IF jsonb_typeof(d) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
 IF d ? 'inclusionRule' THEN
  r:=d->'inclusionRule';
  IF jsonb_typeof(r) IS DISTINCT FROM 'object' OR r-ARRAY['ratesIncludeAncillaries','clause']<>'{}'::jsonb
   OR jsonb_typeof(r->'ratesIncludeAncillaries') IS DISTINCT FROM 'string' OR NOT (r->>'ratesIncludeAncillaries')=ANY(ARRAY['yes','no','unknown']) THEN RETURN false; END IF;
  IF r ? 'clause' AND (jsonb_typeof(r->'clause') IS DISTINCT FROM 'string' OR char_length(r->>'clause') NOT BETWEEN 1 AND 1000 OR btrim(r->>'clause')='') THEN RETURN false; END IF;
  d:=d-'inclusionRule';
 END IF;
 IF jsonb_typeof(d)<>'object' OR NOT d ?& ARRAY['version','reference','startsOn','endsOn','sorVersionIds','tenderedAdjustment','photoRule','vatCode','exportedNotBilledAlertDays']
 OR d-ARRAY['version','reference','startsOn','endsOn','sorVersionIds','tenderedAdjustment','photoRule','vatCode','exportedNotBilledAlertDays']<>'{}'::jsonb
 OR d->>'version' IS DISTINCT FROM 'client-contract.v1' OR jsonb_typeof(d->'reference') IS DISTINCT FROM 'string' OR length(d->>'reference') NOT BETWEEN 1 AND 80
 OR jsonb_typeof(d->'startsOn') IS DISTINCT FROM 'string' OR NOT (d->>'startsOn') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
 OR jsonb_typeof(d->'sorVersionIds') IS DISTINCT FROM 'array' OR jsonb_array_length(d->'sorVersionIds')>100
 OR jsonb_typeof(d->'tenderedAdjustment') IS DISTINCT FROM 'object' OR NOT d->'tenderedAdjustment' ?& ARRAY['numerator','denominator']
 OR (d->'tenderedAdjustment')-ARRAY['numerator','denominator']<>'{}'::jsonb
 OR jsonb_typeof(d->'tenderedAdjustment'->'numerator') IS DISTINCT FROM 'string' OR NOT (d->'tenderedAdjustment'->>'numerator') ~ '^-?(0|[1-9][0-9]{0,11})$'
 OR jsonb_typeof(d->'tenderedAdjustment'->'denominator') IS DISTINCT FROM 'string' OR NOT (d->'tenderedAdjustment'->>'denominator') ~ '^[1-9][0-9]{0,11}$'
 OR jsonb_typeof(d->'photoRule') IS DISTINCT FROM 'string' OR NOT d->>'photoRule'=ANY(ARRAY['required','optional'])
 OR d->>'vatCode' IS DISTINCT FROM 'synthetic-unreviewed' OR jsonb_typeof(d->'exportedNotBilledAlertDays') IS DISTINCT FROM 'number'
 OR NOT (d->>'exportedNotBilledAlertDays') ~ '^[0-9]+$' OR (d->>'exportedNotBilledAlertDays')::numeric NOT BETWEEN 1 AND 3650 THEN RETURN false; END IF;
 IF (d->>'startsOn')::date::text<>d->>'startsOn' THEN RETURN false; END IF;
 IF d->'endsOn'<>'null'::jsonb THEN
  IF jsonb_typeof(d->'endsOn')<>'string' OR NOT (d->>'endsOn') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' OR (d->>'endsOn')::date::text<>d->>'endsOn' OR d->>'endsOn'<d->>'startsOn' THEN RETURN false; END IF;
 END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(d->'sorVersionIds') LOOP
  IF jsonb_typeof(item)<>'string' OR NOT (item#>>'{}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RETURN false; END IF;
 END LOOP;
 RETURN true;
EXCEPTION WHEN OTHERS THEN RETURN false;
END $$;

-- 2. The decision fact.
CREATE TABLE app.extra_entitlement_decision (
 tenant_id uuid NOT NULL, id uuid NOT NULL, job_id uuid NOT NULL, variation_id uuid NOT NULL,
 decision_number integer NOT NULL CHECK(decision_number>0),
 binding_id uuid NOT NULL, work_order_id uuid NOT NULL, work_order_revision_id uuid NOT NULL, contract_version_id uuid NOT NULL,
 flags text[] NOT NULL CHECK(flags <@ ARRAY['no_rate_code','manual_price','excess_over_order','ancillary_rule','order_revised']::text[]),
 outcome text NOT NULL CHECK(outcome IN('additional','included_in_order','included_in_rate','unclear')),
 reason_code text NOT NULL CHECK(reason_code IN('not_on_order','quantity_exceeds_order','different_location','separate_visit','ancillary_to_ordered_item',
  'same_as_ordered_item','needs_client_instruction')),
 rationale text NOT NULL CHECK(char_length(rationale) BETWEEN 1 AND 500 AND btrim(rationale)<>''),
 rationale_sha256 char(64) NOT NULL CHECK(rationale_sha256=encode(sha256(convert_to(rationale,'UTF8')),'hex')),
 command_id uuid NOT NULL, actor_membership_id uuid NOT NULL, grant_id uuid NOT NULL,
 decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 decision_hash char(64) NOT NULL CHECK(decision_hash ~ '^[0-9a-f]{64}$'),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,variation_id,decision_number), UNIQUE(tenant_id,command_id),
 FOREIGN KEY(tenant_id,job_id,variation_id,binding_id) REFERENCES app.extra_approval_revision_binding(tenant_id,job_id,variation_id,id),
 FOREIGN KEY(tenant_id,work_order_id,job_id) REFERENCES app.work_order(tenant_id,id,job_id),
 FOREIGN KEY(tenant_id,work_order_id,work_order_revision_id) REFERENCES app.work_order_revision(tenant_id,work_order_id,id),
 FOREIGN KEY(tenant_id,contract_version_id) REFERENCES app.client_contract_version(tenant_id,id),
 FOREIGN KEY(tenant_id,actor_membership_id) REFERENCES app.membership(tenant_id,id)
);
CREATE INDEX extra_entitlement_decision_binding ON app.extra_entitlement_decision(tenant_id,binding_id,decision_number);
ALTER TABLE app.extra_entitlement_decision OWNER TO jobguard_migration;
ALTER TABLE app.extra_entitlement_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.extra_entitlement_decision FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.extra_entitlement_decision FOR ALL TO jobguard_migration,jobguard_runtime
 USING (tenant_id=nullif((SELECT app.lp11_policy_tenant())::text,'')::uuid)
 WITH CHECK (tenant_id=nullif((SELECT app.lp11_policy_tenant())::text,'')::uuid);
REVOKE ALL ON app.extra_entitlement_decision FROM PUBLIC,jobguard_runtime,jobguard_identity,jobguard_infrastructure;
GRANT SELECT ON app.extra_entitlement_decision TO jobguard_runtime;
-- The command-completion check (app.lp5b_contractor_result, owned by jobguard_command_writer) reads the row its own transaction wrote (the 0522/0634 pattern).
GRANT SELECT ON app.extra_entitlement_decision TO jobguard_command_writer;
-- Bound to the request's tenant (LP-11), never to the caller-settable app.tenant_id.
CREATE POLICY lp5b_command_read ON app.extra_entitlement_decision FOR SELECT TO jobguard_command_writer
 USING (tenant_id=nullif((SELECT app.lp11_policy_tenant())::text,'')::uuid);
-- The client's approval runs as the migration-owned customer routine with no request binding. The guard there must read what the contractor's
-- guard reads, or an unflagged extra would read as flagged. Three SELECT policies, scoped by app.lp11_extra_customer_tenant exactly like the 0765
-- and 0786 lp11_extra_customer_read policies, add only: the decisions and the recorded pricing basis of the issued variation, and the contract
-- version that the issued job's order points to. Anything still invisible there reads as flagged or undecided, so the guard fails closed.
CREATE POLICY lp11_extra_customer_read ON app.extra_entitlement_decision FOR SELECT TO jobguard_migration
 USING (tenant_id=app.lp11_extra_customer_tenant('issued_variation',variation_id));
CREATE POLICY lp11_extra_customer_read ON app.extra_pricing_basis FOR SELECT TO jobguard_migration
 USING (tenant_id=app.lp11_extra_customer_tenant('issued_variation',variation_id));
CREATE POLICY lp11_extra_customer_read ON app.client_contract_version FOR SELECT TO jobguard_migration
 USING (EXISTS(SELECT FROM app.work_order w WHERE (w.tenant_id,w.contract_version_id)=(client_contract_version.tenant_id,client_contract_version.id)
  AND w.tenant_id=app.lp11_extra_customer_tenant('job',w.job_id)));
-- The reprice check (section 4) reads the order's current revision and its rate list on the client path too. Two more SELECT policies, scoped the
-- same way: the revisions of the issued job's order, and the rate items of a rate list one of those revisions uses. A row still invisible there
-- makes the check hold approval (fail closed).
CREATE POLICY lp11_extra_customer_read ON app.work_order_revision FOR SELECT TO jobguard_migration
 USING (EXISTS(SELECT FROM app.work_order w WHERE (w.tenant_id,w.id)=(work_order_revision.tenant_id,work_order_revision.work_order_id)
  AND w.tenant_id=app.lp11_extra_customer_tenant('job',w.job_id)));
CREATE POLICY lp11_extra_customer_read ON app.sor_item FOR SELECT TO jobguard_migration
 USING (EXISTS(SELECT FROM app.work_order_revision r JOIN app.work_order w ON(w.tenant_id,w.id)=(r.tenant_id,r.work_order_id)
  WHERE (r.tenant_id,r.sor_version_id)=(sor_item.tenant_id,sor_item.version_id) AND w.tenant_id=app.lp11_extra_customer_tenant('job',w.job_id)));
CREATE TRIGGER extra_entitlement_decision_immutable BEFORE UPDATE OR DELETE ON app.extra_entitlement_decision FOR EACH ROW EXECUTE FUNCTION app.reject_immutable_commercial_mutation();
CREATE TRIGGER extra_entitlement_decision_no_truncate BEFORE TRUNCATE ON app.extra_entitlement_decision FOR EACH STATEMENT EXECUTE FUNCTION app.reject_immutable_commercial_mutation();

-- 3. Flags for one binding, from rows already held (null binding: the capture-only flags).
CREATE FUNCTION app.xa_entitlement_flags(p_tenant uuid,p_job uuid,p_variation uuid,p_binding uuid) RETURNS text[]
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 WITH b AS(SELECT x.* FROM app.extra_approval_revision_binding x WHERE(x.tenant_id,x.job_id,x.variation_id,x.id)=(p_tenant,p_job,p_variation,p_binding)),
 basis AS(SELECT p.* FROM app.extra_pricing_basis p JOIN b ON(p.tenant_id,p.job_id,p.variation_id,p.binding_id)=(b.tenant_id,b.job_id,b.variation_id,b.id)
  WHERE p.basis_version='extra-pricing-basis.v2'),
 sor AS(SELECT s.* FROM app.extra_sor_revision s JOIN b ON b.source_kind='server_sor' AND s.tenant_id=b.tenant_id AND s.job_id=b.job_id AND s.id=b.sor_revision_id),
 wo AS(SELECT w.* FROM app.work_order w WHERE w.tenant_id=p_tenant AND w.job_id=p_job),
 cv AS(SELECT c.* FROM app.client_contract_version c JOIN wo ON(c.tenant_id,c.id)=(wo.tenant_id,wo.contract_version_id)),
 cur AS(SELECT c.revision_id FROM app.work_order_current c JOIN wo ON(c.tenant_id,c.work_order_id)=(wo.tenant_id,wo.id))
 SELECT array_remove(ARRAY[
  CASE WHEN EXISTS(SELECT 1 FROM app.variation v WHERE(v.tenant_id,v.job_id,v.id)=(p_tenant,p_job,p_variation) AND v.sor_code IS NULL) THEN 'no_rate_code' END,
  CASE WHEN EXISTS(SELECT 1 FROM b WHERE b.source_kind='ordinary') AND NOT EXISTS(SELECT 1 FROM basis WHERE basis.pricing_basis='server_sor') THEN 'manual_price' END,
  CASE WHEN EXISTS(SELECT 1 FROM basis WHERE basis.coverage='excess') OR EXISTS(SELECT 1 FROM sor WHERE sor.coverage='excess') THEN 'excess_over_order' END,
  CASE WHEN coalesce((SELECT cv.document->'inclusionRule'->>'ratesIncludeAncillaries' FROM cv),'unknown') IN('yes','unknown')
   AND EXISTS(SELECT 1 FROM cur JOIN app.work_order_line l ON l.tenant_id=p_tenant AND l.revision_id=cur.revision_id) THEN 'ancillary_rule' END,
  CASE WHEN EXISTS(SELECT 1 FROM basis WHERE basis.work_order_revision_id IS NOT NULL AND basis.work_order_revision_id IS DISTINCT FROM (SELECT cur.revision_id FROM cur))
   OR EXISTS(SELECT 1 FROM sor WHERE sor.work_order_revision_id IS DISTINCT FROM (SELECT cur.revision_id FROM cur)) THEN 'order_revised' END
 ]::text[],NULL)
$$;

-- 4. The decision valid for a binding: the latest one made against it AND the order's current revision. A binding is blocked when its valid decision
-- is anything but `additional` (whatever the flags); when it has decisions but none is valid any more (an order revision since: a surveyor must
-- reconsider, even for an unflagged binding); or when it has never had a decision and has at least one flag.
CREATE FUNCTION app.xa_entitlement_valid_outcome(p_tenant uuid,p_job uuid,p_variation uuid,p_binding uuid) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT d.outcome FROM app.extra_entitlement_decision d
  JOIN app.work_order w ON(w.tenant_id,w.id,w.job_id)=(d.tenant_id,d.work_order_id,d.job_id)
  JOIN app.work_order_current c ON(c.tenant_id,c.work_order_id)=(w.tenant_id,w.id)
 WHERE(d.tenant_id,d.job_id,d.variation_id,d.binding_id)=(p_tenant,p_job,p_variation,p_binding) AND d.work_order_revision_id=c.revision_id
 ORDER BY d.decision_number DESC LIMIT 1
$$;
-- A rate-code price worked out against an older order revision is out of date in amount, not only in entitlement, when pricing the same claim
-- against the CURRENT order would give a different net: the order now instructs (more or less of) that rate code, or its rates or adjustment
-- changed. No decision clears such a binding (even `additional` with quantity_exceeds_order would approve the old, overstated net); the surveyor
-- prices it again (section 12), which makes a new binding. A revision that leaves the amount unchanged (a due-date-only import) needs only a
-- decision. Pricing the claim now, by the same rule as app.xa_price_v2: the claim above everything the current revision instructs under the code.
-- What a revision of the order instructs for an extra's code, by the one rule every pricing writer and the reprice check share: an extra raised
-- against one order line (variation.excess_of_scope_item_id) is measured against that line while it is still on the order under the same code;
-- otherwise, against every line with the code. NULL when nothing with the code is on the order.
CREATE FUNCTION app.xa_instructed_quantity(p_tenant uuid,p_job uuid,p_variation uuid,p_revision uuid,p_code text) RETURNS numeric
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT CASE WHEN bool_or(l.scope_item_id=v.excess_of_scope_item_id) THEN max(l.quantity::numeric) FILTER(WHERE l.scope_item_id=v.excess_of_scope_item_id)
  ELSE sum(l.quantity::numeric) END
 FROM app.work_order_line l LEFT JOIN app.variation v ON(v.tenant_id,v.job_id,v.id)=(p_tenant,p_job,p_variation)
 WHERE l.tenant_id=p_tenant AND l.revision_id=p_revision AND l.sor_code=p_code
$$;
CREATE FUNCTION app.xa_entitlement_needs_reprice(p_tenant uuid,p_job uuid,p_variation uuid,p_binding uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 WITH b AS(SELECT x.* FROM app.extra_approval_revision_binding x WHERE(x.tenant_id,x.job_id,x.variation_id,x.id)=(p_tenant,p_job,p_variation,p_binding)),
 priced AS(
  SELECT p.sor_code,p.unit,p.work_order_revision_id,p.claimed_quantity::numeric claimed,p.net_pence net FROM app.extra_pricing_basis p
   JOIN b ON(p.tenant_id,p.job_id,p.variation_id,p.binding_id)=(b.tenant_id,b.job_id,b.variation_id,b.id)
   WHERE p.basis_version='extra-pricing-basis.v2' AND p.pricing_basis='server_sor'
  UNION ALL
  SELECT s.sor_code,s.unit,s.work_order_revision_id,s.claimed_quantity::numeric,s.net_pence FROM app.extra_sor_revision s
   JOIN b ON b.source_kind='server_sor' AND s.tenant_id=b.tenant_id AND s.job_id=b.job_id AND s.id=b.sor_revision_id),
 cur AS(SELECT r.* FROM app.work_order w JOIN app.work_order_current c ON(c.tenant_id,c.work_order_id)=(w.tenant_id,w.id)
  JOIN app.work_order_revision r ON(r.tenant_id,r.work_order_id,r.id)=(c.tenant_id,c.work_order_id,c.revision_id) WHERE w.tenant_id=p_tenant AND w.job_id=p_job),
 -- Fail closed: a missing current revision or rate item (unreadable or gone), a cancelled order, an amount out of range or nothing left to bill all
 -- count as "must be priced again". The LEFT JOINs keep a priced row whose current revision cannot be read.
 now AS(SELECT priced.net old_net,cur.id cur_id,cur.status,i.rate_pence,cur.adjustment_numerator,cur.adjustment_denominator,
   greatest(priced.claimed-coalesce(app.xa_instructed_quantity(p_tenant,p_job,p_variation,cur.id,priced.sor_code),0),0) qty,
  -- A different unit on the same code (each vs packs of ten) can give the same net for different work, so it always needs measuring again.
  i.unit IS DISTINCT FROM priced.unit unit_changed
  FROM priced LEFT JOIN cur ON true
  LEFT JOIN app.sor_item i ON i.tenant_id=p_tenant AND i.version_id=cur.sor_version_id AND i.code=priced.sor_code
  WHERE priced.work_order_revision_id IS DISTINCT FROM cur.id)
 -- CASE, not OR, so the net is computed only for an in-range amount (sor_line_net_pence raises MONEY_OUT_OF_RANGE). The range uses the pricing
-- routine's own multiplier, (denominator+numerator)/denominator, so a zero adjustment still checks the base amount, and its rounded result:
-- half-even keeps anything up to 1,000,000,000,000.5 pence at the permitted maximum.
 SELECT EXISTS(SELECT 1 FROM now WHERE CASE WHEN now.cur_id IS NULL OR now.status IS DISTINCT FROM 'ordered' OR now.qty=0 OR now.rate_pence IS NULL
   OR now.unit_changed
   OR now.adjustment_numerator IS NULL OR now.adjustment_denominator IS NULL OR now.adjustment_denominator<=0 OR now.adjustment_denominator+now.adjustment_numerator<0
   OR now.qty*now.rate_pence*(now.adjustment_denominator+now.adjustment_numerator)/now.adjustment_denominator>1000000000000.5 THEN true
  ELSE app.sor_line_net_pence(trim_scale(now.qty)::text,now.rate_pence,now.adjustment_numerator,now.adjustment_denominator) IS DISTINCT FROM now.old_net END)
$$;
-- A repriced extra is a new binding with no decisions of its own. A hold on the binding it replaced must not fall away with the price: the latest
-- decision on the nearest earlier binding (walking predecessor_binding_id) that has any decision is inherited, so an included or unclear hold
-- still needs a fresh decision on the new binding. An earlier `additional` (or no earlier decision) leaves the new binding judged by its own flags.
CREATE FUNCTION app.xa_entitlement_inherited_outcome(p_tenant uuid,p_job uuid,p_variation uuid,p_binding uuid) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 WITH RECURSIVE chain(id,depth) AS(
  SELECT b.predecessor_binding_id,1 FROM app.extra_approval_revision_binding b
   WHERE(b.tenant_id,b.job_id,b.variation_id,b.id)=(p_tenant,p_job,p_variation,p_binding) AND b.predecessor_binding_id IS NOT NULL
  UNION ALL
  SELECT b.predecessor_binding_id,chain.depth+1 FROM chain JOIN app.extra_approval_revision_binding b
   ON(b.tenant_id,b.job_id,b.variation_id,b.id)=(p_tenant,p_job,p_variation,chain.id)
   WHERE b.predecessor_binding_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app.extra_entitlement_decision d
    WHERE(d.tenant_id,d.job_id,d.variation_id,d.binding_id)=(p_tenant,p_job,p_variation,chain.id)))
 SELECT d.outcome FROM chain JOIN app.extra_entitlement_decision d ON(d.tenant_id,d.job_id,d.variation_id,d.binding_id)=(p_tenant,p_job,p_variation,chain.id)
 ORDER BY chain.depth,d.decision_number DESC LIMIT 1
$$;
CREATE FUNCTION app.xa_entitlement_blocked(p_tenant uuid,p_job uuid,p_variation uuid,p_binding uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT app.xa_entitlement_needs_reprice(p_tenant,p_job,p_variation,p_binding) OR CASE WHEN o IS NOT NULL THEN o<>'additional'
  WHEN EXISTS(SELECT 1 FROM app.extra_entitlement_decision d WHERE(d.tenant_id,d.job_id,d.variation_id,d.binding_id)=(p_tenant,p_job,p_variation,p_binding)) THEN true
  WHEN coalesce(app.xa_entitlement_inherited_outcome(p_tenant,p_job,p_variation,p_binding),'additional')<>'additional' THEN true
  ELSE cardinality(app.xa_entitlement_flags(p_tenant,p_job,p_variation,p_binding))>0 END
 FROM app.xa_entitlement_valid_outcome(p_tenant,p_job,p_variation,p_binding) o
$$;

-- 5. The guard, for every writer of an approval: no step fact (member, client or rule) and no approved outcome on a blocked binding. A current
-- included or unclear decision therefore blocks an unflagged binding too.
CREATE FUNCTION app.xa_entitlement_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE q app.extra_approval_request;
BEGIN
 IF TG_TABLE_NAME='extra_approval_outcome' THEN
  IF NEW.kind IS DISTINCT FROM 'approved' THEN RETURN NEW; END IF;
 END IF;
 SELECT x.* INTO q FROM app.extra_approval_request x WHERE(x.tenant_id,x.job_id,x.variation_id,x.id)=(NEW.tenant_id,NEW.job_id,NEW.variation_id,NEW.request_id);
 IF q.binding_id IS NOT NULL AND app.xa_entitlement_blocked(q.tenant_id,q.job_id,q.variation_id,q.binding_id) THEN
  RAISE EXCEPTION 'ENTITLEMENT_UNDECIDED' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER step_fact_entitlement_guard BEFORE INSERT ON app.extra_approval_step_fact FOR EACH ROW EXECUTE FUNCTION app.xa_entitlement_guard();
CREATE TRIGGER outcome_entitlement_guard BEFORE INSERT ON app.extra_approval_outcome FOR EACH ROW EXECUTE FUNCTION app.xa_entitlement_guard();

-- 6. The one writer: DecideExtraEntitlement. Refusal order: binding, receipt, pricing grant, extra, input, binding exists, approved request, current binding, state,
-- order revision. The command names the order revision the surveyor saw; a different current revision (an import since) is STALE_REVISION, read under a
-- share lock on the order's current pointer so an import cannot move it before this transaction ends. It also names the number of the latest
-- decision the surveyor saw for the extra (0 for none): any other latest number (another surveyor decided since) is STALE_REVISION, so an old
-- draft can never overturn a newer decision. The job lock taken by app.xa_begin serialises decisions of one extra. An `additional` decision then resumes a held contract-rule step of the current, still-pending request on the same binding.
CREATE FUNCTION app.xa_decide_entitlement(p_job uuid,p_variation uuid,p_command uuid,p_actor uuid,p_binding uuid,p_order_revision uuid,p_expected_decision integer,p_outcome text,p_reason text,p_rationale text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 -- LP6D_BOUND: run before original DECLARE initializers and business locks.
 PERFORM app.current_actor();
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
  OR p_actor IS DISTINCT FROM app.current_actor() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
DECLARE lp5_result jsonb; v_tenant uuid; v_grant uuid; v_origin app.extra_origin; v_cur app.extra_approval_revision_binding; v_latest text; v_wo app.work_order;
 v_rev uuid; v_flags text[]; v_no integer; v_id uuid:=pg_catalog.gen_random_uuid(); v_hash text; v_req app.extra_approval_request; v_steps jsonb;
 v_state text; v_rule_recorded boolean:=false;
BEGIN
 v_tenant:=app.xa_begin(p_job,p_command,ARRAY['DecideExtraEntitlement'],p_actor);
 -- The pricing grant for the job decides entitlement (ENTERPRISE-R1-F §4.2): a covered surveyor.
 v_grant:=app.xa_covers(p_actor,ARRAY['surveyor'],p_job,'extra.price');
 IF v_grant IS NULL THEN RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
 SELECT x.* INTO v_origin FROM app.extra_origin x WHERE(x.tenant_id,x.job_id,x.variation_id)=(v_tenant,p_job,p_variation);
 IF v_origin.variation_id IS NULL OR v_origin.job_track IS DISTINCT FROM 'contractor' OR v_origin.provenance IS DISTINCT FROM 'command' THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 IF p_outcome IS NULL OR p_outcome NOT IN('additional','included_in_order','included_in_rate','unclear')
  OR p_reason IS NULL OR p_reason NOT IN('not_on_order','quantity_exceeds_order','different_location','separate_visit','ancillary_to_ordered_item','same_as_ordered_item','needs_client_instruction')
  OR p_rationale IS NULL OR char_length(p_rationale) NOT BETWEEN 1 AND 500 OR btrim(p_rationale)='' OR p_order_revision IS NULL OR p_expected_decision IS NULL OR p_expected_decision<0 THEN
  RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM app.extra_approval_revision_binding b WHERE(b.tenant_id,b.job_id,b.variation_id,b.id)=(v_tenant,p_job,p_variation,p_binding)) THEN
  RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002';
 END IF;
 -- Once a request on this binding is approved, its entitlement is settled by that approval (no correction path before export: A3).
 IF EXISTS(SELECT 1 FROM app.extra_approval_request q JOIN app.extra_approval_outcome o ON(o.tenant_id,o.request_id)=(q.tenant_id,q.id)
   WHERE q.tenant_id=v_tenant AND q.variation_id=p_variation AND q.binding_id=p_binding AND o.kind='approved') THEN
  RAISE EXCEPTION 'REQUEST_DECIDED' USING ERRCODE='23514';
 END IF;
 -- A decision is made on the priced revision on screen: an older binding is stale.
 SELECT b.* INTO v_cur FROM app.extra_approval_revision_binding b WHERE(b.tenant_id,b.job_id,b.variation_id)=(v_tenant,p_job,p_variation) ORDER BY b.logical_revision DESC LIMIT 1;
 IF v_cur.id IS DISTINCT FROM p_binding THEN RAISE EXCEPTION 'STALE_REVISION' USING ERRCODE='40001'; END IF;
 v_latest:=app.xa_latest_kind(v_tenant,p_job,p_variation);
 IF v_latest IS NULL OR v_latest NOT IN('logged','awaiting_approval') THEN RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE='23514'; END IF;
 SELECT w.* INTO v_wo FROM app.work_order w WHERE w.tenant_id=v_tenant AND w.job_id=p_job;
 SELECT c.revision_id INTO v_rev FROM app.work_order_current c WHERE(c.tenant_id,c.work_order_id)=(v_tenant,v_wo.id) FOR SHARE;
 IF v_wo.id IS NULL OR v_rev IS NULL THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 IF v_rev IS DISTINCT FROM p_order_revision THEN RAISE EXCEPTION 'STALE_REVISION' USING ERRCODE='40001'; END IF;
 v_flags:=app.xa_entitlement_flags(v_tenant,p_job,p_variation,p_binding);
 SELECT coalesce(max(d.decision_number),0) INTO v_no FROM app.extra_entitlement_decision d WHERE(d.tenant_id,d.variation_id)=(v_tenant,p_variation);
 IF v_no IS DISTINCT FROM p_expected_decision THEN RAISE EXCEPTION 'STALE_REVISION' USING ERRCODE='40001'; END IF;
 v_no:=v_no+1;
 v_hash:=encode(sha256(convert_to(jsonb_build_array('extra-entitlement-decision.v1',v_tenant,v_id,p_job,p_variation,v_no,p_binding,v_wo.id,v_rev,v_wo.contract_version_id,
  to_jsonb(v_flags),p_outcome,p_reason,encode(sha256(convert_to(p_rationale,'UTF8')),'hex'),p_command,p_actor,v_grant)::text,'UTF8')),'hex');
 INSERT INTO app.extra_entitlement_decision(tenant_id,id,job_id,variation_id,decision_number,binding_id,work_order_id,work_order_revision_id,contract_version_id,flags,
  outcome,reason_code,rationale,rationale_sha256,command_id,actor_membership_id,grant_id,decision_hash)
 VALUES(v_tenant,v_id,p_job,p_variation,v_no,p_binding,v_wo.id,v_rev,v_wo.contract_version_id,v_flags,p_outcome,p_reason,p_rationale,
  encode(sha256(convert_to(p_rationale,'UTF8')),'hex'),p_command,p_actor,v_grant,v_hash);
 v_state:=v_latest;
 IF p_outcome='additional' THEN
  -- Continuation (§4.2): only the current request, only on this binding, only while undecided, only a held rule step (no fact yet).
  SELECT q.* INTO v_req FROM app.extra_approval_request q WHERE q.tenant_id=v_tenant AND q.variation_id=p_variation ORDER BY q.request_revision DESC LIMIT 1;
  v_steps:=v_req.requirement->'steps';
  IF v_req.id IS NOT NULL AND v_req.binding_id=p_binding AND v_req.net_pence IS NOT NULL AND v_latest='awaiting_approval' AND v_steps->0->>'kind'='contract_rule'
   AND NOT EXISTS(SELECT 1 FROM app.extra_approval_outcome o WHERE(o.tenant_id,o.request_id)=(v_tenant,v_req.id))
   AND NOT EXISTS(SELECT 1 FROM app.extra_approval_step_fact f WHERE(f.tenant_id,f.request_id)=(v_tenant,v_req.id))
   AND NOT app.xa_entitlement_needs_reprice(v_tenant,p_job,p_variation,p_binding) THEN
   INSERT INTO app.extra_approval_step_fact(tenant_id,id,job_id,variation_id,request_id,step_index,step_role,actor_kind,approved_hash,approved_net_pence,command_id)
   VALUES(v_tenant,pg_catalog.gen_random_uuid(),p_job,p_variation,v_req.id,0,'contract_rule','contract_rule',v_req.revision_hash,v_req.net_pence,p_command);
   v_rule_recorded:=true;
   IF jsonb_array_length(v_steps)=1 THEN
    INSERT INTO app.extra_approval_outcome(tenant_id,id,job_id,variation_id,request_id,kind,by_rule,actor_kind,actor_membership_id,command_id)
    VALUES(v_tenant,pg_catalog.gen_random_uuid(),p_job,p_variation,v_req.id,'approved',true,'member',p_actor,p_command);
    PERFORM app.xa_event(v_tenant,p_job,p_variation,'approved',v_cur.variation_revision_id,NULL,p_command,p_actor);
    v_state:='approved';
   END IF;
  END IF;
 END IF;
 lp5_result:=jsonb_build_object('decisionId',v_id,'decisionHash',v_hash,'decisionNumber',v_no,'extraId',p_variation,'bindingId',p_binding,'workOrderRevisionId',v_rev,
  'flags',to_jsonb(v_flags),'outcome',p_outcome,'reasonCode',p_reason,'requestId',v_req.id,'ruleStepRecorded',v_rule_recorded,'state',v_state);
 PERFORM app.lp5_bind_effect(p_command,NULL,'extra_chain',jsonb_build_object('result',lp5_result)); RETURN lp5_result;
END;
END
$$;

-- 7. Automatic approval is held on a blocked binding (latest body 0158; only the hold is new).
CREATE OR REPLACE FUNCTION app.xa_open_request(p_tenant uuid, p_job uuid, p_variation uuid, p_command uuid, p_actor uuid, p_binding uuid, p_revision uuid, p_hash text, p_net bigint) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_wo app.work_order; v_cv app.client_contract_version; v_rule app.approval_rule_version; v_req jsonb; v_id uuid:=pg_catalog.gen_random_uuid(); v_rev integer; v_doc text; v_state text:='awaiting_approval'; v_steps jsonb; v_held boolean:=false;
BEGIN
 SELECT w.* INTO v_wo FROM app.work_order w WHERE w.tenant_id=p_tenant AND w.job_id=p_job;
 SELECT c.* INTO v_cv FROM app.client_contract_version c WHERE c.tenant_id=p_tenant AND c.id=v_wo.contract_version_id;
 SELECT r.* INTO v_rule FROM app.approval_rule_version r WHERE r.tenant_id=p_tenant AND r.id=v_cv.rule_version_id;
 IF v_wo.id IS NULL OR v_cv.id IS NULL OR v_rule.id IS NULL THEN RAISE EXCEPTION 'RULES_NOT_FOUND' USING ERRCODE='23514'; END IF;
 v_req:=app.xa_requirement(v_rule.document,p_net); v_steps:=v_req->'steps';
 v_doc:=encode(sha256(convert_to(v_rule.document::text,'UTF8')),'hex');
 v_rev:=coalesce((SELECT max(x.request_revision) FROM app.extra_approval_request x WHERE x.tenant_id=p_tenant AND x.variation_id=p_variation),0)+1;
 INSERT INTO app.extra_approval_request(tenant_id,id,job_id,variation_id,request_revision,binding_id,rule_version_id,contract_version_id,client_id,rule_document_hash,requirement,comparisons,net_pence,revision_hash,command_id,submitter_membership_id,request_hash)
 VALUES(p_tenant,v_id,p_job,p_variation,v_rev,p_binding,v_rule.id,v_cv.id,v_wo.client_id,v_doc,v_req-'comparisons',v_req->'comparisons',p_net,p_hash,p_command,p_actor,
  encode(sha256(convert_to(jsonb_build_array('extra-approval-request.v1',p_tenant,v_id,p_job,p_variation,v_rev,p_binding,v_rule.id,v_cv.id,v_wo.client_id,v_doc,v_req,p_net,p_hash,p_command,p_actor)::text,'UTF8')),'hex'));
 PERFORM app.xa_event(p_tenant,p_job,p_variation,'awaiting_approval',p_revision,NULL,p_command,p_actor);
 IF v_steps->0->>'kind'='contract_rule' THEN
  -- EP-CC-S2a: a flagged binding with no valid `additional` decision is not approved by the rules. The request opens and its
  -- contract-rule step is held; app.xa_decide_entitlement records it later (the continuation).
  v_held:=p_net IS NOT NULL AND p_binding IS NOT NULL AND app.xa_entitlement_blocked(p_tenant,p_job,p_variation,p_binding);
  IF p_net IS NOT NULL AND NOT v_held THEN
   INSERT INTO app.extra_approval_step_fact(tenant_id,id,job_id,variation_id,request_id,step_index,step_role,actor_kind,approved_hash,approved_net_pence,command_id)
   VALUES(p_tenant,pg_catalog.gen_random_uuid(),p_job,p_variation,v_id,0,'contract_rule','contract_rule',p_hash,p_net,p_command);
   IF jsonb_array_length(v_steps)=1 THEN
    INSERT INTO app.extra_approval_outcome(tenant_id,id,job_id,variation_id,request_id,kind,by_rule,actor_kind,actor_membership_id,command_id)
    VALUES(p_tenant,pg_catalog.gen_random_uuid(),p_job,p_variation,v_id,'approved',true,'member',p_actor,p_command);
    PERFORM app.xa_event(p_tenant,p_job,p_variation,'approved',p_revision,NULL,p_command,p_actor);
    v_state:='approved';
   END IF;
  END IF;
 ELSE PERFORM app.xa_open_decision(p_tenant,v_id,0); END IF;
 RETURN jsonb_build_object('requestId',v_id,'requestRevision',v_rev,'state',v_state,'revisionHash',p_hash,'netPence',p_net,'stepCount',jsonb_array_length(v_steps))
  ||CASE WHEN v_held THEN jsonb_build_object('entitlementHeld',true) ELSE '{}'::jsonb END;
END $$;

-- 8. Withdrawal reasons gain included_in_rate (latest body 0749; only the reason list changes).
CREATE OR REPLACE FUNCTION app.xa_withdraw(p_job uuid, p_variation uuid, p_command uuid, p_actor uuid, p_reason text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 -- LP6D_BOUND: run before original DECLARE initializers and business locks.
 PERFORM app.current_actor();
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
  OR p_actor IS DISTINCT FROM app.current_actor() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
DECLARE lp5_result jsonb; v_tenant uuid; v_req app.extra_approval_request; v_latest text; v_open boolean; v_n integer;
BEGIN
 v_tenant:=app.xa_begin(p_job,p_command,ARRAY['WithdrawExtra'],p_actor);
 IF NOT EXISTS(SELECT 1 FROM app.extra_origin x WHERE(x.tenant_id,x.job_id,x.variation_id)=(v_tenant,p_job,p_variation) AND x.job_track='contractor' AND x.provenance='command') THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 -- ENT-5 Q11, 4 Nov: covered supervisor, surveyor or commercial manager before final outcome.
 IF app.xa_covers(p_actor,ARRAY['supervisor','surveyor','commercial_manager'],p_job,'job.read') IS NULL THEN RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
 IF p_reason IS NULL OR p_reason NOT IN('not_done','raised_in_error','resident_cancelled','already_on_order','included_in_rate') THEN RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514'; END IF;
 v_latest:=app.xa_latest_kind(v_tenant,p_job,p_variation);
 -- Withdrawing is withdrawing the request: once it is approved the extra stays approved (so an approve that wins a race is the one effect).
 IF v_latest IS NULL OR v_latest NOT IN('logged','awaiting_approval') THEN RAISE EXCEPTION 'ALREADY_DECIDED' USING ERRCODE='23514'; END IF;
 SELECT q.* INTO v_req FROM app.extra_approval_request q WHERE q.tenant_id=v_tenant AND q.variation_id=p_variation ORDER BY q.request_revision DESC LIMIT 1;
 v_open:=v_req.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app.extra_approval_outcome o WHERE(o.tenant_id,o.request_id)=(v_tenant,v_req.id));
 IF v_open THEN
  SELECT count(*) INTO v_n FROM app.extra_approval_step_fact f WHERE(f.tenant_id,f.request_id)=(v_tenant,v_req.id);
  INSERT INTO app.extra_approval_outcome(tenant_id,id,job_id,variation_id,request_id,kind,reason_code,actor_kind,actor_membership_id,command_id)
  VALUES(v_tenant,pg_catalog.gen_random_uuid(),p_job,p_variation,v_req.id,'withdrawn',p_reason,'member',p_actor,p_command);
  PERFORM app.xa_resolve_decision(v_tenant,v_req.id,v_n,'dismissed',p_actor);
 END IF;
 PERFORM app.xa_event(v_tenant,p_job,p_variation,'withdrawn',NULL,p_reason,p_command,p_actor);
 lp5_result:=jsonb_build_object('variationId',p_variation,'state','withdrawn','requestId',v_req.id); PERFORM app.lp5_bind_effect(p_command,NULL,'extra_chain',jsonb_build_object('result',lp5_result)); RETURN lp5_result;
END;
END
$$;

-- 9. Receipt replay authority for DecideExtraEntitlement: the pricing grant, as for PriceExtra (latest body 0749; one WHEN arm changes).
CREATE OR REPLACE FUNCTION app.lp5b_contractor_permission(p_type text,p_actor uuid,p_job uuid,p_input jsonb) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 -- LP6D_BOUND: run before original DECLARE initializers and business locks.
 PERFORM app.current_actor();
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
  OR p_actor IS DISTINCT FROM app.current_actor() THEN
  -- LP6D_DELEGATED (checker r10): LP-6c's customer binding hides its actor from current_actor();
  -- only that delegated approver, scoped to this job and ClientDecideExtra (<=1 minute), may proceed.
  -- LP6D_BODY_ACTOR (repair 12, router ruling b): CloseAbandonedSiteVisit's body already refuses a named
  -- actor other than the bound one with PERMISSION_DENIED; a bound request of this tenant reaches it.
  IF app.current_actor() IS NOT NULL AND p_type='CloseAbandonedSiteVisit'
   AND lower(nullif(current_setting('app.tenant_id',true),'')) IS NOT DISTINCT FROM app.current_tenant()::text THEN NULL;
  ELSIF app.current_actor() IS NOT NULL OR p_type IS DISTINCT FROM 'ClientDecideExtra' THEN RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
  ELSIF NOT app.lp6d_is_delegated_actor(p_actor,'ClientDecideExtra',p_job) THEN
   RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
  END IF;
 END IF;
DECLARE t uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid;
 v jsonb:=(CASE WHEN (p_input ? 'content') THEN (p_input->'content') ELSE p_input END);
 role_name text; allowed boolean; roles text[]; step jsonb; req app.extra_approval_request;
BEGIN
 IF p_type='CloseAbandonedSiteVisit' THEN
  IF current_database()<>'jobguard_synthetic_demo' OR p_actor IS DISTINCT FROM app.current_actor()
   OR t IS DISTINCT FROM app.current_tenant() OR role_name NOT IN('owner','admin')
   OR NOT coalesce(app.contractor_allowed(p_actor,'organisation.manage',app.contractor_job_team(p_job)),false) THEN
   RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
  RETURN;
 END IF;
 IF p_type='IssueClientApproval' THEN
 IF app.xc_send_authority(p_actor,p_job) IS NOT TRUE THEN RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
 RETURN;
 END IF;
 IF NOT coalesce(app.contractor_member_active(p_actor),false) THEN
  RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
 SELECT role INTO role_name FROM app.membership WHERE tenant_id=t AND id=p_actor;
 IF (v->>'jobId')::uuid IS DISTINCT FROM p_job
  OR ((p_input ? 'actor') AND (p_input->>'actor')::uuid IS DISTINCT FROM p_actor)
  OR ((p_input ? 'actorMembershipId') AND (p_input->>'actorMembershipId')::uuid IS DISTINCT FROM p_actor)
  OR ((p_input ? 'membershipId') AND (p_input->>'membershipId')::uuid IS DISTINCT FROM p_actor) THEN
  RAISE EXCEPTION 'COMMAND_CONFLICT' USING ERRCODE='23505'; END IF;
 IF p_type IN('StartSiteVisit','CompleteSiteVisit') THEN
  SELECT count(*)=1 AND bool_and(decision='allowed' AND reason_code='allowed') INTO allowed
   FROM app.ent3b_visit_authority(p_actor,p_job);
  IF allowed IS DISTINCT FROM true THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
  IF p_type='CompleteSiteVisit' AND NOT EXISTS(SELECT 1 FROM app.site_visit
   WHERE tenant_id=t AND id=(v->>'visitId')::uuid AND job_id=p_job AND membership_id=p_actor) THEN
   RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
  RETURN;
 END IF;
 -- The lower-level ExtraRepository retains its original provenance rule. Its
 -- public SiteExtra caller adds ENT-3a role/live/assignment/evidence checks.
 IF NOT(p_input ? 'content') THEN
  IF p_type='ConfirmPrompt' THEN RAISE EXCEPTION 'PROMPT_ORIGIN_HELD' USING ERRCODE='23514'; END IF;
  IF p_type IN('LogSiteExtra','RecordOfficeExtra','RecordClientInstruction') AND (v ? 'grantId') THEN
   SELECT EXISTS(SELECT 1 FROM app.role_grant g
    JOIN app.team team ON team.tenant_id=t AND team.id=app.contractor_job_team(p_job)
    JOIN app.org_unit branch ON(branch.tenant_id,branch.id)=(team.tenant_id,team.branch_id)
    WHERE g.tenant_id=t AND g.id=(v->>'grantId')::uuid AND g.membership_id=p_actor AND g.role=role_name
     AND NOT EXISTS(SELECT 1 FROM app.role_grant_revocation r WHERE(r.tenant_id,r.grant_id)=(g.tenant_id,g.id))
     AND ((g.scope_kind='tenant' AND g.scope_id=t) OR (g.scope_kind='team' AND g.scope_id=team.id)
      OR (g.scope_kind='branch' AND g.scope_id=branch.id) OR (g.scope_kind='region' AND g.scope_id=branch.parent_id))) INTO allowed;
   IF allowed IS DISTINCT FROM true THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='42501'; END IF;
   RETURN;
  ELSIF p_type IN('MarkDuplicate','RecordClientInstruction') THEN
   -- These existing low-level link primitives have tenant/member authority;
   -- their structural graph/order guards remain authoritative at mutation.
   RETURN;
  ELSIF p_type='UnlinkDuplicate' THEN
   IF NOT coalesce(app.contractor_job_allowed(p_actor,'organisation.manage',p_job)
     OR app.contractor_job_allowed(p_actor,'extra.price',p_job),false) THEN
    RAISE EXCEPTION 'UNLINK_FORBIDDEN' USING ERRCODE='42501'; END IF;
   RETURN;
  END IF;
  RAISE EXCEPTION 'AUTHORIZATION_INVALID' USING ERRCODE='23514';
 END IF;
 IF (p_input->>'type') IS DISTINCT FROM p_type THEN RAISE EXCEPTION 'COMMAND_CONFLICT' USING ERRCODE='23505'; END IF;
 CASE p_type
 WHEN 'SubmitExtra' THEN
  allowed:=app.xa_covers(p_actor,ARRAY['supervisor','surveyor'],p_job,'job.read') IS NOT NULL
   OR (role_name='operative' AND EXISTS(SELECT 1 FROM app.extra_origin o JOIN app.extra_sor_revision s
    ON(s.tenant_id,s.job_id,s.variation_id)=(o.tenant_id,o.job_id,o.variation_id)
    WHERE o.tenant_id=t AND o.job_id=p_job AND o.variation_id=(v->>'extraId')::uuid AND o.raising_membership_id=p_actor)
    AND coalesce(app.contractor_job_allowed(p_actor,'extra.log',p_job),false));
 WHEN 'PriceExtra','ReviseExtra','DecideExtraEntitlement' THEN allowed:=app.xa_covers(p_actor,ARRAY['surveyor'],p_job,'extra.price') IS NOT NULL;
 WHEN 'WithdrawExtra' THEN allowed:=app.xa_covers(p_actor,ARRAY['supervisor','surveyor','commercial_manager'],p_job,'job.read') IS NOT NULL;
 WHEN 'MarkDuplicate' THEN allowed:=app.xa_covers(p_actor,ARRAY['supervisor','surveyor','commercial_manager'],p_job,'job.read') IS NOT NULL;
 WHEN 'RevokeClientApproval' THEN allowed:=role_name='owner';
 WHEN 'ApproveExtraStep','RejectExtra' THEN
  SELECT * INTO req FROM app.extra_approval_request WHERE tenant_id=t AND job_id=p_job AND id=(v->>'requestId')::uuid;
  IF req.id IS NULL THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
  step:=(req.requirement->'steps')->(v->>'stepIndex')::integer;
  -- Replay uses the original step, not the current next-step count. Transition
  -- checks (already decided/self/separation) still belong to xa_approve.
  roles:=ARRAY[(step->>'role')];
  IF EXISTS(SELECT 1 FROM app.extra_escalation_fact WHERE tenant_id=t AND request_id=req.id AND step_index=(v->>'stepIndex')::integer) THEN
   roles:=roles||(step->>'escalationRole')||ARRAY(SELECT jsonb_array_elements_text(step->'alternateRoles')); END IF;
  allowed:=(step->>'kind')='human' AND (step->>'role')<>'client_approver'
   AND app.xa_covers(p_actor,roles,p_job,'extra.approve') IS NOT NULL;
 WHEN 'ClientDecideExtra' THEN
  PERFORM app.xa_client_view_authority(p_job,(v->>'requestId')::uuid,p_actor,(v->>'email'));
  IF NOT EXISTS(SELECT 1 FROM app.extra_client_link WHERE tenant_id=t AND job_id=p_job
   AND request_id=(v->>'requestId')::uuid AND approver_membership_id=p_actor AND token_hash=(v->>'token')) THEN
   RAISE EXCEPTION 'LINK_INVALID' USING ERRCODE='42501'; END IF;
  -- A successful exact replay keeps its own decided link identity; expiry and
  -- closure are first-execution transition rules, not current membership rules.
  allowed:=true;
 ELSE RAISE EXCEPTION 'AUTHORIZATION_INVALID' USING ERRCODE='23514';
 END CASE;
 IF allowed IS DISTINCT FROM true THEN RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
END;
END
$$;

-- 10. Completion: a DecideExtraEntitlement result is accepted only when this transaction wrote its decision row and that row is the claimed input:
-- the same extra, binding, order revision, outcome, reason code and rationale hash (latest body 0722; one ELSIF arm is new, the others are unchanged).
CREATE OR REPLACE FUNCTION app.lp5b_contractor_result(p_command uuid,p_outcome jsonb) RETURNS jsonb
 LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE t uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid;
 c app.command_lifecycle_claim; r app.command_receipt; v jsonb; value jsonb; j uuid; typ text;
BEGIN
 SELECT * INTO c FROM app.command_lifecycle_claim WHERE tenant_id=t AND command_id=p_command;
 SELECT * INTO r FROM app.command_receipt WHERE tenant_id=t AND command_id=p_command;
 IF c.command_id IS NULL OR c.transaction_id IS DISTINCT FROM pg_current_xact_id() THEN
  RAISE EXCEPTION 'AUTHORIZATION_INVALID' USING ERRCODE='23514'; END IF;
 j:=(c.resource->>'subjectRef')::uuid; typ:=r.command_type;
 v:=(c.significant_input->'input');
 IF typ='CloseAbandonedSiteVisit' THEN
  SELECT jsonb_build_object('answerId',a.id) INTO value
   FROM app.site_visit s JOIN app.closeout_answer a
    ON(a.tenant_id,a.job_id,a.site_visit_id,a.membership_id)=(s.tenant_id,s.job_id,s.id,s.membership_id)
   WHERE s.tenant_id=t AND s.id=(c.effect_ref->>'visitId')::uuid AND s.job_id=j
    AND a.command_id=p_command AND a.answer='no' AND a.server_recorded_at=s.completed_at
    AND a.xmin::text=pg_current_xact_id()::text;
 ELSIF typ IN('StartSiteVisit','CompleteSiteVisit') THEN
  IF typ='StartSiteVisit' THEN
   SELECT jsonb_build_object('visitId',id,'startedAt',to_char(started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) INTO value
    FROM app.site_visit WHERE tenant_id=t AND id=(c.effect_ref->>'visitId')::uuid
     AND job_id=j AND membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text;
  ELSE
   SELECT jsonb_build_object('visitId',s.id,'completedAt',to_char(s.completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'closeoutAnswer',a.answer) INTO value FROM app.site_visit s JOIN app.closeout_answer a
     ON(a.tenant_id,a.job_id,a.site_visit_id,a.membership_id)=(s.tenant_id,s.job_id,s.id,s.membership_id)
    WHERE s.tenant_id=t AND s.id=(c.effect_ref->>'visitId')::uuid AND s.job_id=j
     AND s.membership_id=c.actor_membership_id AND a.command_id=p_command AND a.answer=(v->>'closeoutAnswer')
     AND a.server_recorded_at=s.completed_at AND a.xmin::text=pg_current_xact_id()::text;
  END IF;
 ELSIF typ='DecideExtraEntitlement' AND (v ? 'content') THEN
  IF (c.effect_ref ? 'result') AND EXISTS(SELECT 1 FROM app.extra_entitlement_decision d WHERE d.tenant_id=t AND d.command_id=p_command AND d.job_id=j
    AND d.actor_membership_id=c.actor_membership_id AND d.variation_id=(v->'content'->>'extraId')::uuid AND d.binding_id=(v->'content'->>'bindingId')::uuid
    AND d.work_order_revision_id=(v->'content'->>'workOrderRevisionId')::uuid AND d.outcome=(v->'content'->>'outcome') AND d.reason_code=(v->'content'->>'reasonCode')
    AND d.rationale_sha256=(v->'content'->>'rationale') AND d.decision_number=(v->'content'->>'expectedDecisionNumber')::integer+1 AND d.xmin::text=pg_current_xact_id()::text) THEN
   value:=(c.effect_ref->'result');
  END IF;
 ELSIF (v ? 'content') THEN
  -- effect_ref comes only from the checked xa routine's internally constructed
  -- return expression. It is not a runtime-submitted result or JSON hint.
  IF (c.effect_ref ? 'result') AND (
   EXISTS(SELECT 1 FROM app.extra_approval_request WHERE tenant_id=t AND command_id=p_command AND job_id=j AND submitter_membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text)
   OR EXISTS(SELECT 1 FROM app.extra_approval_revision_binding WHERE tenant_id=t AND command_id=p_command AND job_id=j AND actor_membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text)
   OR EXISTS(SELECT 1 FROM app.extra_approval_outcome WHERE tenant_id=t AND command_id=p_command AND job_id=j AND actor_membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text)
   OR EXISTS(SELECT 1 FROM app.extra_approval_step_fact WHERE tenant_id=t AND command_id=p_command AND job_id=j AND actor_membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text)
   OR EXISTS(SELECT 1 FROM app.extra_client_link_closure WHERE tenant_id=t AND command_id=p_command AND actor_membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text)
   OR EXISTS(SELECT 1 FROM app.extra_duplicate_link WHERE tenant_id=t AND command_id=p_command AND job_id=j AND actor_membership_id=c.actor_membership_id AND xmin::text=pg_current_xact_id()::text)) THEN
   value:=(c.effect_ref->'result');
  END IF;
 ELSIF typ IN('LogSiteExtra','RecordOfficeExtra','RecordClientInstruction','ConfirmPrompt') AND (v ? 'grantId') THEN
  SELECT jsonb_build_object('variationId',o.variation_id) INTO value FROM app.extra_origin o JOIN app.variation x
   ON(x.tenant_id,x.job_id,x.id)=(o.tenant_id,o.job_id,o.variation_id)
   WHERE o.tenant_id=t AND o.job_id=j AND o.raising_membership_id=c.actor_membership_id
    AND o.command_type=typ AND o.raising_grant_id=(v->>'grantId')::uuid
    AND x.description=(v->>'description') AND x.capture_text=(v->>'note')
    AND ((o.command_id=p_command AND o.xmin::text=pg_current_xact_id()::text)
     OR (o.client_capture_id=(v->>'clientCaptureId')::uuid AND EXISTS(
      SELECT 1 FROM app.command_receipt prior LEFT JOIN app.command_lifecycle_claim old ON(old.tenant_id,old.command_id)=(prior.tenant_id,prior.command_id)
      WHERE prior.tenant_id=t AND prior.command_id=o.command_id AND prior.command_type=typ AND prior.actor_membership_id=c.actor_membership_id
       AND prior.status='succeeded' AND ((old.significant_input->'input')=v OR (old.command_id IS NULL
        AND prior.request_hash=encode(sha256(convert_to((c.significant_input->>'legacyJson'),'UTF8')),'hex'))))));
 ELSIF typ='MarkDuplicate' THEN
  SELECT jsonb_build_object('linkId',id,'variationId',duplicate_id) INTO value FROM app.extra_duplicate_link
   WHERE tenant_id=t AND job_id=j AND command_id=p_command AND actor_membership_id=c.actor_membership_id
    AND kind='link' AND duplicate_id=(v->>'duplicateId')::uuid AND canonical_id=(v->>'canonicalId')::uuid
    AND xmin::text=pg_current_xact_id()::text;
 ELSIF typ='RecordClientInstruction' THEN
  SELECT jsonb_build_object('linkId',id,'variationId',variation_id) INTO value FROM app.extra_order_line_link
   WHERE tenant_id=t AND job_id=j AND command_id=p_command AND actor_membership_id=c.actor_membership_id
    AND variation_id=(v->>'variationId')::uuid AND work_order_id=(v->>'workOrderId')::uuid
    AND revision_id=(v->>'revisionId')::uuid AND scope_item_id=(v->>'scopeItemId')::uuid AND xmin::text=pg_current_xact_id()::text;
 ELSIF typ='UnlinkDuplicate' THEN
  SELECT jsonb_build_object('unlinkId',id,'linkId',reverses_link_id,'variationId',duplicate_id,'revision',(v->>'expectedRevision')::integer+1) INTO value
   FROM app.extra_duplicate_link WHERE tenant_id=t AND job_id=j AND command_id=p_command AND actor_membership_id=c.actor_membership_id
    AND kind='unlink' AND reverses_link_id=(v->>'linkId')::uuid AND reason_code=(v->>'reasonCode') AND xmin::text=pg_current_xact_id()::text;
 END IF;
 IF value IS NULL THEN RAISE EXCEPTION 'AUTHORIZATION_INVALID' USING ERRCODE='23514'; END IF;
 RETURN value;
END $$;

-- 11. The client's entitlement projection names the valid decision (latest body 0786; only the decision field and its read are new). Same owner and ACL.
CREATE OR REPLACE FUNCTION identity.extra_customer_entitlement(t uuid,j uuid,c uuid,digest text,input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE s app.extra_client_session; k app.extra_client_link; q app.extra_approval_request; o app.extra_origin; v app.variation;
 sr app.extra_sor_revision; prior record; own jsonb:='[]'::jsonb; lines jsonb; claimed jsonb; rate jsonb; decided jsonb;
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
 claimed:=CASE WHEN sr.id IS NULL THEN jsonb_build_object('status','not_recorded','source','CC-S1') ELSE jsonb_build_object('coverage',sr.coverage,'rateCode',sr.sor_code,'unit',sr.unit,
  'instructedQuantity',sr.instructed_quantity,'claimedQuantity',sr.claimed_quantity,'pricedQuantity',sr.quantity) END;
 -- The rate item is the one the server priced from (code, unit, stored rate of the bound rate-list version).
 rate:=CASE WHEN sr.id IS NULL THEN jsonb_build_object('status','not_recorded','source','CC-S1') ELSE jsonb_build_object('code',sr.sor_code,'unit',sr.unit,'ratePence',sr.rate_pence) END;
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

-- 12. A held price can be corrected (latest body 0784; only the revision precondition, its response_to_rejection check and the superseding arm are
-- new). When the current request's binding must be priced again (section 4), ReviseExtra with quantity_corrected, rate_corrected or pricing_error is
-- accepted on that pending request, answering it, and supersedes it; every other state rule is unchanged. Same owner, ACL and LP-6d prefix.
-- The routine gains one last argument, the order revision the surveyor priced against (p_order_revision): a correction must name it, and any
-- named revision is checked under a share lock on the order's current pointer, so an import between screen and command is STALE_REVISION.
DROP FUNCTION app.xa_price_v2(uuid,uuid,uuid,uuid,boolean,text,text,text,bigint,text,text,uuid,text,text,uuid);
CREATE FUNCTION app.xa_price_v2(p_job uuid, p_variation uuid, p_command uuid, p_actor uuid, p_revise boolean, p_kind text, p_sor_code text, p_claimed_quantity text,
 p_net bigint, p_method text, p_note text, p_evidence uuid, p_reason text, p_reason_note text, p_answers_request uuid, p_order_revision uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 -- LP6D_BOUND: run before original DECLARE initializers and business locks.
 PERFORM app.current_actor();
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
  OR p_actor IS DISTINCT FROM app.current_actor() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
DECLARE lp5_result jsonb; v_tenant uuid; v_origin app.extra_origin; v_var app.variation; v_prev app.extra_approval_revision_binding; v_req app.extra_approval_request; v_outcome text; v_latest text;
 v_rev_id uuid:=pg_catalog.gen_random_uuid(); v_rev_no integer; v_prev_rev uuid; v_hash text; v_bid uuid:=pg_catalog.gen_random_uuid(); v_ref text; v_late boolean:=false; v_old_n integer;
 v_net bigint; v_wo app.work_order; v_wor app.work_order_revision; v_item app.sor_item; v_claimed numeric; v_instructed numeric; v_lines integer; v_priced text; v_cover text;
 v_basis_id uuid:=pg_catalog.gen_random_uuid(); v_basis_hash text; v_basis jsonb; v_held boolean:=false; v_seen uuid;
BEGIN
 v_tenant:=app.xa_begin(p_job,p_command,ARRAY[CASE WHEN p_revise THEN 'ReviseExtra' ELSE 'PriceExtra' END],p_actor);
 -- Ben, 13 Oct 2026 (answer 12): surveyors price. Revising a price is pricing.
 IF app.xa_covers(p_actor,ARRAY['surveyor'],p_job,'extra.price') IS NULL THEN RAISE EXCEPTION 'PERMISSION_DENIED' USING ERRCODE='42501'; END IF;
 SELECT x.* INTO v_origin FROM app.extra_origin x WHERE(x.tenant_id,x.job_id,x.variation_id)=(v_tenant,p_job,p_variation);
 IF v_origin.variation_id IS NULL OR v_origin.job_track IS DISTINCT FROM 'contractor' OR v_origin.provenance IS DISTINCT FROM 'command' THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 -- The basis: exactly one of the two kinds, with exactly its own fields.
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
 IF p_revise THEN
  IF p_reason IS NULL OR p_reason NOT IN('response_to_rejection','quantity_corrected','rate_corrected','pricing_error') OR p_answers_request IS NULL THEN
   RAISE EXCEPTION 'REVISION_REASON_REQUIRED' USING ERRCODE='23514';
  END IF;
  IF p_reason_note IS NOT NULL AND (char_length(p_reason_note) NOT BETWEEN 1 AND 500 OR btrim(p_reason_note)='') THEN RAISE EXCEPTION 'INVALID_BASIS' USING ERRCODE='23514'; END IF;
 ELSIF p_reason IS NOT NULL OR p_reason_note IS NOT NULL OR p_answers_request IS NOT NULL THEN
  RAISE EXCEPTION 'INVALID_BASIS' USING ERRCODE='23514';
 END IF;
 v_latest:=app.xa_latest_kind(v_tenant,p_job,p_variation);
 SELECT b.* INTO v_prev FROM app.extra_approval_revision_binding b WHERE(b.tenant_id,b.job_id,b.variation_id)=(v_tenant,p_job,p_variation) ORDER BY b.logical_revision DESC LIMIT 1;
 SELECT q.* INTO v_req FROM app.extra_approval_request q WHERE q.tenant_id=v_tenant AND q.variation_id=p_variation ORDER BY q.request_revision DESC LIMIT 1;
 IF NOT p_revise THEN
  -- Two legal starting points: never submitted (logged, no request), or submitted UNPRICED and not yet decided (the latest request has no net and no outcome). The second supersedes that request.
  v_late:=v_latest='awaiting_approval' AND v_req.id IS NOT NULL AND v_req.net_pence IS NULL AND v_req.binding_id IS NULL AND v_prev.id IS NULL
   AND NOT EXISTS(SELECT 1 FROM app.extra_approval_outcome o WHERE(o.tenant_id,o.request_id)=(v_tenant,v_req.id));
  IF NOT v_late AND (v_latest IS DISTINCT FROM 'logged' OR v_req.id IS NOT NULL OR v_prev.id IS NOT NULL) OR EXISTS(SELECT 1 FROM app.extra_sor_revision s WHERE(s.tenant_id,s.variation_id)=(v_tenant,p_variation)) THEN
   RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE='23514';
  END IF;
 ELSE
  SELECT o.kind INTO v_outcome FROM app.extra_approval_outcome o WHERE(o.tenant_id,o.request_id)=(v_tenant,v_req.id);
  -- EP-CC-S2a: a pending request whose binding must be priced again (app.xa_entitlement_needs_reprice) can be corrected without a rejection, which a
  -- held contract-rule step cannot give. The correction supersedes it, like a late price supersedes an unpriced request.
  v_held:=v_req.id IS NOT NULL AND v_outcome IS NULL AND v_latest='awaiting_approval' AND v_req.binding_id IS NOT NULL AND v_req.binding_id=v_prev.id
   AND p_reason IN('quantity_corrected','rate_corrected','pricing_error') AND app.xa_entitlement_needs_reprice(v_tenant,p_job,p_variation,v_req.binding_id);
  IF NOT v_held AND (v_req.id IS NULL OR v_outcome NOT IN('approved','rejected') OR v_latest NOT IN('approved','rejected')) THEN RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE='23514'; END IF;
  -- The revision answers the request on screen; any other (older or unknown) request is stale.
  IF p_answers_request IS DISTINCT FROM v_req.id THEN RAISE EXCEPTION 'STALE_REVISION' USING ERRCODE='40001'; END IF;
  IF p_reason='response_to_rejection' AND v_outcome IS DISTINCT FROM 'rejected' THEN RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE='23514'; END IF;
 END IF;
 -- The order revision the surveyor measured against: required for a held correction, checked whenever named.
 IF v_held AND p_order_revision IS NULL THEN RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE='23514'; END IF;
 IF p_order_revision IS NOT NULL THEN
  SELECT c.revision_id INTO v_seen FROM app.work_order w JOIN app.work_order_current c ON(c.tenant_id,c.work_order_id)=(w.tenant_id,w.id)
   WHERE w.tenant_id=v_tenant AND w.job_id=p_job FOR SHARE OF c;
  IF v_seen IS DISTINCT FROM p_order_revision THEN RAISE EXCEPTION 'STALE_REVISION' USING ERRCODE='40001'; END IF;
 END IF;
 -- Optional basis evidence: verified, current, original evidence of THIS job only.
 IF p_evidence IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app.evidence_object e WHERE e.tenant_id=v_tenant AND e.job_id=p_job AND e.id=p_evidence AND e.kind='original'
   AND EXISTS(SELECT 1 FROM app.evidence_upload u WHERE(u.tenant_id,u.job_id,u.id)=(e.tenant_id,e.job_id,e.upload_id) AND u.state='verified' AND u.object_version_id=e.object_version_id)
   AND NOT EXISTS(SELECT 1 FROM app.evidence_invalidation i WHERE(i.tenant_id,i.evidence_id)=(e.tenant_id,e.id))) THEN
  RAISE EXCEPTION 'EVIDENCE_NOT_FOUND' USING ERRCODE='23514';
 END IF;
 IF p_kind='server_sor' THEN
  -- The rate list and tendered adjustment of the job's current, ordered work-order revision (never the caller's).
  SELECT w.* INTO v_wo FROM app.work_order w WHERE w.tenant_id=v_tenant AND w.job_id=p_job;
  SELECT r.* INTO v_wor FROM app.work_order_current c JOIN app.work_order_revision r ON(r.tenant_id,r.work_order_id,r.id)=(c.tenant_id,c.work_order_id,c.revision_id)
   WHERE c.tenant_id=v_tenant AND c.work_order_id=v_wo.id;
  IF v_wo.id IS NULL OR v_wor.id IS NULL OR v_wor.status IS DISTINCT FROM 'ordered' OR v_wor.sor_version_id IS NULL THEN RAISE EXCEPTION 'RATE_NOT_FOUND' USING ERRCODE='23514'; END IF;
  SELECT i.* INTO v_item FROM app.sor_item i WHERE i.tenant_id=v_tenant AND i.version_id=v_wor.sor_version_id AND i.code=p_sor_code;
  IF v_item.code IS NULL THEN RAISE EXCEPTION 'RATE_NOT_FOUND' USING ERRCODE='23514'; END IF;
  -- The order check, from the current revision's own lines: a code on the order prices only the claim above everything instructed under that code.
  -- EP-CC-S2a: an extra raised against one order line is measured against that line (app.xa_instructed_quantity), like the reprice check.
  v_instructed:=app.xa_instructed_quantity(v_tenant,p_job,p_variation,v_wor.id,p_sor_code); v_lines:=CASE WHEN v_instructed IS NULL THEN 0 ELSE 1 END;
  IF v_lines>0 THEN
   IF v_claimed<=v_instructed THEN RAISE EXCEPTION 'ALREADY_ON_ORDER' USING ERRCODE='23514'; END IF;
   v_cover:='excess'; v_priced:=trim_scale(v_claimed-v_instructed)::text;
  ELSE
   v_cover:='new'; v_priced:=trim_scale(v_claimed)::text; v_instructed:=NULL;
  END IF;
  -- The one money figure: the merged exact half-even line price of the priced quantity alone (its MONEY_OUT_OF_RANGE passes through unchanged).
  v_net:=app.sor_line_net_pence(v_priced,v_item.rate_pence,v_wor.adjustment_numerator,v_wor.adjustment_denominator);
  IF v_net IS NULL OR v_net<1 THEN RAISE EXCEPTION 'EXTRA_NOT_POSITIVE' USING ERRCODE='23514'; END IF;
 ELSE
  v_net:=p_net;
 END IF;
 -- A held correction may keep the same net: the old price must be made again (another unit or line), so an equal total is a new measurement.
 IF p_revise AND NOT v_held AND v_req.net_pence IS NOT DISTINCT FROM v_net THEN RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE='23514'; END IF;
 SELECT v.* INTO v_var FROM app.variation v WHERE(v.tenant_id,v.job_id,v.id)=(v_tenant,p_job,p_variation);
 SELECT r.revision,r.id INTO v_rev_no,v_prev_rev FROM app.variation_revision r WHERE(r.tenant_id,r.variation_id)=(v_tenant,p_variation) ORDER BY r.revision DESC LIMIT 1;
 v_rev_no:=coalesce(v_rev_no,0)+1;
 v_ref:='extra-price-v2:'||p_command::text;
 v_hash:=encode(sha256(convert_to(jsonb_build_array('extra-priced-revision.v2',v_tenant,v_rev_id,p_job,p_variation,v_rev_no,v_prev_rev,v_net,p_actor,p_command,p_kind,v_basis_id)::text,'UTF8')),'hex');
 INSERT INTO app.variation_revision(id,tenant_id,job_id,variation_id,scope_item_id,revision,previous_revision_id,description,quantity_decimal,unit,unit_rate_pence,signed_delta_pence,content_hash,confirmed_by_membership_id,rate_provenance_kind,rate_source_ref,rate_source_hash,rate_version)
 VALUES(v_rev_id,v_tenant,p_job,p_variation,v_var.scope_item_id,v_rev_no,v_prev_rev,v_var.description,'1','item',v_net,v_net,v_hash,p_actor,'human_entered',v_ref,encode(sha256(convert_to(v_ref,'UTF8')),'hex'),'extra-price-rules.v2');
 INSERT INTO app.extra_approval_revision_binding(tenant_id,id,job_id,variation_id,logical_revision,source_kind,source_revision_id,variation_revision_id,source_hash,predecessor_binding_id,command_id,actor_membership_id)
 VALUES(v_tenant,v_bid,p_job,p_variation,coalesce(v_prev.logical_revision,0)+1,'ordinary',v_rev_id,v_rev_id,v_hash,v_prev.id,p_command,p_actor);
 INSERT INTO app.extra_pricing_basis(tenant_id,id,job_id,variation_id,revision,pricing_basis,revision_content_hash,command_id,actor_membership_id,basis_version,binding_id,command_version,net_pence,
  work_order_id,work_order_revision_id,sor_version_id,sor_code,unit,rate_pence,adjustment_numerator,adjustment_denominator,coverage,instructed_quantity,claimed_quantity,priced_quantity,
  quote_method,basis_note,basis_evidence_id,revision_reason,revision_note,answers_request_id)
 VALUES(v_tenant,v_basis_id,p_job,p_variation,coalesce(v_prev.logical_revision,0)+1,p_kind,v_hash,p_command,p_actor,'extra-pricing-basis.v2',v_bid,CASE WHEN p_revise THEN 'revise-extra.v2' ELSE 'price-extra.v2' END,v_net,
  CASE WHEN p_kind='server_sor' THEN v_wo.id END,CASE WHEN p_kind='server_sor' THEN v_wor.id END,CASE WHEN p_kind='server_sor' THEN v_item.version_id END,CASE WHEN p_kind='server_sor' THEN v_item.code END,
  CASE WHEN p_kind='server_sor' THEN v_item.unit END,CASE WHEN p_kind='server_sor' THEN v_item.rate_pence END,CASE WHEN p_kind='server_sor' THEN v_wor.adjustment_numerator END,
  CASE WHEN p_kind='server_sor' THEN v_wor.adjustment_denominator END,v_cover,CASE WHEN v_cover='excess' THEN trim_scale(v_instructed)::text END,
  CASE WHEN p_kind='server_sor' THEN trim_scale(v_claimed)::text END,v_priced,
  CASE WHEN p_kind='surveyor_quoted' THEN p_method END,CASE WHEN p_kind='surveyor_quoted' THEN p_note END,p_evidence,
  CASE WHEN p_revise THEN p_reason END,CASE WHEN p_revise THEN p_reason_note END,CASE WHEN p_revise THEN p_answers_request END)
 RETURNING basis_hash INTO v_basis_hash;
 -- Server-built summary only (no free text): the stored basis is read back from the table.
 v_basis:=jsonb_build_object('basisId',v_basis_id,'basisHash',v_basis_hash,'pricingBasis',p_kind,'netPence',v_net)
  ||CASE WHEN p_kind='server_sor' THEN jsonb_build_object('sorCode',v_item.code,'unit',v_item.unit,'ratePence',v_item.rate_pence,'adjustment',jsonb_build_object('numerator',v_wor.adjustment_numerator::text,'denominator',v_wor.adjustment_denominator::text),
   'coverage',v_cover,'instructedQuantity',CASE WHEN v_cover='excess' THEN trim_scale(v_instructed)::text END,'claimedQuantity',trim_scale(v_claimed)::text,'pricedQuantity',v_priced) ELSE jsonb_build_object('method',p_method) END
  ||CASE WHEN p_revise THEN jsonb_build_object('reason',p_reason,'answersRequestId',p_answers_request) ELSE '{}'::jsonb END;
 IF p_revise AND v_held THEN
  -- The held request is superseded by the new request revision; its open Decision is dismissed (as for a late price).
  SELECT count(*) INTO v_old_n FROM app.extra_approval_step_fact f WHERE(f.tenant_id,f.request_id)=(v_tenant,v_req.id);
  PERFORM app.xa_resolve_decision(v_tenant,v_req.id,v_old_n,'dismissed',p_actor);
  lp5_result:=app.xa_open_request(v_tenant,p_job,p_variation,p_command,p_actor,v_bid,v_rev_id,v_hash,v_net)||jsonb_build_object('bindingId',v_bid,'revisionId',v_rev_id,'supersededRequestId',v_req.id,'basis',v_basis);
  PERFORM app.lp5_bind_effect(p_command,NULL,'extra_chain',jsonb_build_object('result',lp5_result)); RETURN lp5_result;
 END IF;
 IF p_revise THEN
  lp5_result:=app.xa_open_request(v_tenant,p_job,p_variation,p_command,p_actor,v_bid,v_rev_id,v_hash,v_net)||jsonb_build_object('bindingId',v_bid,'revisionId',v_rev_id,'basis',v_basis);
  PERFORM app.lp5_bind_effect(p_command,NULL,'extra_chain',jsonb_build_object('result',lp5_result)); RETURN lp5_result;
 END IF;
 IF v_late THEN
  -- The unpriced snapshot is superseded by the new request revision (older revisions are refused as stale); its open Decision is dismissed.
  SELECT count(*) INTO v_old_n FROM app.extra_approval_step_fact f WHERE(f.tenant_id,f.request_id)=(v_tenant,v_req.id);
  PERFORM app.xa_resolve_decision(v_tenant,v_req.id,v_old_n,'dismissed',p_actor);
  lp5_result:=app.xa_open_request(v_tenant,p_job,p_variation,p_command,p_actor,v_bid,v_rev_id,v_hash,v_net)||jsonb_build_object('bindingId',v_bid,'revisionId',v_rev_id,'supersededRequestId',v_req.id,'basis',v_basis);
  PERFORM app.lp5_bind_effect(p_command,NULL,'extra_chain',jsonb_build_object('result',lp5_result)); RETURN lp5_result;
 END IF;
 lp5_result:=jsonb_build_object('bindingId',v_bid,'revisionId',v_rev_id,'revisionHash',v_hash,'netPence',v_net,'basis',v_basis);
 PERFORM app.lp5_bind_effect(p_command,NULL,'extra_chain',jsonb_build_object('result',lp5_result)); RETURN lp5_result;
END;
END
$$;

-- 13. The pricing-basis guard accepts that correction (latest body 0784; only the answered-request check changes). Same owner and ACL.
CREATE OR REPLACE FUNCTION app.ent3c_pricing_basis_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE r app.extra_sor_revision; receipt app.command_receipt; b app.extra_approval_revision_binding; vr app.variation_revision; wor app.work_order_revision; latest app.extra_approval_request;
 outcome text; instructed numeric; v_lines integer; values_to_hash text[]; value_text text; encoded text:='extra-pricing-basis-hash.v2'||chr(10);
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
  instructed:=app.xa_instructed_quantity(NEW.tenant_id,NEW.job_id,NEW.variation_id,wor.id,NEW.sor_code); v_lines:=CASE WHEN instructed IS NULL THEN 0 ELSE 1 END;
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
  -- The answered request is the extra's latest request, and it is decided (a revision answers an outcome, never a pending request).
  SELECT q.* INTO latest FROM app.extra_approval_request q WHERE q.tenant_id=NEW.tenant_id AND q.variation_id=NEW.variation_id ORDER BY q.request_revision DESC LIMIT 1;
  SELECT o.kind INTO outcome FROM app.extra_approval_outcome o WHERE(o.tenant_id,o.request_id)=(NEW.tenant_id,latest.id);
  -- EP-CC-S2a: or it is pending on a binding that must be priced again (0787 section 4), corrected for a reason other than a rejection.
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

ALTER FUNCTION app.xa_entitlement_flags(uuid,uuid,uuid,uuid) OWNER TO jobguard_migration;
ALTER FUNCTION app.xa_entitlement_valid_outcome(uuid,uuid,uuid,uuid) OWNER TO jobguard_migration;
ALTER FUNCTION app.xa_entitlement_inherited_outcome(uuid,uuid,uuid,uuid) OWNER TO jobguard_migration;
ALTER FUNCTION app.xa_instructed_quantity(uuid,uuid,uuid,uuid,text) OWNER TO jobguard_migration;
ALTER FUNCTION app.xa_entitlement_needs_reprice(uuid,uuid,uuid,uuid) OWNER TO jobguard_migration;
ALTER FUNCTION app.xa_entitlement_blocked(uuid,uuid,uuid,uuid) OWNER TO jobguard_migration;
ALTER FUNCTION app.xa_entitlement_guard() OWNER TO jobguard_migration;
ALTER FUNCTION app.xa_decide_entitlement(uuid,uuid,uuid,uuid,uuid,uuid,integer,text,text,text) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.xa_entitlement_flags(uuid,uuid,uuid,uuid),app.xa_entitlement_valid_outcome(uuid,uuid,uuid,uuid),app.xa_entitlement_inherited_outcome(uuid,uuid,uuid,uuid),app.xa_entitlement_needs_reprice(uuid,uuid,uuid,uuid),app.xa_entitlement_blocked(uuid,uuid,uuid,uuid),
 app.xa_entitlement_guard(),app.xa_instructed_quantity(uuid,uuid,uuid,uuid,text) FROM PUBLIC,jobguard_runtime,jobguard_identity,jobguard_infrastructure;
REVOKE ALL ON FUNCTION app.xa_decide_entitlement(uuid,uuid,uuid,uuid,uuid,uuid,integer,text,text,text) FROM PUBLIC,jobguard_identity,jobguard_infrastructure;
GRANT EXECUTE ON FUNCTION app.xa_decide_entitlement(uuid,uuid,uuid,uuid,uuid,uuid,integer,text,text,text) TO jobguard_runtime;
ALTER FUNCTION app.xa_price_v2(uuid,uuid,uuid,uuid,boolean,text,text,text,bigint,text,text,uuid,text,text,uuid,uuid) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION app.xa_price_v2(uuid,uuid,uuid,uuid,boolean,text,text,text,bigint,text,text,uuid,text,text,uuid,uuid) FROM PUBLIC,jobguard_infrastructure;
GRANT EXECUTE ON FUNCTION app.xa_price_v2(uuid,uuid,uuid,uuid,boolean,text,text,text,bigint,text,text,uuid,text,text,uuid,uuid) TO jobguard_runtime;
COMMIT;
