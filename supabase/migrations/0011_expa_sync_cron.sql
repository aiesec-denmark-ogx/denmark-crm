-- Schedules a recurring job that calls the app's /api/expa-sync endpoint
-- every 15 minutes, pulling new AIESEC Denmark sign-ups from EXPA
-- automatically. The endpoint is protected by a shared secret, which is
-- NOT stored in this file (this repo is public) — it must first be saved
-- to Supabase Vault by running, once, in the SQL editor:
--
--   select vault.create_secret('<the EXPA_SYNC_SECRET value>', 'expa_sync_secret');
--
-- Run that before this migration, or the scheduled calls will be
-- unauthorized (harmless, but useless) until it's in place.

create extension if not exists pg_cron with schema extensions;
create extension if not exists pg_net with schema extensions;

select
  cron.schedule(
    'expa-sync',
    '*/15 * * * *',
    $$
    select net.http_post(
      url := 'https://synapse.aiesec.dk/api/expa-sync',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-sync-secret', (
          select decrypted_secret
          from vault.decrypted_secrets
          where name = 'expa_sync_secret'
        )
      ),
      body := '{}'::jsonb
    );
    $$
  );
