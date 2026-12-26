# ESTUDO — Cloudflare Workers Static Assets + Supabase

Esta versão adapta a aplicação ESTUDO existente para uso multiusuário. O Cloudflare Workers Static Assets entrega a interface estática; o Supabase fornece autenticação, armazenamento compartilhado da biblioteca e sincronização dos dados pessoais.

## Estrutura do projeto

```text
ESTUDO_Cloudflare/
├── public/
│   ├── index.html          # aplicação ESTUDO adaptada
│   ├── config.js           # URL e chave pública do Supabase (preencher)
│   ├── config.example.js   # modelo de configuração
│   └── _headers            # cabeçalhos HTTP do site
├── supabase/
│   └── schema.sql          # tabelas, políticas RLS e funções RPC
├── wrangler.jsonc         # configuração de publicação dos arquivos estáticos
├── README.md
└── .gitignore
```

## O que foi preservado

- Interface ESTUDO, navegação, temas e layout atual.
- Modos Estudo e Prova, cronômetro, sessões em andamento e relatórios individuais.
- Histórico, comparador de sessões, desempenho, Caderno de Erros, SRS, calendário e planejamento.
- Importação de arquivos JSON para preparar sessões de estudo.
- Backup e restauração dos dados pessoais.
- Biblioteca compartilhada organizada por Material / Origem.

## O que foi adaptado

- Cadastro, login, logout e recuperação de senha por e-mail.
- Progresso associado à conta autenticada e sincronizado entre dispositivos.
- Cache local por usuário como contingência, separado do estado remoto.
- Controle de concorrência por revisão incremental: evita que uma sessão sobrescreva silenciosamente uma alteração mais recente feita em outro dispositivo.
- Biblioteca de questões centralizada no Supabase. Estudantes autenticados podem consultar o banco; apenas administradores podem publicar, editar, renomear materiais ou remover questões.
- Painel administrativo que publica no banco central diretamente, sem novo deploy do Cloudflare.
- Exportação da biblioteca compartilhada em JSON.
- Backups pessoais não carregam nem substituem a biblioteca central.
- A importação comum em “Resolver questões” prepara uma sessão e não publica questões para todos.
- A Administração aceita `{ "titulo": "...", "questoes": [...] }`, array de questões e backup integral legado com propriedade `bank`.

## 1. Criar o projeto Supabase

