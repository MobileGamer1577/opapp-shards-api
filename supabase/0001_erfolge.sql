-- ═══════════════════════════════════════════════════════════════
--  0001_erfolge.sql – Erfolge-Tracking (Supabase / PostgreSQL)
--
--  WO AUSFÜHREN: Supabase-Dashboard → SQL Editor → "New query" →
--  kompletten Inhalt einfügen → "Run". (NICHT mit wrangler/D1 –
--  das hier ist Postgres, die Dateien unter migrations/ sind D1.)
--
--  ✅ HIER ÄNDERN: Spalten ergänzen (neue Migration anlegen, diese
--                  Datei nach dem ersten Lauf nicht mehr ändern)
--  ❌ NICHT ÄNDERN: id-Format von achievements_master
--                   ("<menu>:<kategorie-slug>:<name-slug>") – der Worker
--                   (slug() in src/achievements.js) erzeugt es, App und
--                   Mod verlassen sich darauf.
--
--  TABELLEN:
--    link_codes          6-stellige Verknüpfungscodes (kurzlebig)
--    device_links        Gerät ↔ Mod-Token (nur der SHA-256-Hash!)
--    achievements_master selbstlernender Katalog aller Aufgaben
--    user_achievements   Fortschritt je Gerät und Aufgabe
--
--  PLATZSPAREND: nur text / bigint / smallint, Zeitstempel als
--  Unix-Millisekunden (wie in der D1-Datenbank), done als 0/1.
--
--  ZUGRIFF: Alle Schreib-/Lesezugriffe laufen über den Cloudflare
--  Worker mit dem Supabase-Secret-Key (umgeht RLS). Die App liest NICHTS
--  direkt aus diesen Tabellen – außer dem öffentlichen Katalog
--  achievements_master (anon darf nur lesen).
--
--  IF NOT EXISTS / OR REPLACE / DROP IF EXISTS: gefahrlos mehrfach
--  ausführbar.
-- ═══════════════════════════════════════════════════════════════

-- ── Hilfsfunktion: aktuelle Zeit in Unix-Millisekunden ──────────
create or replace function public.now_ms()
returns bigint
language sql
stable
set search_path = ''
as $$
  select (extract(epoch from now()) * 1000)::bigint
$$;

-- ═══════════════════════════════════════════════════════════════
--  1) link_codes – 6-stellige Verknüpfungscodes
--     Der Worker löscht abgelaufene Codes selbst (bei jedem neuen
--     Code) – keine Cron-Aufräumarbeit nötig.
-- ═══════════════════════════════════════════════════════════════
create table if not exists public.link_codes (
  code       text primary key
             check (code ~ '^[0-9]{6}$'),
  device_id  text not null
             check (device_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  created_at bigint not null default public.now_ms(),
  expires_at bigint not null
);

create index if not exists idx_link_codes_device  on public.link_codes (device_id);
create index if not exists idx_link_codes_expires on public.link_codes (expires_at);

-- ═══════════════════════════════════════════════════════════════
--  2) device_links – welches Gerät gehört zu welchem Mod-Token
--     Pro Gerät genau EINE aktive Verknüpfung (device_id = PK).
--     Der Klartext-Token wird nie gespeichert, nur sein SHA-256-Hash.
-- ═══════════════════════════════════════════════════════════════
create table if not exists public.device_links (
  device_id    text primary key
               check (device_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  token_hash   text not null unique
               check (token_hash ~ '^[0-9a-f]{64}$'),
  mc_uuid      text,
  mc_name      text,
  linked_at    bigint not null default public.now_ms(),
  last_sync_at bigint
);

-- ═══════════════════════════════════════════════════════════════
--  3) achievements_master – selbstlernender Katalog
--     Wird ausschließlich vom Worker per UPSERT befüllt, sobald eine
--     Mod Aufgaben aus /erfolge meldet.
--       id          "erfolge:miner:kohlenoob"
--       menu        Herkunftsmenü ('erfolge', später 'jobs', 'mobdex' …)
--       goal        Zielwert der Aufgabe
--       icon        Item-ID ohne Namespace ("coal_ore") – die App zeigt
--                   damit das lokale Minecraft-Icon
--       sort_order  Slot-Position im Menü (Reihenfolge wie im Spiel)
-- ═══════════════════════════════════════════════════════════════
create table if not exists public.achievements_master (
  id            text primary key,
  menu          text not null default 'erfolge'
                check (menu ~ '^[a-z]{2,20}$'),
  category      text not null,
  name          text not null,
  goal          bigint not null check (goal > 0),
  icon          text,
  sort_order    smallint,
  first_seen_at bigint not null default public.now_ms(),
  last_seen_at  bigint not null default public.now_ms()
);

