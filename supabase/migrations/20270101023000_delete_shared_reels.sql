-- Remove selected Instagram Reels from the authenticated user's shared dataset.
-- Reels Research, Reels Research Fast, and Extracted Engagement all read this JSONB source.
create or replace function public.reeldata_delete_shared_reels(p_shortcodes text[])
returns integer
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_user_id uuid := auth.uid();
  v_history record;
  v_new_reels jsonb;
  v_before integer;
  v_after integer;
  v_deleted integer := 0;
begin
  if v_user_id is null then
    raise exception 'A signed-in user is required to delete shared Reels'
      using errcode = '42501';
  end if;

  if p_shortcodes is null
     or cardinality(p_shortcodes) < 1
     or cardinality(p_shortcodes) > 100
     or exists (
       select 1
       from unnest(p_shortcodes) as selected_shortcode
       where selected_shortcode !~ '^[A-Za-z0-9_-]{5,20}$'
     ) then
    raise exception 'Provide between 1 and 100 valid Reel shortcodes'
      using errcode = '22023';
  end if;

  -- Lock each owner's history row before rewriting its JSON array, so a
  -- concurrent Fast/Matrix update cannot be overwritten by a stale read.
  for v_history in
    select id, reels_data
    from public.competitor_analysis_history
    where user_id = v_user_id
      and jsonb_typeof(reels_data) = 'array'
    for update
  loop
    v_before := jsonb_array_length(v_history.reels_data);

    select coalesce(jsonb_agg(reel order by ordinality), '[]'::jsonb)
      into v_new_reels
    from jsonb_array_elements(v_history.reels_data)
      with ordinality as saved_reels(reel, ordinality)
    where not (
      coalesce(
        nullif(trim(reel->>'shortcode'), ''),
        nullif(trim(reel->>'reelShortcode'), ''),
        nullif(trim(reel->>'reel_shortcode'), '')
      ) = any(p_shortcodes)
      or (regexp_match(
        coalesce(reel->>'reelUrl', reel->>'reel_url', reel->>'url', reel->>'permalink', ''),
        '/(reel|reels|p)/([A-Za-z0-9_-]+)'
      ))[2] = any(p_shortcodes)
    );

    v_after := jsonb_array_length(v_new_reels);
    if v_after < v_before then
      update public.competitor_analysis_history
      set reels_data = v_new_reels,
          updated_at = now()
      where id = v_history.id
        and user_id = v_user_id;
      v_deleted := v_deleted + (v_before - v_after);
    end if;
  end loop;

  return v_deleted;
end;
$function$;

revoke all on function public.reeldata_delete_shared_reels(text[]) from public;
revoke all on function public.reeldata_delete_shared_reels(text[]) from anon;
grant execute on function public.reeldata_delete_shared_reels(text[]) to authenticated;