1. Crie um projeto no [Supabase Dashboard](https://supabase.com/dashboard).
2. No SQL Editor, execute integralmente `supabase/schema.sql`.
3. Em Project Settings → API, copie a Project URL e a chave pública publishable (ou anon).
4. Edite `public/config.js`:

```js
window.ESTUDO_CONFIG = {
  supabaseUrl: "https://SEU-PROJETO.supabase.co",
  supabaseAnonKey: "SUA_CHAVE_PUBLISHABLE_OU_ANON"
};
```

A chave publishable/anon é destinada ao cliente e depende das políticas RLS. **Nunca** coloque `service_role`, secret key, senha do banco ou outro segredo administrativo em `config.js`, HTML ou JavaScript público.

Referências: [Supabase Auth](https://supabase.com/docs/guides/auth), [Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security).

## 2. Configurar autenticação

No Supabase, em Authentication → URL Configuration:

- Configure Site URL para o endereço de produção do Cloudflare Workers (`workers.dev`).
- Inclua o endereço de produção e os domínios de preview utilizados em Redirect URLs.
- Configure o provedor de e-mail e a confirmação de cadastro, conforme a política desejada.

A tela de entrada permite criar conta, entrar e pedir redefinição de senha. Quando a confirmação de e-mail estiver habilitada, o usuário precisará confirmar o cadastro antes de entrar.

## 3. Publicar no Cloudflare Workers (Static Assets) com GitHub

Esta versão usa o fluxo atual de Workers Builds para publicar um site HTML estático. O arquivo `wrangler.jsonc` na raiz do repositório instrui o Wrangler a servir a pasta `public/` como ativos estáticos; não há código de Worker nem etapa de compilação.

1. Antes de publicar, edite `public/config.js` com a URL-base e a chave `sb_publishable_...` do Supabase. Não use a Secret key.
2. Envie o conteúdo desta pasta para a raiz do repositório GitHub `Estudo`, mantendo `wrangler.jsonc` na raiz e `public/` como subpasta.
3. No Cloudflare, em Workers & Pages, escolha **Create application → From Git repository** e selecione o repositório `paulodiasjr-prog/Estudo`.
4. Na tela **Set up your application**, use:
   - Project name: `estudo` (deve corresponder a `name` em `wrangler.jsonc`).
   - Build command: deixe em branco (não há compilação).
   - Deploy command: `npx wrangler deploy`.
   - Preview command: `npx wrangler preview` (padrão do Cloudflare).
   - Advanced settings → Path: `/`.
   - API token: selecione **Create new token** e dê um nome, por exemplo `estudo-workers-builds`. O Cloudflare cria automaticamente o token de build com as permissões necessárias.
   - Variable name / Variable value: deixe em branco; o ESTUDO não precisa de variáveis de build.
5. Clique em **Deploy**. O Cloudflare executará o Wrangler e publicará os arquivos de `public/`.
6. Após a implantação, copie o endereço `https://estudo.<seu-subdominio>.workers.dev` exibido no painel.
7. No Supabase, em Authentication → URL Configuration, defina esse endereço como Site URL e adicione-o também às Redirect URLs.

O arquivo `wrangler.jsonc` define `assets.directory` como `./public` e usa fallback de SPA para `index.html`. Para este projeto, o frontend é servido como arquivos estáticos; autenticação, dados e permissões permanecem no Supabase.

Documentação: [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/), [configuração de builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/) e [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/).

## 4. Criar a primeira conta administradora

1. Abra o site publicado e crie uma conta pelo formulário do ESTUDO.
2. Confirme o e-mail e entre pelo menos uma vez.
3. No Supabase, abra Authentication → Users e copie o UUID da conta.
4. No SQL Editor, execute:

```sql
insert into public.estudo_admins (user_id)
values ('COLE_AQUI_O_UUID_DA_CONTA')
on conflict (user_id) do nothing;
```

5. Saia e entre novamente no ESTUDO. A opção **Administração** aparecerá na navegação.

Para promover outro administrador, repita com o UUID correspondente. Para revogar a permissão:

```sql
delete from public.estudo_admins
where user_id = 'UUID_DA_CONTA';
```

A lista de administradores não é acessível pelo cliente. A concessão/revogação é feita no SQL Editor do projeto Supabase.

## 5. Usar o painel administrativo

1. Entre com a conta administradora e abra **Administração**.
2. Informe Material / Origem, se quiser substituir o título/origem existente.
3. Selecione um ou mais arquivos JSON ou cole o conteúdo no campo de texto.
4. Clique em **Validar e publicar**.
5. A publicação valida enunciado, cinco alternativas e gabarito A–E; duplicatas são ignoradas pelo enunciado normalizado.

Para editar ou excluir uma questão, abra Banco de questões e use a busca. Para renomear ou remover um material inteiro, use as ações na lista de materiais. Essas alterações gravam diretamente no Supabase e afetam todos os estudantes.

O botão **Exportar JSON** baixa uma cópia da biblioteca central. Faça backups administrativos periódicos antes de grandes importações ou exclusões.

A publicação de um lote é transacional: se uma validação ou permissão falhar, o lote não é publicado parcialmente.

## 6. Migrar do Google Apps Script antigo

Mantenha `Code.gs`, `appsscript.json` e o JSON antigo do Drive guardados como contingência; eles deixam de fazer parte do runtime novo. A aplicação adaptada não acessa `google.script.run`, `DriveApp` nem o Google Drive.

- Para migrar histórico, sessão ativa, SRS, calendário e preferências, exporte o backup antigo e restaure-o em Backup e dados na nova conta.
- Para migrar questões, entre como administrador e importe o JSON da biblioteca. O painel também reconhece um backup integral antigo que contenha um array `bank`: publicará apenas essas questões e ignorará histórico e demais dados pessoais.
- Se houver dúvidas sobre a origem, importe primeiro uma cópia de teste e confira a contagem e os materiais no painel. A importação de questões na tela Resolver não atualiza a biblioteca compartilhada.

As contas e o banco começam vazios até que o SQL seja executado, a conta administradora seja criada e os dados antigos sejam importados.

## 7. Dados pessoais e sincronização

- Cada estudante tem uma linha própria em `estudo_student_states`, protegida por RLS.
- Histórico, sessão ativa, SRS, calendário, tema e preferências são sincronizados na conta.
- `localStorage` guarda somente cache por usuário; não é a fonte principal.
- Ao abrir a conta em outro dispositivo, a aplicação carrega a última revisão salva na nuvem. Não há atualização instantânea em tempo real entre telas abertas: uma aba já aberta detecta conflito quando tenta salvar sobre uma revisão mais nova. Nesse caso, a sincronização é pausada e o usuário pode exportar o backup local e confirmar a recarga da revisão remota.
- O indicador no cabeçalho mostra o estado de sincronização. Saída com alterações ainda não confirmadas exige confirmação.
- Backups pessoais não incluem a biblioteca. O painel administrativo possui exportação própria do banco compartilhado.

## 8. Segurança e limites

- Execute `supabase/schema.sql` antes de colocar o site à disposição de estudantes.
- Apenas contas autenticadas podem ler a biblioteca. Cada estudante só pode ler/escrever a própria linha de progresso.
- Alterações na biblioteca são protegidas por RLS e pela função `is_estudo_admin()`; não confie apenas em esconder botões na interface.
- A chave pública no navegador não substitui as políticas do banco. Não publique credenciais privadas.
- O projeto ainda não está conectado a uma instância Supabase real. É necessário criar o projeto, executar o SQL e preencher `public/config.js` antes do primeiro acesso.
- O plano gratuito do Supabase tem cotas e política de pausa por inatividade; confira os [preços e limites atuais](https://supabase.com/pricing) antes de ampliar o público.

## 9. Testes desta adaptação

- `node --check` do JavaScript embutido: aprovado.
- IDs estáticos: 241, sem duplicados.
- Referências de runtime a `google.script.run`, `DriveApp`, `IS_GAS` e `pushToGas`: ausentes.
- O estado serializado para sincronização não inclui a biblioteca compartilhada.
- Testes automatizados de navegador com projeto Supabase real não foram executados: dependem das credenciais e da instância que serão configuradas pelo administrador.
