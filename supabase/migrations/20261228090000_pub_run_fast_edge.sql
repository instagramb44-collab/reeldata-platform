create or replace function public.reeldata_create_pub_run_fast_task(p_user_id uuid, p_items jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_platform_id uuid;
  v_job public.scraper_jobs%rowtype;
  v_item jsonb;
  v_metadata jsonb := '{}'::jsonb;
  v_unique jsonb := '[]'::jsonb;
  v_seen text[] := '{}';
  v_url text;
  v_shortcode text;
  v_username text;
  v_analysis_id text;
  v_target jsonb;
  v_history_reels jsonb;
  v_updated_reels jsonb;
  v_history_id uuid;
begin
  if p_user_id is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) < 1 or jsonb_array_length(p_items) > 100 then
    raise exception 'A verified user and 1 to 100 Fast items are required' using errcode = '22023';
  end if;

  select id into v_platform_id from scraper_platforms where platform_key='instagram' and enabled=true limit 1;
  if v_platform_id is null then raise exception 'Instagram scraping is currently disabled' using errcode='55000'; end if;

  for v_item in select value from jsonb_array_elements(p_items)
  loop
    v_url := trim(v_item->>'reelUrl');
    v_shortcode := trim(v_item->>'shortcode');
    v_username := trim(leading '@' from trim(v_item->>'username'));
    v_analysis_id := trim(v_item->>'analysisId');
    if v_url is null or v_shortcode is null or v_username is null or v_analysis_id is null
       or v_url !~* '^https?://(www\.)?instagram\.com/(reel|reels|p)/[A-Za-z0-9_-]+/?$'
       or v_shortcode !~ '^[A-Za-z0-9_-]{5,20}$'
       or v_url !~ ('/' || v_shortcode || '/?$')
       or v_username !~ '^[A-Za-z0-9._]{1,30}$'
       or v_analysis_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
      raise exception 'Invalid Fast Pub Run item' using errcode='22023';
    end if;

    if not (v_metadata ? v_url) then
      v_metadata := v_metadata || jsonb_build_object(v_url, jsonb_build_object(
        'username',v_username,'shortcode',v_shortcode,'analysisId',v_analysis_id,
        'analysisTargets',jsonb_build_array(jsonb_build_object('analysisId',v_analysis_id,'shortcode',v_shortcode)),
        'taskType','pub_run_fast','extractionSource','FAST'
      ));
      if not (v_url = any(v_seen)) then
        v_unique := v_unique || jsonb_build_array(jsonb_build_object('reelUrl',v_url,'normalizedUrl',v_url));
        v_seen := array_append(v_seen,v_url);
      end if;
    else
      v_metadata := jsonb_set(v_metadata, array[v_url,'analysisTargets'],
        coalesce(v_metadata #> array[v_url,'analysisTargets'],'[]'::jsonb) ||
        case when exists (
          select 1 from jsonb_array_elements(v_metadata #> array[v_url,'analysisTargets']) t
          where t->>'analysisId'=v_analysis_id and t->>'shortcode'=v_shortcode
        ) then '[]'::jsonb else jsonb_build_array(jsonb_build_object('analysisId',v_analysis_id,'shortcode',v_shortcode)) end);
    end if;
  end loop;

  insert into scraper_jobs(user_id,platform_id,job_type,status,total_items,request_metadata)
  values(p_user_id,v_platform_id,'pub_run_fast','queued',jsonb_array_length(v_unique),
    jsonb_build_object('task_type','pub_run_fast','source','reels_research_fast','item_metadata',v_metadata))
  returning * into v_job;

  insert into scraper_job_items(job_id,user_id,input_url,normalized_url,item_type,status,max_attempts)
  select v_job.id,p_user_id,x->>'reelUrl',x->>'normalizedUrl','published_date_fast','pending',1
  from jsonb_array_elements(v_unique) x;

  -- Keep the shared Competitor Analysis history in sync with the queued Fast task.
  for v_item in select value from jsonb_each(v_metadata)
  loop
    for v_target in select value from jsonb_array_elements(v_item->'analysisTargets')
    loop
      v_history_id := (v_target->>'analysisId')::uuid;
      select reels_data into v_history_reels from competitor_analysis_history
      where id=v_history_id and user_id=p_user_id for update;
      if found then
        select coalesce(jsonb_agg(case when
          coalesce(r->>'shortcode',r->>'reelShortcode',r->>'reel_shortcode')=v_target->>'shortcode'
          or r->>'reelUrl' like '%/'||(v_target->>'shortcode')||'/%'
          or r->>'reel_url' like '%/'||(v_target->>'shortcode')||'/%'
          or r->>'url' like '%/'||(v_target->>'shortcode')||'/%'
          or r->>'permalink' like '%/'||(v_target->>'shortcode')||'/%'
          then r || jsonb_build_object(
            'publishedAtStatus',case when nullif(r->>'publishedAt','') is not null then 'completed' else 'waiting' end,
            'publishedAtMethod','fast','publishedAtError',null)
          else r end order by ord),'[]'::jsonb)
        into v_updated_reels
        from jsonb_array_elements(v_history_reels) with ordinality as a(r,ord);
        update competitor_analysis_history set reels_data=v_updated_reels,updated_at=now()
        where id=v_history_id and user_id=p_user_id;
      end if;
    end loop;
  end loop;

  return to_jsonb(v_job);
end;
$$;

create or replace function public.reeldata_fast_claim_next(p_user_id uuid, p_worker_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v_item scraper_job_items%rowtype;
begin
  select i.* into v_item
  from scraper_job_items i
  join scraper_jobs j on j.id=i.job_id and j.user_id=i.user_id
  where i.user_id=p_user_id and i.item_type='published_date_fast'
    and i.status='pending' and i.available_at <= now() and j.status <> 'cancelled'
  order by i.created_at
  for update of i skip locked
  limit 1;
  if not found then return null; end if;

  update scraper_job_items set status='processing',attempt_count=attempt_count+1,
    locked_at=now(),locked_by=p_worker_id,error_message=null
  where id=v_item.id returning * into v_item;

  update scraper_jobs set status='processing',started_at=coalesce(started_at,now())
  where id=v_item.job_id and user_id=p_user_id and status='queued';
  return to_jsonb(v_item);
end;
$$;

create or replace function public.reeldata_fast_claim_resume(p_user_id uuid,p_item_id uuid,p_worker_id text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare v_count integer;
begin
  update scraper_job_items set status='processing',locked_at=now(),locked_by=p_worker_id
  where id=p_item_id and user_id=p_user_id and item_type='published_date_fast'
    and exists (select 1 from scraper_jobs j where j.id=scraper_job_items.job_id and j.user_id=p_user_id and j.status <> 'cancelled')
    and (status='pending' or (status='processing' and locked_by=p_worker_id));
  get diagnostics v_count = row_count;
  return v_count=1;
end;
$$;

create or replace function public.reeldata_fast_heartbeat(p_user_id uuid,p_worker_id text,p_item_ids uuid[])
returns uuid[]
language plpgsql
security definer
set search_path = public
as $$
declare v_ids uuid[];
begin
  with renewed as (
    update scraper_job_items set locked_at=now()
    where user_id=p_user_id and item_type='published_date_fast' and status='processing'
      and locked_by=p_worker_id and id=any(coalesce(p_item_ids,'{}'::uuid[]))
    returning id
  )
  select coalesce(array_agg(id),'{}'::uuid[]) into v_ids from renewed;
  return v_ids;
end;
$$;

create or replace function public.reeldata_fast_submit_results(p_user_id uuid,p_worker_id text,p_results jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_result jsonb;
  v_item scraper_job_items%rowtype;
  v_job scraper_jobs%rowtype;
  v_meta jsonb;
  v_shortcode text;
  v_published timestamptz;
  v_reason text;
  v_ack jsonb := '[]'::jsonb;
  v_target jsonb;
  v_analysis_id uuid;
  v_reels jsonb;
  v_new_reels jsonb;
  v_reel jsonb;
  v_patch jsonb;
  v_completed integer;
  v_failed integer;
  v_unfinished integer;
  v_skipped integer;
  v_job_status text;
begin
  if jsonb_typeof(p_results)<>'array' or jsonb_array_length(p_results)<1 or jsonb_array_length(p_results)>5 then
    raise exception 'Submit between one and five Local Helper results' using errcode='22023';
  end if;

  for v_result in select value from jsonb_array_elements(p_results)
  loop
    begin
      select * into v_item from scraper_job_items
      where id=(v_result->>'itemId')::uuid and user_id=p_user_id and item_type='published_date_fast'
      for update;
      if not found then raise exception 'Fast task item not found'; end if;

      if v_item.status in ('completed','failed','skipped') then
        v_ack := v_ack || jsonb_build_array(jsonb_build_object('itemId',v_item.id,'accepted',true,'alreadyFinal',true));
        continue;
      end if;

      if v_item.status<>'processing' or v_item.locked_by<>p_worker_id then
        raise exception 'This Reel is not leased by this Local Helper';
      end if;

      select * into v_job from scraper_jobs where id=v_item.job_id and user_id=p_user_id for update;
      if not found then raise exception 'Fast task not found'; end if;
      if v_job.status='cancelled' then
        update scraper_job_items set status='skipped',processed_at=now(),locked_at=null,locked_by=null,
          error_message='Task was cancelled by the user.' where id=v_item.id;
        v_ack := v_ack || jsonb_build_array(jsonb_build_object('itemId',v_item.id,'accepted',true,'cancelled',true));
        continue;
      end if;

      v_meta := v_job.request_metadata #> array['item_metadata',v_item.normalized_url];
      v_shortcode := v_meta->>'shortcode';
      if v_shortcode is null or v_result->>'shortcode' is distinct from v_shortcode then
        raise exception 'The submitted result does not match the exact Reel shortcode';
      end if;

      if v_result->>'status'='FOUND' then
        v_published := (v_result->>'publishedAt')::timestamptz;
        if v_published is null then raise exception 'A valid publication timestamp is required'; end if;

        insert into scraper_results(job_item_id,user_id,content_type,source_url,canonical_url,
          platform_content_id,username,published_at,metrics,extracted_data,raw_data)
        values(v_item.id,p_user_id,'instagram_reel',v_item.input_url,v_item.normalized_url,
          v_shortcode,v_meta->>'username',v_published,'{}'::jsonb,
          jsonb_build_object('taskType','pub_run_fast','status','completed',
            'publishedDate',v_published,'ageHours',null,'shortcode',v_shortcode,'extractionSource','FAST'),
          '{}'::jsonb)
        on conflict(job_item_id) do update set
          published_at=excluded.published_at,platform_content_id=excluded.platform_content_id,
          username=excluded.username,extracted_data=excluded.extracted_data;

        update scraper_job_items set status='completed',processed_at=now(),locked_at=null,
          locked_by=null,error_message=null where id=v_item.id;

        for v_target in select value from jsonb_array_elements(
          coalesce(v_meta->'analysisTargets',jsonb_build_array(jsonb_build_object(
            'analysisId',v_meta->>'analysisId','shortcode',v_shortcode))))
        loop
          v_analysis_id := (v_target->>'analysisId')::uuid;
          select reels_data into v_reels from competitor_analysis_history
          where id=v_analysis_id and user_id=p_user_id for update;
          if found then
            select coalesce(jsonb_agg(case when
              coalesce(r->>'shortcode',r->>'reelShortcode',r->>'reel_shortcode')=v_target->>'shortcode'
              or r->>'reelUrl' like '%/'||(v_target->>'shortcode')||'/%'
              or r->>'reel_url' like '%/'||(v_target->>'shortcode')||'/%'
              or r->>'url' like '%/'||(v_target->>'shortcode')||'/%'
              or r->>'permalink' like '%/'||(v_target->>'shortcode')||'/%'
              then
                r || jsonb_build_object(
                  'publishedAt',coalesce(r->>'publishedAt',v_published::text),
                  'publishedAtStatus','completed','publishedAtMethod','fast','publishedAtError',null)
              else r end order by ord), '[]'::jsonb)
            into v_new_reels
            from jsonb_array_elements(v_reels) with ordinality as a(r,ord);
            update competitor_analysis_history set reels_data=v_new_reels,updated_at=now()
            where id=v_analysis_id and user_id=p_user_id;
          end if;
        end loop;

      elsif v_result->>'status'='FAILED' then
        v_reason := left(coalesce(nullif(trim(v_result->>'reason'),''),'Fast extraction did not return a verified publication timestamp.'),500);
        update scraper_job_items set status='failed',processed_at=now(),locked_at=null,
          locked_by=null,error_message=v_reason where id=v_item.id;
        for v_target in select value from jsonb_array_elements(
          coalesce(v_meta->'analysisTargets',jsonb_build_array(jsonb_build_object(
            'analysisId',v_meta->>'analysisId','shortcode',v_shortcode))))
        loop
          v_analysis_id := (v_target->>'analysisId')::uuid;
          select reels_data into v_reels from competitor_analysis_history
          where id=v_analysis_id and user_id=p_user_id for update;
          if found then
            select coalesce(jsonb_agg(case when
              coalesce(r->>'shortcode',r->>'reelShortcode',r->>'reel_shortcode')=v_target->>'shortcode'
              or r->>'reelUrl' like '%/'||(v_target->>'shortcode')||'/%'
              or r->>'reel_url' like '%/'||(v_target->>'shortcode')||'/%'
              or r->>'url' like '%/'||(v_target->>'shortcode')||'/%'
              or r->>'permalink' like '%/'||(v_target->>'shortcode')||'/%'
              then r || jsonb_build_object(
                'publishedAtStatus',case when nullif(r->>'publishedAt','') is not null then 'completed' else 'failed' end,
                'publishedAtMethod','fast',
                'publishedAtError',case when nullif(r->>'publishedAt','') is not null then null else v_reason end)
              else r end order by ord), '[]'::jsonb)
            into v_new_reels
            from jsonb_array_elements(v_reels) with ordinality as a(r,ord);
            update competitor_analysis_history set reels_data=v_new_reels,updated_at=now()
            where id=v_analysis_id and user_id=p_user_id;
          end if;
        end loop;
      else
        raise exception 'Result status must be FOUND or FAILED';
      end if;

      v_ack := v_ack || jsonb_build_array(jsonb_build_object('itemId',v_item.id,'accepted',true));
    exception when others then
      v_ack := v_ack || jsonb_build_array(jsonb_build_object(
        'itemId',v_result->>'itemId','accepted',false,'error',left(sqlerrm,240)));
    end;
  end loop;

  for v_job in select distinct j.* from scraper_jobs j
    join scraper_job_items i on i.job_id=j.id
    where j.user_id=p_user_id and i.item_type='published_date_fast'
      and i.id in (select (x->>'itemId')::uuid from jsonb_array_elements(p_results) x
        where coalesce(x->>'itemId','') ~* '^[0-9a-f-]{36}$')
  loop
    select count(*) filter(where status='completed'),
      count(*) filter(where status='failed'),
      count(*) filter(where status in ('pending','processing')),
      count(*) filter(where status='skipped')
    into v_completed,v_failed,v_unfinished,v_skipped
    from scraper_job_items where job_id=v_job.id and user_id=p_user_id;
    v_job_status := case when v_unfinished>0 then 'processing'
      when v_failed=0 and v_skipped=0 then 'completed'
      when v_completed=0 and v_failed>0 then 'failed'
      else 'partially_completed' end;
    update scraper_jobs set status=v_job_status,completed_items=v_completed,failed_items=v_failed,
      started_at=coalesce(started_at,now()),
      completed_at=case when v_unfinished=0 then now() else null end
    where id=v_job.id and user_id=p_user_id and status<>'cancelled';
  end loop;

  return jsonb_build_object('acknowledgements',v_ack);
end;
$$;

revoke all on function public.reeldata_create_pub_run_fast_task(uuid,jsonb) from public, anon, authenticated;
revoke all on function public.reeldata_fast_claim_next(uuid,text) from public, anon, authenticated;
revoke all on function public.reeldata_fast_claim_resume(uuid,uuid,text) from public, anon, authenticated;
revoke all on function public.reeldata_fast_heartbeat(uuid,text,uuid[]) from public, anon, authenticated;
revoke all on function public.reeldata_fast_submit_results(uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.reeldata_create_pub_run_fast_task(uuid,jsonb) to service_role;
grant execute on function public.reeldata_fast_claim_next(uuid,text) to service_role;
grant execute on function public.reeldata_fast_claim_resume(uuid,uuid,text) to service_role;
grant execute on function public.reeldata_fast_heartbeat(uuid,text,uuid[]) to service_role;
grant execute on function public.reeldata_fast_submit_results(uuid,text,jsonb) to service_role;
