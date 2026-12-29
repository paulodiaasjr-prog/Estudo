-- Reference fingerprints of runtime metadata (2026-12-27); no user data.
with expected(name,body_hash,definer,volatility) as (values
('get_estudo_questions','a57cf439bce0ba5d1dec78cf7b1ddfa1',false,'s'),
('get_estudo_state_versions','41985aae00f6e3e5b38af0d6f081eedc',true,'s'),
('is_estudo_admin','5bf39390c53d01f7faa770e1f2b81510',true,'s'),
('publish_estudo_questions','8134654242a4a329fb2e02af6924f520',false,'v'),
('resolve_estudo_sync_conflict','de00ae16172e9a9660a5820ced046668',true,'v'),
('resolve_estudo_sync_conflict_v2','cdd3fd9587026d752d73c300f5ca7601',true,'v'),
('restore_estudo_state_version','28d5e7f3b2ac084af9a5c2c2526da3c2',true,'v'),
('save_estudo_state','5c47dd9ac47c98682a9dbd2d3d248e00',false,'v')
), actual as (select proname,md5(regexp_replace(trim(prosrc),'\s+',' ','g')) body_hash,prosecdef,provolatile::text from pg_proc join pg_namespace n on n.oid=pronamespace where n.nspname='public')
select * from expected full join actual on expected.name=actual.proname where expected.name is null or actual.proname is null or expected.body_hash<>actual.body_hash or expected.definer<>actual.prosecdef or expected.volatility<>actual.provolatile;
