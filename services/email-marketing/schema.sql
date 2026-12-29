create table if not exists tenants(
 id uuid primary key default gen_random_uuid(), name text not null,
 sender text unique not null, verified boolean default false,
 status text default 'active', daily_limit int default 50, monthly_limit int default 1000,
 last_turn timestamptz default '-infinity', blocked_until timestamptz default '-infinity'
);
create table if not exists api_keys(
 hash text primary key, tenant_id uuid references tenants not null,
 scopes text[] not null, revoked_at timestamptz
);
create table if not exists resources(
 tenant_id uuid references tenants not null, id uuid default gen_random_uuid(),
 kind text not null, data jsonb not null, version int default 1, status text default 'draft',
 email text generated always as (data->>'email') stored,
 primary key(tenant_id,id),unique(tenant_id,email)
);
create table if not exists jobs(
 tenant_id uuid references tenants not null,id uuid default gen_random_uuid(),
 contact uuid not null,campaign uuid,payload jsonb not null,due timestamptz default now(),
 status text default 'queued', started timestamptz,provider text,remote_id text,
 primary key(tenant_id,id),foreign key(tenant_id,contact) references resources,
 foreign key(tenant_id,campaign) references resources,unique(provider,remote_id)
);
create index if not exists queue_idx on jobs(tenant_id,due) where status='queued';
create index if not exists usage_idx on jobs(tenant_id,started);
create index if not exists campaign_idx on jobs(tenant_id,campaign,status);
create table if not exists events(
 tenant_id uuid,job uuid,event text,created_at timestamptz default now(),
 primary key(tenant_id,job,event),foreign key(tenant_id,job) references jobs
);
alter table tenants add column if not exists workspace text unique;
