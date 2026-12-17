import { timingSafeEqual } from 'crypto';
import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import type { Branch } from '@/lib/options';

/**
 * Pulls new AIESEC Denmark sign-ups from EXPA (gis-api.aiesec.org) on a
 * recurring schedule and creates any EP that doesn't already exist in
 * Synapse yet (matched by expa_ep_id's unique constraint, so this is safe
 * to call repeatedly / on overlapping windows).
 *
 * Triggered every 15 minutes by a Supabase pg_cron job — see
 * supabase/migrations/0011_expa_sync_cron.sql.
 */

const HOME_COMMITTEE_IDS = [258, 1531, 638]; // Aarhus, Odense, CBS (Copenhagen)

const LC_TO_BRANCH: Record<string, Branch> = {
  Aarhus: 'Aarhus',
  Odense: 'Odense',
  CBS: 'Copenhagen',
};

// Overlap window: wider than the 15-minute cron interval so a missed or
// delayed run can never cause a sign-up to be skipped. Duplicates across
// overlapping runs are harmless — expa_ep_id is unique and upserts ignore them.
const LOOKBACK_HOURS = 48;

function verifySecret(request: Request): boolean {
  const expected = process.env.EXPA_SYNC_SECRET;
  const provided = request.headers.get('x-sync-secret');
  if (!expected || !provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

type ExpaPerson = {
  id: string;
  full_name: string;
  email: string;
  created_at: string;
  dob: string | null;
  linkedin_url: string | null;
  home_lc: { name: string } | null;
};

async function getAccessToken(): Promise<string> {
  const params = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: process.env.EXPA_CLIENT_ID!,
    client_secret: process.env.EXPA_CLIENT_SECRET!,
  });
  const res = await fetch('https://auth.aiesec.org/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  if (!res.ok) {
    throw new Error(`EXPA auth failed: ${res.status} ${await res.text()}`);
  }
  const json = (await res.json()) as { access_token: string };
  return json.access_token;
}

async function fetchRecentSignups(accessToken: string): Promise<ExpaPerson[]> {
  const since = new Date(Date.now() - LOOKBACK_HOURS * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

  const query = `query {
    people(
      per_page: 100
      sort: "-created_at"
      filters: {
        home_committee: [${HOME_COMMITTEE_IDS.join(',')}]
        is_aiesecer: false
        registered: { from: "${since}" }
      }
    ) {
      data {
        id
        full_name
        email
        created_at
        dob
        linkedin_url
        home_lc { name }
      }
    }
  }`;

  const res = await fetch(
    `https://gis-api.aiesec.org/graphql?access_token=${encodeURIComponent(accessToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    }
  );
  const json = await res.json();
  if (json.errors) {
    throw new Error(`EXPA people query failed: ${JSON.stringify(json.errors)}`);
  }
  return json.data.people.data as ExpaPerson[];
}

export async function POST(request: Request) {
  if (!verifySecret(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let people: ExpaPerson[];
  try {
    const accessToken = await getAccessToken();
    people = await fetchRecentSignups(accessToken);
  } catch (err) {
    console.error('EXPA sync fetch failed:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'EXPA fetch failed' },
      { status: 502 }
    );
  }

  const records = people
    .map((p) => {
      const branch = p.home_lc ? LC_TO_BRANCH[p.home_lc.name] : undefined;
      if (!branch) return null;
      return {
        name: p.full_name.trim(),
        expa_ep_id: `https://expa.aiesec.org/people/${p.id}`,
        expa_email: p.email,
        entity: branch,
        status: 'Open' as const,
        date_of_birth: p.dob || null,
        linkedin_url: p.linkedin_url || null,
        date_registered: p.created_at,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  if (records.length === 0) {
    return NextResponse.json({ ok: true, fetched: people.length, created: 0 });
  }

  const supabase = createAdminClient();
  const { data: created, error } = await supabase
    .from('eps')
    .upsert(records, { onConflict: 'expa_ep_id', ignoreDuplicates: true })
    .select('id');

  if (error) {
    console.error('EXPA sync insert failed:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({
    ok: true,
    fetched: people.length,
    created: created?.length ?? 0,
  });
}
