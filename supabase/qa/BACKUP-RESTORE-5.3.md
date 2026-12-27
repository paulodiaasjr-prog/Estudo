# Backup e recuperação — Etapa 5.3

Estado: especificação preliminar; não homologado. Inventário de 27/12/2026, HEAD inspecionado `eb5e339fd0ef5da8f432760b23e07a62c6cf4988`, PR #12 draft. Consultas remotas exclusivamente a catálogo e contagens agregadas de Storage; nenhum registro individual exportado.

## Inventário observado

| Tabela pública | Bytes físicos | RLS |
|---|---:|---|
| estudo_admins | 24576 | ativa |
| estudo_bank_questions | 892928 | ativa |
| estudo_student_state_versions | 1400832 | ativa |
| estudo_student_states | 573440 | ativa |

17 colunas públicas; oito RPCs conforme schema consolidado e auditoria PR. Storage: zero buckets e zero objetos. Histórico remoto: 20261227010545 (gateway), 20261227010549 (histórico), 20261227100336 (integridade). UUIDs Auth são referências de estados, administradores e snapshots com exclusão em cascata. Preservar IDs, JSONB, revisões, timestamps, constraints, RLS, grants e funções. Não confundir retenção funcional de snapshots (30 dias/60 versões) com retenção de backup.

## Arquitetura candidata

Custo adicional zero sujeito a cotas. Exportação lógica consistente do PostgreSQL, incluindo dados Auth necessários e dados públicos no mesmo snapshot transacional; verificar compatibilidade de versões e procedimento oficial Supabase antes de implementar. Não restaurar schemas gerenciados indiscriminadamente. Inventariar configurações externas (Auth, SMTP, Worker, chaves) sem copiar segredos ao Git. Definir tratamento explícito de sessões, refresh tokens, MFA e tokens temporários; não reativar sessões antigas inadvertidamente. Storage futuro exige cópia de objetos separada.

Criptografar antes de transferência com age e chave pública; chave privada mantida offline e cópia de recuperação independente. SHA-256 do ciphertext e manifesto sem dados pessoais, verificação autenticada do conteúdo e teste de descriptografia. Destinos candidatos: Drive privado dedicado e cópia local protegida. Não armazenar dumps em GitHub, artifacts ou logs. Preferir execução local controlada inicialmente; automação remota apenas após revisão de credenciais e cotas. RPO alvo 24h, RTO alvo 4h; retenção candidata 7 diários, 4 semanais, 3 mensais, pré-migration 30 dias, sujeita a política de privacidade e validação. Falhas não devem apagar último backup válido.

## Gates de implementação e homologação

1. Confirmar documentação oficial e versões CLI/Postgres; definir escopo de Auth e estratégia consistente de exportação/restauração. Conferir três arquivos de migration e dependências.
2. Implementar scripts em QA, bloqueando destinos remotos no restore de teste; credenciais nunca em argumentos registrados, logs ou repositório. Usar somente dados sintéticos e stack descartável.
3. Testar exportação, criptografia, corrupção, restauração, comparação de dados e catálogo, login, isolamento A/B, privilégios admin, biblioteca, snapshots, RPCs, falha parcial e recuperação cronometrada. Testar dispositivos com revisões superiores às restauradas e fila offline; impedir perda silenciosa. Se necessário, desenhar mecanismo de geração de recuperação antes de liberar.
4. Validar destino privado, chave de recuperação, retenção, cotas, alertas e procedimento de restauração. Nenhum backup real antes de autorização específica. Nenhuma restauração remota, migration, merge ou publicação sem autorização específica.
5. Gate 5.3 permanece aberto até evidência de backup restaurável, recuperação SMTP hospedada e demais condições de PRE-IMPLANTACAO-5.3.md. Rollback específico da RPC não equivale a restauração integral.

## Limitações desta rodada

Inventário de catálogo realizado; comparação integral das migrations, documentação atual de dump, scripts, CI de backup, teste de restauração e configuração de armazenamento ainda pendentes. Nenhuma operação de escrita no Supabase. Nenhum dado pessoal exportado.