create index if not exists idx_master_menu_category
  on public.achievements_master (menu, category, sort_order);

-- Beim UPSERT darf ein späterer Sync ohne Icon/Slot die bekannten
-- Werte nicht auf NULL zurücksetzen, und first_seen_at bleibt erhalten.
create or replace function public.master_keep_fields()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.icon          := coalesce(new.icon, old.icon);
  new.sort_order    := coalesce(new.sort_order, old.sort_order);
  new.first_seen_at := old.first_seen_at;
  return new;
end
$$;

drop trigger if exists trg_master_keep_fields on public.achievements_master;
create trigger trg_master_keep_fields
  before update on public.achievements_master
  for each row execute function public.master_keep_fields();

-- ═══════════════════════════════════════════════════════════════
--  4) user_achievements – Fortschritt je Gerät
--     Bewusst KEIN Fremdschlüssel auf device_links: manuelles
--     Abhaken funktioniert auch ohne Mod, und ein Trennen der Mod
--     soll den Fortschritt nicht löschen.
--       done     0/1
--       source   'mod' (aus /erfolge gelesen) | 'manual' (in der App)
--       done_at  wird vom Trigger gesetzt (erstes Mal done = 1)
-- ═══════════════════════════════════════════════════════════════
create table if not exists public.user_achievements (
  device_id      text not null
                 check (device_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  achievement_id text not null
                 references public.achievements_master (id) on delete cascade,
  progress       bigint   not null default 0 check (progress >= 0),
  done           smallint not null default 0 check (done in (0, 1)),
  done_at        bigint,
  source         text     not null default 'mod'
                 check (source in ('mod', 'manual')),
  updated_at     bigint   not null default public.now_ms(),
  primary key (device_id, achievement_id)
);

-- Der PK deckt Abfragen nach device_id ab. Dieser Index beschleunigt
-- nur das ON DELETE CASCADE vom Katalog aus.
create index if not exists idx_user_ach_achievement
  on public.user_achievements (achievement_id);

-- done_at: nur beim ersten Wechsel auf "erledigt" setzen, beim
-- Zurücknehmen löschen, sonst beibehalten.
create or replace function public.user_ach_set_done_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.done = 0 then
    new.done_at := null;
  elsif tg_op = 'UPDATE' and old.done = 1 then
    new.done_at := coalesce(old.done_at, new.done_at, public.now_ms());
  else
    new.done_at := coalesce(new.done_at, public.now_ms());
  end if;
  return new;
end
$$;

drop trigger if exists trg_user_ach_done_at on public.user_achievements;
create trigger trg_user_ach_done_at
  before insert or update on public.user_achievements
  for each row execute function public.user_ach_set_done_at();

-- ═══════════════════════════════════════════════════════════════
--  RLS (Row Level Security)
--  Der Worker nutzt den Secret-Key und umgeht RLS ohnehin. Die
--  Regeln hier sind die Absicherung gegen den öffentlichen
--  "publishable"-Key aus der App:
--    - achievements_master: öffentlich lesbar (reiner Katalog)
--    - alle anderen Tabellen: KEINE Policy = für anon/authenticated
--      komplett gesperrt (+ zusätzlich alle Rechte entzogen)
-- ═══════════════════════════════════════════════════════════════
alter table public.link_codes          enable row level security;
alter table public.device_links        enable row level security;
alter table public.achievements_master enable row level security;
alter table public.user_achievements   enable row level security;

drop policy if exists "master_public_read" on public.achievements_master;
create policy "master_public_read"
  on public.achievements_master
  for select
  to anon, authenticated
  using (true);

-- Defense in depth: anon/authenticated dürfen nichts außer dem
-- Katalog-Lesen.
revoke all on public.link_codes          from anon, authenticated;
revoke all on public.device_links        from anon, authenticated;
revoke all on public.user_achievements   from anon, authenticated;
revoke all on public.achievements_master from anon, authenticated;
grant select on public.achievements_master to anon, authenticated;

-- ═══════════════════════════════════════════════════════════════
--  Kontrolle (optional, nach dem Ausführen einzeln laufen lassen):
--    select tablename, rowsecurity from pg_tables
--     where schemaname = 'public'
--       and tablename in ('link_codes','device_links',
--                         'achievements_master','user_achievements');
--  → rowsecurity muss bei allen vier "true" sein.
-- ═══════════════════════════════════════════════════════════════
