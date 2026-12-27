-- Compare column metadata from live catalog, no user data.
with expected(relname,attname,type,attnotnull,default_expr) as (values
('estudo_admins','user_id','uuid',true,null::text),
('estudo_admins','created_at','timestamp with time zone',true,'now()'),
('estudo_bank_questions','id','text',true,null::text),
('estudo_bank_questions','origin','text',true,'''Material Importado''::text'),
('estudo_bank_questions','question','jsonb',true,null::text),
('estudo_bank_questions','updated_at','timestamp with time zone',true,'now()'),
('estudo_student_state_versions','id','uuid',true,'gen_random_uuid()'),
('estudo_student_state_versions','conflict_id','uuid',true,null::text),
('estudo_student_state_versions','user_id','uuid',true,null::text),
('estudo_student_state_versions','source','text',true,null::text),
('estudo_student_state_versions','revision','bigint',true,'0'),
('estudo_student_state_versions','data','jsonb',true,null::text),
('estudo_student_state_versions','created_at','timestamp with time zone',true,'now()'),
('estudo_student_states','user_id','uuid',true,null::text),
('estudo_student_states','data','jsonb',true,'''{}''::jsonb'),
('estudo_student_states','revision','bigint',true,'1'),
('estudo_student_states','updated_at','timestamp with time zone',true,'now()')
),actual as (select c.relname::text, a.attname::text, format_type(a.atttypid,a.atttypmod) as type, a.attnotnull, pg_get_expr(d.adbin,d.adrelid) as default_expr from pg_class c join pg_namespace n on n.oid=c.relnamespace join pg_attribute a on a.attrelid=c.oid and a.attnum>0 and not a.attisdropped left join pg_attrdef d on d.adrelid=c.oid and d.adnum=a.attnum where n.nspname='public' and c.relkind='r')
select * from expected full join actual using(relname,attname) where expected.type is distinct from actual.type or expected.attnotnull is distinct from actual.attnotnull or expected.default_expr is distinct from actual.default_expr;
