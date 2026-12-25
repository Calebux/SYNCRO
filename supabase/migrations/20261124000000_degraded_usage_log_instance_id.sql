-- supabase/migrations/20261124000000_degraded_usage_log_instance_id.sql
--
-- Issue #1964: tag every degraded usage record with the instance that wrote it
-- so reconciliation can verify it has seen records from every live gateway
-- instance during an outage.
--
-- The column is nullable: rows written before this migration (or by old
-- instances that have not yet redeployed) carry NULL, which is valid — they
-- are still reconcilable, just not instance-attributed.

alter table public.degraded_usage_log
  add column if not exists instance_id text;

comment on column public.degraded_usage_log.instance_id is
  'Stable id of the gateway instance that wrote this record (Issue #1964). '
  'Sourced from INSTANCE_ID / FLY_MACHINE_ID / K8S_POD_NAME / hostname, '
  'in that priority order. NULL for rows written before this migration.';

-- Covering index: lets reconciliation GROUP BY instance_id cheaply to confirm
-- all instances have written at least one record during an outage window.
create index if not exists idx_degraded_usage_log_instance_id
  on public.degraded_usage_log (instance_id, served_at)
  where instance_id is not null;
