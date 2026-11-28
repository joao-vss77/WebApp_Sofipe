-- =====================================================================
-- Projeto Sofipe: banco de dados dos leads da Sofi AI (Supabase / Postgres)
-- Como usar: Supabase > SQL Editor > New query > cole tudo > Run.
-- É seguro rodar mais de uma vez (usa IF NOT EXISTS / OR REPLACE).
-- =====================================================================


-- ---------- Equipe que acessa o painel (login) ----------
-- Cada pessoa que faz login é um usuário do Supabase Auth (auth.users).
-- Esta tabela diz qual é o papel dela. Quem NÃO está aqui não enxerga nada.
create table if not exists public.perfis (
  id          uuid primary key references auth.users(id) on delete cascade,
  nome        text not null,
  papel       text not null check (papel in ('admin','gestor','consultor')),
  criado_em   timestamptz not null default now()
);

-- ---------- Leads ----------
create table if not exists public.leads (
  id                       uuid primary key default gen_random_uuid(),
  criado_em                timestamptz not null default now(),
  atualizado_em            timestamptz not null default now(),
  origem                   text not null default 'landing-page-sofipe',
  canal                    text not null default 'sofi-ai',
  -- contato
  nome                     text not null check (char_length(nome) between 2 and 120),
  whatsapp                 text not null check (whatsapp ~ '^55[0-9]{10,11}$'),
  email                    text check (email is null or email ~ '^[^\s@]+@[^\s@]+\.[^\s@]{2,}$'),
  -- empresa
  cnpj                     text check (cnpj is null or cnpj ~ '^[0-9]{14}$'),
  sem_cnpj                 boolean not null default false,
  faixa_faturamento        text,
  -- necessidade
  produto_interesse        text check (produto_interesse in ('saude','vida','rc','patrimonial','unsure')),
  produto_recomendado      text check (produto_recomendado in ('saude','vida','rc','patrimonial')),
  faixa_vidas              text,
  prazo                    text,
  -- classificação
  score                    int  not null check (score between 0 and 100),
  nivel                    text not null check (nivel in ('quente','morno','frio')),
  autocontratacao_elegivel boolean not null default false,
  -- acompanhamento comercial
  status                   text not null default 'novo'
                           check (status in ('novo','em_atendimento','contratado','perdido')),
  consultor_id             uuid references public.perfis(id) on delete set null,
  -- extras
  utm                      jsonb not null default '{}'::jsonb,
  payload                  jsonb not null            -- JSON bruto recebido da página
);
create index if not exists leads_criado_em_idx on public.leads (criado_em desc);
create index if not exists leads_nivel_idx     on public.leads (nivel, status);
create index if not exists leads_whatsapp_idx  on public.leads (whatsapp);
create index if not exists leads_cnpj_idx      on public.leads (cnpj);

-- ---------- Consentimento LGPD ----------
create table if not exists public.consentimentos (
  id            uuid primary key default gen_random_uuid(),
  lead_id       uuid not null references public.leads(id) on delete cascade,
  aceito        boolean not null,
  texto_versao  text not null,
  aceito_em     timestamptz not null,
  criado_em     timestamptz not null default now()
);
create index if not exists consentimentos_lead_idx on public.consentimentos (lead_id);

-- ---------- Conversas (auditoria e contexto para o Gemini) ----------
create table if not exists public.conversas (
  id         uuid primary key default gen_random_uuid(),
  lead_id    uuid not null references public.leads(id) on delete cascade,
  autor      text not null check (autor in ('sofi','visitante')),
  mensagem   text not null check (char_length(mensagem) <= 2000),
  criado_em  timestamptz not null default now()
);
create index if not exists conversas_lead_idx on public.conversas (lead_id, criado_em);

-- ---------- Repasse aos sistemas (Exact Spotter, RD Station, WhatsApp) ----------
create table if not exists public.envios_crm (
  id             uuid primary key default gen_random_uuid(),
  lead_id        uuid not null references public.leads(id) on delete cascade,
  destino        text not null check (destino in ('exact_spotter','rd_station','whatsapp')),
  situacao       text not null default 'pendente' check (situacao in ('pendente','ok','erro')),
  tentativas     int  not null default 0,
  erro           text,
  resposta       jsonb,
  criado_em      timestamptz not null default now(),
  atualizado_em  timestamptz not null default now()
);
create index if not exists envios_pendentes_idx on public.envios_crm (situacao, criado_em);

-- ---------- atualizado_em automático ----------
create or replace function public.tg_atualizado_em() returns trigger
language plpgsql as $$
begin new.atualizado_em := now(); return new; end $$;

drop trigger if exists leads_atualizado_em on public.leads;
create trigger leads_atualizado_em before update on public.leads
  for each row execute function public.tg_atualizado_em();
drop trigger if exists envios_atualizado_em on public.envios_crm;
create trigger envios_atualizado_em before update on public.envios_crm
  for each row execute function public.tg_atualizado_em();

-- ---------- Papel de quem está logado ----------
create or replace function public.papel_atual() returns text
language sql stable security definer set search_path = public as $$
  select papel from public.perfis where id = auth.uid()
$$;
revoke all on function public.papel_atual() from public;
grant execute on function public.papel_atual() to authenticated;

-- =====================================================================
-- SEGURANÇA (RLS): ligada em todas as tabelas.
-- A página (visitante, chave "anon") NÃO tem nenhuma política: não lê nem grava.
-- Quem grava é só o endpoint /api/lead, com a chave service_role (ignora RLS).
-- Quem lê é só a equipe logada (tem linha em public.perfis).
-- =====================================================================
alter table public.perfis          enable row level security;
alter table public.leads           enable row level security;
alter table public.consentimentos  enable row level security;
alter table public.conversas       enable row level security;
alter table public.envios_crm      enable row level security;

-- perfis
drop policy if exists perfis_ver on public.perfis;
create policy perfis_ver on public.perfis for select to authenticated
  using (id = auth.uid() or public.papel_atual() = 'admin');
drop policy if exists perfis_admin on public.perfis;
create policy perfis_admin on public.perfis for all to authenticated
  using (public.papel_atual() = 'admin') with check (public.papel_atual() = 'admin');

-- leads: equipe lê e atualiza (status, consultor); só admin apaga
drop policy if exists leads_ler on public.leads;
create policy leads_ler on public.leads for select to authenticated
  using (public.papel_atual() is not null);
drop policy if exists leads_atualizar on public.leads;
create policy leads_atualizar on public.leads for update to authenticated
  using (public.papel_atual() is not null) with check (public.papel_atual() is not null);
drop policy if exists leads_apagar on public.leads;
create policy leads_apagar on public.leads for delete to authenticated
  using (public.papel_atual() = 'admin');

-- demais tabelas: equipe só lê; admin pode apagar (LGPD: pedido de exclusão)
do $$
declare t text;
begin
  foreach t in array array['consentimentos','conversas','envios_crm'] loop
    execute format('drop policy if exists %I on public.%I', t||'_ler', t);
    execute format('create policy %I on public.%I for select to authenticated using (public.papel_atual() is not null)', t||'_ler', t);
    execute format('drop policy if exists %I on public.%I', t||'_apagar', t);
    execute format('create policy %I on public.%I for delete to authenticated using (public.papel_atual() = ''admin'')', t||'_apagar', t);
  end loop;
end $$;

-- ---------- Primeiro administrador (rode DEPOIS de criar o usuário em Authentication > Users) ----------
-- insert into public.perfis (id, nome, papel)
-- select id, 'Seu Nome', 'admin' from auth.users where email = 'seu-email@exemplo.com';
