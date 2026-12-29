# Pré-implantação — 5.3
A correção altera apenas privilégios e modo de execução da função save_estudo_state; não altera dados, tabelas, RLS ou o corpo da RPC. O SQL candidato permanece fora de migrations até autorização específica e registro da versão real.

## Gates
- CI PostgreSQL descartável: reprodução da lacuna, correção com precondições e pós-condições, isolamento e rollback/reaplicação.
- CI Supabase nativo: Auth, PostgREST, recuperação de senha e quatro E2E seriais com a migração gerada via CLI em ambiente local.
- CI publicado somente leitura: igualdade dos assets públicos de produção com main e verificação do contrato da gravação. Em divergência, suspender implantação até identificar a versão implantada.
- Confirmar histórico remoto, hash do corpo, owner, search_path, grants e RLS imediatamente antes da implantação. Confirmar ausência de execução E2E QA concorrente. Nunca consultar dados de estudantes para essa verificação.
- Confirmar backup/restauração disponíveis, janela de menor uso e autorização específica de Paulo para aplicar a migração no projeto hospedado. A migração usa bloqueio curto com timeout; em falha aborta sem alterar dados. Não repetir sem investigar.
- Aplicar somente o SQL candidato por mecanismo de migração autorizado, registrar a versão retornada pelo Supabase e alinhar arquivo de migration sem reaplicar SQL nem reparar histórico sem autorização.
- Verificar catálogo após aplicação (definer, proprietário, hash, RLS, grants por coluna, EXECUTE), Security Issues e executar a suíte QA em preview confirmado com grupo serial. Não utilizar estudantes reais. Não publicar produção.
- Monitorar erros agregados de gravação, pendências e autenticação sem payloads pessoais.

## Reversão
Em incompatibilidade, registrar sintomas e interromper novas tentativas. O script rollback-state-rpc-only.sql restaura SECURITY INVOKER e os grants de escrita direta anteriores; reabre intencionalmente a lacuna, por isso exige decisão específica. Usar apenas como contingência, com o mesmo cuidado de histórico e verificação de catálogo. Não restaurar banco ou excluir snapshots por causa desta alteração.

## Auth hospedado
O assessor indicou proteção de senhas comprometidas desativada. Revisar no dashboard autenticado os provedores habilitados, confirmação de e-mail, política de senha, duração de sessão/JWT, URLs Site URL/redirect, SMTP e disponibilidade/custo da proteção. Não mudar configuração ou plano sem autorização. Fluxo local de recuperação já aprovado com Mailpit. O fluxo hospedado exige caixa de QA autorizada e sem uso de conta real de estudante.
