-- Reuse the PIN rotation revocation trigger function. A re-enabled member
-- must sign in again rather than regaining a previously issued session.
create trigger revoke_staff_sessions_on_disable after update of active on public.staff
  for each row when (old.active and not new.active)
  execute function public.revoke_staff_sessions_on_pin_change();

create function public.save_tenant_onboarding_draft(p_tenant uuid, p_value text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.tenants where id = p_tenant and active and not onboarding_done for update;
  if not found then return; end if;
  insert into public.settings (tenant_id,key,value) values (p_tenant,'onboarding_draft',p_value)
    on conflict (tenant_id,key) do update set value = excluded.value;
end $$;

create function public.complete_tenant_onboarding(p_tenant uuid, p_actor uuid, p_name text, p_email text,
  p_details jsonb, p_roles jsonb, p_settings jsonb, p_categories jsonb, p_items jsonb, p_table_count integer)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  v_done boolean;
  v_category uuid;
  v_item record;
begin
  select onboarding_done into v_done from public.tenants where id = p_tenant and active for update;
  if not found then raise exception 'Restaurant not found'; end if;
  perform 1 from public.profiles where id = p_actor and tenant_id = p_tenant and active for update;
  if not found then raise exception 'Owner profile no longer available'; end if;
  if v_done then return; end if;

  update public.tenants set name = coalesce(p_details->>'name', name), tagline = coalesce(p_details->>'tagline', tagline),
    phone = coalesce(p_details->>'phone', phone), email = coalesce(p_details->>'email', email),
    address = coalesce(p_details->>'address', address), currency = coalesce(p_details->>'currency',currency),
    currency_symbol = coalesce(p_details->>'currency_symbol',currency_symbol), logo = coalesce(p_details->>'logo',logo),
    tax_rate = coalesce((p_details->>'tax_rate')::numeric,tax_rate), service_charge = coalesce((p_details->>'service_charge')::numeric,service_charge)
    where id = p_tenant;
  insert into public.roles(tenant_id,name,description,permissions,is_system,color)
    select p_tenant,name,description,permissions,is_system,color
    from jsonb_to_recordset(p_roles) as r(name text,description text,permissions text,is_system boolean,color text)
    on conflict (tenant_id,name) do update set description = excluded.description, permissions = excluded.permissions, is_system = excluded.is_system, color = excluded.color;
  insert into public.settings(tenant_id,key,value) select p_tenant,key,value from jsonb_each_text(p_settings)
    on conflict(tenant_id,key) do update set value = excluded.value;
  insert into public.categories(tenant_id,name,sort_order)
    select p_tenant,c.name,min(c.sort_order) from jsonb_to_recordset(p_categories) c(name text,sort_order integer)
    where not exists(select 1 from public.categories old where old.tenant_id = p_tenant and old.name = c.name)
    group by c.name;
  for v_item in select * from jsonb_to_recordset(p_items) i(name text,category text,description text,image text,
    price numeric,portions jsonb,tags text,sort_order integer) order by sort_order loop
    select id into v_category from public.categories where tenant_id = p_tenant and name = v_item.category order by id limit 1;
    if v_category is not null and not exists(select 1 from public.menu_items where tenant_id = p_tenant and lower(name) = lower(v_item.name)) then
      insert into public.menu_items(tenant_id,category_id,name,description,image,price,portions,tags,sort_order)
        values(p_tenant,v_category,v_item.name,v_item.description,v_item.image,v_item.price,v_item.portions,v_item.tags,v_item.sort_order);
    end if;
  end loop;
  if not exists(select 1 from public.tables where tenant_id = p_tenant) then
    insert into public.tables(tenant_id,name,seats,area,qr_token)
      select p_tenant,'Table ' || i,4,'Main Hall',encode(extensions.gen_random_bytes(9),'hex') from generate_series(1,p_table_count) i;
  end if;
  update public.profiles set name = p_name, email = p_email where id = p_actor and tenant_id = p_tenant;
  delete from public.settings where tenant_id = p_tenant and key = 'onboarding_draft';
  update public.tenants set onboarding_done = true where id = p_tenant;
end $$;

revoke all on function public.save_tenant_onboarding_draft(uuid,text), public.complete_tenant_onboarding(uuid,uuid,text,text,jsonb,jsonb,jsonb,jsonb,jsonb,integer) from public, anon, authenticated;
grant execute on function public.save_tenant_onboarding_draft(uuid,text), public.complete_tenant_onboarding(uuid,uuid,text,text,jsonb,jsonb,jsonb,jsonb,jsonb,integer) to service_role;
