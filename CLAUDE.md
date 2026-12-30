# Orquesia

SaaS de gestão para agências de conteúdo. React 19 + TypeScript + Vite, dados
no Supabase, funções serverless na Vercel.

Este arquivo registra as decisões e as armadilhas que já custaram caro. Cada
item aqui existe porque um bug real passou por ele.

---

## Como rodar

```bash
bun install          # o lockfile é bun.lock; npm install também funciona
bun run dev          # http://localhost:5173 — só o front
bun run lint         # tsc --noEmit
bun run test         # vitest
bun run build
```

**As rotas `/api` não sobem com o Vite.** São funções serverless; o Vite serve
só o front, então upload, IA e e-mail falham com erro de rede em
`bun run dev`. Para testá-las:

```bash
vercel dev           # sobe front e /api juntos, lendo .env
```

A URL e a chave publicável do Supabase têm padrão embutido em
`src/lib/supabase.ts`, apontando para o projeto de produção. O app sobe sem
`.env` — e isso significa que **o banco local é o de produção**. Cliente
criado em desenvolvimento aparece no app publicado.

---

## Arquitetura

O navegador fala **direto** com o Supabase. Não há servidor de aplicação.

```
navegador ──► Supabase (Postgres + Auth)   ← RLS recorta por agência
    │
    └──────► /api/*  ← só o que precisa de segredo
```

Em `/api` fica exclusivamente o que não pode ir para o bundle: chave da IA,
credenciais do R2, chave do Resend, segredo do OAuth. Toda rota valida o JWT
do Supabase e **reconfere a permissão no banco** — nenhuma confia no que o
navegador afirma.

**As consultas não filtram por `workspace_id` de propósito.** Quem recorta é a
RLS. Filtrar no cliente daria a impressão de que a segurança mora lá.

**Mas a RLS recorta por pessoa, não por agência aberta** — e essa diferença é
um bug esperando acontecer. Quem participa de três agências recebe as linhas
das três em toda consulta, porque as três são dela. O estado guarda o conjunto
completo (`allX`, que é o que a persistência por diff precisa ver) e cada tela
recebe o recorte: `belongsToWorkspace` em `src/lib/workspaceScope.ts`.

`users` foi a única coleção que escapou disso, e ficou assim por meses.
Apareceu no seletor de "Quem está nesta peça": **nove nomes numa agência de
quatro pessoas**, com o mesmo nome repetido três vezes — uma linha por agência
da mesma pessoa. Não é vazamento (é nome e avatar de quem divide uma agência
com você), é a tela afirmando que aquelas pessoas são a equipe daqui — e
atribuir ali gravaria em `jobs.responsaveis` o id de alguém que não é da
agência da peça, que a tela do colega mostraria como "Fora da equipe" sem
explicar por quê.

A guarda de `tests/workspaceScope.test.ts` **deriva** a lista: todo
`const [allX, setX] = useState` do contexto precisa de um
`allX.filter(belongsToWorkspace)`. Coleção nova sem recorte reprova sem ninguém
editar o teste.

### O aviso de falha era apagado pelo commit que o causava

Esta é a razão de **todo** bug de gravação silenciosa deste arquivo ter
passado despercebido, e ela vale mais que qualquer um deles isolado.

A fila de gravação sempre capturou o erro e acendeu uma faixa no topo da tela.
O que faltava é que as dez coleções dividem a fila e dividiam **um**
`syncState`. `createJob` mexe em duas delas no mesmo render:

```
setAllJobs(...)    → insert em `jobs`           falha  → faixa acende
logActivity(...)   → insert em `activity_logs`  passa  → faixa APAGA
```

A fila é sequencial e `activityLogs` vem depois de `jobs`, então o `'saved'`
do log chegava milissegundos depois do `'error'` do conteúdo. **O registro de
"Criou o conteúdo" era exatamente o que apagava o aviso de que o conteúdo não
foi criado.**

Os números de produção fecham com isso: numa tarde, **dez** linhas
`Criou o conteúdo` em `activity_logs` e **uma** em `jobs`, sem ninguém ver
erro nenhum. O `feed_story` que o banco recusava, a bandeira que descartava a
edição seguinte e o canal que não entrava na fila — os três só ficaram caros
porque o aviso não sobrevivia ao próprio commit.

`src/lib/errosDeGravacao.ts` guarda um erro **por origem**, e a saída
antecipada de `deuCerto` é a correção inteira: quem não tinha erro não tem o
que limpar, e com outra origem em aberto não pode silenciar o aviso dela.

**A lógica mora fora do componente porque assim ela é exercitada, não
descrita.** `tests/erros-de-gravacao.test.ts` reproduz o caso do `createJob`
com o painel de verdade — e foi conferido ao contrário, com o `erros.clear()`
de volta: três asserções reprovam. As quatro guardas da bandeira booleana
passavam enquanto o produto perdia dado, porque descreviam o mecanismo;
guarda que descreve o mecanismo aprova qualquer mecanismo com aquela forma.

**E a faixa diz a consequência antes do motivo.** Ela mostrava só
`syncError`, que numa recusa do Postgres é a mensagem crua — em inglês,
nomeando uma constraint (`violates check constraint "jobs_format_check"`).
Quem lê isso não conclui "meu conteúdo não foi salvo"; conclui que teve um
soluço técnico, e a tela continua mostrando a peça, porque a pintura vem
antes da resposta do banco. Agora ela abre dizendo que a alteração não chegou
ao banco e que vale recarregar para ver o que está gravado — com o detalhe
técnico embaixo, menor, que é o que torna o relato acionável.

### Persistência derivada de diff

`src/context/PostfyContext.tsx` tem dezenas de mutações no formato
`setAllX(prev => ...)`. Em vez de reescrever cada uma para chamar o banco,
`useColecaoSincronizada` compara o estado anterior com o novo e deriva os
inserts, updates e deletes.

Consequência: **qualquer mutação nova é persistida sem precisar lembrar de
nada** — e qualquer erro na camada de diff some com o dado em silêncio, porque
a tela já mostrou o resultado antes de o banco responder.

---

## Armadilhas

Onze regras. Todas vieram de bugs que chegaram a produção.

### 0. Import relativo em `api/` precisa da extensão `.js`

```ts
import { json } from './_lib/auth.js';   // ✅
// import { json } from './_lib/auth';   // ❌ derruba a função inteira
```

O `package.json` tem `"type": "module"`, então o Node carrega as funções como
ESM — e **em ESM a extensão é obrigatória no import relativo**. Sem ela o
módulo nem carrega: `ERR_MODULE_NOT_FOUND`, a função morre antes da primeira
linha, e a Vercel devolve `FUNCTION_INVOCATION_FAILED` — 500 sem corpo, sem
stack.

Foi isto que derrubou **todas** as rotas `/api` desde o primeiro dia, e custou
quatro rodadas de diagnóstico. O que torna a armadilha cara é que nenhuma
ferramenta local reclama: o TypeScript resolve `./x.js` para `./x.ts`, o
vitest usa a resolução do Vite, e o `vite build` nem olha para `api/`. Tudo
verde, produção morta.

O TypeScript aceita a extensão `.js` apontando para um arquivo `.ts` — é a
convenção do NodeNext e funciona nos dois lados.

Protegido por `tests/rotas-api.test.ts`.

### 1. Rota `/api` exporta um handler `(req, res)` pelo adaptador

```ts
async function handler(request: Request): Promise<Response> { ... }
export const POST = handler;      // para os testes chamarem direto
export default rota(handler);     // ✅ o que a Vercel executa
```

Escrevemos as rotas com `Request`/`Response`, que é o formato bom de testar.
Mas **a Vercel decide a assinatura inspecionando o formato do export, e essa
regra muda entre versões do builder** — e a versão que roda na nuvem não é a
do `package.json`, então não dá para fixá-la.

Isso quebrou duas vezes, com o mesmo sintoma:

1. `export default` com assinatura Web → tratado como handler do Node, chamado
   com `(req, res)`; `request.headers.get(...)` estoura num `IncomingMessage`
   e a função morre antes de responder.
2. `export const POST` sem default → reconhecido pelos builders novos,
   ignorado pelos antigos, que procuram só o default. Sem handler, crash de
   novo.

O adaptador em `api/_lib/rota.ts` sai desse jogo: exporta o formato que
**toda** versão entende e converte para Web por dentro. A detecção deixa de
importar.

O sintoma, das duas vezes: `FUNCTION_INVOCATION_FAILED` na URL, e
`"Falha na requisição (500)"` no app — que só aparece quando a resposta não é
JSON. Todos os nossos erros são JSON, então esse texto significa **crash**,
não erro tratado.

O adaptador também precisa ler o corpo de `req.body`, e não do stream: a
Vercel entrega handlers `(req, res)` com o corpo **já consumido e parseado**.
Montar o Request a partir do stream esgotado produz um corpo que nunca
termina — `request.json()` espera para sempre, a função não responde, não
estoura e não gera log. O sintoma é a requisição pendurada: foi assim que o
upload ficou parado em 0%, e as rotas GET esconderam o problema porque não
têm corpo para ler.

Protegido por `tests/rotas-api.test.ts`, que chama o default como a Vercel
chama — inclusive com corpo já parseado — e exige que ele escreva uma
resposta.

### 2. Id gerado no cliente tem que ser uuid

```ts
import { novoId } from './lib/sincronizacao';
id: novoId(),              // ✅
// id: `job-${Date.now()}`  // ❌ o Postgres recusa a linha inteira
```

Toda tabela usa `id uuid primary key`. Um id fora desse formato faz o insert
falhar com `invalid input syntax for type uuid` — e como a persistência roda
em segundo plano, **a tela segue mostrando o item que nunca foi salvo**.

`criarRepositorio.criar` manda o `id` junto no insert. Sem isso o Postgres
gera outro, a tela guarda o antigo, e a cada recarga o app não reconhece as
linhas e insere tudo de novo: um cliente virou 76 assim.

Protegido por `tests/ids.test.ts`, que varre o `src` atrás do padrão antigo.

### 3. Gravação entre tabelas segue a ordem de dependência

Uma ação pode tocar duas coleções ligadas por chave estrangeira — converter
lead em cliente cria o cliente e o contrato no mesmo render. As gravações
passam por uma fila única (`filaDeGravacao`), na ordem em que os hooks
`useColecaoSincronizada` são declarados.

**Reordenar esses hooks quebra isso sem nenhum sintoma imediato**: o filho é
gravado antes do pai, o Postgres recusa com `23503` e ninguém repete.

Protegido por `tests/ordem-de-gravacao.test.ts`.

### 4. Nada de dado da aplicação no navegador

Sem `localStorage` para dado de agência. Ele existia como cache e cobrou caro:
um cliente com logo em base64 ocupou 4,8 MB e estourou a cota. Pior que o
aviso era o efeito silencioso — parte do estado ficava só ali, e o que a tela
mostrava dependia de qual máquina abriu.

Preferências (tema, última agência) ficam em `user_settings`, com RLS por
linha. A sessão do Supabase Auth continua no `localStorage`: é o que mantém o
login entre reloads, e não é dado de agência.

Protegido pelo teste de guarda em `tests/ids.test.ts`, com essa exceção
escrita.

### 5. Arquivo vai para o R2, nunca para dentro do registro — e o bucket precisa de CORS

Sem `readAsDataURL`. Use `arquivosApi.enviar`, que pede URL pré-assinada e
manda o binário do navegador direto para o R2.

Sem armazenamento configurado, **não caia de volta no base64** — era ele o
problema. A tela oferece colar a URL.

O bucket precisa de **política de CORS**, e isso não é opcional: o PUT parte
do navegador, então sem a origem liberada ele é bloqueado antes de sair e a
barra trava em 0% — sem erro no console da função, porque a função nem é
chamada. O bucket `orquesia-midia` estava sem nenhuma regra, e foi essa a
causa da primeira falha de upload em produção. Ver `.env.example`.

### 6. `vercel.json` não é validado pelo CI

O CI roda `tsc`, testes e `vite build`. **Nenhum deles olha o `vercel.json`**,
que só é validado no deploy de verdade.

Já passou um cron de 5 minutos com o CI verde: contas Hobby da Vercel só
aceitam cron diário, e isso derruba o deploy inteiro. Por isso o agendamento
da fila de publicação nunca morou no `vercel.json` — ele mora no `pg_cron`,
dentro do Postgres (ver **O agendador mora no banco**, abaixo).

O `rewrite` para `/index.html` também mora ali, e é **ele** que faz o F5
funcionar fora da raiz: agora que cada menu tem URL própria, sem o rewrite
recarregar em `/calendario` devolve 404 da Vercel antes de o app existir. O
padrão exclui `/api/` de propósito — engolir esse prefixo faria toda função
serverless devolver HTML.

A **ordem** dos rewrites também é regra: a Vercel avalia de cima para baixo e
para no primeiro que casa, e o coringa `/((?!api/).*)` casa com tudo. Se ele
subir, `/robots.txt` e o desvio dos robôs de prévia de link (por `user-agent`,
para `/api/seo`) deixam de existir — sem erro nenhum, só voltam a servir o
`index.html`.

**E o plano Hobby aceita 12 funções serverless por deploy.** Passar disso não
dá erro de código: `tsc`, vitest e `vite build` ficam verdes — nenhum deles
conta arquivos em `api/` — e **o deploy inteiro falha**, com a produção presa
na versão anterior. A branch da lixeira ficou quatro deploys sem subir por
causa de duas rotas novas, que levaram o total a 14.

Rota nova, portanto, significa **juntar duas que já existem**. Foi o que
aconteceu com a exclusão imediata de agência: virou um modo de
`api/expurgar-lixeira.ts` (GET com o segredo do cron varre; POST com sessão de
admin apaga uma), porque as duas já chamavam a mesma `apagarAgenciaDeVez`. E
foi por isso que a sonda `api/ping.ts` saiu — ela não fazia parte do produto,
e o slot dela era a diferença entre subir e não subir.

`tests/rotas.test.ts` lê o `vercel.json` e confere as quatro coisas — inclusive
que o padrão do desvio casa com `facebookexternalhit` e **não** casa com Chrome
ou Safari — e conta as funções em `api/`. É a única guarda que existe para
esse arquivo e para o limite do plano.

Mudança nesse arquivo merece desconfiança dobrada — CI verde ali não
significa nada.

### 7. Helper de RLS no schema `private` mantém o EXECUTE padrão

```sql
create function private.eh_admin_da_plataforma() ... security definer;
grant execute on function private.eh_admin_da_plataforma() to public;  -- ✅
-- revoke all on function ... from authenticated;                       -- ❌
```

A policy resolve a função pelo OID, mas o privilégio de execução é conferido
**em tempo de execução, como o usuário da sessão**. Revogar o `EXECUTE` faz
toda leitura da tabela protegida falhar com `42501`.

Quem impede a chamada direta é o schema `private` não conceder `USAGE` — e o
PostgREST só expõe `public`.

---

### 8. Quem chega por convite já tem agência

`garantirAgencia()` cria a agência de quem não tem nenhuma. No fluxo de
convite isso é errado: a agência é a de quem convidou.

```ts
cadastrar({ ..., criarAgenciaPropria: false });   // ✅ na tela de convite
```

O convidado ficava em duas agências e entrava na própria, vazia. **No banco a
diferença entre as duas linhas foi de 129 ms** — a agência nasceu antes do
vínculo, e a escolha da agência inicial era `membros[0]` de uma consulta sem
`order`, que o Postgres não promete.

O sintoma engana dos dois lados: para quem convidou, o convite parece não ter
funcionado; para o convidado, o sistema parece vazio. As duas chamadas
funcionam — só estão na ordem errada.

Só a correção na tela não cobre tudo. Com confirmação de e-mail ligada o
cadastro não abre sessão, e a criação automática dispara depois, no login
normal. Por isso `garantirAgencia` também pergunta ao banco
(`tenho_convite_pendente()`, `security definer` porque a RLS de `invites` só
deixa owner/admin ler).

Protegido por `tests/convite.test.ts`.

---

### 9. Tela não afirma o que não mediu

O Financeiro do SaaS calculava `MRR = agências × R$ 197` — contando toda
agência criada, inclusive as em teste —, projetava o ARR em cima disso, e
trazia `100% adimplentes`, `+18,4% este mês` e `Ticket Médio R$ 197,00` como
texto fixo. Embaixo, quatro "transações" de agências que nunca existiram na
base: Vanguarda Social, Pixel Mídia, Creative Hub.

**No dia em que isso foi encontrado eram três agências, todas em teste, R$ 0,00
de receita. A tela dizia R$ 591,00.**

Não existe assinatura da agência com o SaaS nem registro de cobrança no banco
— `plans` é outra coisa, é o catálogo que cada agência monta para os clientes
dela. Sem esses dados, qualquer número ali é chute.

Número inventado em tela financeira é pior que tela vazia: ele é usado para
decidir. Enquanto o dado não existir, a tela mostra o que o banco sabe e
**diz o que falta, com nome** — a mesma regra da aba Integrações.

Protegido por `tests/telas-honestas.test.ts`, que varre `src/components`
depois de remover os comentários: o projeto registra o bug nos comentários, e
sem essa limpeza a guarda acusaria a própria memória do bug.

---

### 8.1 Hook depois do `return null` derruba o app inteiro

```tsx
const [aberto, setAberto] = useState(false);   // ✅ todos aqui em cima
if (!isOpen) return null;
// const [texto, setTexto] = useState('');     // ❌ erro #310, tela branca
```

O React exige a **mesma lista de hooks em toda renderização**. Um componente
que faz `if (!isOpen) return null;` e declara `useState` depois disso roda
dois conjuntos diferentes — poucos com a modal fechada, todos quando ela abre
— e o React não degrada: derruba a árvore com `Rendered more hooks than
during the previous render`, que em produção chega minificado como
**`Minified React error #310`**, na tela de erro genérica.

O que torna a armadilha cara é que **nada local acusa**: `tsc` não sabe o que
é hook, o vitest não monta componente, e o `vite build` compila feliz. É a
mesma família da armadilha 0 — tudo verde, produção morta. O projeto não roda
eslint (`bun run lint` é `tsc --noEmit`), então a regra
`react-hooks/rules-of-hooks`, que pegaria isso de graça, não existe aqui.

Só acontece quando o componente **fica montado** com a prop falsa. Se o pai
escreve `{aberto && <Modal/>}`, ele monta e desmonta, e a contagem nunca
diverge. Escrevendo `<Modal isOpen={aberto}/>`, que é o padrão aqui, diverge
sempre. Foi assim nos dois casos que existiram: o botão de teste da
publicação em `CreateJobModal`, e o `useState(defaultMessage)` do
`WhatsAppShareModal` — este último quebrava "compartilhar no WhatsApp" desde
que foi escrito, e ninguém tinha percebido. (Aquele arquivo não existe mais:
virou a aba Compartilhamento, e deixar de ser modal com `isOpen` tirou a
armadilha da raiz, em vez de contorná-la.)

A ordem certa é sempre a mesma: **todos os hooks no topo, antes de qualquer
`return`**. Quando o valor inicial depende de algo que só existe depois da
guarda, o estado nasce vazio e um `useEffect` o preenche — que também
conserta o valor velho preso do `useState(x)`, lido só na primeira
renderização.

Protegido por `tests/hooks-antes-do-return.test.ts`.

---

### 8.2 Toda data é do fuso da **agência**, nunca do dispositivo

`workspaces.timezone` ficou desde a primeira migração **sem ninguém ler** —
aparecia como rótulo em duas telas e nada mais. É a mesma classe do
`trial_ends_at`: coluna que parece uma regra e não é.

O que segurava era um acidente. `datetime-local` interpreta no fuso do
navegador, `toLocaleString` também, e a grade do calendário comparava
`getDate()` dos dois lados — tudo no fuso do dispositivo, e portanto coerente
**desde que uma pessoa só, num aparelho só, agende e leia**. Quebra em três
casos que existem:

- membro da equipe em outro estado vê horário diferente do colega, no mesmo
  post;
- o **portal do cliente** formata no fuso do aparelho *dele*: "sai às 10:00"
  vira 11:00 para um cliente em Brasília;
- celular com fuso automático errado agenda errado, sem aviso nenhum.

`src/lib/fusoHorario.ts` guarda o fuso num lugar só, definido **durante a
renderização** do contexto (efeito seria tarde: a primeira pintura após trocar
de agência mostraria o fuso anterior). Os formatadores de `utils.ts` o aplicam
por padrão.

**O padrão é por omissão, e isso é a decisão central.** São 72 pontos que
mostram data, em 26 arquivos; exigir o fuso em cada chamada garantiria
esquecer algum, e esquecer aqui **não quebra nada visível** — mostra o horário
errado com cara de certo. Mesma lógica da persistência derivada de diff: o
caminho certo é o que não exige lembrar de nada.

Três detalhes que custaram tempo:

- **`new Date(':00Z')` devolve 1º de janeiro de 2000**, não data inválida. O
  V8 é permissivo aqui, então `deParedeParaUtc` confere o formato com regex
  **antes** de o `Date` ver o texto — um campo vazio viraria um agendamento em
  2000, que o cron publicaria na primeira passada por já estar vencido.
- **A casinha do calendário é rótulo, não instante.** Ela nasce de
  `new Date(ano, mes, dia)`, meia-noite local; convertê-la pelo fuso a moveria
  um dia. Por isso `chaveDoDia` sai dos números da grade, e quem é convertido
  é o conteúdo.
- **O teste de `descreverBuild` não testava nada disso.** Ele criava a data no
  fuso do runner e conferia a saída no mesmo fuso: os dois lados se
  cancelavam, e ele passava em qualquer máquina sem nunca afirmar em que fuso
  o rodapé deveria estar. Agora o fuso vai explícito em toda asserção.

E a tela de `Configurações → Preferências` **mentia**: o botão de salvar era
`setSaved(true)` e mais nada, seguido de "Preferências salvas com sucesso!".
Nenhuma chamada ao banco. Quatro campos saíram junto — idioma, prazo de
auto-aprovação, prazo padrão de entrega e os dois alertas —, porque nenhum
tinha efeito em lugar nenhum. Campo que não faz nada é pior que campo ausente:
ele é configurado, e a pessoa passa a contar com o que ele promete.

Protegido por `tests/fuso-horario.test.ts`, que reprova qualquer `toLocale*`
de data sem fuso em `src` — depois de remover os comentários, senão a guarda
acusaria a própria memória do bug.

---

### 9.1 O navegador enfileira, o cron envia

O e-mail automático saía do navegador (`emailApi.disparar`) logo depois de a
mudança estar gravada. Fechar a aba no mesmo segundo interrompia o envio: o
conteúdo ficava aprovado e o aviso não saía, sem erro em lugar nenhum.

Agora `dispararAutomacoes` só faz um insert em `email_queue` — que acaba
antes de a aba fechar — e quem envia é `api/publicar.ts`, a mesma rota que o
agendador chama de 5 em 5 minutos. Três tentativas por item; depois disso
fica em `falhou` com o motivo à vista, em vez de ser retentado para sempre.

Note que o e-mail depende do agendador, então **tudo o que atrasa a
publicação atrasa o aviso junto** — foi o que aconteceu enquanto o cron
morava no GitHub Actions (ver a seção do agendador, abaixo).

**O destinatário é congelado no insert.** O modelo diz "cliente" ou
"agência", e quando é a agência o destino é quem está na sessão — o cron não
tem sessão para perguntar isso depois.

Duas coisas que parecem detalhe e não são:

- A tela diz **"e-mail na fila"**, não "enviado". Quem envia é o cron, daqui
  a alguns minutos, e um endereço inválido só se revela lá.
- O **webhook continua saindo do navegador**: ele é ida e volta que a tela
  mostra na hora ("destino respondeu 200"). Enfileirá-lo trocaria uma
  resposta útil por um "na fila" que não diz nada.

`email_queue` não tem política de UPDATE para sessão autenticada, de
propósito: quem marca como enviado é o cron, com a chave de serviço. Uma
política aqui deixaria o navegador afirmar que enviou o que nunca saiu.

A rota `api/send-email.ts` deixou de existir — o corpo dela virou
`api/_lib/emails.ts`, chamável dos dois lados. Isso também devolveu um slot
de função, que é o que o Stripe ocupou (ver armadilha 6).

---

### 9.2 O aviso ao cliente tem dois modos, e o motor é quem decide

Dez peças enviadas na segunda-feira viravam dez e-mails em quinze minutos. O
efeito não é o cliente ficar bem informado — é ele parar de abrir todos, e aí
o aviso que importa se perde junto.

`workspaces.notificacao_aprovacao` escolhe entre `cada` (o de sempre, e o
padrão) e `lote`. No modo de lote **nenhum e-mail automático sai**; quem
avisa é a agência, pelo botão "Aprovação em massa" no quadro.

**A checagem mora em `enfileirarEmail`, não nas telas.** O evento
`conteudo_aguardando_aprovacao` é disparado de vários lugares — o seletor do
card, o detalhe do conteúdo, o botão da modal —, e filtrar em cada um
garantiria esquecer um. Esquecer aqui é o pior caso: o cliente recebe os dois
avisos, e a preferência vira enfeite.

`email_queue` passou a aceitar uma linha que fala de **vários** conteúdos:
`job_id` deixou de ser obrigatório, e entraram `client_id` e `quantidade`. O
check `job_id is not null or client_id is not null` é o que impede a linha
órfã — sem ele, uma linha sem os dois só revelaria o problema na hora de
enviar, tarde demais.

**A contagem é congelada no insert**, pela mesma razão que o destinatário já
era: o cron envia minutos depois, e o número de "depois" já seria outro se
alguém aprovasse no meio-tempo.

O botão exige **um cliente escolhido** no filtro. Com "todos", o lote
misturaria clientes e o aviso iria para quem não deveria ver o conteúdo dos
outros.

Protegido por `tests/fluxo-de-aprovacao.test.ts`.

---

### 10. No portal não há sessão — logo, não há persistência por diff

`useColecaoSincronizada` sai cedo quando `isAuthenticated` é falso. **Toda
mutação feita de dentro do Portal do Cliente morre no estado da aba**: a tela
mostra o resultado, o banco nunca é chamado, e o F5 apaga tudo sem erro
nenhum. Foi assim que o envio de material do cliente ficou decorativo por
meses — a galeria exibia o arquivo, `client_materials` não tinha a linha.

Quem grava ali é RPC `security definer`, com o token da sessão como
credencial:

```ts
if (noPortal) { void gravarClienteNoPortal({ passwords: proximas }); return; }
```

`noPortal` (`portalToken && !isAuthenticated`) fica no contexto, num lugar só.
Mutação nova que o portal possa disparar precisa do desvio — ou volta a ser
uma tela que mente sobre o que gravou.

E o recorte por papel é do **banco**, não da tela: `portal_dados` não devolve
`passwords`, `invoices`, `briefing` nem `files` para o aprovador. Esconder aba
com o dado já no navegador seria a armadilha 9 outra vez. `portal_token`
também não sai mais de lá, para papel nenhum — e `annotations` e `notes`
acompanham, pela mesma regra e para papel nenhum: é o que a agência escreve
*sobre* o cliente, lido pelo próprio cliente.

**A função responde com `to_jsonb(cliente)`, que é a linha inteira.** Coluna
nova, portanto, nasce visível no portal sem ninguém ter decidido isso — foi
assim que `passwords`, `invoices` e `briefing` saíram na primeira versão. Toda
coluna acrescentada a `clients` passa por esta decisão, e a subtração que vale
para todos os papéis vai **antes** do `if usuario.role`: dentro dele, ela
poupa só quem não é editor, e o editor é o cliente.

Protegido por `tests/usuarios-do-cliente.test.ts`, que lê a migração depois de
remover os comentários e confere o recorte, o papel em cada escrita, os
`grant ... to anon` e que cada `supabase.rpc` do portal aponta para função que
existe — nome de RPC é string, e um erro de digitação só aparece na frente do
cliente. `tests/anotacoes-do-cliente.test.ts` cobre a parte que envelhece
sozinha: `portal_dados` é redefinida por `create or replace` em mais de uma
migração, e ler a primeira que aparecer afirmaria o recorte de uma versão que
o banco já não tem — a guarda toma a **última** pelo nome do arquivo.

### 10.1 O que o cliente faz no portal não chegava à agência por e-mail

O painel sempre recebeu: `portal_aprovar`, `portal_pedir_ajuste`,
`portal_comentar` e `portal_enviar_material` gravam em `notifications` desde
que existem. **O e-mail nunca saiu**, e não foi esquecimento — é a armadilha
10 num degrau acima.

Quem enfileira e-mail é `dispararAutomacoes`, que roda no navegador **com
sessão**, e `email_queue` só aceita insert de membro da agência. No portal não
há sessão. Então a ação do cliente morria no painel, enquanto a tela de
Automações oferecia o gatilho *"quando o cliente aprova um conteúdo"* — que só
disparava quando a **agência** mudava o status na própria tela. Rótulo que
descreve o que não acontece é a família do `trial_ends_at`, agora no motor de
automações.

Quem enfileira agora é `private.enfileirar_email_do_portal`, chamada pelas
RPCs. Três decisões:

- **Isso é uma segunda resposta para "este e-mail sai?", e é deliberado.** O
  lado do navegador pergunta às `automations`; este pergunta ao modelo
  (`email_templates.ativo`). Se o portal também exigisse regra de automação,
  **nada sairia por padrão** — não há automação semeada em agência nenhuma —, e
  a agência concluiria que o aviso não funciona.
- **A preferência é conferida no enfileirar, nunca em quem dispara.** O evento
  sai de três funções, e filtrar em cada uma garante esquecer uma. Esquecer
  aqui é o pior caso: a agência desliga na tela e continua recebendo, e a chave
  vira enfeite. É a mesma razão de `notificacao_aprovacao` morar em
  `enfileirarEmail`.
- **O destinatário é o dono e os admins ativos**, resolvido por
  `private.destinatarios_da_agencia` — `auth.users` não é legível por sessão
  nenhuma, e uma coluna `email` em `workspace_members` envelheceria em silêncio
  no dia em que alguém trocasse o endereço da conta.

**"Abriu o portal" não pode se apoiar no login**: a sessão do portal dura 30
dias, então a agência saberia de uma visita por mês. E não pode se apoiar em
`portal_dados`, que é `stable` e não escreve. Por isso existe
`portal_registrar_acesso`, chamada uma vez por abertura do portal — do
contexto, não da `ClientPortalView`, onde qualquer remontagem viraria um aviso
novo.

**Não há janela de silêncio, e isso foi escolhido sabendo do risco.** Cada
visita rende um aviso × cada admin; o precedente está na seção 9.2, onde dez
peças viraram dez e-mails e o efeito foi o cliente parar de abrir todos. As
saídas existem e estão em `Configurações → Preferências`
(`workspaces.avisar_acesso_do_portal` e `avisar_acoes_do_cliente`, as duas
ligadas por padrão) e em `Admin → E-mails`, pelo modelo. Se virar ruído, a
janela entra em `portal_registrar_acesso`, num lugar só.

`ultimo_acesso` passou a ser carimbado a cada visita, e **antes** da chave: ele
não é aviso, é o fato. Ele só marcava o login, então a ficha dizia "último
acesso há 29 dias" de quem entrava todo dia — uma data verdadeira medindo a
coisa errada.

#### O sino não era tempo real, e o popover afirmava que era

`Notificações da Agência` trazia o texto fixo **"Tempo Real"** e não havia
assinatura nem sondagem: as notificações vinham na carga inicial e só. Como
tudo o que o cliente faz é gravado por RPC no servidor, **nada disso chegava a
uma aba já aberta** — quem deixasse o Orquesia aberto a manhã inteira não via
nada até o F5, com a tela dizendo o contrário. Armadilha 9 dentro do painel de
avisos.

A sondagem é de um minuto, com o padrão do `AvisoDeAtualizacao`: intervalo
**e** volta do foco, porque o navegador estrangula timer de aba em segundo
plano, que é onde essa aba passa o dia.

Não é Realtime do Supabase de propósito: ele depende de a tabela estar na
publicação do projeto, que é um botão fora deste repositório — dependência que
ninguém vê quebrar é como o agendador do GitHub Actions morreu por 52 horas
sem sintoma.

As linhas que a sondagem traz entram pelo `marcarComoVindoDoBanco`, e **só as
que faltam**: sem a marca o diff tentaria gravá-las de volta, e reaproveitar as
que já estão no estado desfaria o "lida" de quem acabou de clicar no sino.

Protegido por `tests/avisos-do-portal.test.ts`. A guarda das duas listas
fechadas existe por um erro cometido escrevendo a própria migração: recriar o
`check` de `email_queue.evento` é **reescrever a lista inteira**, e a primeira
versão saiu sem `lote_aguardando_aprovacao`. Esquecer um valor que já existe é
pior que esquecer o novo — o `add constraint` valida as linhas gravadas, então
a migração falharia na agência que já usou o lote, ou passaria limpa e
derrubaria o próximo aviso em massa.


---

---

## Performance: o gargalo é o que se carrega, não o que se guarda

`carregarTudo` puxava a agência **inteira** em toda sessão — todos os jobs,
logs, notificações, materiais e apontamentos, sem limite e sem paginação. Com
100 jobs é instantâneo; com 5.000 o login demora segundos e **cada edição**
passa pelo `diferenciar()`, que faz um `JSON.stringify` por linha.

O que torna isso perigoso é que não dependia de a agência crescer. Nada era
arquivado, então toda agência caminhava para lá só pelo tempo de uso.

**A regra que substitui isso: trabalho aberto sempre vem; trabalho concluído
só o recente.** Uma agência com três anos tem dezenas de jobs abertos e
milhares de publicados, e são os abertos que a tela precisa para funcionar.
`DIAS_DE_HISTORICO = 90` em `src/lib/db.ts`.

Clientes, leads, propostas e contratos continuam vindo inteiros, de
propósito: são limitados pelo tamanho do negócio, não pelo tempo. Paginá-los
quebraria o seletor de cliente e o funil sem ganho nenhum.

### O que sai da janela é buscado sob demanda — e vem **marcado**

Calendário navegando para trás e relatório de período longo chamam
`garantirJobsDoPeriodo`, que busca o que falta e junta ao estado.

Essas linhas precisam ser invisíveis para o diff: sem isso o
`useColecaoSincronizada` as vê como inserção e tenta **gravar de volta tudo
que acabou de ler** — a chave primária recusaria uma a uma, em silêncio,
dentro da fila. É a mesma razão de a carga inicial marcar as dela.

#### A bandeira booleana era o bug, não a solução

O que existia aqui era um `aplicandoCargaDoBanco.current = true`: uma bandeira
global que dizia "pule este commit inteiro", baixada por um efeito **sem lista
de dependências** — ou seja, no próximo render que acontecesse.

```ts
aplicandoCargaDoBanco.current = true;          // ❌ antes do updater
setAllJobs((atuais) => {
  const novos = encontrados.filter((j) => !conhecidos.has(j.id));
  return novos.length > 0 ? [...atuais, ...novos] : atuais;   // ← mesma referência
});
```

**Quando não há linha nova, o updater devolve `atuais` — a mesma referência —
e o React desiste do render.** Sem render, o efeito que baixa a bandeira não
roda. Ela fica erguida, esperando um commit que não vem.

E aí a próxima edição de verdade é **descartada**, porque o efeito pula a
gravação *e ainda avança `anterior.current`*:

```ts
const antes = anterior.current;
anterior.current = linhas;          // ← avança sempre
if (aplicandoCargaDoBanco.current) return;   // ← e só então desiste
```

Avançado o ponteiro, aquela mudança nunca mais entra num diff. Não há erro,
não há repetição, não há sintoma: **a tela mostra o valor novo e o banco fica
com o velho**, até o F5. Foi assim que uma data editada de 12 para 14 voltou a
12, e que uma ideia recém-criada não chegou ao banco — dois relatos, uma causa.

**A correção é recortar por linha, não por commit.** `idsVindosDoBanco` guarda
os ids que acabaram de ser lidos, e o efeito remove **só esses** das inserções:

```ts
const d = diferenciar(antes, linhas);
const doBanco = idsVindosDoBanco.current[nome];
if (doBanco?.size) {
  d.inseridos = d.inseridos.filter((l) => !doBanco.has(l.id));
  doBanco.clear();
}
```

Só `inseridos` precisa do filtro, e isso é o que torna a correção correta:
linha vinda do banco é **nova** para o diff, enquanto a edição do usuário
sobre uma linha que já existia cai em `atualizados` e passa. Uma carga e uma
edição no mesmo commit deixam de se atrapalhar — o caso que a bandeira também
errava, e que ninguém tinha notado.

A marca é feita **dentro do updater**, depois da saída que devolve `atuais`:
fora dele ela valeria mesmo quando o estado não muda, e ficaria pendurada
exatamente como a bandeira ficava.

**As quatro guardas que existiam aqui passavam.** Elas exigiam que a bandeira
fosse levantada antes do `setAll`, baixada depois das coleções e testada no
efeito — descreviam o mecanismo com precisão, e o mecanismo perdia dado. Agora
elas exercitam a decisão com o `diferenciar` de verdade: carga não vira
insert, edição vira update, e as duas juntas num lote continuam valendo as
duas. Guarda que descreve o mecanismo aprova qualquer mecanismo com aquela
forma.

### Cache: quase nenhum, e não no navegador

O estado em memória do React já é o cache da sessão. A armadilha 4 proíbe
`localStorage` para dado de agência, e o ganho de guardar mais é pequeno
perto do de carregar menos — foi por isso que a resposta aqui foi janela, e
não cache.

Dois lugares onde ele vale, e são os dois que já existem:

- **`carregarAparencia()`** é memoizada por sessão. É a consulta mais chamada
  do produto — entrada, cadastro e porta do portal são anônimas e a leem em
  toda abertura — e devolve uma linha que muda quando o dono mexe no Design.
  `esquecerAparencia()` limpa depois de salvar, senão quem trocou o logo
  continuaria vendo o antigo.
- **`api/seo.ts`** responde com `cache-control: public, max-age=300`, para o
  robô de prévia não bater no banco a cada compartilhamento.

**Redis não entra.** Não há servidor de aplicação onde ele ficaria: o
navegador fala direto com o Supabase, e as funções serverless são efêmeras —
um cache dentro delas nasce frio e morre em minutos. O único caso legítimo
seria limite de taxa global entre containers, e esse já é resolvido contando
em `portal_codigos`.

### O agendador tem orçamento de tempo, não lote fixo

`api/publicar.ts` publicava `LOTE = 10` por passada. Lote fixo só funciona se
a estimativa de tempo estiver certa: alto demais estoura o tempo da função
**no meio de uma publicação** — a peça vai ao ar e a fila não sabe, que é o
pior desfecho desta rota —, baixo demais segura a fila no pico, e todo mundo
agenda para 9h e 18h.

Agora a passada publica o que couber em `ORCAMENTO_MS` (45s numa função de
60s) e para. O resto é o primeiro da próxima, cinco minutos depois. A
resposta traz `adiados`: diferente de zero de forma seguida é o sinal de que
cinco minutos já não bastam.

Protegido por `tests/carregamento.test.ts`.

---

## O agendador mora no banco, e isso foi medido

`/api/publicar` é a rota que publica a fila, renova os tokens do Instagram e
esvazia `email_queue`. Ela não se chama sozinha — alguém precisa bater nela
de 5 em 5 minutos.

Esse alguém **já foi o `schedule` do GitHub Actions**, e o número que tirou
ele de lá:

| | |
|---|---|
| workflow ativo | 52,6 horas |
| passadas que `*/5` pedia | 631 |
| passadas reais | **15** |
| taxa | **2,4%** |

Intervalos reais de 2 a 5 horas entre uma passada e outra. O comentário que
estava no workflow assumia o contrário — "pode atrasar sob carga, aceitável
para post agendado, que já tolera minutos". Tolera minutos; não tolera horas.
Um post marcado para as 10:00 saindo às 14:00 é a agência explicando ao
cliente dela.

**Não era erro de configuração.** O `schedule` do GitHub é best-effort por
definição, e a documentação deles diz isso. Para CI não custa nada; para hora
de publicação, custa tudo. A lição que fica é mais ampla: *serviço grátis
best-effort não vira compromisso de produto porque o cron está escrito
certo.*

Quem agenda agora é o **`pg_cron`**, no Postgres que já é nosso — sem
fornecedor novo e sem o segredo sair de casa. O cron da Vercel seria o lugar
natural e não serve: conta Hobby só aceita cron diário, e `*/5` derruba o
deploy inteiro (armadilha 6).

Três coisas que não são detalhe:

- **O `CRON_SECRET` vive no Vault do Supabase, nunca na migração.** Migração
  é arquivo versionado, e o projeto já carrega uma senha no histórico do git
  por ter esquecido isso uma vez. `private.disparar_publicador()` lê
  `vault.decrypted_secrets` pelo nome; quem cadastra o valor é uma pessoa, no
  SQL Editor, fora do git. O comando está no cabeçalho da migração.
- **Um agendador só.** O `schedule:` saiu de `publicar.yml` de propósito —
  deixá-lo "como reserva" faria os dois esconderem a morte um do outro, e o
  `pg_cron` parado passaria despercebido enquanto posts saíssem atrasados.
  Com um só, a parada aparece na fila da tela de Publicações, em pendente. O
  `workflow_dispatch` continua, para disparar à mão ao testar.
- **A passada é assíncrona.** `net.http_get` enfileira e volta na hora, então
  o cron não fica preso nos 45 s de orçamento da função. A resposta cai em
  `net._http_response`.

Onde olhar quando a publicação não sai:

```sql
select start_time, status, return_message
  from cron.job_run_details
 where jobid = (select jobid from cron.job where jobname = 'publicar-fila')
 order by start_time desc limit 20;

select created, status_code, content::text
  from net._http_response order by created desc limit 20;
```

`status_code` 401 significa que o valor no Vault e o da Vercel divergiram —
o mesmo sintoma que derrubava o workflow.

### `extensions.net.http_get` não é schema errado — é nome de três partes

`create extension pg_net with schema extensions` registra a extensão ali, mas
as funções **não** vão junto: o pg_net fixa o schema `net` no próprio control
file, e é em `net.http_get` que elas ficam. Escrever `extensions.net.http_get`
faz o Postgres ler *banco*.*schema*.*função* e recusar com
`0A000: cross-database references are not implemented`.

O que torna isso caro é o momento em que aparece. **A migração aplica limpa**:
PL/pgSQL só resolve nome na execução, então `create or replace function`
aceita o corpo sem conferir nada e o `cron.schedule` grava. A primeira falha
chega na primeira passada, como uma linha em `cron.job_run_details` que
ninguém abre — nada publica, a fila enche de `pendente`, e não há erro em
lugar nenhum. Exatamente o sintoma que o `pg_cron` veio resolver.

`net` também precisa estar no `search_path` da função: ela é `security
definer` com caminho fixo, então o schema não entra por herança da sessão.

**E migração escrita não é migração aplicada.** Esta ficou quatro commits no
repositório sem nunca ter sido aplicada — com o `schedule:` do GitHub já
removido, o produto passou esse tempo **sem agendador nenhum**. A regra do
banco compartilhado corta nos dois sentidos: aplicar cedo demais quebra a
`main`, e aplicar nunca desliga o produto em silêncio. Antes de fechar a
entrega, confira no banco (`select * from cron.job`), não no arquivo.

`tests/agendador.test.ts` já existia e conferia a **fiação de fora** — um
`cron.schedule` só, com `unschedule` antes, workflow sem `schedule`,
`vercel.json` sem `crons`, segredo fora do git. Nada olhava para dentro do
corpo da função, que é onde o erro estava. Agora olha: o disparo tem que usar
`net.http_get` com `net` no `search_path`, e nenhuma migração pode conter nome
de três partes.

---

## A Biblioteca lê o balde, e a pasta do cliente é derivada

`Biblioteca` mostra todo arquivo que a agência tem no R2. Duas decisões de
desenho, e as duas têm alternativa óbvia que não serve:

**Ela lê o balde, não uma tabela de índice.** Índice seria mais simples de
consultar e só conheceria o que foi enviado **depois de ele existir** — o
acervo de uma agência em uso já está no R2, e a tela começaria vazia
escondendo meses de arquivo. Mentir por omissão no primeiro dia é a armadilha
9 com outra roupa.

**A pasta do cliente sai do uso, não da chave.** A chave é
`workspaceId/timestamp-uuid-nome`: plana, sem cliente. Pôr o cliente ali
resolveria os arquivos novos e deixaria os antigos órfãos para sempre — e o
mesmo arquivo pode servir a dois clientes, que uma pasta física não
representa. `levantarUsos()` cruza `jobs.media_urls`, `client_materials.url` e
`clients.files`, e isso dá de graça a resposta que importa antes de excluir:
*em quantos conteúdos esta mídia está?*

As três consultas vão ao **banco**, e não ao estado já carregado: `carregarTudo`
traz só 90 dias de conteúdo concluído, então contar pelo estado marcaria como
"sem uso" a mídia de um post mais antigo — exatamente no momento em que a
pessoa confia no número para decidir se pode apagar.

Três coisas que não são detalhe:

- **Listar e apagar são modos de `api/upload-url.ts`**, não rotas novas. São
  12 de 12 funções (armadilha 6), e as credenciais do R2 já moram lá. `GET`
  lista, `DELETE` apaga, `POST` continua pedindo a URL de envio.
- **A chave é conferida contra a agência antes de apagar.** A conferência de
  membro olha o `workspaceId` da query; sem `chave.startsWith(workspaceId + '/')`
  ela vira enfeite — quem tem uma agência qualquer mandaria a chave de outra e
  apagaria o arquivo dela. Pelo mesmo motivo a listagem usa o prefixo **com a
  barra**: `abc` casaria com `abcdef/`.
- **Balde sem credencial não é biblioteca vazia.** `listarObjetos` devolve `[]`
  sem configuração, então a checagem de `r2Configurado()` vem **antes** do
  desvio de GET/DELETE, e a tela mostra o nome das variáveis que faltam. Pela
  mesma razão o estado vazio não aparece quando a leitura falhou: "nenhum
  arquivo" depois de um erro é a frase que faz a pessoa concluir que perdeu o
  acervo.

Protegido por `tests/biblioteca.test.ts`.

### Teste com data absoluta apodrece sozinho

Dois testes do agendamento comparavam a saída de `quandoDeveSair` com
`2026-09-14T00:05:00.000Z`. Passaram cinco dias e começaram a falhar **com o
código intacto**: `quandoDeveSair` trata data no passado como agora — que é a
regra do "agendei para agora" —, então assim que o calendário alcançou a data
escrita no teste, as asserções passaram a receber a próxima passada a partir
de *hoje*.

É a mesma família do teste de `descreverBuild` (armadilha 8.2), e a regra que
fica é: **asserção com instante absoluto vai na função que não olha o
relógio.** `proximaPassada` arredonda e não lê `Date.now()`; `quandoDeveSair`
lê, e o teste dela usa `Date.now()`, por isso não envelhece.

A primeira guarda que escrevi para isso procurava o literal colado em
`quandoDeveSair(` e não achava nada — na prática o literal chega por um
helper, que era o caso real. Guarda que só procura o que você lembrou de
escrever não é guarda.

---

## Instagram: é o login do **Instagram**, não o do Facebook

Existem dois caminhos para publicar, e escolher o errado não dá erro nenhum
até a pessoa já ter digitado a senha:

| | login do Facebook | **login do Instagram** ← o nosso |
|---|---|---|
| entra com | conta do Facebook | conta do Instagram |
| exige Página | sim | não |
| token que publica | o **da Página**, via `/me/accounts` | o da conta |
| autorização | `www.facebook.com/.../dialog/oauth` | `www.instagram.com/oauth/authorize` |
| troca do código | `graph.facebook.com` (query) | `api.instagram.com` (**POST form**) |
| chamadas | `graph.facebook.com` | `graph.instagram.com` |
| app id | o do app da Meta | **outro**, em Instagram → Configuração da API |

O projeto nasceu com o primeiro implementado e o segundo configurado na
Meta. A prova de qual é o nosso está no teste manual que passou: `/me`
devolveu `28732739896414585` e **esse mesmo id** publicou em `/media`. No
fluxo do Facebook, `/me` devolve o usuário do Facebook, e um POST em
`/{id-do-facebook}/media` é recusado.

Três armadilhas dentro dessa, todas com o mesmo sintoma — falha depois do
login, com mensagem que não nomeia a causa:

1. **`INSTAGRAM_APP_ID` não é `META_APP_ID`.** São apps diferentes, com ids
   diferentes, no mesmo painel.
2. **`pages_show_list` e `pages_read_engagement` invalidam a autorização.**
   São escopos do fluxo do Facebook. Só `instagram_business_basic` e
   `instagram_business_content_publish` entram.
3. **A URL de retorno tem que bater caractere a caractere** entre o que
   mandamos ao abrir a autorização, o que mandamos ao trocar o código e o que
   está cadastrado no painel. `Admin → Integrações` mostra o valor exato,
   vindo do servidor, com botão de copiar — escrito à mão na tela ele
   envelheceria, e o valor certo depende de `APP_URL`.

### Publicar são dois passos, e o segundo espera o primeiro — para foto também

`POST /{conta}/media` cria um **contêiner**: a Meta guarda a URL e vai
**baixar e processar** o arquivo por conta dela. `POST /{conta}/media_publish`
só funciona depois que esse processamento termina. Publicar antes devolve

```
The media is not ready for publishing, please wait for a moment
```

A espera existia aqui **só para vídeo**, com a suposição de que foto fica
pronta na hora. Não fica — e foi essa a falha da primeira publicação real.

O que torna essa armadilha cara é depender de tempo: com a mídia já no cache
da Meta o erro não acontece, então **o mesmo conteúdo falha na primeira
tentativa e passa na segunda**. Um bug que some quando você repete é o que
mais custa para diagnosticar, e leva direto a culpar a rede, o R2 ou o token.

`esperarProcessamento` consulta `status_code` do contêiner até `FINISHED`, com
teto de tempo — sem teto a função serverless estoura, e estourar no meio é o
pior desfecho, porque o post pode ter saído e a fila não fica sabendo.
`ERROR` e `EXPIRED` param na hora, com o motivo que a Meta dá em `status`.

Protegido por `tests/instagram.test.ts`, que reprova a espera voltando a ser
condicional ao vídeo.

O token de longa duração vale **60 dias e é renovável**. `api/publicar.ts`
renova o que vence em menos de 10 dias, em toda passada do agendador, e olha
todas as conexões — não só as que têm item na fila, porque é justamente quem
não publica há tempos que corre o risco. Sem isso a conta cai sozinha depois
de dois meses, e o sintoma é a publicação agendada falhando de madrugada.

Protegido por `tests/instagram.test.ts`, que varre os arquivos **depois de
remover os comentários** — o porquê de cada host do Facebook ter saído está
registrado neles.

### "Feed + Story" é uma peça com duas saídas, e o story não era story

`publicarNoInstagram` **nunca mandou `media_type: 'STORIES'`**. Um conteúdo com
formato `story` criava um contêiner comum e ia parar **no feed**, com legenda e
tudo — a Meta aceita e publica, então não havia erro em lugar nenhum e a fila
marcava "publicado". O formato nem chegava ao publicador: a assinatura era
`(accountId, token, mediaUrl, legenda)`.

O formato `feed_story` obrigou a consertar isso, e trouxe três decisões:

- **A arte do story tem coluna própria** (`jobs.story_media_urls`), não é o
  segundo item de `media_urls`. Ali o segundo item já significa "página 2 do
  carrossel", e misturar os dois faria um carrossel de duas páginas virar
  feed+story sozinho. E as proporções são outras — 4:5 e 9:16 —, então a mesma
  imagem nos dois sai cortada num deles.
- **`STORIES` vence `REELS`, e story não leva legenda.** Um vídeo publicado
  como story é story, não reel. E a Meta **ignora** `caption` em story: mandá-la
  faria a tela prometer um texto que nunca aparece.
- **A falha do story não pode propagar.** Uma linha da fila publica dois
  contêineres, feed primeiro. Se a exceção do story subir, o laço marca
  `pendente` e a passada seguinte chama `publicarItem` de novo — que **começa
  publicando o feed**. O cliente fica com dois posts iguais no perfil, e post
  duplicado não volta.

  Por isso a falha do story é capturada dentro de `publicarItem`: o item fecha
  como **publicado**, com o motivo em `last_error` e `story_external_id` nulo.
  `falhou` ali seria a fila mentindo nos dois sentidos — o feed saiu, e a
  próxima passada republicaria.

`external_id` continua sendo o do **feed**, que é o que `post_metrics` mede:
story expira em 24h e não entra em relatório.

#### A arte do story nunca é substituída pela do feed

O publicador tinha `(job.story_media_urls || [])[0] || midia`: **faltando a
arte vertical, ele mandava a do feed para o story.** O fallback parece
generoso e é o oposto — as proporções são 4:5 e 9:16, que é a razão de
`story_media_urls` ser coluna própria, e a mesma imagem nos dois sai cortada
num deles.

**O que torna isso caro é que a Meta aceita.** Ela publica, então não há erro
em lugar nenhum: o item fecha como `publicado`, com `story_external_id`
preenchido e `last_error` nulo. Sucesso completo na fila, story errado no
perfil do cliente. Foi o desfecho do primeiro teste real de feed+story —
verificado na `publish_queue` depois: item publicado, os dois ids, nenhum
erro, e `story_media_urls` da peça **vazio**.

Substituir uma arte por outra é decisão de quem produz a peça, nunca do
publicador. Sem a arte, o story não sai: o feed fica no ar (ele está certo), o
item fecha como **publicado** — marcar `falhou` republicaria o feed na passada
seguinte — e o motivo vai para `last_error`, que é o mesmo desfecho da falha
do story. As duas redes davam a mesma resposta, então o texto é uma constante
(`SEM_ARTE_DE_STORY`), e ele diz o que fazer, porque chega à tela de
Publicações.

**E a conferência também mora antes da ação**, em `faltaArteDoStory` de
`src/lib/formatos.ts`. Descobrir no publicador é tarde: o feed já está no
perfil e a peça ficou pela metade; antes da ação ainda dá para subir a arte.
Ela fica na fonte única pela mesma razão de `FORMATOS_POR_CANAL` ter saído da
`CreateJobModal` — são **quatro botões em três telas** que disparam
publicação, e repetir a regra em cada um garante esquecer um. Que é
literalmente o que havia acontecido: a modal de cadastro **descartava o
`aviso`** que o servidor já devolvia e dizia "Publicado em @conta" onde houve
uma saída de duas, enquanto a modal de detalhe o mostrava.

A guarda de `tests/feed-mais-story.test.ts` procura o **efeito**, não o nome
da variável: nenhuma leitura de `story_media_urls` seguida de `|| midia`. E a
lista das telas que conferem é **derivada** — todo arquivo de
`src/components` que chame `agendarPublicacao` ou `publicarAgora` precisa ter
o `faltaArteDoStory`. Conferida ao contrário, recolocando o `|| midia`: duas
asserções reprovam.

**E o formato é oferecido só onde as duas saídas existem.** A primeira versão
desta entrega ofereceu "Feed + Story" para o **Facebook**, onde `publicarItem`
retornava logo depois do feed: a arte do story era **descartada em silêncio**,
com a fila dizendo "publicado". A pessoa subia duas artes, aprovava as duas com
o cliente, e uma não saía.

O Facebook passou a oferecer o formato — **depois** de `publicarStoryNoFacebook`
existir, e essa ordem é a regra. Story de Página é outro fluxo, e ele tem três
diferenças que já custaram tentativa:

- **A foto entra não publicada.** `/{page-id}/photos` com `published: false`
  devolve um `id`, e é esse `id` que `/photo_stories` transforma em story.
  Mandar a URL direto para `/photo_stories` é recusado — ele só aceita
  `photo_id`. E sem o `published: false` a arte vertical aparece **também no
  feed** da Página: o cliente fica com uma peça a mais, cortada, sem nada
  avisar.
- **Vídeo é outro endpoint e outro protocolo.** `/video_stories` é upload em
  fases: `start` devolve `video_id` e uma `upload_url` própria, o arquivo vai
  **para essa URL** (não para o Graph, e com o token em `Authorization: OAuth`),
  e um `finish` fecha.
- **A permissão é a mesma do feed** (`pages_manage_posts`), então a conexão que
  já publica no feed publica story. Se a Meta pedir mais alguma coisa, o erro
  **aparece**: o feed sai primeiro e a falha do story vira `last_error`, à vista
  na fila e na tela do conteúdo. É a diferença que importa em relação ao bug
  antigo — antes a arte sumia calada; agora ou sai, ou a tela nomeia o motivo.

**O `throw` que recusava feed+story no Facebook saiu junto.** Ele era o cinto de
quando não havia publicador; o que o substitui não é confiança, é a captura do
story — a mesma do Instagram. E a guarda deixou de exigir a lista literal
`['instagram']`: ela agora deriva as redes que oferecem o formato e exige, de
cada uma, um caminho de story no publicador e um `avisoDoStory` no despacho.
Lista literal obriga a editar a guarda junto com o código, e é assim que ela
deixa de guardar.

É exatamente o motivo de `FORMATOS_POR_CANAL` ser por rede, escrito no próprio
arquivo: *oferecer a lista inteira em toda rede deixava escolher combinação que
não vai ao ar, e o erro só apareceria na hora de publicar.*

**A tabela mora em `src/lib/formatos.ts`, e saiu da `CreateJobModal` quando a
modal de detalhe passou a editar o formato.** Duas cópias divergem na primeira
pressa, e divergir *aqui* é caro nos dois sentidos: a rede que ganhasse
"Feed + Story" num lado só voltaria a descartar a arte do story em silêncio, e
o formato que sumisse do outro deixaria de ser oferecido sem ninguém notar. A
guarda seguiu a tabela — é ela que decide, não o arquivo onde ela mora.

A guarda deriva do
código quais redes oferecem o formato e exige que o publicador de cada uma
aceite o destino `story` — e o publicador do Facebook **recusa** feed+story com
`throw`, que é o cinto para quando a lista e o publicador divergirem numa edição
futura: a falha fica em `last_error`, à vista na fila, em vez de meia publicação
com cara de sucesso.

Protegido por `tests/feed-mais-story.test.ts`. A guarda do despacho por rede,
em `tests/facebook.test.ts`, precisou sair da sintaxe: ela exigia o ternário
literal `conexao.platform === 'facebook' ? publicarNoFacebook` e reprovou quando
o bloco virou um `if` — porque o caminho do Instagram passou a ter dois passos e
não cabia numa expressão. Guarda presa à forma obriga a editá-la junto com o
código, e editar a guarda junto com o código é como ela deixa de guardar.

### O agendador tinha tudo, menos as duas pontas

Publicar de verdade precisa de três peças, e por meses existiam só a do meio:

1. **Alguém põe na fila.** `agendarPublicacao` existia **sem nenhum chamador**.
   A `publish_queue` nunca recebeu uma linha, então `api/publicar.ts` rodava de
   cinco em cinco minutos sobre uma fila vazia e não publicava nada — nem no
   Instagram. O card ficava "Agendado", a data passava, e a peça não ia ao ar.
   A tela ainda chamava de "fila de disparos" a lista de jobs com status
   `scheduled`, que é outra coisa: uma fila de mentira em cima de uma fila
   vazia.
2. **O cron publica.** Esta parte estava pronta desde o começo.
3. **A conta tem dono.** `social_connections.client_id` estava no schema e
   **ninguém escrevia** — toda conexão nascia órfã. Sem saber de quem é a
   conta, não há como escolher o perfil: todo conteúdo tem cliente, e uma
   conexão sem cliente não publica coisa nenhuma. É a mesma classe de bug de
   `trial_ends_at`: coluna que parece uma regra e não é.

Três decisões que saíram disso:

- **Enfileirar é um clique, nunca um efeito.** Não sai de `useEffect`, nem de
  arrastar o card para "Agendado". Postagem publicada no perfil do cliente não
  volta, e um disparo automático a partir de um render é a forma mais barata de
  publicar o que ninguém decidiu publicar. O botão mostra em qual `@conta` e em
  que data.
- **E tem porta de saída.** `cancelarPublicacao` também existia sem chamador;
  agora a fila tem "tirar da fila" enquanto o item não foi ao ar. Só para
  `pendente` e `falhou` — apagar um `publicado` apagaria o histórico.
- **O cliente da conta viaja no `state` assinado**, nunca na query do retorno.
  Quem chega em `api/social-callback.ts` veio da Meta, sem sessão: um
  `clientId` na URL seria escolhido por quem quisesse, e postaria o conteúdo de
  um cliente no perfil de outro. A rota confere pela RLS que o cliente é da
  agência **antes** de assinar.

#### Agendar é um item por canal, e a escolha da conta mora numa função só

`agendarPublicacao` recebia um `connectionId`, e as **três** telas que agendam
faziam, cada uma com sua cópia:

```ts
const conta = (await listarContas()).find(
  (c) => publicaSozinho(c.platform) && c.clientId === job.clientId
);
```

`find` devolve **uma** conta — a mais antiga, porque `listarContas` ordena por
`created_at`. Com Instagram **e** Facebook marcados no mesmo conteúdo, só a
primeira entrava na `publish_queue`: **a segunda rede não publicava, em
silêncio**, e a tela dizia "Na fila para @conta" nomeando só a que entrou.
Verdadeira sobre o que ia sair, muda sobre o que não ia.

É a família que este arquivo já registra três vezes — o `feed_story` que o
banco recusava, o `|| midia` que trocava a arte do story, a fila sem produtor:
**a tela oferece mais do que o servidor honra.**

Três decisões:

- **A escolha da conta mora em `agendarPublicacao`, não em cada tela.** Três
  cópias divergem na primeira pressa, e aqui foi pior: elas não divergiram,
  ficaram as três com o **mesmo** defeito. Quem chama passa a peça; quem
  decide em quais contas ela entra é a função.
- **O `workspace_id` sai do job, não de um parâmetro.** A agência aberta na
  tela não é necessariamente a dona do conteúdo, e passar a errada gravaria a
  linha da fila em outra agência.
- **A função não lança quando um canal fica de fora.** Ela devolve
  `enfileiradas`, `jaNaFila`, `semConta` e `manuais` — "agendei em uma de
  duas" precisa ser dito por inteiro, e uma exceção esconderia a que deu
  certo. `jaEstava` também deixou de ser exceção: com vários canais, uma conta
  já enfileirada não pode derrubar as outras.

**`textoDoAgendamento` é o texto, num lugar só, e ele nomeia o que não
entrou.** As frases eram copiadas nas três telas, ao lado do `find` errado.
E `ok` é `false` quando nada foi para a fila: a versão antiga devolvia verde
com *"a postagem na data é sua"*, o que fez o primeiro agendamento parecer
resolvido sem estar.

**Duas guardas quebraram nesta entrega, e as duas pelo motivo certo:** elas
exigiam as frases **dentro** do corpo de cada tela, e o texto mudou de casa —
a mesma lição das cinco guardas ancoradas em `CreateJobModal`. Agora medem
`textoDoAgendamento`, exigem que as três telas o usem, e reprovam qualquer
tela que volte a escolher a conta sozinha. Conferidas ao contrário, com o
`find` recolocado numa tela e com o laço de canais reduzido a um: as duas
reprovam.

E `textoDoAgendamento` é **pura**, então ela tem teste de comportamento, não de
fonte — sem afirmar data nenhuma, porque `quandoDeveSair` lê o relógio e
asserção com instante absoluto apodrece sozinha.

O `unique (job_id, connection_id)` da `publish_queue` é o que deixa um item
por canal ser seguro: ele recusa o par repetido, então reagendar cai em
`jaNaFila` em vez de duplicar o post.

`REDES_QUE_PUBLICAM` em `src/lib/redes.ts` é a fonte única de quem publica
sozinho, e hoje tem **só o Instagram**. `tests/publicacao.test.ts` falha se uma
rede entrar nessa lista sem `publicarNo<Rede>` existir no servidor — a tela
deriva dela o que dizer, então acrescentar um nome ali é prometer disparo.

**O Facebook não é "mais um nome na lista", e por isso ele é outro arquivo.**
`api/_lib/facebook.ts` tem o fluxo inteiro, separado de `instagram.ts`:

| | login do Instagram | login do Facebook |
|---|---|---|
| autorização | `www.instagram.com/oauth/authorize` | `www.facebook.com/.../dialog/oauth` |
| troca do código | `api.instagram.com` (POST form) | `graph.facebook.com` (query) |
| chamadas | `graph.instagram.com` | `graph.facebook.com` |
| token que publica | o da conta | o **da Página**, via `/me/accounts` |
| app id | `INSTAGRAM_APP_ID` | `FACEBOOK_APP_ID` — **outro app** |
| publicar | contêiner + espera | um passo (`/photos` ou `/videos`) |

Três coisas que não são detalhe:

- **Os escopos nunca vão no mesmo pedido.** `pages_show_list`,
  `pages_read_engagement` e `pages_manage_posts` fazem a tela do Instagram
  recusar, com um erro que aparece só depois do login e não nomeia o escopo.
  `api/_lib/meta.ts`, que tinha o caminho misturado, foi apagado em `e9e7792`.
- **O token guardado é o da Página, não o do usuário.** O login devolve o do
  usuário, que só serve para listar as Páginas; guardá-lo faz a publicação
  falhar com "permissão insuficiente" **depois** de a conexão já parecer
  pronta — o pior momento para descobrir.
- **A rede viaja no `state` assinado**, como o cliente e pela mesma razão: no
  retorno não há sessão. Uma `rede` na query faria o retorno do Instagram cair
  no fluxo do Facebook, que bate em outro endpoint com outro segredo, e o erro
  sairia como "código inválido". Ela só é lida **depois** de a assinatura
  conferir.

#### `/me/accounts` esconde a Página do cliente, e não avisa

**`business_management` não é "mais um escopo": sem ela o produto não enxerga
a Página que o cliente tem, que é o caso de uso inteiro.**

`/me/accounts` **não devolve Página que pertence a um Portfólio de Negócios**.
E agência não administra a Página do cliente pelo perfil pessoal dela — ela
administra pelo portfólio. Com `pages_show_list` + `pages_read_engagement` +
`pages_manage_posts`, a mesma conta devolveu **uma** Página; acrescentando
`business_management`, **duas**. Medido no Explorador da Graph API, mesmo app,
mesmo token de usuário, `v26.0`.

**O que torna isso caro é que não há erro em lugar nenhum.** A lista volta
curta, o produto conecta a única que veio e diz "Conta conectada", e ninguém
tem como saber que a Meta omitiu o resto. O diagnóstico queimou quatro
rodadas perseguindo a hipótese errada — liberação curta na tela da
autorização —, enquanto a tela da Meta dizia, com todas as letras, *"Aceitou a
totalidade de Páginas atuais e no futuro"*. **A liberação estava completa o
tempo todo.** É a mesma família da armadilha 0: tudo verde, resposta
incompleta.

Duas lições que ficam, e a segunda vale fora da Meta:

- **Antes de culpar o próprio código ou o consentimento do usuário, chame a
  API crua.** O Explorador da Graph API responde em um minuto o que nenhuma
  leitura de código responde: o que a Meta **de fato** devolve. Foi ele que
  encerrou a discussão.
- **Lista que a tela recebe filtrada precisa dizer que filtrou.**
  `paginasDoUsuario` descartava em silêncio toda Página sem `access_token` —
  certo em descartar, errado em calar. Hoje devolve `semPermissao` junto, e as
  frases de recusa escolhem a explicação pelo que foi **medido**: "a Meta
  mandou uma" e "a Meta mandou cinco e quatro vieram sem permissão" pedem
  coisas opostas, e tratar as duas igual manda a pessoa repetir um caminho que
  o produto já sabe que não resolve.

A métrica continua só do Instagram: `buscarMetricas` fala com
`graph.instagram.com`, e a fila de medição filtra por `platform` — medir uma
Página por ali falharia sempre e encheria `ultimo_erro` de falha previsível,
escondendo as reais.

Protegido por `tests/facebook.test.ts`. E a guarda de
`REDES_QUE_PUBLICAM` deixou de conferir uma lista literal: agora ela exige
`publicarNo<Rede>` existir em `api/_lib/` — era a lista que teria de ser
editada à mão para o Facebook entrar, e editar a guarda junto com o código é
como ela deixa de guardar.

---

## Relatórios media produção; métrica real é outra tabela

Relatórios sempre somou o que a agência **faz** — quantas peças, prazos
cumpridos, o que está atrasado. Isso responde como ela trabalha, e não
responde a pergunta que o cliente dela faz ao ler o relatório: *o que isso
deu?* `post_metrics` é o que responde.

**Quem mede é o cron, e isso não é escolha de arquitetura — é a única opção.**
O número vem da Meta pelo token, e `social_tokens` tem RLS ligada com zero
políticas: nem o dono da agência alcança. O navegador não tem como buscar isso,
então a tela lê `post_metrics`, que só a chave de serviço escreve. Pela mesma
razão de `subscriptions`, a tabela **não tem política de escrita** para sessão
autenticada: uma ali deixaria qualquer dono de agência afirmar o alcance que
quisesse — e o número existe justamente para ser mostrado ao cliente.

**Nulo é "não medi"; zero é "medi e deu zero".** É a regra central, e ela
aparece em quatro lugares: nenhuma coluna de métrica tem `default 0`,
`agregar()` pula os nulos **e devolve `medidos`** junto do total, a tela mostra
`—` quando `medidos === 0`, e o rodapé explica o traço. Somar nulo como zero
produziria um total que parece medido e não é — dez posts sem medição viram
"alcance: 0", e a agência leva esse número para a reunião com o cliente. É a
armadilha 9 na tela que mais custa caro: diferente do Financeiro, aqui quem é
enganado não é o dono do produto, é o cliente de quem paga por ele.

Quatro decisões que não são detalhe:

- **Duas chamadas por post, de propósito.** `like_count` e `comments_count`
  vêm no objeto da mídia; `reach`, `saved` e `shares` vêm de `/insights`, que
  tem outras permissões e um catálogo que a Meta **muda entre versões**
  (`impressions` saiu para mídia criada depois de julho de 2024). O
  `/insights` fica num `try` próprio: perder o alcance não pode levar junto as
  curtidas que já vieram.
- **`medido_em` avança mesmo quando a medição falha.** A fila de medição é
  ordenada por ele; sem avançar, a linha quebrada é tentada em toda passada e
  segura todas as outras atrás dela — a medição para sem dar erro visível.
- **A linha nasce sem número, com `medido_em` no epoch**, e o cron faz
  *backfill* do que já foi publicado. Começar do deploy esconderia o histórico,
  que é a mesma razão de a Biblioteca ler o balde e não um índice.
- **A medição vem depois da fila na passada**, dentro do mesmo `ORCAMENTO_MS`.
  Publicar é o compromisso desta rota; medir pode esperar cinco minutos.

**Cobre só o que saiu pela fila do Orquesia**, e a tela diz isso. Post
publicado à mão no Instagram não tem como ser associado a um conteúdo daqui, e
omitir o recorte faria o número parecer o desempenho do perfil inteiro.

Protegido por `tests/metricas.test.ts`.

---

## Cobrança: `subscriptions` é a agência com o produto, `plans` é outra coisa

Os dois nomes parecem a mesma coisa e não são. Confundi-los é o caminho mais
curto para um número errado numa tela financeira:

| | o que é | quem escreve |
|---|---|---|
| `plans` | o catálogo que **cada agência** monta para os clientes dela | a agência, pela tela de Planos |
| `subscriptions` | a assinatura **da agência com o Orquesia** | só o webhook do Stripe |

`subscriptions` tem RLS ligada e **nenhuma política de escrita** para sessão
autenticada — só SELECT, para a agência ver a própria e o admin da plataforma
ver todas. Uma política de update aqui deixaria qualquer dono de agência se
marcar como pagante. Quem escreve é `api/assinatura.ts`, com a chave de
serviço, a partir do que o Stripe responde.

**O MRR é somado no banco** (`admin_numeros_de_cobranca`), nunca calculado na
tela. Era o cálculo local — `agências × R$ 197` — que dizia R$ 591,00 num dia
de R$ 0,00. `tests/telas-honestas.test.ts` falha se um `const mrr =` voltar
ao componente.

### O webhook não confere a assinatura do jeito padrão, e isso é de propósito

`stripe.webhooks.constructEvent` exige o corpo **byte a byte** como o Stripe
assinou. Não temos isso: a Vercel entrega o corpo já parseado e
`api/_lib/rota.ts` o re-serializa com `JSON.stringify` (armadilha 1). Ordem de
chaves e espaços mudam, e a conferência falharia em 100% das chamadas — o
pior tipo de falha, porque pareceria ataque.

A saída é **mais forte**, não mais fraca: nada do corpo é gravado. O corpo só
diz "olhe a assinatura X"; em seguida a rota busca essa assinatura na API do
Stripe, autenticada com a nossa chave, e grava o que **eles** responderem. Um
corpo forjado não escreve dado falso — ou o id não existe lá, ou existe e o
que gravamos é a verdade do Stripe de qualquer jeito.

Quando o corpo cru sobrevive, a assinatura é conferida também. Não custa nada.

### O teste grátis: duas metades, e as duas precisam existir

`workspaces.trial_ends_at` ficou no schema desde o começo **sem ninguém
escrever nem ler**. Nenhuma agência tinha data, `criar_agencia` inseria só
nome e slug, e nada no app bloqueava. Quem lesse o schema concluiria que
havia limite de teste — e a 2.16.0 chegou a anunciar que o teste passava a
terminar, sem que terminasse.

Uma coluna que parece uma regra e não é engana mais que a ausência dela. Para
o teste existir de verdade são necessárias as duas metades:

1. `criar_agencia` carimba `trial_ends_at = now() + 14 dias` e `is_trial`.
2. `App.tsx` consulta `acesso_da_agencia()` e monta `AcessoBloqueado` quando
   `liberado` é falso.

Três regras do bloqueio, todas na mesma direção:

- **Só bloqueia com resposta do banco.** `acessoDaAgencia` em `null` — consulta
  pendente ou que falhou — passa direto. Derrubar quem está trabalhando porque
  a rede oscilou é pior que deixar passar quem não pagou. O guard é
  `acessoDaAgencia && !acessoDaAgencia.liberado`, nunca `!…?.liberado`.
- **Depois do `/admin` e do portal.** O dono do produto não pode perder a
  própria área por causa de uma agência de teste dele, e o cliente que entra no
  portal não decide nada sobre a cobrança da agência.
- **Sempre há porta de saída.** Quem pode assinar vê o botão, quem não pode vê
  de quem cobrar, e sair da conta está sempre disponível. Bloqueio sem saída é
  armadilha, não cobrança.

**Agências criadas antes disto continuam sem data, e é decisão.**
`trial_ends_at` nulo vale como teste aberto. Carimbar uma data retroativa
derrubaria de uma vez gente que nunca foi avisada de que havia prazo.

Protegido por `tests/assinatura.test.ts`.

### Uma rota para três coisas

`api/assinatura.ts` é checkout, portal de cobrança **e** webhook, separados
pelo cabeçalho `stripe-signature` e pelo campo `acao`. É o limite de 12
funções da armadilha 6: o webhook precisa de URL fixa (é ela que vai
cadastrada no painel do Stripe), então é ele quem define o caminho.

`STRIPE_WEBHOOK_SECRET` é o único que **não se resolve na Vercel** — ele nasce
no painel do Stripe no momento em que o endpoint é cadastrado lá. Por isso
`Admin → Integrações` mostra a URL exata com botão de copiar, como faz com a
URL de retorno da Meta.

---

## Duas marcas, e elas não se misturam

`saas_settings` (uma linha só) é a cara do **produto**: a marca do Orquesia, a
paleta, as artes das telas de entrada, o que vai para os buscadores. Escreve
quem está em `platform_admins`; lê qualquer um, mas por
`aparencia_do_saas()`, função de lista fechada — a tela de entrada é anônima
por definição.

`workspaces` (logo, cores, favicon) é a cara de **cada agência**, e é ela que
pinta o portal do cliente daquela agência.

**A agência sobrepõe o produto, nunca o contrário** (`DynamicThemeProvider`).
A paleta do SaaS vale onde não há agência aberta: entrada, cadastro, porta do
portal e a área `/admin`. Sobrepor na direção oposta apagaria a marca que o
cliente da agência espera ver — que é o motivo de o whitelabel existir.

A tela de Design diz isso em texto, e não por acaso: prometer "personalize o
SaaS inteiro" e repintar só metade seria a armadilha 9 de novo.

---

## O Financeiro da agência: duas tabelas, e nenhuma a mais

O produto media o **trabalho** (Relatórios) e a **venda** (Comercial), e nunca
mediu o caixa. `ver_financeiro` e o papel `financial` estavam em
`permissions.ts` desde a primeira versão **sem nenhuma tela atrás deles** — a
família do `trial_ends_at`, com um papel em cima.

```
financeiro_caixas       onde o dinheiro fica (conta, carteira, espécie)
financeiro_lancamentos  o que se tem a receber e a pagar
```

**Não existe tabela de movimentação de caixa, e a ausência é a decisão.** As
"Entrada" e "Saída" avulsas da tela de Caixa gravam um **lançamento já
liquidado** naquele caixa. Duas tabelas respondendo *quanto entrou este mês*
divergem na primeira pressa, e divergir aqui é pior que no resto do produto: o
saldo passa a sair de uma e o relatório da outra, com as duas telas certas cada
uma pelo seu lado. O saldo é `saldo_inicial + liquidados do caixa`, que é a
**mesma** soma do relatório — e é derivado, nunca gravado: uma coluna `saldo`
exigiria uma segunda escrita a cada lançamento, podendo falhar sozinha e
produzindo um saldo que não bate com as linhas que o explicam.

Quatro decisões que não são detalhe:

- **Centavos inteiros, nunca `numeric` nem ponto flutuante.** O valor chega
  ao JavaScript como `number`, e `0.1 + 0.2` ali é `0.30000000000000004` —
  um centavo por soma, invisível numa linha e visível no fechamento do mês. A
  divisão por 100 acontece uma vez, na hora de escrever. E `centavosDe`
  devolve **`null`** para o que não entendeu: `parseFloat('abc') || 0` é
  zero, e um campo digitado errado viraria um lançamento de R$ 0,00 gravado com
  cara de certo.
- **`vencimento` e `liquidado_em` são `date`, não `timestamptz`.** Conta
  vence num dia, não num instante: converter por fuso moveria o vencimento um
  dia para quem abre a tela de outro estado (armadilha 8.2). E `liquidado_em`
  é data, não booleano — "pago" sem *quando* não separa competência de caixa,
  que é a razão de o relatório existir.
- **Competência e caixa aparecem separados na tela.** *Quanto vence no mês* e
  *quanto entrou no mês* são perguntas diferentes: a conta de setembro paga em
  outubro responde as duas em meses distintos. Juntá-las numa linha só produz um
  número que não fecha nem com o extrato nem com o contrato — e é esse número
  que decide contratar alguém.
- **Os vencidos são buscados por fora do mês.** A conta esquecida há dois meses
  não vence nem é liquidada dentro do mês que está na tela: sem a segunda
  consulta, ela não apareceria em mês nenhum. Uma tela de cobrança que esconde o
  atrasado é o contrário do que ela existe para fazer.

**Nada disso entra no estado global.** Lançamento é como conteúdo concluído:
cresce com o *tempo de uso*, não com o tamanho da agência — entrar na carga
inicial repetiria a dívida que a janela de 90 dias veio pagar. O preço é que
nenhuma gravação é automática: cada uma é chamada explícita, com a falha em
faixa. Em dinheiro é a troca certa, porque a persistência por diff mostra o
resultado **antes** de o banco responder.

### Quem recorta é a RLS, e a lista de papéis é uma só

Esconder o menu deixando a tabela legível para a equipe inteira seria a
armadilha 9 com a conta bancária dentro: o designer não vê o item e a consulta
responde do mesmo jeito. As políticas usam `private.papel_na_agencia` com
`owner`, `admin` e `financial` — **nunca `e_membro`** —, e leitura e
escrita têm a mesma lista: não existe aqui o caso de "vê e não mexe".

A guarda de `tests/financeiro.test.ts` **deriva** as duas listas — a do
`ABAS_POR_PAPEL` e a da política na migração — e exige que sejam iguais. Duas
listas divergem, e divergir aqui dá os dois piores desfechos: um papel que vê o
menu e leva `42501` ao abrir, ou um papel que não vê o menu e lê a tabela por
outro caminho.

Conferido no banco com impersonação, num `qa-` descartável e com contagem
antes e depois: **8 asserções** — o dono grava e lê, um **designer da mesma
agência** lê zero e leva `42501` ao inserir lançamento e ao criar caixa, e a
limpeza devolve a base ao estado anterior. O vínculo de designer existia só
para o teste, e é ele que prova que o corte é por **papel**: um intruso de fora
não distinguiria `papel_na_agencia` de `e_membro`.

### A mensalidade do cliente vira conta a receber — uma vez por mês

O cadastro já guarda o que o cliente paga: `clients.services`, somado como
**"Investimento mensal"** no card dele. Pedir para digitar o mesmo número todo
mês no Financeiro é o caminho mais curto para os dois divergirem — a ficha sobe
para R$ 2.500 e a cobrança continua saindo R$ 2.000, com as duas telas certas
cada uma pelo seu lado.

**A soma mora em `mensalidadeDoCliente`, e as duas telas a leem.** A
`ClientsView` fazia o `reduce` à mão; agora ela chama a mesma função que
gera a conta. Duas somas do mesmo número são duas verdades esperando divergir,
e a guarda reprova o `reduce` de volta na tela.

Quatro decisões:

- **Gerar é um clique, nunca um efeito.** Nem na abertura da tela, nem por
  cron. Cobrança e postagem são as duas coisas deste produto que não voltam, e
  um disparo a partir de um render é a forma mais barata de cobrar o que
  ninguém decidiu cobrar — a mesma regra que impede o arrasto do quadro de
  enfileirar publicação.
- **O plano aparece antes de gravar**: quem será cobrado, de quanto, o total —
  e quem ficou de fora **com o motivo**. Cliente inativo nunca entra (cobrar
  quem saiu é o pior erro desta tela) e cliente ativo sem valor no cadastro é
  listado pelo nome. Lista que filtra em silêncio faz procurar o cliente que
  "sumiu", e a resposta está a uma tela de distância.
- **Quem recusa o repetido é o índice único, não a conferência da tela.**
  `unique (workspace_id, client_id, mensalidade_de) where mensalidade_de is not
  null`. Conferir antes de inserir deixa a janela entre a conferência e a
  gravação aberta, e é nela que dois cliques no mesmo dia — duas pessoas da
  agência — se encontram. É a decisão do `unique (job_id, connection_id)` da
  `publish_queue`, pelo mesmo motivo. O índice é **parcial** porque
  lançamento avulso não tem competência, e dois serviços extras do mesmo
  cliente no mesmo mês existem.
- **O formato da competência é conferido no banco** (`^d{4}-d{2}# Orquesia

SaaS de gestão para agências de conteúdo. React 19 + TypeScript + Vite, dados
no Supabase, funções serverless na Vercel.

Este arquivo registra as decisões e as armadilhas que já custaram caro. Cada
item aqui existe porque um bug real passou por ele.

---

## Como rodar

```bash
bun install          # o lockfile é bun.lock; npm install também funciona
bun run dev          # http://localhost:5173 — só o front
bun run lint         # tsc --noEmit
bun run test         # vitest
bun run build
```

**As rotas `/api` não sobem com o Vite.** São funções serverless; o Vite serve
só o front, então upload, IA e e-mail falham com erro de rede em
`bun run dev`. Para testá-las:

```bash
vercel dev           # sobe front e /api juntos, lendo .env
```

A URL e a chave publicável do Supabase têm padrão embutido em
`src/lib/supabase.ts`, apontando para o projeto de produção. O app sobe sem
`.env` — e isso significa que **o banco local é o de produção**. Cliente
criado em desenvolvimento aparece no app publicado.

---

## Arquitetura

O navegador fala **direto** com o Supabase. Não há servidor de aplicação.

```
navegador ──► Supabase (Postgres + Auth)   ← RLS recorta por agência
    │
    └──────► /api/*  ← só o que precisa de segredo
```

Em `/api` fica exclusivamente o que não pode ir para o bundle: chave da IA,
credenciais do R2, chave do Resend, segredo do OAuth. Toda rota valida o JWT
do Supabase e **reconfere a permissão no banco** — nenhuma confia no que o
navegador afirma.

**As consultas não filtram por `workspace_id` de propósito.** Quem recorta é a
RLS. Filtrar no cliente daria a impressão de que a segurança mora lá.

**Mas a RLS recorta por pessoa, não por agência aberta** — e essa diferença é
um bug esperando acontecer. Quem participa de três agências recebe as linhas
das três em toda consulta, porque as três são dela. O estado guarda o conjunto
completo (`allX`, que é o que a persistência por diff precisa ver) e cada tela
recebe o recorte: `belongsToWorkspace` em `src/lib/workspaceScope.ts`.

`users` foi a única coleção que escapou disso, e ficou assim por meses.
Apareceu no seletor de "Quem está nesta peça": **nove nomes numa agência de
quatro pessoas**, com o mesmo nome repetido três vezes — uma linha por agência
da mesma pessoa. Não é vazamento (é nome e avatar de quem divide uma agência
com você), é a tela afirmando que aquelas pessoas são a equipe daqui — e
atribuir ali gravaria em `jobs.responsaveis` o id de alguém que não é da
agência da peça, que a tela do colega mostraria como "Fora da equipe" sem
explicar por quê.

A guarda de `tests/workspaceScope.test.ts` **deriva** a lista: todo
`const [allX, setX] = useState` do contexto precisa de um
`allX.filter(belongsToWorkspace)`. Coleção nova sem recorte reprova sem ninguém
editar o teste.

### O aviso de falha era apagado pelo commit que o causava

Esta é a razão de **todo** bug de gravação silenciosa deste arquivo ter
passado despercebido, e ela vale mais que qualquer um deles isolado.

A fila de gravação sempre capturou o erro e acendeu uma faixa no topo da tela.
O que faltava é que as dez coleções dividem a fila e dividiam **um**
`syncState`. `createJob` mexe em duas delas no mesmo render:

```
setAllJobs(...)    → insert em `jobs`           falha  → faixa acende
logActivity(...)   → insert em `activity_logs`  passa  → faixa APAGA
```

A fila é sequencial e `activityLogs` vem depois de `jobs`, então o `'saved'`
do log chegava milissegundos depois do `'error'` do conteúdo. **O registro de
"Criou o conteúdo" era exatamente o que apagava o aviso de que o conteúdo não
foi criado.**

Os números de produção fecham com isso: numa tarde, **dez** linhas
`Criou o conteúdo` em `activity_logs` e **uma** em `jobs`, sem ninguém ver
erro nenhum. O `feed_story` que o banco recusava, a bandeira que descartava a
edição seguinte e o canal que não entrava na fila — os três só ficaram caros
porque o aviso não sobrevivia ao próprio commit.

`src/lib/errosDeGravacao.ts` guarda um erro **por origem**, e a saída
antecipada de `deuCerto` é a correção inteira: quem não tinha erro não tem o
que limpar, e com outra origem em aberto não pode silenciar o aviso dela.

**A lógica mora fora do componente porque assim ela é exercitada, não
descrita.** `tests/erros-de-gravacao.test.ts` reproduz o caso do `createJob`
com o painel de verdade — e foi conferido ao contrário, com o `erros.clear()`
de volta: três asserções reprovam. As quatro guardas da bandeira booleana
passavam enquanto o produto perdia dado, porque descreviam o mecanismo;
guarda que descreve o mecanismo aprova qualquer mecanismo com aquela forma.

**E a faixa diz a consequência antes do motivo.** Ela mostrava só
`syncError`, que numa recusa do Postgres é a mensagem crua — em inglês,
nomeando uma constraint (`violates check constraint "jobs_format_check"`).
Quem lê isso não conclui "meu conteúdo não foi salvo"; conclui que teve um
soluço técnico, e a tela continua mostrando a peça, porque a pintura vem
antes da resposta do banco. Agora ela abre dizendo que a alteração não chegou
ao banco e que vale recarregar para ver o que está gravado — com o detalhe
técnico embaixo, menor, que é o que torna o relato acionável.

### Persistência derivada de diff

`src/context/PostfyContext.tsx` tem dezenas de mutações no formato
`setAllX(prev => ...)`. Em vez de reescrever cada uma para chamar o banco,
`useColecaoSincronizada` compara o estado anterior com o novo e deriva os
inserts, updates e deletes.

Consequência: **qualquer mutação nova é persistida sem precisar lembrar de
nada** — e qualquer erro na camada de diff some com o dado em silêncio, porque
a tela já mostrou o resultado antes de o banco responder.

---

## Armadilhas

Onze regras. Todas vieram de bugs que chegaram a produção.

### 0. Import relativo em `api/` precisa da extensão `.js`

```ts
import { json } from './_lib/auth.js';   // ✅
// import { json } from './_lib/auth';   // ❌ derruba a função inteira
```

O `package.json` tem `"type": "module"`, então o Node carrega as funções como
ESM — e **em ESM a extensão é obrigatória no import relativo**. Sem ela o
módulo nem carrega: `ERR_MODULE_NOT_FOUND`, a função morre antes da primeira
linha, e a Vercel devolve `FUNCTION_INVOCATION_FAILED` — 500 sem corpo, sem
stack.

Foi isto que derrubou **todas** as rotas `/api` desde o primeiro dia, e custou
quatro rodadas de diagnóstico. O que torna a armadilha cara é que nenhuma
ferramenta local reclama: o TypeScript resolve `./x.js` para `./x.ts`, o
vitest usa a resolução do Vite, e o `vite build` nem olha para `api/`. Tudo
verde, produção morta.

O TypeScript aceita a extensão `.js` apontando para um arquivo `.ts` — é a
convenção do NodeNext e funciona nos dois lados.

Protegido por `tests/rotas-api.test.ts`.

### 1. Rota `/api` exporta um handler `(req, res)` pelo adaptador

```ts
async function handler(request: Request): Promise<Response> { ... }
export const POST = handler;      // para os testes chamarem direto
export default rota(handler);     // ✅ o que a Vercel executa
```

Escrevemos as rotas com `Request`/`Response`, que é o formato bom de testar.
Mas **a Vercel decide a assinatura inspecionando o formato do export, e essa
regra muda entre versões do builder** — e a versão que roda na nuvem não é a
do `package.json`, então não dá para fixá-la.

Isso quebrou duas vezes, com o mesmo sintoma:

1. `export default` com assinatura Web → tratado como handler do Node, chamado
   com `(req, res)`; `request.headers.get(...)` estoura num `IncomingMessage`
   e a função morre antes de responder.
2. `export const POST` sem default → reconhecido pelos builders novos,
   ignorado pelos antigos, que procuram só o default. Sem handler, crash de
   novo.

O adaptador em `api/_lib/rota.ts` sai desse jogo: exporta o formato que
**toda** versão entende e converte para Web por dentro. A detecção deixa de
importar.

O sintoma, das duas vezes: `FUNCTION_INVOCATION_FAILED` na URL, e
`"Falha na requisição (500)"` no app — que só aparece quando a resposta não é
JSON. Todos os nossos erros são JSON, então esse texto significa **crash**,
não erro tratado.

O adaptador também precisa ler o corpo de `req.body`, e não do stream: a
Vercel entrega handlers `(req, res)` com o corpo **já consumido e parseado**.
Montar o Request a partir do stream esgotado produz um corpo que nunca
termina — `request.json()` espera para sempre, a função não responde, não
estoura e não gera log. O sintoma é a requisição pendurada: foi assim que o
upload ficou parado em 0%, e as rotas GET esconderam o problema porque não
têm corpo para ler.

Protegido por `tests/rotas-api.test.ts`, que chama o default como a Vercel
chama — inclusive com corpo já parseado — e exige que ele escreva uma
resposta.

### 2. Id gerado no cliente tem que ser uuid

```ts
import { novoId } from './lib/sincronizacao';
id: novoId(),              // ✅
// id: `job-${Date.now()}`  // ❌ o Postgres recusa a linha inteira
```

Toda tabela usa `id uuid primary key`. Um id fora desse formato faz o insert
falhar com `invalid input syntax for type uuid` — e como a persistência roda
em segundo plano, **a tela segue mostrando o item que nunca foi salvo**.

`criarRepositorio.criar` manda o `id` junto no insert. Sem isso o Postgres
gera outro, a tela guarda o antigo, e a cada recarga o app não reconhece as
linhas e insere tudo de novo: um cliente virou 76 assim.

Protegido por `tests/ids.test.ts`, que varre o `src` atrás do padrão antigo.

### 3. Gravação entre tabelas segue a ordem de dependência

Uma ação pode tocar duas coleções ligadas por chave estrangeira — converter
lead em cliente cria o cliente e o contrato no mesmo render. As gravações
passam por uma fila única (`filaDeGravacao`), na ordem em que os hooks
`useColecaoSincronizada` são declarados.

**Reordenar esses hooks quebra isso sem nenhum sintoma imediato**: o filho é
gravado antes do pai, o Postgres recusa com `23503` e ninguém repete.

Protegido por `tests/ordem-de-gravacao.test.ts`.

### 4. Nada de dado da aplicação no navegador

Sem `localStorage` para dado de agência. Ele existia como cache e cobrou caro:
um cliente com logo em base64 ocupou 4,8 MB e estourou a cota. Pior que o
aviso era o efeito silencioso — parte do estado ficava só ali, e o que a tela
mostrava dependia de qual máquina abriu.

Preferências (tema, última agência) ficam em `user_settings`, com RLS por
linha. A sessão do Supabase Auth continua no `localStorage`: é o que mantém o
login entre reloads, e não é dado de agência.

Protegido pelo teste de guarda em `tests/ids.test.ts`, com essa exceção
escrita.

### 5. Arquivo vai para o R2, nunca para dentro do registro — e o bucket precisa de CORS

Sem `readAsDataURL`. Use `arquivosApi.enviar`, que pede URL pré-assinada e
manda o binário do navegador direto para o R2.

Sem armazenamento configurado, **não caia de volta no base64** — era ele o
problema. A tela oferece colar a URL.

O bucket precisa de **política de CORS**, e isso não é opcional: o PUT parte
do navegador, então sem a origem liberada ele é bloqueado antes de sair e a
barra trava em 0% — sem erro no console da função, porque a função nem é
chamada. O bucket `orquesia-midia` estava sem nenhuma regra, e foi essa a
causa da primeira falha de upload em produção. Ver `.env.example`.

### 6. `vercel.json` não é validado pelo CI

O CI roda `tsc`, testes e `vite build`. **Nenhum deles olha o `vercel.json`**,
que só é validado no deploy de verdade.

Já passou um cron de 5 minutos com o CI verde: contas Hobby da Vercel só
aceitam cron diário, e isso derruba o deploy inteiro. Por isso o agendamento
da fila de publicação nunca morou no `vercel.json` — ele mora no `pg_cron`,
dentro do Postgres (ver **O agendador mora no banco**, abaixo).

O `rewrite` para `/index.html` também mora ali, e é **ele** que faz o F5
funcionar fora da raiz: agora que cada menu tem URL própria, sem o rewrite
recarregar em `/calendario` devolve 404 da Vercel antes de o app existir. O
padrão exclui `/api/` de propósito — engolir esse prefixo faria toda função
serverless devolver HTML.

A **ordem** dos rewrites também é regra: a Vercel avalia de cima para baixo e
para no primeiro que casa, e o coringa `/((?!api/).*)` casa com tudo. Se ele
subir, `/robots.txt` e o desvio dos robôs de prévia de link (por `user-agent`,
para `/api/seo`) deixam de existir — sem erro nenhum, só voltam a servir o
`index.html`.

**E o plano Hobby aceita 12 funções serverless por deploy.** Passar disso não
dá erro de código: `tsc`, vitest e `vite build` ficam verdes — nenhum deles
conta arquivos em `api/` — e **o deploy inteiro falha**, com a produção presa
na versão anterior. A branch da lixeira ficou quatro deploys sem subir por
causa de duas rotas novas, que levaram o total a 14.

Rota nova, portanto, significa **juntar duas que já existem**. Foi o que
aconteceu com a exclusão imediata de agência: virou um modo de
`api/expurgar-lixeira.ts` (GET com o segredo do cron varre; POST com sessão de
admin apaga uma), porque as duas já chamavam a mesma `apagarAgenciaDeVez`. E
foi por isso que a sonda `api/ping.ts` saiu — ela não fazia parte do produto,
e o slot dela era a diferença entre subir e não subir.

`tests/rotas.test.ts` lê o `vercel.json` e confere as quatro coisas — inclusive
que o padrão do desvio casa com `facebookexternalhit` e **não** casa com Chrome
ou Safari — e conta as funções em `api/`. É a única guarda que existe para
esse arquivo e para o limite do plano.

Mudança nesse arquivo merece desconfiança dobrada — CI verde ali não
significa nada.

### 7. Helper de RLS no schema `private` mantém o EXECUTE padrão

```sql
create function private.eh_admin_da_plataforma() ... security definer;
grant execute on function private.eh_admin_da_plataforma() to public;  -- ✅
-- revoke all on function ... from authenticated;                       -- ❌
```

A policy resolve a função pelo OID, mas o privilégio de execução é conferido
**em tempo de execução, como o usuário da sessão**. Revogar o `EXECUTE` faz
toda leitura da tabela protegida falhar com `42501`.

Quem impede a chamada direta é o schema `private` não conceder `USAGE` — e o
PostgREST só expõe `public`.

---

### 8. Quem chega por convite já tem agência

`garantirAgencia()` cria a agência de quem não tem nenhuma. No fluxo de
convite isso é errado: a agência é a de quem convidou.

```ts
cadastrar({ ..., criarAgenciaPropria: false });   // ✅ na tela de convite
```

O convidado ficava em duas agências e entrava na própria, vazia. **No banco a
diferença entre as duas linhas foi de 129 ms** — a agência nasceu antes do
vínculo, e a escolha da agência inicial era `membros[0]` de uma consulta sem
`order`, que o Postgres não promete.

O sintoma engana dos dois lados: para quem convidou, o convite parece não ter
funcionado; para o convidado, o sistema parece vazio. As duas chamadas
funcionam — só estão na ordem errada.

Só a correção na tela não cobre tudo. Com confirmação de e-mail ligada o
cadastro não abre sessão, e a criação automática dispara depois, no login
normal. Por isso `garantirAgencia` também pergunta ao banco
(`tenho_convite_pendente()`, `security definer` porque a RLS de `invites` só
deixa owner/admin ler).

Protegido por `tests/convite.test.ts`.

---

### 9. Tela não afirma o que não mediu

O Financeiro do SaaS calculava `MRR = agências × R$ 197` — contando toda
agência criada, inclusive as em teste —, projetava o ARR em cima disso, e
trazia `100% adimplentes`, `+18,4% este mês` e `Ticket Médio R$ 197,00` como
texto fixo. Embaixo, quatro "transações" de agências que nunca existiram na
base: Vanguarda Social, Pixel Mídia, Creative Hub.

**No dia em que isso foi encontrado eram três agências, todas em teste, R$ 0,00
de receita. A tela dizia R$ 591,00.**

Não existe assinatura da agência com o SaaS nem registro de cobrança no banco
— `plans` é outra coisa, é o catálogo que cada agência monta para os clientes
dela. Sem esses dados, qualquer número ali é chute.

Número inventado em tela financeira é pior que tela vazia: ele é usado para
decidir. Enquanto o dado não existir, a tela mostra o que o banco sabe e
**diz o que falta, com nome** — a mesma regra da aba Integrações.

Protegido por `tests/telas-honestas.test.ts`, que varre `src/components`
depois de remover os comentários: o projeto registra o bug nos comentários, e
sem essa limpeza a guarda acusaria a própria memória do bug.

---

### 8.1 Hook depois do `return null` derruba o app inteiro

```tsx
const [aberto, setAberto] = useState(false);   // ✅ todos aqui em cima
if (!isOpen) return null;
// const [texto, setTexto] = useState('');     // ❌ erro #310, tela branca
```

O React exige a **mesma lista de hooks em toda renderização**. Um componente
que faz `if (!isOpen) return null;` e declara `useState` depois disso roda
dois conjuntos diferentes — poucos com a modal fechada, todos quando ela abre
— e o React não degrada: derruba a árvore com `Rendered more hooks than
during the previous render`, que em produção chega minificado como
**`Minified React error #310`**, na tela de erro genérica.

O que torna a armadilha cara é que **nada local acusa**: `tsc` não sabe o que
é hook, o vitest não monta componente, e o `vite build` compila feliz. É a
mesma família da armadilha 0 — tudo verde, produção morta. O projeto não roda
eslint (`bun run lint` é `tsc --noEmit`), então a regra
`react-hooks/rules-of-hooks`, que pegaria isso de graça, não existe aqui.

Só acontece quando o componente **fica montado** com a prop falsa. Se o pai
escreve `{aberto && <Modal/>}`, ele monta e desmonta, e a contagem nunca
diverge. Escrevendo `<Modal isOpen={aberto}/>`, que é o padrão aqui, diverge
sempre. Foi assim nos dois casos que existiram: o botão de teste da
publicação em `CreateJobModal`, e o `useState(defaultMessage)` do
`WhatsAppShareModal` — este último quebrava "compartilhar no WhatsApp" desde
que foi escrito, e ninguém tinha percebido. (Aquele arquivo não existe mais:
virou a aba Compartilhamento, e deixar de ser modal com `isOpen` tirou a
armadilha da raiz, em vez de contorná-la.)

A ordem certa é sempre a mesma: **todos os hooks no topo, antes de qualquer
`return`**. Quando o valor inicial depende de algo que só existe depois da
guarda, o estado nasce vazio e um `useEffect` o preenche — que também
conserta o valor velho preso do `useState(x)`, lido só na primeira
renderização.

Protegido por `tests/hooks-antes-do-return.test.ts`.

---

### 8.2 Toda data é do fuso da **agência**, nunca do dispositivo

`workspaces.timezone` ficou desde a primeira migração **sem ninguém ler** —
aparecia como rótulo em duas telas e nada mais. É a mesma classe do
`trial_ends_at`: coluna que parece uma regra e não é.

O que segurava era um acidente. `datetime-local` interpreta no fuso do
navegador, `toLocaleString` também, e a grade do calendário comparava
`getDate()` dos dois lados — tudo no fuso do dispositivo, e portanto coerente
**desde que uma pessoa só, num aparelho só, agende e leia**. Quebra em três
casos que existem:

- membro da equipe em outro estado vê horário diferente do colega, no mesmo
  post;
- o **portal do cliente** formata no fuso do aparelho *dele*: "sai às 10:00"
  vira 11:00 para um cliente em Brasília;
- celular com fuso automático errado agenda errado, sem aviso nenhum.

`src/lib/fusoHorario.ts` guarda o fuso num lugar só, definido **durante a
renderização** do contexto (efeito seria tarde: a primeira pintura após trocar
de agência mostraria o fuso anterior). Os formatadores de `utils.ts` o aplicam
por padrão.

**O padrão é por omissão, e isso é a decisão central.** São 72 pontos que
mostram data, em 26 arquivos; exigir o fuso em cada chamada garantiria
esquecer algum, e esquecer aqui **não quebra nada visível** — mostra o horário
errado com cara de certo. Mesma lógica da persistência derivada de diff: o
caminho certo é o que não exige lembrar de nada.

Três detalhes que custaram tempo:

- **`new Date(':00Z')` devolve 1º de janeiro de 2000**, não data inválida. O
  V8 é permissivo aqui, então `deParedeParaUtc` confere o formato com regex
  **antes** de o `Date` ver o texto — um campo vazio viraria um agendamento em
  2000, que o cron publicaria na primeira passada por já estar vencido.
- **A casinha do calendário é rótulo, não instante.** Ela nasce de
  `new Date(ano, mes, dia)`, meia-noite local; convertê-la pelo fuso a moveria
  um dia. Por isso `chaveDoDia` sai dos números da grade, e quem é convertido
  é o conteúdo.
- **O teste de `descreverBuild` não testava nada disso.** Ele criava a data no
  fuso do runner e conferia a saída no mesmo fuso: os dois lados se
  cancelavam, e ele passava em qualquer máquina sem nunca afirmar em que fuso
  o rodapé deveria estar. Agora o fuso vai explícito em toda asserção.

E a tela de `Configurações → Preferências` **mentia**: o botão de salvar era
`setSaved(true)` e mais nada, seguido de "Preferências salvas com sucesso!".
Nenhuma chamada ao banco. Quatro campos saíram junto — idioma, prazo de
auto-aprovação, prazo padrão de entrega e os dois alertas —, porque nenhum
tinha efeito em lugar nenhum. Campo que não faz nada é pior que campo ausente:
ele é configurado, e a pessoa passa a contar com o que ele promete.

Protegido por `tests/fuso-horario.test.ts`, que reprova qualquer `toLocale*`
de data sem fuso em `src` — depois de remover os comentários, senão a guarda
acusaria a própria memória do bug.

---

### 9.1 O navegador enfileira, o cron envia

O e-mail automático saía do navegador (`emailApi.disparar`) logo depois de a
mudança estar gravada. Fechar a aba no mesmo segundo interrompia o envio: o
conteúdo ficava aprovado e o aviso não saía, sem erro em lugar nenhum.

Agora `dispararAutomacoes` só faz um insert em `email_queue` — que acaba
antes de a aba fechar — e quem envia é `api/publicar.ts`, a mesma rota que o
agendador chama de 5 em 5 minutos. Três tentativas por item; depois disso
fica em `falhou` com o motivo à vista, em vez de ser retentado para sempre.

Note que o e-mail depende do agendador, então **tudo o que atrasa a
publicação atrasa o aviso junto** — foi o que aconteceu enquanto o cron
morava no GitHub Actions (ver a seção do agendador, abaixo).

**O destinatário é congelado no insert.** O modelo diz "cliente" ou
"agência", e quando é a agência o destino é quem está na sessão — o cron não
tem sessão para perguntar isso depois.

Duas coisas que parecem detalhe e não são:

- A tela diz **"e-mail na fila"**, não "enviado". Quem envia é o cron, daqui
  a alguns minutos, e um endereço inválido só se revela lá.
- O **webhook continua saindo do navegador**: ele é ida e volta que a tela
  mostra na hora ("destino respondeu 200"). Enfileirá-lo trocaria uma
  resposta útil por um "na fila" que não diz nada.

`email_queue` não tem política de UPDATE para sessão autenticada, de
propósito: quem marca como enviado é o cron, com a chave de serviço. Uma
política aqui deixaria o navegador afirmar que enviou o que nunca saiu.

A rota `api/send-email.ts` deixou de existir — o corpo dela virou
`api/_lib/emails.ts`, chamável dos dois lados. Isso também devolveu um slot
de função, que é o que o Stripe ocupou (ver armadilha 6).

---

### 9.2 O aviso ao cliente tem dois modos, e o motor é quem decide

Dez peças enviadas na segunda-feira viravam dez e-mails em quinze minutos. O
efeito não é o cliente ficar bem informado — é ele parar de abrir todos, e aí
o aviso que importa se perde junto.

`workspaces.notificacao_aprovacao` escolhe entre `cada` (o de sempre, e o
padrão) e `lote`. No modo de lote **nenhum e-mail automático sai**; quem
avisa é a agência, pelo botão "Aprovação em massa" no quadro.

**A checagem mora em `enfileirarEmail`, não nas telas.** O evento
`conteudo_aguardando_aprovacao` é disparado de vários lugares — o seletor do
card, o detalhe do conteúdo, o botão da modal —, e filtrar em cada um
garantiria esquecer um. Esquecer aqui é o pior caso: o cliente recebe os dois
avisos, e a preferência vira enfeite.

`email_queue` passou a aceitar uma linha que fala de **vários** conteúdos:
`job_id` deixou de ser obrigatório, e entraram `client_id` e `quantidade`. O
check `job_id is not null or client_id is not null` é o que impede a linha
órfã — sem ele, uma linha sem os dois só revelaria o problema na hora de
enviar, tarde demais.

**A contagem é congelada no insert**, pela mesma razão que o destinatário já
era: o cron envia minutos depois, e o número de "depois" já seria outro se
alguém aprovasse no meio-tempo.

O botão exige **um cliente escolhido** no filtro. Com "todos", o lote
misturaria clientes e o aviso iria para quem não deveria ver o conteúdo dos
outros.

Protegido por `tests/fluxo-de-aprovacao.test.ts`.

---

### 10. No portal não há sessão — logo, não há persistência por diff

`useColecaoSincronizada` sai cedo quando `isAuthenticated` é falso. **Toda
mutação feita de dentro do Portal do Cliente morre no estado da aba**: a tela
mostra o resultado, o banco nunca é chamado, e o F5 apaga tudo sem erro
nenhum. Foi assim que o envio de material do cliente ficou decorativo por
meses — a galeria exibia o arquivo, `client_materials` não tinha a linha.

Quem grava ali é RPC `security definer`, com o token da sessão como
credencial:

```ts
if (noPortal) { void gravarClienteNoPortal({ passwords: proximas }); return; }
```

`noPortal` (`portalToken && !isAuthenticated`) fica no contexto, num lugar só.
Mutação nova que o portal possa disparar precisa do desvio — ou volta a ser
uma tela que mente sobre o que gravou.

E o recorte por papel é do **banco**, não da tela: `portal_dados` não devolve
`passwords`, `invoices`, `briefing` nem `files` para o aprovador. Esconder aba
com o dado já no navegador seria a armadilha 9 outra vez. `portal_token`
também não sai mais de lá, para papel nenhum — e `annotations` e `notes`
acompanham, pela mesma regra e para papel nenhum: é o que a agência escreve
*sobre* o cliente, lido pelo próprio cliente.

**A função responde com `to_jsonb(cliente)`, que é a linha inteira.** Coluna
nova, portanto, nasce visível no portal sem ninguém ter decidido isso — foi
assim que `passwords`, `invoices` e `briefing` saíram na primeira versão. Toda
coluna acrescentada a `clients` passa por esta decisão, e a subtração que vale
para todos os papéis vai **antes** do `if usuario.role`: dentro dele, ela
poupa só quem não é editor, e o editor é o cliente.

Protegido por `tests/usuarios-do-cliente.test.ts`, que lê a migração depois de
remover os comentários e confere o recorte, o papel em cada escrita, os
`grant ... to anon` e que cada `supabase.rpc` do portal aponta para função que
existe — nome de RPC é string, e um erro de digitação só aparece na frente do
cliente. `tests/anotacoes-do-cliente.test.ts` cobre a parte que envelhece
sozinha: `portal_dados` é redefinida por `create or replace` em mais de uma
migração, e ler a primeira que aparecer afirmaria o recorte de uma versão que
o banco já não tem — a guarda toma a **última** pelo nome do arquivo.

### 10.1 O que o cliente faz no portal não chegava à agência por e-mail

O painel sempre recebeu: `portal_aprovar`, `portal_pedir_ajuste`,
`portal_comentar` e `portal_enviar_material` gravam em `notifications` desde
que existem. **O e-mail nunca saiu**, e não foi esquecimento — é a armadilha
10 num degrau acima.

Quem enfileira e-mail é `dispararAutomacoes`, que roda no navegador **com
sessão**, e `email_queue` só aceita insert de membro da agência. No portal não
há sessão. Então a ação do cliente morria no painel, enquanto a tela de
Automações oferecia o gatilho *"quando o cliente aprova um conteúdo"* — que só
disparava quando a **agência** mudava o status na própria tela. Rótulo que
descreve o que não acontece é a família do `trial_ends_at`, agora no motor de
automações.

Quem enfileira agora é `private.enfileirar_email_do_portal`, chamada pelas
RPCs. Três decisões:

- **Isso é uma segunda resposta para "este e-mail sai?", e é deliberado.** O
  lado do navegador pergunta às `automations`; este pergunta ao modelo
  (`email_templates.ativo`). Se o portal também exigisse regra de automação,
  **nada sairia por padrão** — não há automação semeada em agência nenhuma —, e
  a agência concluiria que o aviso não funciona.
- **A preferência é conferida no enfileirar, nunca em quem dispara.** O evento
  sai de três funções, e filtrar em cada uma garante esquecer uma. Esquecer
  aqui é o pior caso: a agência desliga na tela e continua recebendo, e a chave
  vira enfeite. É a mesma razão de `notificacao_aprovacao` morar em
  `enfileirarEmail`.
- **O destinatário é o dono e os admins ativos**, resolvido por
  `private.destinatarios_da_agencia` — `auth.users` não é legível por sessão
  nenhuma, e uma coluna `email` em `workspace_members` envelheceria em silêncio
  no dia em que alguém trocasse o endereço da conta.

**"Abriu o portal" não pode se apoiar no login**: a sessão do portal dura 30
dias, então a agência saberia de uma visita por mês. E não pode se apoiar em
`portal_dados`, que é `stable` e não escreve. Por isso existe
`portal_registrar_acesso`, chamada uma vez por abertura do portal — do
contexto, não da `ClientPortalView`, onde qualquer remontagem viraria um aviso
novo.

**Não há janela de silêncio, e isso foi escolhido sabendo do risco.** Cada
visita rende um aviso × cada admin; o precedente está na seção 9.2, onde dez
peças viraram dez e-mails e o efeito foi o cliente parar de abrir todos. As
saídas existem e estão em `Configurações → Preferências`
(`workspaces.avisar_acesso_do_portal` e `avisar_acoes_do_cliente`, as duas
ligadas por padrão) e em `Admin → E-mails`, pelo modelo. Se virar ruído, a
janela entra em `portal_registrar_acesso`, num lugar só.

`ultimo_acesso` passou a ser carimbado a cada visita, e **antes** da chave: ele
não é aviso, é o fato. Ele só marcava o login, então a ficha dizia "último
acesso há 29 dias" de quem entrava todo dia — uma data verdadeira medindo a
coisa errada.

#### O sino não era tempo real, e o popover afirmava que era

`Notificações da Agência` trazia o texto fixo **"Tempo Real"** e não havia
assinatura nem sondagem: as notificações vinham na carga inicial e só. Como
tudo o que o cliente faz é gravado por RPC no servidor, **nada disso chegava a
uma aba já aberta** — quem deixasse o Orquesia aberto a manhã inteira não via
nada até o F5, com a tela dizendo o contrário. Armadilha 9 dentro do painel de
avisos.

A sondagem é de um minuto, com o padrão do `AvisoDeAtualizacao`: intervalo
**e** volta do foco, porque o navegador estrangula timer de aba em segundo
plano, que é onde essa aba passa o dia.

Não é Realtime do Supabase de propósito: ele depende de a tabela estar na
publicação do projeto, que é um botão fora deste repositório — dependência que
ninguém vê quebrar é como o agendador do GitHub Actions morreu por 52 horas
sem sintoma.

As linhas que a sondagem traz entram pelo `marcarComoVindoDoBanco`, e **só as
que faltam**: sem a marca o diff tentaria gravá-las de volta, e reaproveitar as
que já estão no estado desfaria o "lida" de quem acabou de clicar no sino.

Protegido por `tests/avisos-do-portal.test.ts`. A guarda das duas listas
fechadas existe por um erro cometido escrevendo a própria migração: recriar o
`check` de `email_queue.evento` é **reescrever a lista inteira**, e a primeira
versão saiu sem `lote_aguardando_aprovacao`. Esquecer um valor que já existe é
pior que esquecer o novo — o `add constraint` valida as linhas gravadas, então
a migração falharia na agência que já usou o lote, ou passaria limpa e
derrubaria o próximo aviso em massa.


---

---

## Performance: o gargalo é o que se carrega, não o que se guarda

`carregarTudo` puxava a agência **inteira** em toda sessão — todos os jobs,
logs, notificações, materiais e apontamentos, sem limite e sem paginação. Com
100 jobs é instantâneo; com 5.000 o login demora segundos e **cada edição**
passa pelo `diferenciar()`, que faz um `JSON.stringify` por linha.

O que torna isso perigoso é que não dependia de a agência crescer. Nada era
arquivado, então toda agência caminhava para lá só pelo tempo de uso.

**A regra que substitui isso: trabalho aberto sempre vem; trabalho concluído
só o recente.** Uma agência com três anos tem dezenas de jobs abertos e
milhares de publicados, e são os abertos que a tela precisa para funcionar.
`DIAS_DE_HISTORICO = 90` em `src/lib/db.ts`.

Clientes, leads, propostas e contratos continuam vindo inteiros, de
propósito: são limitados pelo tamanho do negócio, não pelo tempo. Paginá-los
quebraria o seletor de cliente e o funil sem ganho nenhum.

### O que sai da janela é buscado sob demanda — e vem **marcado**

Calendário navegando para trás e relatório de período longo chamam
`garantirJobsDoPeriodo`, que busca o que falta e junta ao estado.

Essas linhas precisam ser invisíveis para o diff: sem isso o
`useColecaoSincronizada` as vê como inserção e tenta **gravar de volta tudo
que acabou de ler** — a chave primária recusaria uma a uma, em silêncio,
dentro da fila. É a mesma razão de a carga inicial marcar as dela.

#### A bandeira booleana era o bug, não a solução

O que existia aqui era um `aplicandoCargaDoBanco.current = true`: uma bandeira
global que dizia "pule este commit inteiro", baixada por um efeito **sem lista
de dependências** — ou seja, no próximo render que acontecesse.

```ts
aplicandoCargaDoBanco.current = true;          // ❌ antes do updater
setAllJobs((atuais) => {
  const novos = encontrados.filter((j) => !conhecidos.has(j.id));
  return novos.length > 0 ? [...atuais, ...novos] : atuais;   // ← mesma referência
});
```

**Quando não há linha nova, o updater devolve `atuais` — a mesma referência —
e o React desiste do render.** Sem render, o efeito que baixa a bandeira não
roda. Ela fica erguida, esperando um commit que não vem.

E aí a próxima edição de verdade é **descartada**, porque o efeito pula a
gravação *e ainda avança `anterior.current`*:

```ts
const antes = anterior.current;
anterior.current = linhas;          // ← avança sempre
if (aplicandoCargaDoBanco.current) return;   // ← e só então desiste
```

Avançado o ponteiro, aquela mudança nunca mais entra num diff. Não há erro,
não há repetição, não há sintoma: **a tela mostra o valor novo e o banco fica
com o velho**, até o F5. Foi assim que uma data editada de 12 para 14 voltou a
12, e que uma ideia recém-criada não chegou ao banco — dois relatos, uma causa.

**A correção é recortar por linha, não por commit.** `idsVindosDoBanco` guarda
os ids que acabaram de ser lidos, e o efeito remove **só esses** das inserções:

```ts
const d = diferenciar(antes, linhas);
const doBanco = idsVindosDoBanco.current[nome];
if (doBanco?.size) {
  d.inseridos = d.inseridos.filter((l) => !doBanco.has(l.id));
  doBanco.clear();
}
```

Só `inseridos` precisa do filtro, e isso é o que torna a correção correta:
linha vinda do banco é **nova** para o diff, enquanto a edição do usuário
sobre uma linha que já existia cai em `atualizados` e passa. Uma carga e uma
edição no mesmo commit deixam de se atrapalhar — o caso que a bandeira também
errava, e que ninguém tinha notado.

A marca é feita **dentro do updater**, depois da saída que devolve `atuais`:
fora dele ela valeria mesmo quando o estado não muda, e ficaria pendurada
exatamente como a bandeira ficava.

**As quatro guardas que existiam aqui passavam.** Elas exigiam que a bandeira
fosse levantada antes do `setAll`, baixada depois das coleções e testada no
efeito — descreviam o mecanismo com precisão, e o mecanismo perdia dado. Agora
elas exercitam a decisão com o `diferenciar` de verdade: carga não vira
insert, edição vira update, e as duas juntas num lote continuam valendo as
duas. Guarda que descreve o mecanismo aprova qualquer mecanismo com aquela
forma.

### Cache: quase nenhum, e não no navegador

O estado em memória do React já é o cache da sessão. A armadilha 4 proíbe
`localStorage` para dado de agência, e o ganho de guardar mais é pequeno
perto do de carregar menos — foi por isso que a resposta aqui foi janela, e
não cache.

Dois lugares onde ele vale, e são os dois que já existem:

- **`carregarAparencia()`** é memoizada por sessão. É a consulta mais chamada
  do produto — entrada, cadastro e porta do portal são anônimas e a leem em
  toda abertura — e devolve uma linha que muda quando o dono mexe no Design.
  `esquecerAparencia()` limpa depois de salvar, senão quem trocou o logo
  continuaria vendo o antigo.
- **`api/seo.ts`** responde com `cache-control: public, max-age=300`, para o
  robô de prévia não bater no banco a cada compartilhamento.

**Redis não entra.** Não há servidor de aplicação onde ele ficaria: o
navegador fala direto com o Supabase, e as funções serverless são efêmeras —
um cache dentro delas nasce frio e morre em minutos. O único caso legítimo
seria limite de taxa global entre containers, e esse já é resolvido contando
em `portal_codigos`.

### O agendador tem orçamento de tempo, não lote fixo

`api/publicar.ts` publicava `LOTE = 10` por passada. Lote fixo só funciona se
a estimativa de tempo estiver certa: alto demais estoura o tempo da função
**no meio de uma publicação** — a peça vai ao ar e a fila não sabe, que é o
pior desfecho desta rota —, baixo demais segura a fila no pico, e todo mundo
agenda para 9h e 18h.

Agora a passada publica o que couber em `ORCAMENTO_MS` (45s numa função de
60s) e para. O resto é o primeiro da próxima, cinco minutos depois. A
resposta traz `adiados`: diferente de zero de forma seguida é o sinal de que
cinco minutos já não bastam.

Protegido por `tests/carregamento.test.ts`.

---

## O agendador mora no banco, e isso foi medido

`/api/publicar` é a rota que publica a fila, renova os tokens do Instagram e
esvazia `email_queue`. Ela não se chama sozinha — alguém precisa bater nela
de 5 em 5 minutos.

Esse alguém **já foi o `schedule` do GitHub Actions**, e o número que tirou
ele de lá:

| | |
|---|---|
| workflow ativo | 52,6 horas |
| passadas que `*/5` pedia | 631 |
| passadas reais | **15** |
| taxa | **2,4%** |

Intervalos reais de 2 a 5 horas entre uma passada e outra. O comentário que
estava no workflow assumia o contrário — "pode atrasar sob carga, aceitável
para post agendado, que já tolera minutos". Tolera minutos; não tolera horas.
Um post marcado para as 10:00 saindo às 14:00 é a agência explicando ao
cliente dela.

**Não era erro de configuração.** O `schedule` do GitHub é best-effort por
definição, e a documentação deles diz isso. Para CI não custa nada; para hora
de publicação, custa tudo. A lição que fica é mais ampla: *serviço grátis
best-effort não vira compromisso de produto porque o cron está escrito
certo.*

Quem agenda agora é o **`pg_cron`**, no Postgres que já é nosso — sem
fornecedor novo e sem o segredo sair de casa. O cron da Vercel seria o lugar
natural e não serve: conta Hobby só aceita cron diário, e `*/5` derruba o
deploy inteiro (armadilha 6).

Três coisas que não são detalhe:

- **O `CRON_SECRET` vive no Vault do Supabase, nunca na migração.** Migração
  é arquivo versionado, e o projeto já carrega uma senha no histórico do git
  por ter esquecido isso uma vez. `private.disparar_publicador()` lê
  `vault.decrypted_secrets` pelo nome; quem cadastra o valor é uma pessoa, no
  SQL Editor, fora do git. O comando está no cabeçalho da migração.
- **Um agendador só.** O `schedule:` saiu de `publicar.yml` de propósito —
  deixá-lo "como reserva" faria os dois esconderem a morte um do outro, e o
  `pg_cron` parado passaria despercebido enquanto posts saíssem atrasados.
  Com um só, a parada aparece na fila da tela de Publicações, em pendente. O
  `workflow_dispatch` continua, para disparar à mão ao testar.
- **A passada é assíncrona.** `net.http_get` enfileira e volta na hora, então
  o cron não fica preso nos 45 s de orçamento da função. A resposta cai em
  `net._http_response`.

Onde olhar quando a publicação não sai:

```sql
select start_time, status, return_message
  from cron.job_run_details
 where jobid = (select jobid from cron.job where jobname = 'publicar-fila')
 order by start_time desc limit 20;

select created, status_code, content::text
  from net._http_response order by created desc limit 20;
```

`status_code` 401 significa que o valor no Vault e o da Vercel divergiram —
o mesmo sintoma que derrubava o workflow.

### `extensions.net.http_get` não é schema errado — é nome de três partes

`create extension pg_net with schema extensions` registra a extensão ali, mas
as funções **não** vão junto: o pg_net fixa o schema `net` no próprio control
file, e é em `net.http_get` que elas ficam. Escrever `extensions.net.http_get`
faz o Postgres ler *banco*.*schema*.*função* e recusar com
`0A000: cross-database references are not implemented`.

O que torna isso caro é o momento em que aparece. **A migração aplica limpa**:
PL/pgSQL só resolve nome na execução, então `create or replace function`
aceita o corpo sem conferir nada e o `cron.schedule` grava. A primeira falha
chega na primeira passada, como uma linha em `cron.job_run_details` que
ninguém abre — nada publica, a fila enche de `pendente`, e não há erro em
lugar nenhum. Exatamente o sintoma que o `pg_cron` veio resolver.

`net` também precisa estar no `search_path` da função: ela é `security
definer` com caminho fixo, então o schema não entra por herança da sessão.

**E migração escrita não é migração aplicada.** Esta ficou quatro commits no
repositório sem nunca ter sido aplicada — com o `schedule:` do GitHub já
removido, o produto passou esse tempo **sem agendador nenhum**. A regra do
banco compartilhado corta nos dois sentidos: aplicar cedo demais quebra a
`main`, e aplicar nunca desliga o produto em silêncio. Antes de fechar a
entrega, confira no banco (`select * from cron.job`), não no arquivo.

`tests/agendador.test.ts` já existia e conferia a **fiação de fora** — um
`cron.schedule` só, com `unschedule` antes, workflow sem `schedule`,
`vercel.json` sem `crons`, segredo fora do git. Nada olhava para dentro do
corpo da função, que é onde o erro estava. Agora olha: o disparo tem que usar
`net.http_get` com `net` no `search_path`, e nenhuma migração pode conter nome
de três partes.

---

## A Biblioteca lê o balde, e a pasta do cliente é derivada

`Biblioteca` mostra todo arquivo que a agência tem no R2. Duas decisões de
desenho, e as duas têm alternativa óbvia que não serve:

**Ela lê o balde, não uma tabela de índice.** Índice seria mais simples de
consultar e só conheceria o que foi enviado **depois de ele existir** — o
acervo de uma agência em uso já está no R2, e a tela começaria vazia
escondendo meses de arquivo. Mentir por omissão no primeiro dia é a armadilha
9 com outra roupa.

**A pasta do cliente sai do uso, não da chave.** A chave é
`workspaceId/timestamp-uuid-nome`: plana, sem cliente. Pôr o cliente ali
resolveria os arquivos novos e deixaria os antigos órfãos para sempre — e o
mesmo arquivo pode servir a dois clientes, que uma pasta física não
representa. `levantarUsos()` cruza `jobs.media_urls`, `client_materials.url` e
`clients.files`, e isso dá de graça a resposta que importa antes de excluir:
*em quantos conteúdos esta mídia está?*

As três consultas vão ao **banco**, e não ao estado já carregado: `carregarTudo`
traz só 90 dias de conteúdo concluído, então contar pelo estado marcaria como
"sem uso" a mídia de um post mais antigo — exatamente no momento em que a
pessoa confia no número para decidir se pode apagar.

Três coisas que não são detalhe:

- **Listar e apagar são modos de `api/upload-url.ts`**, não rotas novas. São
  12 de 12 funções (armadilha 6), e as credenciais do R2 já moram lá. `GET`
  lista, `DELETE` apaga, `POST` continua pedindo a URL de envio.
- **A chave é conferida contra a agência antes de apagar.** A conferência de
  membro olha o `workspaceId` da query; sem `chave.startsWith(workspaceId + '/')`
  ela vira enfeite — quem tem uma agência qualquer mandaria a chave de outra e
  apagaria o arquivo dela. Pelo mesmo motivo a listagem usa o prefixo **com a
  barra**: `abc` casaria com `abcdef/`.
- **Balde sem credencial não é biblioteca vazia.** `listarObjetos` devolve `[]`
  sem configuração, então a checagem de `r2Configurado()` vem **antes** do
  desvio de GET/DELETE, e a tela mostra o nome das variáveis que faltam. Pela
  mesma razão o estado vazio não aparece quando a leitura falhou: "nenhum
  arquivo" depois de um erro é a frase que faz a pessoa concluir que perdeu o
  acervo.

Protegido por `tests/biblioteca.test.ts`.

### Teste com data absoluta apodrece sozinho

Dois testes do agendamento comparavam a saída de `quandoDeveSair` com
`2026-09-14T00:05:00.000Z`. Passaram cinco dias e começaram a falhar **com o
código intacto**: `quandoDeveSair` trata data no passado como agora — que é a
regra do "agendei para agora" —, então assim que o calendário alcançou a data
escrita no teste, as asserções passaram a receber a próxima passada a partir
de *hoje*.

É a mesma família do teste de `descreverBuild` (armadilha 8.2), e a regra que
fica é: **asserção com instante absoluto vai na função que não olha o
relógio.** `proximaPassada` arredonda e não lê `Date.now()`; `quandoDeveSair`
lê, e o teste dela usa `Date.now()`, por isso não envelhece.

A primeira guarda que escrevi para isso procurava o literal colado em
`quandoDeveSair(` e não achava nada — na prática o literal chega por um
helper, que era o caso real. Guarda que só procura o que você lembrou de
escrever não é guarda.

---

## Instagram: é o login do **Instagram**, não o do Facebook

Existem dois caminhos para publicar, e escolher o errado não dá erro nenhum
até a pessoa já ter digitado a senha:

| | login do Facebook | **login do Instagram** ← o nosso |
|---|---|---|
| entra com | conta do Facebook | conta do Instagram |
| exige Página | sim | não |
| token que publica | o **da Página**, via `/me/accounts` | o da conta |
| autorização | `www.facebook.com/.../dialog/oauth` | `www.instagram.com/oauth/authorize` |
| troca do código | `graph.facebook.com` (query) | `api.instagram.com` (**POST form**) |
| chamadas | `graph.facebook.com` | `graph.instagram.com` |
| app id | o do app da Meta | **outro**, em Instagram → Configuração da API |

O projeto nasceu com o primeiro implementado e o segundo configurado na
Meta. A prova de qual é o nosso está no teste manual que passou: `/me`
devolveu `28732739896414585` e **esse mesmo id** publicou em `/media`. No
fluxo do Facebook, `/me` devolve o usuário do Facebook, e um POST em
`/{id-do-facebook}/media` é recusado.

Três armadilhas dentro dessa, todas com o mesmo sintoma — falha depois do
login, com mensagem que não nomeia a causa:

1. **`INSTAGRAM_APP_ID` não é `META_APP_ID`.** São apps diferentes, com ids
   diferentes, no mesmo painel.
2. **`pages_show_list` e `pages_read_engagement` invalidam a autorização.**
   São escopos do fluxo do Facebook. Só `instagram_business_basic` e
   `instagram_business_content_publish` entram.
3. **A URL de retorno tem que bater caractere a caractere** entre o que
   mandamos ao abrir a autorização, o que mandamos ao trocar o código e o que
   está cadastrado no painel. `Admin → Integrações` mostra o valor exato,
   vindo do servidor, com botão de copiar — escrito à mão na tela ele
   envelheceria, e o valor certo depende de `APP_URL`.

### Publicar são dois passos, e o segundo espera o primeiro — para foto também

`POST /{conta}/media` cria um **contêiner**: a Meta guarda a URL e vai
**baixar e processar** o arquivo por conta dela. `POST /{conta}/media_publish`
só funciona depois que esse processamento termina. Publicar antes devolve

```
The media is not ready for publishing, please wait for a moment
```

A espera existia aqui **só para vídeo**, com a suposição de que foto fica
pronta na hora. Não fica — e foi essa a falha da primeira publicação real.

O que torna essa armadilha cara é depender de tempo: com a mídia já no cache
da Meta o erro não acontece, então **o mesmo conteúdo falha na primeira
tentativa e passa na segunda**. Um bug que some quando você repete é o que
mais custa para diagnosticar, e leva direto a culpar a rede, o R2 ou o token.

`esperarProcessamento` consulta `status_code` do contêiner até `FINISHED`, com
teto de tempo — sem teto a função serverless estoura, e estourar no meio é o
pior desfecho, porque o post pode ter saído e a fila não fica sabendo.
`ERROR` e `EXPIRED` param na hora, com o motivo que a Meta dá em `status`.

Protegido por `tests/instagram.test.ts`, que reprova a espera voltando a ser
condicional ao vídeo.

O token de longa duração vale **60 dias e é renovável**. `api/publicar.ts`
renova o que vence em menos de 10 dias, em toda passada do agendador, e olha
todas as conexões — não só as que têm item na fila, porque é justamente quem
não publica há tempos que corre o risco. Sem isso a conta cai sozinha depois
de dois meses, e o sintoma é a publicação agendada falhando de madrugada.

Protegido por `tests/instagram.test.ts`, que varre os arquivos **depois de
remover os comentários** — o porquê de cada host do Facebook ter saído está
registrado neles.

### "Feed + Story" é uma peça com duas saídas, e o story não era story

`publicarNoInstagram` **nunca mandou `media_type: 'STORIES'`**. Um conteúdo com
formato `story` criava um contêiner comum e ia parar **no feed**, com legenda e
tudo — a Meta aceita e publica, então não havia erro em lugar nenhum e a fila
marcava "publicado". O formato nem chegava ao publicador: a assinatura era
`(accountId, token, mediaUrl, legenda)`.

O formato `feed_story` obrigou a consertar isso, e trouxe três decisões:

- **A arte do story tem coluna própria** (`jobs.story_media_urls`), não é o
  segundo item de `media_urls`. Ali o segundo item já significa "página 2 do
  carrossel", e misturar os dois faria um carrossel de duas páginas virar
  feed+story sozinho. E as proporções são outras — 4:5 e 9:16 —, então a mesma
  imagem nos dois sai cortada num deles.
- **`STORIES` vence `REELS`, e story não leva legenda.** Um vídeo publicado
  como story é story, não reel. E a Meta **ignora** `caption` em story: mandá-la
  faria a tela prometer um texto que nunca aparece.
- **A falha do story não pode propagar.** Uma linha da fila publica dois
  contêineres, feed primeiro. Se a exceção do story subir, o laço marca
  `pendente` e a passada seguinte chama `publicarItem` de novo — que **começa
  publicando o feed**. O cliente fica com dois posts iguais no perfil, e post
  duplicado não volta.

  Por isso a falha do story é capturada dentro de `publicarItem`: o item fecha
  como **publicado**, com o motivo em `last_error` e `story_external_id` nulo.
  `falhou` ali seria a fila mentindo nos dois sentidos — o feed saiu, e a
  próxima passada republicaria.

`external_id` continua sendo o do **feed**, que é o que `post_metrics` mede:
story expira em 24h e não entra em relatório.

#### A arte do story nunca é substituída pela do feed

O publicador tinha `(job.story_media_urls || [])[0] || midia`: **faltando a
arte vertical, ele mandava a do feed para o story.** O fallback parece
generoso e é o oposto — as proporções são 4:5 e 9:16, que é a razão de
`story_media_urls` ser coluna própria, e a mesma imagem nos dois sai cortada
num deles.

**O que torna isso caro é que a Meta aceita.** Ela publica, então não há erro
em lugar nenhum: o item fecha como `publicado`, com `story_external_id`
preenchido e `last_error` nulo. Sucesso completo na fila, story errado no
perfil do cliente. Foi o desfecho do primeiro teste real de feed+story —
verificado na `publish_queue` depois: item publicado, os dois ids, nenhum
erro, e `story_media_urls` da peça **vazio**.

Substituir uma arte por outra é decisão de quem produz a peça, nunca do
publicador. Sem a arte, o story não sai: o feed fica no ar (ele está certo), o
item fecha como **publicado** — marcar `falhou` republicaria o feed na passada
seguinte — e o motivo vai para `last_error`, que é o mesmo desfecho da falha
do story. As duas redes davam a mesma resposta, então o texto é uma constante
(`SEM_ARTE_DE_STORY`), e ele diz o que fazer, porque chega à tela de
Publicações.

**E a conferência também mora antes da ação**, em `faltaArteDoStory` de
`src/lib/formatos.ts`. Descobrir no publicador é tarde: o feed já está no
perfil e a peça ficou pela metade; antes da ação ainda dá para subir a arte.
Ela fica na fonte única pela mesma razão de `FORMATOS_POR_CANAL` ter saído da
`CreateJobModal` — são **quatro botões em três telas** que disparam
publicação, e repetir a regra em cada um garante esquecer um. Que é
literalmente o que havia acontecido: a modal de cadastro **descartava o
`aviso`** que o servidor já devolvia e dizia "Publicado em @conta" onde houve
uma saída de duas, enquanto a modal de detalhe o mostrava.

A guarda de `tests/feed-mais-story.test.ts` procura o **efeito**, não o nome
da variável: nenhuma leitura de `story_media_urls` seguida de `|| midia`. E a
lista das telas que conferem é **derivada** — todo arquivo de
`src/components` que chame `agendarPublicacao` ou `publicarAgora` precisa ter
o `faltaArteDoStory`. Conferida ao contrário, recolocando o `|| midia`: duas
asserções reprovam.

**E o formato é oferecido só onde as duas saídas existem.** A primeira versão
desta entrega ofereceu "Feed + Story" para o **Facebook**, onde `publicarItem`
retornava logo depois do feed: a arte do story era **descartada em silêncio**,
com a fila dizendo "publicado". A pessoa subia duas artes, aprovava as duas com
o cliente, e uma não saía.

O Facebook passou a oferecer o formato — **depois** de `publicarStoryNoFacebook`
existir, e essa ordem é a regra. Story de Página é outro fluxo, e ele tem três
diferenças que já custaram tentativa:

- **A foto entra não publicada.** `/{page-id}/photos` com `published: false`
  devolve um `id`, e é esse `id` que `/photo_stories` transforma em story.
  Mandar a URL direto para `/photo_stories` é recusado — ele só aceita
  `photo_id`. E sem o `published: false` a arte vertical aparece **também no
  feed** da Página: o cliente fica com uma peça a mais, cortada, sem nada
  avisar.
- **Vídeo é outro endpoint e outro protocolo.** `/video_stories` é upload em
  fases: `start` devolve `video_id` e uma `upload_url` própria, o arquivo vai
  **para essa URL** (não para o Graph, e com o token em `Authorization: OAuth`),
  e um `finish` fecha.
- **A permissão é a mesma do feed** (`pages_manage_posts`), então a conexão que
  já publica no feed publica story. Se a Meta pedir mais alguma coisa, o erro
  **aparece**: o feed sai primeiro e a falha do story vira `last_error`, à vista
  na fila e na tela do conteúdo. É a diferença que importa em relação ao bug
  antigo — antes a arte sumia calada; agora ou sai, ou a tela nomeia o motivo.

**O `throw` que recusava feed+story no Facebook saiu junto.** Ele era o cinto de
quando não havia publicador; o que o substitui não é confiança, é a captura do
story — a mesma do Instagram. E a guarda deixou de exigir a lista literal
`['instagram']`: ela agora deriva as redes que oferecem o formato e exige, de
cada uma, um caminho de story no publicador e um `avisoDoStory` no despacho.
Lista literal obriga a editar a guarda junto com o código, e é assim que ela
deixa de guardar.

É exatamente o motivo de `FORMATOS_POR_CANAL` ser por rede, escrito no próprio
arquivo: *oferecer a lista inteira em toda rede deixava escolher combinação que
não vai ao ar, e o erro só apareceria na hora de publicar.*

**A tabela mora em `src/lib/formatos.ts`, e saiu da `CreateJobModal` quando a
modal de detalhe passou a editar o formato.** Duas cópias divergem na primeira
pressa, e divergir *aqui* é caro nos dois sentidos: a rede que ganhasse
"Feed + Story" num lado só voltaria a descartar a arte do story em silêncio, e
o formato que sumisse do outro deixaria de ser oferecido sem ninguém notar. A
guarda seguiu a tabela — é ela que decide, não o arquivo onde ela mora.

A guarda deriva do
código quais redes oferecem o formato e exige que o publicador de cada uma
aceite o destino `story` — e o publicador do Facebook **recusa** feed+story com
`throw`, que é o cinto para quando a lista e o publicador divergirem numa edição
futura: a falha fica em `last_error`, à vista na fila, em vez de meia publicação
com cara de sucesso.

Protegido por `tests/feed-mais-story.test.ts`. A guarda do despacho por rede,
em `tests/facebook.test.ts`, precisou sair da sintaxe: ela exigia o ternário
literal `conexao.platform === 'facebook' ? publicarNoFacebook` e reprovou quando
o bloco virou um `if` — porque o caminho do Instagram passou a ter dois passos e
não cabia numa expressão. Guarda presa à forma obriga a editá-la junto com o
código, e editar a guarda junto com o código é como ela deixa de guardar.

### O agendador tinha tudo, menos as duas pontas

Publicar de verdade precisa de três peças, e por meses existiam só a do meio:

1. **Alguém põe na fila.** `agendarPublicacao` existia **sem nenhum chamador**.
   A `publish_queue` nunca recebeu uma linha, então `api/publicar.ts` rodava de
   cinco em cinco minutos sobre uma fila vazia e não publicava nada — nem no
   Instagram. O card ficava "Agendado", a data passava, e a peça não ia ao ar.
   A tela ainda chamava de "fila de disparos" a lista de jobs com status
   `scheduled`, que é outra coisa: uma fila de mentira em cima de uma fila
   vazia.
2. **O cron publica.** Esta parte estava pronta desde o começo.
3. **A conta tem dono.** `social_connections.client_id` estava no schema e
   **ninguém escrevia** — toda conexão nascia órfã. Sem saber de quem é a
   conta, não há como escolher o perfil: todo conteúdo tem cliente, e uma
   conexão sem cliente não publica coisa nenhuma. É a mesma classe de bug de
   `trial_ends_at`: coluna que parece uma regra e não é.

Três decisões que saíram disso:

- **Enfileirar é um clique, nunca um efeito.** Não sai de `useEffect`, nem de
  arrastar o card para "Agendado". Postagem publicada no perfil do cliente não
  volta, e um disparo automático a partir de um render é a forma mais barata de
  publicar o que ninguém decidiu publicar. O botão mostra em qual `@conta` e em
  que data.
- **E tem porta de saída.** `cancelarPublicacao` também existia sem chamador;
  agora a fila tem "tirar da fila" enquanto o item não foi ao ar. Só para
  `pendente` e `falhou` — apagar um `publicado` apagaria o histórico.
- **O cliente da conta viaja no `state` assinado**, nunca na query do retorno.
  Quem chega em `api/social-callback.ts` veio da Meta, sem sessão: um
  `clientId` na URL seria escolhido por quem quisesse, e postaria o conteúdo de
  um cliente no perfil de outro. A rota confere pela RLS que o cliente é da
  agência **antes** de assinar.

#### Agendar é um item por canal, e a escolha da conta mora numa função só

`agendarPublicacao` recebia um `connectionId`, e as **três** telas que agendam
faziam, cada uma com sua cópia:

```ts
const conta = (await listarContas()).find(
  (c) => publicaSozinho(c.platform) && c.clientId === job.clientId
);
```

`find` devolve **uma** conta — a mais antiga, porque `listarContas` ordena por
`created_at`. Com Instagram **e** Facebook marcados no mesmo conteúdo, só a
primeira entrava na `publish_queue`: **a segunda rede não publicava, em
silêncio**, e a tela dizia "Na fila para @conta" nomeando só a que entrou.
Verdadeira sobre o que ia sair, muda sobre o que não ia.

É a família que este arquivo já registra três vezes — o `feed_story` que o
banco recusava, o `|| midia` que trocava a arte do story, a fila sem produtor:
**a tela oferece mais do que o servidor honra.**

Três decisões:

- **A escolha da conta mora em `agendarPublicacao`, não em cada tela.** Três
  cópias divergem na primeira pressa, e aqui foi pior: elas não divergiram,
  ficaram as três com o **mesmo** defeito. Quem chama passa a peça; quem
  decide em quais contas ela entra é a função.
- **O `workspace_id` sai do job, não de um parâmetro.** A agência aberta na
  tela não é necessariamente a dona do conteúdo, e passar a errada gravaria a
  linha da fila em outra agência.
- **A função não lança quando um canal fica de fora.** Ela devolve
  `enfileiradas`, `jaNaFila`, `semConta` e `manuais` — "agendei em uma de
  duas" precisa ser dito por inteiro, e uma exceção esconderia a que deu
  certo. `jaEstava` também deixou de ser exceção: com vários canais, uma conta
  já enfileirada não pode derrubar as outras.

**`textoDoAgendamento` é o texto, num lugar só, e ele nomeia o que não
entrou.** As frases eram copiadas nas três telas, ao lado do `find` errado.
E `ok` é `false` quando nada foi para a fila: a versão antiga devolvia verde
com *"a postagem na data é sua"*, o que fez o primeiro agendamento parecer
resolvido sem estar.

**Duas guardas quebraram nesta entrega, e as duas pelo motivo certo:** elas
exigiam as frases **dentro** do corpo de cada tela, e o texto mudou de casa —
a mesma lição das cinco guardas ancoradas em `CreateJobModal`. Agora medem
`textoDoAgendamento`, exigem que as três telas o usem, e reprovam qualquer
tela que volte a escolher a conta sozinha. Conferidas ao contrário, com o
`find` recolocado numa tela e com o laço de canais reduzido a um: as duas
reprovam.

E `textoDoAgendamento` é **pura**, então ela tem teste de comportamento, não de
fonte — sem afirmar data nenhuma, porque `quandoDeveSair` lê o relógio e
asserção com instante absoluto apodrece sozinha.

O `unique (job_id, connection_id)` da `publish_queue` é o que deixa um item
por canal ser seguro: ele recusa o par repetido, então reagendar cai em
`jaNaFila` em vez de duplicar o post.

`REDES_QUE_PUBLICAM` em `src/lib/redes.ts` é a fonte única de quem publica
sozinho, e hoje tem **só o Instagram**. `tests/publicacao.test.ts` falha se uma
rede entrar nessa lista sem `publicarNo<Rede>` existir no servidor — a tela
deriva dela o que dizer, então acrescentar um nome ali é prometer disparo.

**O Facebook não é "mais um nome na lista", e por isso ele é outro arquivo.**
`api/_lib/facebook.ts` tem o fluxo inteiro, separado de `instagram.ts`:

| | login do Instagram | login do Facebook |
|---|---|---|
| autorização | `www.instagram.com/oauth/authorize` | `www.facebook.com/.../dialog/oauth` |
| troca do código | `api.instagram.com` (POST form) | `graph.facebook.com` (query) |
| chamadas | `graph.instagram.com` | `graph.facebook.com` |
| token que publica | o da conta | o **da Página**, via `/me/accounts` |
| app id | `INSTAGRAM_APP_ID` | `FACEBOOK_APP_ID` — **outro app** |
| publicar | contêiner + espera | um passo (`/photos` ou `/videos`) |

Três coisas que não são detalhe:

- **Os escopos nunca vão no mesmo pedido.** `pages_show_list`,
  `pages_read_engagement` e `pages_manage_posts` fazem a tela do Instagram
  recusar, com um erro que aparece só depois do login e não nomeia o escopo.
  `api/_lib/meta.ts`, que tinha o caminho misturado, foi apagado em `e9e7792`.
- **O token guardado é o da Página, não o do usuário.** O login devolve o do
  usuário, que só serve para listar as Páginas; guardá-lo faz a publicação
  falhar com "permissão insuficiente" **depois** de a conexão já parecer
  pronta — o pior momento para descobrir.
- **A rede viaja no `state` assinado**, como o cliente e pela mesma razão: no
  retorno não há sessão. Uma `rede` na query faria o retorno do Instagram cair
  no fluxo do Facebook, que bate em outro endpoint com outro segredo, e o erro
  sairia como "código inválido". Ela só é lida **depois** de a assinatura
  conferir.

#### `/me/accounts` esconde a Página do cliente, e não avisa

**`business_management` não é "mais um escopo": sem ela o produto não enxerga
a Página que o cliente tem, que é o caso de uso inteiro.**

`/me/accounts` **não devolve Página que pertence a um Portfólio de Negócios**.
E agência não administra a Página do cliente pelo perfil pessoal dela — ela
administra pelo portfólio. Com `pages_show_list` + `pages_read_engagement` +
`pages_manage_posts`, a mesma conta devolveu **uma** Página; acrescentando
`business_management`, **duas**. Medido no Explorador da Graph API, mesmo app,
mesmo token de usuário, `v26.0`.

**O que torna isso caro é que não há erro em lugar nenhum.** A lista volta
curta, o produto conecta a única que veio e diz "Conta conectada", e ninguém
tem como saber que a Meta omitiu o resto. O diagnóstico queimou quatro
rodadas perseguindo a hipótese errada — liberação curta na tela da
autorização —, enquanto a tela da Meta dizia, com todas as letras, *"Aceitou a
totalidade de Páginas atuais e no futuro"*. **A liberação estava completa o
tempo todo.** É a mesma família da armadilha 0: tudo verde, resposta
incompleta.

Duas lições que ficam, e a segunda vale fora da Meta:

- **Antes de culpar o próprio código ou o consentimento do usuário, chame a
  API crua.** O Explorador da Graph API responde em um minuto o que nenhuma
  leitura de código responde: o que a Meta **de fato** devolve. Foi ele que
  encerrou a discussão.
- **Lista que a tela recebe filtrada precisa dizer que filtrou.**
  `paginasDoUsuario` descartava em silêncio toda Página sem `access_token` —
  certo em descartar, errado em calar. Hoje devolve `semPermissao` junto, e as
  frases de recusa escolhem a explicação pelo que foi **medido**: "a Meta
  mandou uma" e "a Meta mandou cinco e quatro vieram sem permissão" pedem
  coisas opostas, e tratar as duas igual manda a pessoa repetir um caminho que
  o produto já sabe que não resolve.

A métrica continua só do Instagram: `buscarMetricas` fala com
`graph.instagram.com`, e a fila de medição filtra por `platform` — medir uma
Página por ali falharia sempre e encheria `ultimo_erro` de falha previsível,
escondendo as reais.

Protegido por `tests/facebook.test.ts`. E a guarda de
`REDES_QUE_PUBLICAM` deixou de conferir uma lista literal: agora ela exige
`publicarNo<Rede>` existir em `api/_lib/` — era a lista que teria de ser
editada à mão para o Facebook entrar, e editar a guarda junto com o código é
como ela deixa de guardar.

---

## Relatórios media produção; métrica real é outra tabela

Relatórios sempre somou o que a agência **faz** — quantas peças, prazos
cumpridos, o que está atrasado. Isso responde como ela trabalha, e não
responde a pergunta que o cliente dela faz ao ler o relatório: *o que isso
deu?* `post_metrics` é o que responde.

**Quem mede é o cron, e isso não é escolha de arquitetura — é a única opção.**
O número vem da Meta pelo token, e `social_tokens` tem RLS ligada com zero
políticas: nem o dono da agência alcança. O navegador não tem como buscar isso,
então a tela lê `post_metrics`, que só a chave de serviço escreve. Pela mesma
razão de `subscriptions`, a tabela **não tem política de escrita** para sessão
autenticada: uma ali deixaria qualquer dono de agência afirmar o alcance que
quisesse — e o número existe justamente para ser mostrado ao cliente.

**Nulo é "não medi"; zero é "medi e deu zero".** É a regra central, e ela
aparece em quatro lugares: nenhuma coluna de métrica tem `default 0`,
`agregar()` pula os nulos **e devolve `medidos`** junto do total, a tela mostra
`—` quando `medidos === 0`, e o rodapé explica o traço. Somar nulo como zero
produziria um total que parece medido e não é — dez posts sem medição viram
"alcance: 0", e a agência leva esse número para a reunião com o cliente. É a
armadilha 9 na tela que mais custa caro: diferente do Financeiro, aqui quem é
enganado não é o dono do produto, é o cliente de quem paga por ele.

Quatro decisões que não são detalhe:

- **Duas chamadas por post, de propósito.** `like_count` e `comments_count`
  vêm no objeto da mídia; `reach`, `saved` e `shares` vêm de `/insights`, que
  tem outras permissões e um catálogo que a Meta **muda entre versões**
  (`impressions` saiu para mídia criada depois de julho de 2024). O
  `/insights` fica num `try` próprio: perder o alcance não pode levar junto as
  curtidas que já vieram.
- **`medido_em` avança mesmo quando a medição falha.** A fila de medição é
  ordenada por ele; sem avançar, a linha quebrada é tentada em toda passada e
  segura todas as outras atrás dela — a medição para sem dar erro visível.
- **A linha nasce sem número, com `medido_em` no epoch**, e o cron faz
  *backfill* do que já foi publicado. Começar do deploy esconderia o histórico,
  que é a mesma razão de a Biblioteca ler o balde e não um índice.
- **A medição vem depois da fila na passada**, dentro do mesmo `ORCAMENTO_MS`.
  Publicar é o compromisso desta rota; medir pode esperar cinco minutos.

**Cobre só o que saiu pela fila do Orquesia**, e a tela diz isso. Post
publicado à mão no Instagram não tem como ser associado a um conteúdo daqui, e
omitir o recorte faria o número parecer o desempenho do perfil inteiro.

Protegido por `tests/metricas.test.ts`.

---

## Cobrança: `subscriptions` é a agência com o produto, `plans` é outra coisa

Os dois nomes parecem a mesma coisa e não são. Confundi-los é o caminho mais
curto para um número errado numa tela financeira:

| | o que é | quem escreve |
|---|---|---|
| `plans` | o catálogo que **cada agência** monta para os clientes dela | a agência, pela tela de Planos |
| `subscriptions` | a assinatura **da agência com o Orquesia** | só o webhook do Stripe |

`subscriptions` tem RLS ligada e **nenhuma política de escrita** para sessão
autenticada — só SELECT, para a agência ver a própria e o admin da plataforma
ver todas. Uma política de update aqui deixaria qualquer dono de agência se
marcar como pagante. Quem escreve é `api/assinatura.ts`, com a chave de
serviço, a partir do que o Stripe responde.

**O MRR é somado no banco** (`admin_numeros_de_cobranca`), nunca calculado na
tela. Era o cálculo local — `agências × R$ 197` — que dizia R$ 591,00 num dia
de R$ 0,00. `tests/telas-honestas.test.ts` falha se um `const mrr =` voltar
ao componente.

### O webhook não confere a assinatura do jeito padrão, e isso é de propósito

`stripe.webhooks.constructEvent` exige o corpo **byte a byte** como o Stripe
assinou. Não temos isso: a Vercel entrega o corpo já parseado e
`api/_lib/rota.ts` o re-serializa com `JSON.stringify` (armadilha 1). Ordem de
chaves e espaços mudam, e a conferência falharia em 100% das chamadas — o
pior tipo de falha, porque pareceria ataque.

A saída é **mais forte**, não mais fraca: nada do corpo é gravado. O corpo só
diz "olhe a assinatura X"; em seguida a rota busca essa assinatura na API do
Stripe, autenticada com a nossa chave, e grava o que **eles** responderem. Um
corpo forjado não escreve dado falso — ou o id não existe lá, ou existe e o
que gravamos é a verdade do Stripe de qualquer jeito.

Quando o corpo cru sobrevive, a assinatura é conferida também. Não custa nada.

### O teste grátis: duas metades, e as duas precisam existir

`workspaces.trial_ends_at` ficou no schema desde o começo **sem ninguém
escrever nem ler**. Nenhuma agência tinha data, `criar_agencia` inseria só
nome e slug, e nada no app bloqueava. Quem lesse o schema concluiria que
havia limite de teste — e a 2.16.0 chegou a anunciar que o teste passava a
terminar, sem que terminasse.

Uma coluna que parece uma regra e não é engana mais que a ausência dela. Para
o teste existir de verdade são necessárias as duas metades:

1. `criar_agencia` carimba `trial_ends_at = now() + 14 dias` e `is_trial`.
2. `App.tsx` consulta `acesso_da_agencia()` e monta `AcessoBloqueado` quando
   `liberado` é falso.

Três regras do bloqueio, todas na mesma direção:

- **Só bloqueia com resposta do banco.** `acessoDaAgencia` em `null` — consulta
  pendente ou que falhou — passa direto. Derrubar quem está trabalhando porque
  a rede oscilou é pior que deixar passar quem não pagou. O guard é
  `acessoDaAgencia && !acessoDaAgencia.liberado`, nunca `!…?.liberado`.
- **Depois do `/admin` e do portal.** O dono do produto não pode perder a
  própria área por causa de uma agência de teste dele, e o cliente que entra no
  portal não decide nada sobre a cobrança da agência.
- **Sempre há porta de saída.** Quem pode assinar vê o botão, quem não pode vê
  de quem cobrar, e sair da conta está sempre disponível. Bloqueio sem saída é
  armadilha, não cobrança.

**Agências criadas antes disto continuam sem data, e é decisão.**
`trial_ends_at` nulo vale como teste aberto. Carimbar uma data retroativa
derrubaria de uma vez gente que nunca foi avisada de que havia prazo.

Protegido por `tests/assinatura.test.ts`.

### Uma rota para três coisas

`api/assinatura.ts` é checkout, portal de cobrança **e** webhook, separados
pelo cabeçalho `stripe-signature` e pelo campo `acao`. É o limite de 12
funções da armadilha 6: o webhook precisa de URL fixa (é ela que vai
cadastrada no painel do Stripe), então é ele quem define o caminho.

`STRIPE_WEBHOOK_SECRET` é o único que **não se resolve na Vercel** — ele nasce
no painel do Stripe no momento em que o endpoint é cadastrado lá. Por isso
`Admin → Integrações` mostra a URL exata com botão de copiar, como faz com a
URL de retorno da Meta.

---

## Duas marcas, e elas não se misturam

`saas_settings` (uma linha só) é a cara do **produto**: a marca do Orquesia, a
paleta, as artes das telas de entrada, o que vai para os buscadores. Escreve
quem está em `platform_admins`; lê qualquer um, mas por
`aparencia_do_saas()`, função de lista fechada — a tela de entrada é anônima
por definição.

`workspaces` (logo, cores, favicon) é a cara de **cada agência**, e é ela que
pinta o portal do cliente daquela agência.

**A agência sobrepõe o produto, nunca o contrário** (`DynamicThemeProvider`).
A paleta do SaaS vale onde não há agência aberta: entrada, cadastro, porta do
portal e a área `/admin`. Sobrepor na direção oposta apagaria a marca que o
cliente da agência espera ver — que é o motivo de o whitelabel existir.

A tela de Design diz isso em texto, e não por acaso: prometer "personalize o
SaaS inteiro" e repintar só metade seria a armadilha 9 de novo.

---

## O Financeiro da agência: duas tabelas, e nenhuma a mais

O produto media o **trabalho** (Relatórios) e a **venda** (Comercial), e nunca
mediu o caixa. `ver_financeiro` e o papel `financial` estavam em
`permissions.ts` desde a primeira versão **sem nenhuma tela atrás deles** — a
família do `trial_ends_at`, com um papel em cima.

```
financeiro_caixas       onde o dinheiro fica (conta, carteira, espécie)
financeiro_lancamentos  o que se tem a receber e a pagar
```

**Não existe tabela de movimentação de caixa, e a ausência é a decisão.** As
"Entrada" e "Saída" avulsas da tela de Caixa gravam um **lançamento já
liquidado** naquele caixa. Duas tabelas respondendo *quanto entrou este mês*
divergem na primeira pressa, e divergir aqui é pior que no resto do produto: o
saldo passa a sair de uma e o relatório da outra, com as duas telas certas cada
uma pelo seu lado. O saldo é `saldo_inicial + liquidados do caixa`, que é a
**mesma** soma do relatório — e é derivado, nunca gravado: uma coluna `saldo`
exigiria uma segunda escrita a cada lançamento, podendo falhar sozinha e
produzindo um saldo que não bate com as linhas que o explicam.

Quatro decisões que não são detalhe:

- **Centavos inteiros, nunca `numeric` nem ponto flutuante.** O valor chega
  ao JavaScript como `number`, e `0.1 + 0.2` ali é `0.30000000000000004` —
  um centavo por soma, invisível numa linha e visível no fechamento do mês. A
  divisão por 100 acontece uma vez, na hora de escrever. E `centavosDe`
  devolve **`null`** para o que não entendeu: `parseFloat('abc') || 0` é
  zero, e um campo digitado errado viraria um lançamento de R$ 0,00 gravado com
  cara de certo.
- **`vencimento` e `liquidado_em` são `date`, não `timestamptz`.** Conta
  vence num dia, não num instante: converter por fuso moveria o vencimento um
  dia para quem abre a tela de outro estado (armadilha 8.2). E `liquidado_em`
  é data, não booleano — "pago" sem *quando* não separa competência de caixa,
  que é a razão de o relatório existir.
- **Competência e caixa aparecem separados na tela.** *Quanto vence no mês* e
  *quanto entrou no mês* são perguntas diferentes: a conta de setembro paga em
  outubro responde as duas em meses distintos. Juntá-las numa linha só produz um
  número que não fecha nem com o extrato nem com o contrato — e é esse número
  que decide contratar alguém.
- **Os vencidos são buscados por fora do mês.** A conta esquecida há dois meses
  não vence nem é liquidada dentro do mês que está na tela: sem a segunda
  consulta, ela não apareceria em mês nenhum. Uma tela de cobrança que esconde o
  atrasado é o contrário do que ela existe para fazer.

**Nada disso entra no estado global.** Lançamento é como conteúdo concluído:
cresce com o *tempo de uso*, não com o tamanho da agência — entrar na carga
inicial repetiria a dívida que a janela de 90 dias veio pagar. O preço é que
nenhuma gravação é automática: cada uma é chamada explícita, com a falha em
faixa. Em dinheiro é a troca certa, porque a persistência por diff mostra o
resultado **antes** de o banco responder.

### Quem recorta é a RLS, e a lista de papéis é uma só

Esconder o menu deixando a tabela legível para a equipe inteira seria a
armadilha 9 com a conta bancária dentro: o designer não vê o item e a consulta
responde do mesmo jeito. As políticas usam `private.papel_na_agencia` com
`owner`, `admin` e `financial` — **nunca `e_membro`** —, e leitura e
escrita têm a mesma lista: não existe aqui o caso de "vê e não mexe".

A guarda de `tests/financeiro.test.ts` **deriva** as duas listas — a do
`ABAS_POR_PAPEL` e a da política na migração — e exige que sejam iguais. Duas
listas divergem, e divergir aqui dá os dois piores desfechos: um papel que vê o
menu e leva `42501` ao abrir, ou um papel que não vê o menu e lê a tabela por
outro caminho.

Conferido no banco com impersonação, num `qa-` descartável e com contagem
antes e depois: **8 asserções** — o dono grava e lê, um **designer da mesma
agência** lê zero e leva `42501` ao inserir lançamento e ao criar caixa, e a
limpeza devolve a base ao estado anterior. O vínculo de designer existia só
para o teste, e é ele que prova que o corte é por **papel**: um intruso de fora
não distinguiria `papel_na_agencia` de `e_membro`.

): um
  `2026-9` entraria sem reclamar e **nunca casaria** com o `2026-09` do mês
  seguinte — a cobrança dobraria sem ninguém ver.

Dois detalhes que custariam uma ida e volta cada:

- **Dia 31 em fevereiro não existe.** `new Date(2026, 1, 31)` vira 3 de
  março: a conta venceria no mês seguinte ao da competência, calada. O dia é
  preso ao último do mês.
- **A inserção é em lote, e a recusa derruba o lote inteiro.** Por isso a
  segunda tentativa é linha a linha: o que não é duplicado entra, e o que é
  duplicado é **contado** — *"gerei 8 de 10, duas já existiam"* é a frase que a
  tela precisa dizer, e um erro genérico esconderia as oito que deram certo.

**O recorrente contratado é derivado, nunca guardado.** A faixa da visão geral
soma o cadastro na hora e compara com o que já virou conta no mês. Uma cópia
desse número no Financeiro envelheceria no dia em que alguém mudasse o valor na
ficha — e ninguém veria, porque os dois continuariam parecendo certos. Sem essa
linha, a diferença entre *"a agência vende R$ 12.000/mês"* e *"o mês tem
R$ 4.000 lançados"* não apareceria em tela nenhuma, e a primeira conclusão de
quem olha o resultado é que o mês foi ruim.

`services[].recurrence` existe no tipo e **ninguém escreve nada além de
`monthly`**: os dois lugares que criam serviço gravam o valor fixo, e o card
sempre somou tudo como mensal. `mensalidadeDoCliente` faz o mesmo — e é o
lugar único onde a recorrência entra no dia em que ela passar a ser escolhida.

Conferido no banco, em competência de 2030 para não encostar no dado real: a
segunda mensalidade do mesmo cliente no mesmo mês leva `23505`, outro mês
passa, dois avulsos do mesmo cliente passam, e `2030-9` leva `23514`. Oito
asserções, com contagem antes e depois.

### O relatório diz o que ele não calcula

A referência que originou a tela trazia um DRE completo, com dedução de
impostos *"classificada automaticamente por nome de categoria (heurística)"*.
Adivinhar que uma linha chamada "DAS" é imposto produz um lucro líquido que
ninguém conferiu, numa tela que existe para decidir — é o Financeiro do SaaS
outra vez, que dizia R$ 591,00 num dia de R$ 0,00. Enquanto não houver um campo
dizendo o que é imposto, o relatório soma o que foi lançado e **escreve na
tela** que não deduz nada.

A guarda disso mede o **efeito**, não a palavra: a primeira versão proibia
"lucro líquido" no arquivo e reprovou justamente a frase que diz, na tela, que
ele não é calculado. É a quinta vez que este arquivo registra o mesmo erro.

### O menu com submenus, e o que ele cobra

É o primeiro grupo da barra lateral. Três coisas:

- **Cinco telas, cinco `TabType` e cinco caminhos** — e não uma tela com
  sub-abas internas: `/financeiro/pagar` é um link que se manda, e o F5 tem de
  voltar para onde a pessoa estava. As cinco vêm num **chunk só**, porque
  trocar de aba é o que mais acontece ali.
- **Os filhos passam pela mesma `podeAcessarAba`.** O grupo não é exceção na
  permissão, é agrupamento visual dela; sem nenhum filho permitido ele não
  existe, em vez de abrir vazio.
- **O `SidebarMenuSub` não traz botão próprio.** O do shadcn é `h-7` com
  `rounded-md`; adotá-lo poria um segundo tamanho de item de menu no produto,
  e item filho menor que o pai é a inconsistência das doze alturas de botão
  vista de perto. O filho é o **mesmo** `SidebarMenuButton` — o que muda é o
  recuo e o trilho à esquerda. No trilho de 64px os filhos continuam existindo,
  só perdem o rótulo, como os itens de cima.

Protegido por `tests/financeiro.test.ts`, conferido ao contrário: trocando a
política por `e_membro`, tirando o Financeiro do papel `financial` e
removendo a regra do ponto de milhar, três asserções reprovam.

---

## Segurança

### A ficha da agência: o que o banco mede, e o que ele não mede

A lista de Agências do `/admin` respondia nome, slug, tamanho e fuso. A
pergunta que o dono do produto faz olhando para ela é outra — *quem abriu
isto, quando, de onde, e o que essa pessoa fez depois?* —, e as respostas
existiam espalhadas por `workspaces`, `workspace_members`, `auth.users`,
`activity_logs` e a auditoria do Supabase, nenhuma alcançável pela tela.

`admin_detalhes_da_agencia(uuid)` junta tudo numa `security definer` com a
conferência de `private.eh_admin_da_plataforma()` como primeira linha.

**O risco desta tela é o do Financeiro que somava `agências × R$ 197`**, e por
isso a decisão central não é o que ela mostra: é o que ela **recusa** a
mostrar. Três coisas foram pedidas e não são medidas em lugar nenhum:

- **cidade e país do IP.** Traduzir IP em lugar exige mandar o IP de uma
  pessoa para um serviço de terceiro. Isso é dado pessoal saindo do produto, e
  é decisão de quem é dono dele — não efeito colateral de abrir uma ficha. O
  IP cru aparece; a tradução, não.
- **tempo de sessão.** Ninguém grava entrada e saída. `last_sign_in_at` é um
  instante, e subtrair instantes para fabricar uma duração é inventar um número
  que vai para uma decisão.
- **navegação.** Que tela alguém abriu não é registrado. O que existe é
  `activity_logs`, que guarda **ações** — e é com esse nome que ele aparece.

As três são ditas **na tela**, em texto. Campo vazio ali leria como dado
faltando, e dado faltando no painel do dono do produto vira decisão.

Três detalhes que não são detalhe:

- **"Quem abriu" é derivado, e a tela diz de onde.** Não existe coluna de
  autoria em `workspaces`: a resposta é o vínculo mais antigo, porque
  `criar_agencia` faz de quem chama o dono no mesmo instante — a diferença
  entre os dois `created_at` foi de 129 ms no caso que este arquivo já
  investiga. Mostrar isso como "Criado por" sem dizer a origem seria afirmar um
  registro que não existe.
- **`auth.audit_log_entries` é opcional de propósito.** Ela é interna do
  Supabase, pode não estar legível num projeto e **é podada** — acesso antigo
  simplesmente não está lá. Com um `select` direto, a ficha inteira falharia
  por causa da parte menos importante dela; por isso vai atrás de
  `to_regclass` e de um `exception when others`, e devolve
  `acessos_disponiveis` junto. Sem essa bandeira, lista vazia diria, com cara
  de certo, que ninguém nunca entrou.
- **Falha de leitura não vira ficha vazia.** Uma ficha sem equipe e sem
  atividade depois de um erro afirma que a agência não tem ninguém e nunca foi
  usada. O erro aparece em faixa, e o que estiver abaixo é declarado incompleto.

#### `supabase/.temp/project-ref` fica no git, e o resto da pasta não

Ignorar a pasta inteira **desfaz o `supabase link`**: o ref é o que liga o
repositório ao projeto, e o primeiro `git checkout` que troca de branch apaga o
arquivo não rastreado. O sintoma é `Cannot find project ref` no `db push`
seguinte, longe da mudança que o causou — foi o que aconteceu ao tirar do git
o `cli-latest`, que muda a cada chamada do CLI. O `.gitignore` ignora
`supabase/.temp/*` com uma exceção para o `project-ref`.

### Papel na agência ≠ administrador da plataforma

São eixos diferentes, e já foram confundidos: `gerenciar_saas` vivia no papel
`owner`, que a RPC `criar_agencia` dá a **todo mundo que se cadastra**. Cada
cliente novo enxergava o menu de gestão do SaaS.

- `workspace_members.role` → o que a pessoa faz **dentro** de uma agência
- `platform_admins` → quem administra o **produto**

A tabela `platform_admins` não tem política de escrita de propósito: promover
alguém é operação de banco, não algo que uma sessão autenticada faça.

### Segredo de terceiro nunca chega ao navegador

`social_tokens` tem RLS ligada e **zero políticas** — inalcançável por
qualquer sessão autenticada, inclusive a do dono da agência. Só a função
serverless a lê, com `clienteDeServico()`.

É o único uso da chave de serviço no projeto. Se precisar de outro, pense duas
vezes: ela ignora a RLS inteira.

### Papel vem da sessão, nunca de `user_metadata`

Metadados são editáveis pelo próprio usuário e não servem para autorização.

### A senha do portal é bcrypt, e o código por e-mail é a porta de saída

O cliente entrava **só** pelo código de seis dígitos. Ele autentica bem e tem
um custo que o produto sentiu: depende de a mensagem sair da fila, chegar, não
cair em spam e a pessoa achar. Do outro lado está alguém que quer aprovar um
post, e cada minuto de espera é uma aprovação que não acontece hoje.

Agora a agência define (ou gera) uma senha na ficha do cliente, e o portal
abre com e-mail e senha. Cinco decisões:

- **É bcrypt, não o sha256 do código.** `portal_codigos` guarda o código com
  `digest(..., 'sha256')` e está certo para o que ele é: seis dígitos, dez
  minutos e cinco tentativas. Senha é longa, dura meses e é reaproveitada em
  outros lugares — um sha256 sem sal cai numa tabela arco-íris pronta, e o
  estrago sairia deste produto para a vida da pessoa. `crypt` com
  `gen_salt('bf')` tem sal por linha.
- **O código não foi removido, e isso é a regra "sempre há porta de saída".**
  É por ele que entra quem nunca recebeu senha, quem esqueceu a que recebeu e
  quem o banco bloqueou por tentativas. Sem ele, o acesso do cliente
  dependeria de a agência lembrar de gerar a senha — e não há a quem recorrer
  no domingo à noite, que é quando a aprovação acontece. É também o que torna
  o bloqueio por tentativas seguro: sem outra porta, bastaria errar a senha de
  alguém de propósito para deixá-lo sem acesso na véspera.
- **`portal_entrar_com_senha` tem EXECUTE só para `service_role`**, como
  `portal_conferir_codigo`. Sem o limite de taxa da rota na frente, ela é um
  oráculo de senha chamável do navegador de qualquer um. O banco ainda conta
  as tentativas por linha (`tentativas_de_senha`, `bloqueado_ate`), porque o
  limite da rota é por container da Vercel e força bruta não respeita
  fronteira de container.
- **`definir_senha_do_portal` é `security definer`, então a RLS não vale
  dentro dela** — a conferência de papel é a função inteira. Sem ela, o dono
  de outra agência define a senha do cliente alheio e entra no portal dele. E
  o papel é conferido na agência **do usuário alvo**, lida da linha, nunca na
  que o navegador mandar. É o mesmo cuidado de `portal_dados` e
  `equipe_da_agencia`.
- **Trocar ou tirar a senha derruba as sessões daquela pessoa.** Senha é
  trocada justamente quando se desconfia de que outra pessoa a tem; deixar as
  sessões de pé faria a troca ser decorativa.

Duas coisas do lado da tela:

- **A consulta de `client_users` nomeia as colunas.** Era `select('*')`, e no
  dia em que a senha entrou na tabela o `*` passou a trazer o bcrypt de cada
  pessoa para o navegador de quem abre a ficha do cliente. Não é escalada de
  privilégio — quem abre essa tela pode definir a senha —, mas hash no bundle
  é material para ataque offline, e o `*` não avisa quando a tabela ganha uma
  coluna nova. A tela lê `senha_definida_em`, que é só uma data.
- **O alfabeto da senha gerada tem 32 símbolos, e isso não é estético.** Sem
  `I`, `O`, `0` e `1` porque ela é lida em voz alta e digitada por quem não a
  escolheu; e com um tamanho que é **potência de dois** porque o símbolo sai
  de `byte % alfabeto.length` — com 33, os primeiros símbolos passariam a sair
  mais vezes que os últimos, e gerador enviesado é um defeito que nenhuma
  conferência visual pega: a senha continua com cara de aleatória.

`tests/senha-do-portal.test.ts` exercita o gerador de verdade (ele é puro) e
lê a migração para o resto. **A primeira versão das guardas da migração
recortava com `slice(0, 1400)` e passou com o bug dentro:** tirando a
conferência de papel de `definir_senha_do_portal`, a janela alcançava a função
seguinte, que ainda tinha a dela, e a asserção casava com o **vizinho**.
Conferido ao contrário, era exatamente isso que acontecia. É a mesma falha das
três versões da guarda de formato; o recorte agora para no terminador da
função.

### O link público abre uma peça, e o endereço é a credencial

`/aprovar/<token>` mostra **uma** publicação a quem tiver o link, sem login, e
deixa aprovar ou pedir ajuste. É criado na aba Compartilhamento. Quatro
decisões:

- **O token mora em `links_de_aprovacao`, nunca em `jobs`.** `portal_dados`
  responde com `to_jsonb(j)`: ali a credencial nasceria visível no portal
  (armadilha 10). A tabela tem RLS ligada e zero políticas.
- **`aprovacao_publica` é lista fechada**, ao contrário de `portal_dados`: ela
  responde a qualquer um da internet.
- **Só responde o que está em `for_approval`.** Um link antigo encaminhado
  derrubaria para ajuste uma peça já agendada; e é isso que impede o link de
  virar disparador de e-mail para a agência.
- **O nome é declarado, não provado**, e por isso vai para o histórico com
  "(link público)". No portal a pessoa passou por código ou senha.

A página monta **fora** do `PostfyProvider`: por dentro, quem é da agência
carregaria a agência inteira e teria a URL trocada pela do Dashboard. E o
analytics não sobe ali, porque ele manda o endereço da página para fora.

Protegido por `tests/link-publico-de-aprovacao.test.ts`.

### O tempo da função era um teto de tamanho disfarçado

A cópia do vídeo do Drive para o R2 cabia numa invocação ou **não acontecia**.
A 3,5 MB/s, os 45 segundos de orçamento dão uns 160 MB — e o arquivo maior
falhava *sempre*, no mesmo lugar, com a tela dizendo **"tente de novo"**. Era
o único conselho que não podia funcionar: a tentativa seguinte refazia o mesmo
percurso e parava no mesmo byte.

Agora o envio é um **estado**: `abrirEnvio` / `continuarEnvio` / `abortarEnvio`
em `api/_lib/r2.ts`. O que já subiu fica no balde, a rota devolve `pendente`, e
o navegador chama de novo com o `Range` a partir dali. O limite deixou de ser o
tempo de uma função e passou a ser a paciência de quem espera — daí o teto de
rodadas, que fecha a espera quando a conexão é o problema.

Quatro coisas que não são detalhe:

- **A sobra é descartada ao pausar.** `copiados` conta só os bytes fechados em
  partes, porque é dele que sai o próximo `Range`. Contar o pedaço incompleto
  deslocaria o arquivo inteiro a partir da emenda — e o R2 exige que toda parte
  menos a última tenha o mesmo tamanho, regra que já custou uma entrega.
- **Retomar exige 206.** Se o Google devolver 200, veio o arquivo inteiro:
  emendar aquilo grava o começo do vídeo no meio dele. O resultado é um arquivo
  **corrompido com o tamanho certo**, que nada acusa. Recomeçar custa uma
  rodada; emendar errado custa o post.
- **A chave volta do navegador, então ela é conferida.** `chave.startsWith(
  workspaceId + '/')` antes de gravar um byte — sem isso, quem tem uma agência
  qualquer manda a chave de outra e passa a gravar dentro dela, e a checagem de
  membro logo acima vira enfeite. Mesma lição da exclusão na Biblioteca.
- **Pausar não aborta, desistir sim.** Parte enviada e não concluída fica no
  balde, invisível na listagem, e a Cloudflare cobra por ela — o balde não tem
  como saber que ninguém vai voltar. Por isso `desistir` é um modo da rota, e o
  laço do navegador o chama quando esgota as rodadas.

`tests/envio-em-partes.test.ts` exercita a emenda com o cliente do R2 trocado
por um que anota o que recebeu: duas chamadas, e a soma tem de fechar com o
tamanho do arquivo, com a numeração contínua e todas as partes menos a última
do mesmo tamanho. Guarda de fonte não pegaria isso — o ponto de retomada errado
produz um arquivo com o tamanho certo.

#### E o aviso dizia a consequência errada

A faixa dizia *"a peça segue com a imagem de capa, e o cliente não consegue
assistir"*. Era verdade quando foi escrita e **deixou de ser** quando o portal
passou a montar o player do Google para vídeo do Drive: ele toca com a
liberação por link, que acontece **antes** de qualquer cópia, escolhe a
resolução pela conexão e não depende do balde.

Quem depende da cópia é a rede social — a Meta baixa a mídia de um endereço
público, e o Google não serve arquivo para quem não tem sessão. Então a falha
custa a **publicação automática**, não a aprovação.

E a faixa abria com *"uma alteração não chegou ao banco — recarregue para ver o
que foi gravado de verdade"*, que é a frase da **gravação recusada**. O conteúdo
estava salvo: recarregar mandava procurar um estrago que não existe, enquanto o
de verdade passava batido. `Repintura` ganhou `titulo`, e a regra com duas
origens em aberto é *volta a frase padrão* — uma gravação recusada pode ter
perdido trabalho, e escondê-la atrás de um aviso mais brando é pior que
repetir o alarme.

**Mensagem que descreve um estrago inexistente custa duas vezes**: manda
procurar o que está certo e esconde o que está errado. É a armadilha 9 na
camada dos avisos, e a regra que fica é a de sempre — a tela afirma o que
mediu.

A recusa por tamanho tinha o mesmo defeito em miniatura: o teto subiu de 100
para 500 MB e a frase continuou dizendo 100. O número agora é derivado da
constante, e a guarda reprova qualquer dígito escrito à mão ali.

### Entrar com Google: o botão é a parte fácil, a volta é a que custa

O login por provedor externo **não termina numa chamada**. `signInWithOAuth`
manda a página inteira para o Google, então o que vem depois do `await` só roda
quando ela *falha* — o caminho do sucesso é o navegador voltando para a raiz,
com o app montando do zero.

E é aí que estava o buraco: `carregarSessao` devolve `null` em **dois** casos
que parecem um só — quem não entrou, e quem entrou e ainda não pertence a
agência nenhuma. Quem cria a agência de quem chega pela primeira vez era
`garantirAgencia`, chamada **só de dentro de `login()`**, que é o caminho da
senha. Pelo Google não passa ninguém por ali: a pessoa autoriza, volta, e
encontra a tela de login **idêntica** — autenticada, sem nada explicando, e
clicando de novo para sempre.

Por isso a criação da agência subiu para `recarregarSessao`, que é por onde
toda volta passa. Três detalhes:

- **A conferência vem depois de `carregarSessao` falhar**, não antes: no
  caminho normal, que é a imensa maioria das cargas, ela não custa consulta
  nenhuma.
- **`garantirAgencia` pode recusar de propósito** — é o caso do convite
  pendente —, e aí não há chamada cujo retorno a tela leia. O motivo viaja em
  `avisoDaEntrada`, no contexto, e a `LoginView` o mostra na mesma faixa do
  erro. Sem ele, o convidado que entra pelo Google fica num beco mudo.
- **O nome e a foto do Google vêm em chaves próprias** (`full_name`/`name`,
  `avatar_url`/`picture`); o cadastro daqui grava `nome`/`avatar`. Lendo só as
  nossas, toda conta do Google entrava chamada pelo começo do e-mail e sem
  foto — logo depois de a pessoa ter autorizado justamente o acesso ao perfil.
  `nome` é lido primeiro: quem editou o perfil aqui dentro não pode ver o nome
  do Google voltar no login seguinte.

**O botão fica só na aba de login, e isso é decisão.** Em "Nova Agência" a
pessoa digita o nome da agência, e não há como carregá-lo na ida — a conta
nasceria com o nome padrão e o que ela escreveu sumiria sem aviso. É a tela
oferecendo mais do que o caminho honra, que é a família do `feed_story`, do
`|| midia` no story e da fila sem produtor.

**Nada disso mora no repositório.** O provedor é ligado em *Authentication →
Providers* no painel do Supabase, com um cliente OAuth do Google cuja URI de
retorno é `https://<projeto>.supabase.co/auth/v1/callback`, e o domínio do app
precisa estar nas *Redirect URLs*. Enquanto não estiver, a chamada volta
`Unsupported provider: provider is not enabled` — que a tela traduz dizendo
onde ligar, em vez de deixar quem clicou concluir que o produto quebrou.

Protegido por `tests/entrar-com-google.test.ts`, conferido ao contrário:
tirando o trecho da agência de `recarregarSessao`, duas asserções reprovam.

#### O link de "esqueci minha senha" não tinha tela

Entrar pelo Google trouxe à tona um buraco que já existia para todo mundo.
`enviarRecuperacaoDeSenha` mandava o link desde sempre, apontando para
`/?recuperar=1` — **um endereço que o app não lia**. `redefinirSenha` estava
no contexto sem nenhum chamador: a função pronta, a rota sem tela.

O desfecho é o pior possível para um caminho de recuperação, porque ele
*parece* funcionar. O SDK troca o código da URL por sessão sozinho
(`detectSessionInUrl`), então o link **abre o produto e entra**: a pessoa
conclui que deu certo e segue trabalhando, com a senha antiga intacta. Na
próxima vez que precisar dela, está trancada de novo — e o único outro
caminho, "alterar senha" em *Sua conta*, pede a senha atual, que é
exatamente a que ela não tem.

Três decisões:

- **A tela vem antes da barreira de autenticação em `App.tsx`.** Quem chega
  pelo link está autenticado, então depois da barreira ela nunca montaria —
  a guarda compara as duas posições, e é a asserção que mais importa ali.
- **Sem sessão, o link caducou** (ele vale uma vez), e a tela pede outro em
  vez de virar um beco. Mandar a pessoa de volta ao login para procurar
  "esqueci minha senha" é onde ela desiste.
- **A saída é `window.location.replace('/')`,** e não troca de estado: quem
  decide montar a tela lê a URL, e sair dela por estado criaria duas fontes
  para a mesma resposta. A sessão sobrevive à recarga.

#### Conta do Google não tem senha, e a tela pedia a atual

*Sua conta* pedia a senha atual antes de trocar — regra certa, e ela fica: sem
ela, quem senta numa aba esquecida aberta troca a senha e toma a conta.

Só que **conta criada pelo Google não tem senha nenhuma**: o Supabase grava a
identidade do provedor e `encrypted_password` vazio. Qualquer coisa digitada
ali volta como "a senha atual não confere", e a pessoa conclui que esqueceu
uma senha que nunca criou. `temSenhaDeAcesso()` pergunta isso a
`identities` — o provedor `email` é o que a senha representa —, e devolve
`true` na dúvida: errar para o lado de pedir uma confirmação a mais é barato,
errar para o outro abriria a troca sem conferência.

**E a primeira senha é criada por link no e-mail, não por um campo ali.**
`updateUser({ password })` aceitaria a senha nova sem conferir nada, e essa é
justamente a porta que a exigência da senha atual fecha: a aba esquecida
criaria uma senha e passaria a entrar **depois de a sessão morrer** — hoje,
sem senha, fechar a aba é o fim do acesso dela. O e-mail repõe a prova que a
senha atual daria, que é a caixa de entrada.

#### Os documentos legais existem, e agora os links vão até eles

A tela de entrada sempre disse *"ao continuar, você concorda com nossos Termos
de Serviço & Política de Privacidade"*, com os dois `href` em `#terms` e
`#privacy` — âncoras que não existem em página nenhuma. Armadilha 9 no pior
lugar dela: sobre o acordo que a pessoa está sendo convidada a aceitar.

Os endereços moram em `src/lib/legal.ts`, como **constante e não coluna de
`saas_settings`**: `aparencia_do_saas` é função de lista fechada, e uma coluna
nova ali exige migração, entrada na função, campo na tela de Design e valor
padrão — esquecendo qualquer passo, o campo salva no banco e nunca aparece.
Com um dono só do produto, a constante diz a verdade com uma linha; com o
segundo, ela vira coluna.

Vale registrar que isso deixou de ser só dívida quando o Google entrou: a tela
de consentimento **exige** uma URL de política de privacidade que responda
para o app sair do modo de teste.

### Dinheiro tem duas casas, e a função existia sem chamador

`formatCurrency` estava em `utils.ts` desde sempre, com **zero chamadores**,
enquanto treze lugares escreviam `R$ {valor.toLocaleString('pt-BR')}` à mão —
e esse formato **não força as casas decimais**: R$ 1.200,50 sai como
`R$ 1.200,5`. Dois deles nem formatavam (`R$ {plan.price}` imprime o número
cru, com ponto decimal, numa tela em português).

Nada local acusa: `tsc` compila, o vitest não monta componente, o build não lê
texto de tela. E o pior lugar em que aparecia é o corpo do **contrato** que a
agência manda para o cliente dela — a mesma regra do alcance em Relatórios:
quem é enganado não é o dono do produto, é o cliente de quem paga por ele.

Duas decisões:

- **Valor ausente vale zero.** Metade dos pontos escrevia `(valor || 0)` e a
  outra confiava no número: `null` derrubava a tela com `TypeError` e
  `undefined` imprimia a palavra ao lado do cifrão. Campo de dinheiro em
  branco aqui é lead sem valor estimado ou plano sem preço.
- **A guarda mede o efeito**: nenhum `R$` colado numa expressão em
  `src/components`, lido sem os comentários — este arquivo registra
  `R$ 1.200,5` na explicação, e sem a limpeza a guarda acusaria a própria
  memória do bug. Do outro lado ela exige que `formatCurrency` tenha leitor,
  senão voltaria a ser a armadilha do `trial_ends_at`.

`tests/dinheiro.test.ts` e `tests/entrada-e-senha.test.ts`, conferidos ao
contrário: recolocando o `toLocaleString` numa tela, a âncora `#terms` no
rodapé e o desvio da recuperação depois da barreira, três asserções reprovam.

---

## Como verificar cada camada

**Código:** `bun run lint && bun run test && bun run build`. Os testes de
guarda (`ids`, `rotas-api`, `ordem-de-gravacao`, `automacoes`) protegem
invariantes que não quebram nada visível quando violados — é para isso que
eles existem.

**RLS:** teste impersonando usuários de verdade, não lendo a policy. O padrão
usado no projeto:

```sql
create temp table res (passo text, obtido text, esperado text);
grant all on res to authenticated;

do $$
begin
    perform set_config('role', 'authenticated', true);
    perform set_config('request.jwt.claims',
        json_build_object('sub', '<uuid do usuário>', 'role', 'authenticated')::text, true);
    -- consulta ou escrita, contando linhas afetadas
end $$;

select passo, obtido, esperado,
       case when obtido like esperado || '%' then 'OK' else 'FALHOU' end from res;
```

Sempre inclua o caso do intruso e o da auto-promoção. `42501` é o resultado
esperado quando a policy segura.

**Persistência:** confira no banco, não na tela. A tela mostra o estado
otimista e mente sobre o que foi gravado — foi assim que "0 jobs no banco com
um job na interface" passou despercebido.

---

## Convenções

Código e comentários em **português**. Nomes de domínio em português
(`criarRepositorio`, `dispararAutomacoes`); nomes que espelham o schema ficam
como no banco (`workspace_id`, `job.status`).

Comentário explica **por que**, não o que. Se o código já diz o que faz, o
comentário só ganha espaço registrando a decisão — de preferência o custo de
ter feito diferente.

**Toda entrega atualiza `src/data/changelog.ts`.** A entrada do topo tem que
casar com a `version` do `package.json` — `tests/changelog.test.ts` falha se
divergirem, porque o rodapé passaria a mostrar uma versão que a tela de
novidades não conhece.

Só entra o que existe. A lista anterior vivia dentro do componente e
anunciava "Portal do Cliente com Login via WhatsApp", "Componentes Shadcn/UI
em todo o sistema" e "Exportação de relatório em PDF" — nenhum construído. Um
changelog que descreve intenção é pior que não ter changelog: o cliente cobra
o que leu. Correção conta como entrada; foi boa parte do valor entregue.

### Git: duas máquinas no mesmo repositório

O trabalho acontece em **mais de uma máquina**, e às vezes com uma IA em cada
uma. Nenhuma das regras abaixo é preferência de estilo: cada uma existe
porque a falta dela já custou tempo aqui.

**Nunca trabalhe direto na `main`.** Branch sempre, mesmo para uma linha. A
`main` é o que está em produção — o merge nela *é* o deploy. Empurrar direto
para "subir rápido" tira a única revisão que existe (o CI no PR) e, com duas
máquinas, é a forma mais rápida de a outra perder trabalho num pull.

**Antes de começar, traga a `main`.** Sua cópia local está desatualizada por
padrão:

```bash
git fetch origin main && git checkout -B vN.N origin/main
```

Sem isso a branch nasce de um passado, e o conflito só aparece no merge —
depois de a entrega estar pronta.

**Uma entrega, uma branch, um PR.** O nome segue `vN.N` (v3.4, v3.5, v3.6).

**Nunca `force-push` em branch que já foi empurrada.** Do outro lado pode
haver uma cópia; reescrever o histórico dela apaga trabalho sem aviso.

#### A versão é decidida no merge, não no começo

Já aconteceu **duas vezes**: `v3.4` e `v3.5` reivindicaram a 2.10.0, e `v3.6`
e a `main` reivindicaram a 2.13.0. As duas branches estavam certas quando
começaram — a `main` andou no meio.

`tests/changelog.test.ts` exige que o topo do changelog case com a `version`
do `package.json`, então o conflito é garantido e barulhento (o que é bom).
Resolva assim:

1. A entrada que **já está na `main`** mantém o número dela.
2. A sua sobe para o próximo, e vira o topo.
3. As duas entradas ficam. Nenhuma é apagada — cada uma descreve uma entrega
   que existiu.

O commit de merge diz o que foi renumerado, para o próximo conflito não
começar do zero (`merge: traz a main e renumera para 2.15.0`).

#### O banco é compartilhado — e é produção

Não existe banco de desenvolvimento. As duas máquinas falam com o **mesmo**
Postgres, que é o que está no ar. Consequências que não são óbvias:

- **Migração aplicada de uma máquina vale para a outra na hora**, mesmo que a
  branch dela não tenha o arquivo. Aplique quando o código que depende dela
  estiver perto de entrar, não no começo do trabalho.
- **Escreva toda migração como repetível**: `create table if not exists`,
  `create or replace function`, `drop policy if exists` antes de `create
  policy`. Quem for aplicar de novo — ou a outra máquina, sem saber que já
  foi — não pode quebrar nada.
- **Nunca remova coluna ou função que a `main` ainda usa.** A `main` está no
  ar: um `drop` derruba produção antes de o seu PR existir. Se precisar sair,
  sai depois que o código que a lia já não estiver mais publicado.
- **Dado de teste com prefixo e contagem antes/depois.** O banco é o de
  produção; `qa-...` no nome e conferir o total antes e no fim é o que separa
  "testei" de "mexi na base do cliente".

#### O orçamento de funções serverless é compartilhado

São **12 no total** (armadilha 6), e o número é do produto, não da branch.
Duas máquinas acrescentando uma rota cada estouram o limite mesmo que cada PR
pareça inocente. `tests/rotas.test.ts` acusa antes do deploy — mas quem vai
precisar de rota nova avisa a outra máquina primeiro, porque a solução é
sempre juntar duas que já existem, e isso é decisão de desenho.

#### A guarda também roda na outra máquina, e seis não rodavam

Uma das duas máquinas é Windows, e lá **seis guardas reprovavam com o código
intacto** enquanto o CI (`ubuntu-latest`) ficava verde. Nenhuma acusava bug:
as três causas são do ambiente, e cada uma é uma classe inteira.

- **CRLF.** `core.autocrlf=true` escreve CRLF no disco, e os objetos do git
  são LF. Guarda que procura um trecho com quebra de linha dentro do literal
  — `indexOf("'story'\n    );")` — devolve **-1**. Medido no mesmo arquivo:
  lido do objeto, 2329; lido do disco, -1. `.gitattributes` com
  `* text=auto eol=lf` faz a cópia de trabalho ser igual à do CI, e a classe
  some. Nada no histórico muda: os objetos já eram LF.
- **Separador de caminho.** `arquivo.replace(`${RAIZ}/`, '')` não casa com o
  `\` que o `join()` monta: sobra o caminho absoluto, e a comparação com uma
  lista escrita `src/App.tsx` falha em **todos** os itens — uma guarda
  acusava vinte arquivos corretos de uma vez. O lugar disso é
  `tests/util/caminhos.ts`, não a décima terceira cópia à mão.
- **Tempo.** `ids` abria um `git check-ignore` por arquivo, trezentos
  processos. Cabe nos 5 s do vitest no Linux; no Windows, não. Uma chamada
  com `--stdin` responde o mesmo em 352 ms.

**O custo não é diagnosticar uma vez.** Suíte vermelha numa das máquinas o
tempo todo é como a falha de verdade chega no meio do ruído — é a lição que
este arquivo já registra três vezes sobre guarda que reprova código correto:
*ela ensina a ignorá-la*. Com seis assim, a suíte tinha deixado de ser lida.

E a recíproca, que é o lado mais perigoso: **CI verde não prova que a guarda
roda em todo lugar**. Guarda nova que leia caminho, fim de linha ou relógio
merece uma passada na outra máquina antes do merge.

### Uma linha visual só: o desenho do dashboard

**Tela nova copia o desenho que já existe. Não invente nada.** Nem raio de
canto, nem sombra, nem espaçamento, nem tamanho de fonte, nem tom de cinza.
Se a peça que você precisa já está em tela em algum lugar, ela é a resposta —
copie as classes.

O que "o desenho do dashboard" significa, levantado por contagem no `src`:

| peça | classe | onde |
|---|---|---|
| fundo de tela | `bg-slate-50 dark:bg-slate-950` | 175 usos |
| superfície de card | `bg-white dark:bg-slate-900` | 200 usos |
| borda e canto de card | `rounded-2xl border border-slate-200 dark:border-slate-800` | 87 usos |
| respiro da tela | `p-6 md:p-8 space-y-6` | todas as telas de conteúdo |
| barra lateral | `w-64` | casca da agência e casca do `/admin` |
| cabeçalho | `h-14` | idem |
| item de menu | `px-3 py-2 rounded-xl text-xs font-semibold` | idem |
| botão primário | `bg-purple-600 hover:bg-purple-700 text-white` | 13 botões |

#### O vocabulário de canto é fechado, e tem cinco passos

Esta seção dizia "`rounded-xl` por dentro, `rounded-2xl` no card, os dois
convivem e um terceiro não". **A contagem mostrou que nunca foi verdade** — o
projeto sempre teve quatro degraus reais, e `rounded-lg` já aparecia em 191
lugares. A regra vale; o que estava errado era ela descrever o que se
pretendia em vez do que existe. Levantado por contagem:

| passo | papel | usos |
|---|---|---|
| `rounded-md` | chip e badge retangular | 67 |
| `rounded-lg` | controle pequeno — botão `sm`, botão de ícone | 191 |
| `rounded-xl` | controle normal — botão, campo, item de menu | 445 |
| `rounded-2xl` | card **e modal** | 208 |
| `rounded-full` | o que é círculo de verdade, e o `Badges.tsx` | 67 |

Duas exceções nomeadas, e nenhuma é canto de interface: `rounded-none
rounded-r-lg` é composição de campo colado ao vizinho, e `rounded-[40px]` é a
moldura do mockup de celular, que imita um objeto físico.

Um sexto passo é o sintoma que a regra existe para pegar. Foi o caso do
`rounded-3xl`, que tinha cinco usos em superfície de modal: modal lendo
diferente de card é a mesma inconsistência vista de perto, e ele virou
`rounded-2xl`.

**Chip curto não obedece à classe que você escreveu.** O CSS reduz o raio
proporcionalmente quando ele passa de metade do lado, então num chip de 15px
de altura `rounded-xl` (12px), `rounded-lg` (8px) e `rounded-full` renderizam
**os mesmos 7,5px** — medido no Chromium. Trocar a classe sem olhar a altura
produz um diff de 53 linhas e uma tela idêntica, o que é pior que não mexer:
o changelog passa a afirmar uma mudança que ninguém vê. O único passo que lê
diferente num chip curto é o `rounded-md`, que é também o que o `Badge` do
shadcn usa.

Protegido por `tests/tema-shadcn.test.ts`, que fecha o vocabulário e reprova
chip curto em `rounded-xl` ou maior.

A regra vale para casca também: a área `/admin` tem barra lateral e cabeçalho
próprios porque o **conteúdo** é outro, e nenhum pixel de medida foi mudado
por isso. Foi de propósito — casca nova com medida nova faria a mesma pessoa
achar que trocou de produto ao clicar num botão.

Isto não é gosto. Cada valor solto — um `rounded-3xl` aqui, um `p-5` ali —
custa pouco sozinho e fica; depois de vinte deles ninguém consegue mais dizer
qual é o padrão, e cada tela nova vira uma decisão do zero. O momento de
recusar é o primeiro.

Cor nova segue a mesma regra da variante de botão: sai do que já está em tela,
levantado por contagem. Nunca inventada.

### Interface: shadcn/ui na estrutura, cores do projeto

`src/components/ui/button.tsx` segue o formato do shadcn — cva + Slot +
forwardRef, mesma API de `variant`, `size` e `asChild` — para `npx shadcn add`
gerar peças que conversam com o que já existe.

#### As variáveis do shadcn existem, e o valor delas saiu da contagem

O projeto nasceu com **`cssVariables: false`**, e o motivo era real: o padrão
do shadcn pinta tudo com `--primary`, `--ring` e `--background`, assumindo a
paleta neutra que o `init` instala — enquanto aqui o roxo vira a cor da agência
em tempo de execução, porque o portal é whitelabel. Rodar `npx shadcn init`
teria reescrito o `src/index.css` com o tema dele e trocado o visual inteiro.

O custo disso só apareceu depois: **peça gerada por `npx shadcn add` nasce
escrita contra as variáveis.** Sem elas, cada componente novo precisava de
tradução à mão — ou nascia roxo num portal que não é roxo. Com três peças em
`src/components/ui` e 339 `<button>` escritos à mão, a conta ainda fechava;
com a casca e os diálogos entrando, não fecha mais.

A saída não foi adotar a paleta do shadcn, foi **declarar as variáveis com os
valores que já estavam em tela**, levantados por contagem: `--background` é o
`slate-50` de 175 usos, `--card` é o `bg-white` de 200, `--border` é o
`slate-200` de 87, `--primary` é o roxo dos 13 botões. Nada mudou de cor:
mudou de onde a cor vem.

#### O `@theme inline` leva cor, nunca raio

A 2.29.0 declarou também o bloco de raio que o `shadcn init` instala —
`--radius-sm`, `--radius-md`, `--radius-lg`, `--radius-xl` derivados de um
`--radius: 0.75rem`. Parece inofensivo e não é: **esses são os nomes da escala
nativa do Tailwind**, não nomes novos do shadcn. Redefinir um deles move toda
classe `rounded-*` que já existe.

O resultado foi de produção: 444 `rounded-xl` passaram de 12px para 16px e 191
`rounded-lg` de 8px para 12px — 649 elementos. E o estrago caiu exatamente no
vocabulário de canto: com o `xl` em 16px ele encostou no `rounded-2xl` do
card, e a distinção entre controle e superfície sumiu de uma vez.

`tsc`, vitest e `vite build` ficaram os três verdes — é a armadilha 0 de novo.
O teste de guarda da época conferia `--radius: 0.75rem`, o que está certo
isolado e não diz nada sobre o que aquilo faz com `rounded-xl`. **Guarda de
variável de tema tem que afirmar o efeito, não o valor.**

Então: nada de `--radius*` em lugar nenhum. Peça do shadcn tem o canto
traduzido para o vocabulário da seção acima **na hora de entrar**, pelo papel
que aquele pedaço cumpre: o `rounded-md` que ele usa em chip e badge já está
certo e fica; o que ele usa em botão, campo e item de menu vira `rounded-xl`;
o de card e modal vira `rounded-2xl`. É mais trabalho que uma variável global,
e é o único jeito que não mexe no que já está em tela.

Duas coisas seguram a parte de cor de pé, e nenhuma delas quebra o build
quando falha:

- **`@theme inline` é o que transforma variável em classe.** O Tailwind v4 gera
  utilitário a partir do que está em `@theme`; uma variável declarada no
  `:root` e ausente dali não vira `bg-primary`, e o botão sai **transparente**
  com `tsc`, vitest e `vite build` os três verdes. É a armadilha 0 de novo.
- **`DynamicThemeProvider` escreve os dois conjuntos de nomes**: `--brand-*`,
  que alimenta a folha de `!important` dos botões escritos à mão, e
  `--primary`/`--ring`/`--sidebar-primary`, que é o que as peças do shadcn
  leem. Saem da mesma `currentWorkspace.primaryColor`, então não podem
  divergir. **Apagar um dos lados antes da hora é o erro caro:** a tela
  continua pintada, com o roxo do Orquesia no lugar da marca do cliente, e
  ninguém abre chamado porque *parece* certo.

**A marca tem o mesmo tom no claro e no escuro, e isso é decisão.** O shadcn
clareia o `--primary` no escuro porque o primário dele é um neutro; aqui ele é
a cor da agência, e os 99 `bg-purple-600` escritos à mão seguem no tom cheio
nos dois modos. Clarear só o lado do shadcn colocaria dois roxos diferentes na
mesma tela — o oposto do que a padronização veio resolver.

Por isso a folha injetada escreve **só `:root`**, sem um `.dark` ao lado, e
ainda assim vale no escuro: `@layer base` guarda as duas versões no
`index.css`, e **fora de camada vence dentro de camada independente de
especificidade**. Isso foi medido no Chromium, não deduzido — com `.dark` no
`<html>` e a folha trazendo só `:root`, é o valor injetado que
`getComputedStyle` devolve.

`--primary-foreground` é decidido por luminância, não fixo em branco. A folha
de `!important` não conseguia fazer isso: fundo e texto são classes separadas
(`bg-purple-600` e `text-white`), então uma agência de marca clara ficava com
texto branco sobre fundo claro, ilegível, e nada avisava. A variável carrega o
par; a classe carregava só a cor.

**Migrar só onde a variável é pelo menos tão boa.** A variante `soft` do botão
continua em classe roxa de propósito: `text-primary` sobre card escuro dá 2,7:1
de contraste, e a folha de `!important` já entrega 9,9:1 porque tem uma linha
para `.dark .text-purple-300`. Não há variável para o tom claro da marca, e
inventar uma é o que a regra de desenho proíbe. Trocar ali seria deixar mais
moderno e menos legível.

**O neutro continua escrito em `slate`.** `--foreground` é `slate-900` e
`--muted-foreground` é `slate-500`; os degraus intermediários que os botões
usam (`slate-600`, `slate-700`) não têm variável no conjunto do shadcn, e
inventar uma para cada um traria de volta o problema que a contagem resolveu.
`baseColor: "slate"` no `components.json` é o que mantém peça gerada e peça à
mão na mesma escala.

A migração é **tela por tela**, e é isso que as duas formas convivendo
permitem. Ao mexer numa tela, troque o roxo à mão pela variável; a folha de
`!important` sai sozinha quando o último `bg-purple-` sair — a guarda que a
exige se aposenta no mesmo instante.

Protegido por `tests/tema-shadcn.test.ts`.

#### As classes de animação não são do Tailwind

`animate-in`, `fade-in-0`, `zoom-in-95`, `slide-in-from-top-2` — toda peça do
shadcn vem com elas, e **nenhuma existe no Tailwind**. Vêm do
`tw-animate-css`, que é o que o `shadcn init` instala no v4.

Sem o import, a falta não quebra nada: classe que não existe não vira
propriedade, o elemento aparece seco, e `tsc`, vitest e `vite build` ficam os
três verdes. É a armadilha 0 outra vez. Estava assim desde que o `tooltip.tsx`
entrou — ele escreve `animate-in fade-in-0 zoom-in-95` e as três não faziam
nada.

Protegido por `tests/casca.test.ts`, que exige o `@import "tw-animate-css"`
sempre que houver um `animate-in` escrito em `src`.

#### Peça nova do shadcn tem o canto traduzido na entrada

O `dropdown-menu.tsx` é o exemplo do procedimento. A **cor** já não precisa de
tradução — as variáveis entraram na 2.30.0 com os valores medidos, então o que
vem do shadcn nasce certo e vira a cor da agência sozinho. O **canto** precisa,
e é onde mora a tentação de errar:

| o shadcn escreve | onde | vira |
|---|---|---|
| `rounded-md` | superfície flutuante (menu, popover) | `rounded-xl` |
| `rounded-sm` | item de menu | `rounded-lg` |

`rounded-sm` não está no vocabulário de cinco passos, e a saída fácil —
declarar `--radius-*` no `@theme inline` para o `sm` virar o que a gente quer —
é exatamente o bug de 649 elementos que a 2.29.1 consertou. Traduzir na entrada
custa dois minutos por peça e não toca em nada que já está em tela.

O `rounded-xl` da superfície não é escolha nova: é o que os dois menus
suspensos que já existiam usavam, levantado por contagem.

#### O botão tem uma escala só, e ela é altura fixa

O produto tinha **339 `<button>` escritos à mão em 60 arquivos**, e só entre
as combinações de padding mais comuns havia **doze alturas diferentes**:
`px-4 py-2`, `px-5 py-2`, `px-4 py-2.5`, `px-4 py-1.5`, `px-3.5 py-2`,
`px-6 py-2.5`… Cada uma nasceu certa no lugar dela.

O que torna isso invisível para quem escreve e óbvio para quem usa é que **com
padding vertical a altura depende também da fonte**. "Novo Post"
(`py-1.5 text-xs`, 30px) e "Novo Conteúdo" (`py-2.5 text-sm`, 40px) estavam a
10px de distância, e nenhum dos dois parecia errado sozinho.

Por isso a escala é `h-*`, não `py-*`:

| tamanho | altura | onde |
|---|---|---|
| `sm` | **32px** | **o padrão** — todo botão do produto hoje |
| `md` | 36px | reservado, para quando uma ação merecer peso |
| `lg` | 40px | idem |
| `icon-sm` / `icon` | 32 / 36px | quadrado, na altura do irmão com texto |

**O padrão é o `sm`, e a primeira versão errou isso.** A escala nasceu com
36px de padrão, que é o do exemplo do shadcn; em tela ficou grande. O Orquesia
é denso — cabeçalho de 56px, item de menu de 32px, card com três ações — e um
botão de 36px ao lado de um item de menu de 32px puxa o olho para a ação
errada. Medido no Chromium: com `sm` o "Novo Conteúdo" fecha em 32px, a mesma
altura do "Dashboard" logo abaixo dele.

`md` e `lg` ficam sem uso por enquanto, **de propósito**: a escala é o
vocabulário de onde sai o destaque quando uma ação merecer peso. Sem eles,
destacar um botão voltaria a ser escrever `py-` à mão, que é exatamente como
nasceram as doze alturas.

O canto (`rounded-lg`) mora na **base**, não em cada tamanho: botão pequeno
com canto menor que o grande é a mesma inconsistência vista de perto.

Variante nova sai do que já está em tela, levantado por contagem — a `primary`
é a combinação de 13 botões; a `secondary` e a `success` entraram porque
`bg-slate-100 …` e `bg-emerald-600 …` estavam repetidos à mão em 18 e 14
botões. **A `success` não vira a cor da agência de propósito:** verde aqui não
é marca, é o significado "aprovado", e trocá-lo pelo roxo do whitelabel
apagaria a diferença entre a ação principal e a ação que aprova.

**Nem todo `<button>` é um `Button`, e ignorar isso foi o erro mais caro da
migração.** São três papéis que ficam de fora:

- **Item selecionável** — item de menu, aba, dia do calendário. Tem estado
  "selecionado" e ocupa a largura do container: é `SidebarMenuButton` ou
  `ToggleGroup`, e sai quando a casca for trocada.
- **Card clicável** — resultado de busca, card do quadro, entrada do
  changelog, seletor de agência, job no portal. Tem conteúdo em bloco (imagem,
  título, badges em duas linhas) e altura própria. **Altura fixa corta o
  conteúdo**: nove destes foram migrados por engano, e a caixa de 36px cortou
  o card inteiro.
- **Afordância minúscula** — o "+" que aparece no hover de uma célula de 16px
  na semana do calendário. Qualquer degrau da escala é maior que a célula.

E `size="icon"` **nunca carrega rótulo**: é um quadrado de 36px, a base tem
`whitespace-nowrap`, e o texto escapa para fora da área clicável — o que a
pessoa lê não é o que ela pode clicar. Aconteceu três vezes, sempre pelo mesmo
motivo: a detecção procurava texto começando com letra, e "+ Agendar Post para
Hoje" começa com `+`.

Nada local acusa nenhum dos dois: `tsc` compila, o vitest não monta componente
e o `vite build` não mede caixa. Só aparece abrindo a tela. Por isso
`tests/botoes.test.ts` guarda os três: a lista fechada de arquivos com
`<button>` à mão, nenhum `<Button>` com `<div>`/`<p>`/`<h*>`/`<img>` no corpo,
e nenhum `size="icon"` com palavra dentro.

#### A aba tem dois papéis, e o vocabulário saiu da contagem

O produto tinha **sete barras de abas escritas à mão** e, entre elas, quatro
paddings, três fontes e dois pesos:

| tela | padding | fonte | peso |
|---|---|---|---|
| `ClientDetail` | `pb-3` | `text-sm` | bold |
| `SettingsView` | `pb-3` | `text-sm` | bold |
| `ApprovalsView` | `py-3.5 px-4` | `text-xs` | bold |
| `ClientPortalView` | `py-3.5 px-4` | `text-xs` | bold |
| `JobDetailModal` | `py-3 px-4` | `text-xs` | **semibold** |
| `PreviaDaRede` (rede) | `px-3 py-2` | `text-xs` | bold |
| `PreviaDaRede` (enquadramento) | `px-2 py-1.5` | `text-[11px]` | bold |

É a mesma história das doze alturas de botão, e a resposta é a mesma: a altura
é **fixa** (`h-*`), e os papéis são os que existem, não os que se pretendia.

| papel | altura | onde |
|---|---|---|
| `pagina` | `pb-3 text-sm` | aba sob o cabeçalho da tela, sem caixa |
| `painel` | `h-12 text-xs` | aba numa barra branca, dentro de card ou modal |
| `segmentado` | `h-8 text-xs` | alternar **dois textos do mesmo campo** |

O `segmentado` **já existia** — é o seletor Feed/Story da Prévia. A primeira
versão dele aqui inventou uma borda em volta que não havia em tela; variante
nova sai do que já está lá, levantado por contagem.

**A aparência viaja por contexto, não como prop de cada gatilho.** Repeti-la em
cada `TabsTrigger` é o convite para a oitava barra nascer com metade dos
gatilhos num estilo e metade noutro — que é literalmente como as sete
divergiram.

Dois pixels se mexeram, de propósito: a aba de painel foi de 46px (e de 42px na
modal de conteúdo) para 48px, e o segmentado da Prévia de 27px para 32px, a
altura do botão `sm`. Medido no Chromium antes e depois; a aba de página ficou
**idêntica** — 34px de altura, mesma largura, mesma cor, mesma borda.

O seletor de visão do calendário fica de fora, e não é preguiça: ele é um
**ToggleGroup**, não uma aba. Não troca painel, muda como a mesma tela desenha
o mesmo dado.

#### Expressão sem chaves vira texto na tela

A conversão das abas trocou `{activeTab === 'x' && ( CORPO )}` por
`<TabsContent value="x">CORPO</TabsContent>`. Com CORPO em JSX, funciona. Com
CORPO sendo uma **expressão** — um ternário
`pendingApprovalJobs.length === 0 ? (…) : (…)` —, ela perde as chaves que a
faziam ser código e vira **filho de texto**: a tela de Aprovações passou a
exibir, em letras pretas, `pendingApprovalJobs.length === 0 ? (`.

`tsc`, vitest e `vite build` ficaram os três verdes — texto dentro de JSX é JSX
válido. Só apareceu abrindo a tela no Chromium, e é a armadilha 0 outra vez.

Protegido por `tests/abas.test.ts`, que procura filho de texto parecendo
código. A primeira versão dessa guarda reprovou **doze trechos corretos**, todos
continuação de ternário dentro de chaves (`) : isSvg ? (`) — por isso ela exige
que o texto **comece** com identificador. Guarda que reprova código correto
ensina a ignorá-la.

#### Rascunho e legenda são colunas diferentes

`jobs.caption` é o texto que **vai publicado**: a Meta recebe ele, ele conta
contra o limite da rede e aparece na prévia. `jobs.draft` é o texto de trabalho
— versão descartada, gancho, o que o cliente falou na reunião.

Os dois num campo só significaria publicar o rascunho junto na primeira vez que
alguém esquecesse de apagar, e o que sai no perfil do cliente não volta. Por
isso `tests/abas.test.ts` reprova qualquer `draft` em `api/` e na
`PreviaDaRede`.

#### O item de menu é a peça do shadcn, e nenhuma medida mudou

As duas cascas escreviam o item de menu à mão, com a mesma string de classe
copiada em cada uma. Agora é `SidebarMenuButton`, em
`src/components/ui/sidebar.tsx`.

**O `size` padrão do shadcn já é `h-8`** — os mesmos 32px que o item tinha. O
que precisou de tradução foi o canto (`rounded-md` dele vira o `rounded-xl` de
"item de menu" daqui) e a pintura do estado ativo, que sai do roxo que já
estava em tela. Medido no Chromium, antes e depois: **34px de altura, 240px de
largura, raio de 12px, fonte de 12px, peso 600, padding 8/12 — iguais**, badge
incluído.

**Só as peças de menu entraram, e o provider ficou de fora.** O `Sidebar`
completo do shadcn guarda o estado recolhido **num cookie**; aqui essa
preferência mora em `user_settings`, no banco, com RLS por linha — armadilha 4.
Adotar o provider daria duas fontes para a mesma preferência, e a mesma pessoa
encontraria a barra num estado no celular e noutro no computador.

O que sobrou de `<button>` à mão nas cascas é um só: o cartão de perfil no
rodapé, que é conteúdo em bloco — o papel "card clicável" da seção acima.

Protegido por `tests/casca.test.ts`.

#### Um formulário só, para cadastrar e para editar

A tela de detalhe **tinha menos campos que a de cadastro**, e a diferença não
dava erro em lugar nenhum: cliente e canais não dava para trocar, a arte do
story não tinha campo, os campos da rede (localização, primeiro comentário,
capa do Reel) não existiam, o contador de caracteres não contava e a prévia
não abria. Quem criava no computador e corrigia no celular encontrava metade
do que tinha usado meia hora antes — e simplesmente não conseguia corrigir o
que preencheu.

A resposta não foi acrescentar os campos que faltavam: foi **tirar o
formulário das duas telas**. `src/components/jobs/FormularioDoConteudo.tsx` é
um componente controlado, e o cadastro e o editor o montam com o mesmo estado.
Duas cópias divergem na primeira pressa — é a história das doze alturas de
botão, das sete barras de abas e da tabela de formatos, que já teve de sair da
`CreateJobModal` por este motivo.

**O formulário não conhece o banco.** Ele recebe `valor` e devolve `aoMudar`,
e quem grava é a tela: o cadastro monta um job novo no botão, o editor guarda
o rascunho e grava no "Salvar alterações". Um `updateJob` lá dentro gravaria a
legenda a cada tecla.

Cinco regras, e nenhuma é gosto:

- **Nada é gravado enquanto a pessoa digita.** Nem a cada tecla, nem no
  `blur`. As duas formas gravam o que ela ainda estava escrevendo quando
  clicou fora para reler a peça — e o que sai no perfil do cliente não volta.
  A barra de salvar **aparece quando há mudança**, fixa no rodapé da coluna e
  fora da área que rola: um botão que exige rolar até o fim de um formulário
  de doze campos é um botão que a pessoa não encontra.
- **Fechar com alteração pendente pergunta.** `Esc` e clique fora são caminhos
  de um toque. Fechar calado é a perda silenciosa que a tela não tem como
  desfazer, e nada local acusa.
- **Toda ação de workflow salva antes de agir.** "Enviar para aprovação",
  "Agendar" e "Publicar agora" gravam primeiro, como os botões do cadastro já
  faziam. Publicar o que está no banco enquanto a tela mostra outra coisa é o
  pior desfecho possível: a legenda que vai ao ar não é a que a pessoa acabou
  de ler.
- **O rascunho do formulário é reposto ao abrir outro conteúdo.** A modal fica
  montada, então `useState(doJob(job))` mostraria os campos do conteúdo
  anterior. O efeito depende de `job.id`, não do objeto — ele é recriado a cada
  render do contexto, e apagaria o que a pessoa estivesse digitando.
- **O texto que a IA devolve cai no rascunho, não no banco.** É uma sugestão;
  gravá-la direto publicaria um texto que ninguém leu.

**A rede deixou de ser de leitura**, e isso é uma decisão revista. A regra
antiga — "trocá-la muda o que a peça pode ser, é decisão do cadastro" —
resolvia o risco tirando a capacidade, e o custo aparecia em quem escolhia o
canal errado e tinha de apagar a peça e refazer. Agora o seletor de canais é o
mesmo do cadastro, e as duas defesas que o risco pedia existem: trocar de
canal **revalida o formato** (Story não existe no YouTube, e sem isso o campo
ficava em branco e a peça ia salva com um formato que a rede recusa), e a
**prévia** mostra o enquadramento na hora — que é onde a arte 9:16 num feed
4:5 aparece.

**"Agendar publicação" passou a existir aqui.** `agendarPublicacao` só era
chamada pelo cadastro: uma peça reagendada depois de criada mudava de data na
tela e **nunca voltava para a `publish_queue`** — o card ficava em "Agendado",
a data passava e nada publicava. É a mesma armadilha da fila sem produtor, um
passo adiante no fluxo.

Protegido por `tests/editor-de-conteudo.test.ts`, que **deriva a lista de
campos da interface `DadosDoConteudo`** e exige que as duas telas gravem cada
um. Lista literal teria de ser editada junto com o código, e editar a guarda
junto com o código é como ela deixa de guardar.

**Cinco guardas quebraram nesta entrega, e as cinco pelo mesmo motivo.** Elas
apontavam para `CreateJobModal.tsx`, e o que protegiam era a decisão, não o
arquivo: no dia em que o formulário mudou de casa, três passaram a medir uma
tela que já não tem formulário e duas mediram texto nenhum. A pior era a do
`aria-label`, que fatiava o arquivo a partir de `setIsWhatsAppOpen(true)` —
com a string ausente, `indexOf` devolveu -1, a fatia virou o arquivo inteiro e
a asserção passou a afirmar sobre o lugar errado **sem falhar**. Guarda
ancorada numa string do código morre na primeira refatoração; ela agora varre
`src` e procura o padrão.

#### Canais é um select, e o desligado precisa ler como desligado

Era uma fileira de seis logos que ligam e desligam. Funcionava, e tinha dois
problemas que só aparecem em uso: o estado desligado era **a mesma logo com
opacidade** — "apagado" e "aceso" ficam parecidos num olhar rápido —, e a
fileira não diz **quantos** estão escolhidos sem alguém contar ícone por ícone.
O gatilho do menu diz, em texto, antes de abrir qualquer coisa.

`DropdownMenu` com itens de checkbox, e **não** um `<select multiple>`: o
nativo abre uma caixa com a fonte e o cinza do sistema operacional, sem logo
nenhuma, e o produto é whitelabel — "a cara do navegador" é o que ele existe
para não mostrar. Em `multiple` o nativo ainda exige Ctrl+clique no computador,
que é a interação que mais gente erra.

Três detalhes:

- **`onSelect={(e) => e.preventDefault()}`.** O Radix fecha o menu a cada
  escolha por padrão, e aqui a escolha é múltipla: fechar obrigaria a reabrir
  para marcar a segunda rede.
- **A caixinha vazia é nossa.** O `ItemIndicator` do Radix só desenha quando
  marcado; sem o quadrado desenhado por fora, o item desmarcado não parece
  marcável e a lista inteira lê como um menu de ações.
- **O gatilho lista na ordem da tabela, não na de clique.** `canais.map(...)`
  seguiria a ordem em que a pessoa marcou, e o rótulo mudaria de texto ao
  desmarcar e remarcar a mesma rede — um rótulo que se reordena sozinho parece
  que mudou de valor.

E o que cada rede faz na data (`COMO_PUBLICA`) desceu para dentro do item:
na fileira de ícones isso só existia no `title`, que ninguém lê com o mouse
parado. Descobrir "o LinkedIn você publica" na data agendada é tarde.

#### As três abas são Conteúdo, Revisões e Compartilhamento

Eram cinco — Conteúdo, Versões, Checklist, Comentários, Timesheet — e o pedido
de ajuste do cliente não estava em nenhuma: aparecia como um aviso vermelho no
meio do formulário e **sumia da vista assim que a peça saía de
`in_adjustment`**. Quem abrisse o conteúdo depois não tinha onde ler por que a
v2 existe.

- **Revisões** junta o ciclo inteiro, na ordem em que ele acontece: o pedido
  do cliente, a conversa sobre ele e as versões entregues. "Comentários" e
  "Versões" separadas contavam metade da história cada uma.
- **Compartilhamento** era uma modal chamada "WhatsApp". Duas trocas, e as
  duas pelo mesmo motivo: o WhatsApp é um dos destinos e não o nome da coisa —
  o link do portal é o mesmo por e-mail ou colado na conversa —, e modal sobre
  modal obrigava a fechar para reler a legenda antes de mandar. Virar filho da
  tela também matou de vez a armadilha 8.1 que aquele arquivo carregava.
- **Checklist e horas** foram seções recolhíveis dentro de Conteúdo e **saíram
  do produto**. Elas eram o processo interno, não a peça, e já tinham perdido a
  aba própria por disputarem a barra com as três que importam; recolhidas, com
  a contagem no gatilho, continuaram sendo duas caixas antes da dobra numa tela
  que o dono já tinha pedido para enxugar duas vezes.

  **Tirar a tela obriga a tirar quem escreve**, e esta é a parte que não é
  óbvia. O "Gerar checklist técnico com IA", na aba Revisões, gravava em
  `jobs.checklist`: sem tela, ele passaria a gravar uma lista que nenhuma parte
  do produto mostra, com um giro de carregamento por cima — a família do
  `trial_ends_at`, agora com um botão em cima. Saíram junto `toggleChecklistItem`,
  `addTimesheetLog`, `convertFeedbackToTasks`, o `aiApi.convertFeedback`, o
  prompt `convert-feedback` de `api/gemini.ts` e os três itens de checklist que
  `createJob` semeava.

  **As tabelas ficam; a carga não.** `jobs.checklist` é `not null` e o acervo
  tem itens gravados. `timesheet_logs` passou uma entrega inteira sendo **lida
  em toda sessão e passada pelo `diferenciar()` a cada edição**, sem nenhum
  leitor nem escritor — custo de carga e de diff por nada, e a aparência de uma
  regra que não existe mais, que é exatamente a família do `trial_ends_at`.
  Saíram o repositório, a coleção do contexto, o `useColecaoSincronizada`, os
  mapeadores e o tipo `TimesheetLog`; **a tabela continua no banco** com o que
  já foi apontado, porque `drop` de tabela com dado de agência é outra decisão e
  esta entrega não precisava dela.

  Mexer na lista de `useColecaoSincronizada` é o que a armadilha 3 guarda — e
  por isso a conferência foi essa: `timesheetLogs` não aparece em nenhum par de
  dependência de `tests/ordem-de-gravacao.test.ts`, então tirá-la não reordena
  pai e filho nenhum.

**A coluna da direita é a do cadastro, com o que só existe depois de salvar**:
prévia, decisão do cliente, gestão, versão, criado em e última atualização.

**O seletor de etapa trocou de casa com a largura, e a decisão anterior era
outra.** Ele morava no cabeçalho pelo argumento certo de que, abaixo do `lg`, a
coluna da direita vira rodapé e mudar a etapa passaria a exigir rolar a modal
inteira até o fim. Na tela larga, porém, ele ficava longe de tudo que fala da
mesma peça — cliente, canais, formato, responsáveis, datas — e o cabeçalho é a
identidade da peça, não um painel de controle.

Hoje ele abre o cartão **Gestão** no computador e continua no **cabeçalho** no
celular, escolhido pelo mesmo `estreita` que já decide entre o assistente e as
duas colunas. Ele é **uma** constante montada em um dos dois lugares, nunca
dois `<select>`: as sete opções são a lista fechada que o `check` do banco
também guarda, e uma segunda cópia perderia a etapa nova em silêncio.

**No celular quem rola é um só, e a primeira versão errou isso.** Com as duas
rolagens mantidas, o `shrink-0` da coluna direita (que ali serve para fixar
400px de largura) passou a valer em **altura**: a prévia segurava os 1208px
dela dentro de 844 de tela, o `overflow-hidden` cortava o resto, e **o
formulário não aparecia** — a modal abria na prévia, sem barra de rolagem e
sem pista de que havia um formulário acima. Medido no Chromium em 390px. Por
isso `shrink-0` e as rolagens internas são todos `lg:`.

##### O que ocupa a tela, e o que fica a um clique

A tela mostrava tudo ao mesmo tempo: formulário, arte, legenda e uma moldura de
celular com a prévia no topo da coluna da direita. O efeito não é "informação
completa" — é ninguém achar nada. Num notebook, "Ações de workflow" e "Sobre a
peça" ficavam **fora da dobra**, atrás de uma prévia que ninguém pediu para ver.

Duas trocas, e as duas seguem a mesma regra: *o que se decide fica à vista, o
que se consulta fica a um clique.*

- **A arte e o texto dividem a linha a partir do `lg`.** Empilhados, a legenda
  ficava uma tela inteira abaixo da arte — e escrever legenda olhando para a
  imagem é o caso normal, não o excepcional. No celular continuam empilhados,
  porque 390px não comportam duas colunas, e **sem arte** (copy, roteiro) o
  texto ocupa a largura inteira: meia tela vazia ao lado de um campo de texto é
  pior que o campo largo.
- **A prévia nasce fechada, nas duas telas.** Ela continua *inline*, e não em
  diálogo: modal sobre modal cobriria a legenda, que é justamente o que se
  relê enquanto se olha a prévia — foi por isso que o compartilhamento deixou
  de ser modal. No cadastro, a coluna dela **só existe quando está aberta**:
  440px reservados para algo fechado é o mesmo desperdício com outra roupa.

A guarda mede o efeito e não a forma: as duas telas abrem com o estado em
`false` e nenhuma pode **forçar** a prévia aberta por breakpoint — era
exatamente isso que o `lg:flex` do cadastro fazia, estado fechado e prévia à
mostra assim mesmo. A primeira versão dela aceitava qualquer `useState(false)`
do arquivo, que é a guarda medindo o vizinho; a que ficou exige o par com nome.

##### O formulário é um só, montado duas vezes

A tela de conteúdo partiu os campos em duas colunas: **arte e texto** de um
lado, **cliente, canais, título, formato, responsáveis, prioridade e datas** do
outro. Antes tudo isso ficava acima da arte, empurrando a peça — que é o
assunto da tela — para baixo da dobra.

A saída fácil seria escrever os campos de gestão direto na coluna da direita.
Seriam **duas** definições do mesmo formulário, e duas cópias divergem na
primeira pressa: é a história das doze alturas de botão, das sete barras de
abas e da tabela de formatos, que já teve de sair da `CreateJobModal` por este
motivo exato. Divergir **aqui** é pior que nos outros casos — um campo some de
um lado e ninguém nota, porque a outra coluna continua mostrando o dele.

Então é o mesmo componente, montado duas vezes, com uma prop de recorte. Isso
cobra um cuidado que não é óbvio:

**Efeito em componente montado duas vezes roda duas vezes.** O efeito que
revalida o formato ao trocar de canal mora na metade que tem o campo Formato, e
**só nela**. Sem a saída antecipada, as duas montagens o rodariam — e as duas
gravariam o mesmo valor, porque as entradas são as mesmas. Inofensivo *por
coincidência*, que é exatamente como um efeito duplicado passa a ser aceito num
lugar onde ele não é inofensivo.

A guarda afirma as três coisas: as duas montagens existem, são **duas** e não
uma cópia à mão, e a saída antecipada está acima da condição do efeito.

**A trilha de etapas nasce recolhida, e recolhida ela ainda responde.** Ela
nascia aberta, porque quem nunca a vê não descobre que ela existe — e o
argumento valia enquanto recolhida ela **sumia por inteiro**, deixando um botão
"Ver fluxo" sozinho: quem recolhia perdia junto a resposta mais usada da régua,
*em que etapa isto está?*, e a faixa virava um controle que não informa nada.

Agora a faixa recolhida é uma linha com o disco da etapa, o nome dela e **há
quanto tempo a peça está ali**, mais o "Ver fluxo completo →". Ela informa sem
ocupar: os 60px da fileira de sete bolinhas voltaram para a arte.

**O tempo sai do histórico, nunca de `updated_at`.** Aquela coluna é a última
edição de qualquer campo, inclusive de uma vírgula na legenda — ela diria "há
2m nesta etapa" de uma peça parada há uma semana. Quem sabe é
`historico_de_etapas`, e a leitura é a **última** linha com a etapa de agora:
uma peça que voltou para ajuste duas vezes tem duas, e a primeira diria o tempo
da estadia anterior. Sem linha nenhuma — o acervo anterior ao registro — a
faixa mostra a etapa e **nenhum número**, que é a regra de `post_metrics`.

O estado **não é guardado**: uma coluna em `user_settings` para isso faria a
pessoa encontrar a tela sem metade do que espera, sem lembrar de ter desligado —
e o `localStorage` está fora pela armadilha 4. Recolher vale para a sessão, que
é o tempo em que se trabalha naquela peça.

##### Um editor por valor: o título e a arte única

**O título já foi os dois.** Era editável no cabeçalho da peça; virou leitura
quando o campo "Título do conteúdo" do cadastro entrou na coluna de gestão, e a
razão escrita era a certa — *dois editores para o mesmo valor deixam a pergunta
de qual deles vale*. A conclusão é que estava trocada: entre os dois lugares,
este é onde o título é **lido**. Corrigir uma palavra num campo lá embaixo, numa
coluna que fala de datas e canais, é procurar o campo longe do texto que
incomodou.

Hoje o cabeçalho tem um `input` sem moldura, com a mesma fonte do título, e o
formulário recebe `semTitulo` nas duas montagens da tela de conteúdo. O cadastro
continua com o campo, porque lá não há cabeçalho com a peça — e sem ele a peça
nasceria sem nome. A guarda é **derivada do recorte**: quem monta o bloco
`identificacao` precisa do `semTitulo`, e uma montagem nova sem ele devolve o
segundo editor sem ninguém notar.

**A arte única é a peça, não um item de lista.** A fileira de miniaturas de
128px existe para dizer a ordem das páginas do carrossel; numa peça de foto só
não há ordem, e a arte aparecia do tamanho de um ícone encostada à esquerda de
uma coluna larga. Com uma arte ela ocupa a largura inteira, o número da página
some (um "1" que não numera nada sugere uma segunda página que não existe) e os
botões de reordenar somem junto — eles nasceriam desligados, que é um controle
explicando que não serve para nada.

**Quem decide o desenho é a contagem; quem decide o limite é o formato.** São
duas perguntas diferentes e a primeira versão respondeu as duas com a contagem:

- *como desenhar o que já existe?* — pela contagem. O segundo item de
  `media_urls` *é* a página 2 do carrossel, e perguntar ao formato daria duas
  respostas no dia em que alguém marcasse "Carrossel" com uma imagem só: a
  tela mostraria a miniatura numa peça que tem uma arte;
- *quantas cabem?* — pelo formato, em `artesDoFormato`. Só o carrossel
  comporta mais de uma. Oferecer dez em qualquer formato é a tela prometendo o
  que a rede não honra: um "Feed" com três imagens sai no perfil com uma, e as
  outras duas ficam gravadas sem nunca aparecer — a família do `feed_story`
  oferecido no Facebook antes de existir publicador de story lá.

O limite fecha a **porta de entrada**, não apaga o que entrou por ela: uma peça
antiga com três artes num formato de uma continua mostrando as três, e dá para
remover. Apagar na mudança de formato seria a tela decidindo sozinha jogar
trabalho fora.

E ela cresce **sem proporção declarada**: `aspect-[4/5]` com teto de altura não
dá proporção nenhuma — os dois se anulam e o `object-cover` recorta —, e
recortar aqui mostraria à pessoa um enquadramento que não é o que ela subiu.
Quem responde pelo enquadramento do feed é a Prévia.

##### O rodapé de ações é um só, e fica fora da rolagem

A tela tinha **dois lugares para a mesma pergunta** — *e agora, o que eu faço
com esta peça?* A barra de salvar aparecia só quando havia mudança, só na
coluna da esquerda, e no celular quem a mostrava era o assistente; as ações de
workflow eram quatro botões empilhados na coluna da direita, abaixo da prévia e
da gestão, portanto fora da dobra num notebook. Nenhum dos dois estava à vista
o tempo todo, que é a única coisa que um botão de salvar precisa ser.

Hoje é um rodapé só, irmão da linha das duas colunas (e não filho dela), com
`shrink-0`: ele atravessa a modal inteira, em toda largura, e não rola. Três
coisas que não são detalhe:

- **O salvar é um botão dividido**, o mesmo desenho do "Adicionar mídia": a ação
  comum no clique direto, as outras três na seta. Elas **salvam antes de agir**,
  então o rótulo do botão principal é o resumo honesto do que a seta faz. E ele
  é **desligado** sem mudança, nunca escondido: botão que some é botão que a
  pessoa procura — e gravar sem mudança carimbaria `updated_at` à toa, fazendo o
  próprio rodapé mentir na linha seguinte.
- **O aviso por canal mudou de casa junto com a ação.** Ele existe para dizer o
  que acontece na data *antes* do clique — foi por isso que saiu de
  `textoDoAgendamento` —, e deixá-lo na coluna da direita o poria, no celular,
  **abaixo** do botão que ele qualifica. Ele mora dentro do menu, acima de
  "Agendar publicação".
- **A resposta do servidor ficou colada no rodapé que a disparou.** Ela morava
  no cartão de workflow; com a ação embaixo, a resposta na outra ponta da tela é
  uma resposta que ninguém lê — a pessoa clica em "Publicar agora" e nada parece
  acontecer.

"Mais ações" guarda duplicar e excluir, que estavam soltos no fim da coluna da
direita. Excluir atrás de um clique a mais é de propósito: o fim de uma coluna
é onde o dedo para ao procurar o fim da página.

**Aprovar e pedir ajuste também desceram para o menu**, e a entrega anterior
tinha errado isso: elas ganharam um cartão próprio na coluna da direita, pelo
argumento de que a decisão do cliente não é "mais um botão de workflow". O
argumento continua certo e a conclusão não — um cartão que só existe enquanto a
peça está em aprovação faz a coluna mudar de altura conforme a etapa, e as ações
da tela voltam a sair de dois lugares, que é o que o rodapé veio acabar. O
**motivo do ajuste** é pedido numa faixa acima do rodapé, pela mesma razão do
resultado: ele fica legível enquanto a pessoa relê a legenda de que vai falar.

**Versão, criação e última alteração saíram da coluna para o histórico.** Elas
eram o cartão "Sobre a peça", três datas num cartão inteiro na coluna que mais
disputa espaço com a arte — e a pergunta que elas respondem é a mesma do painel
de histórico: *o que aconteceu com esta peça, e quando?* A linha do tempo conta
o percurso; elas contam as pontas dele. Em dois lugares, quem queria saber
"quando isto foi criado" procurava nos dois.

E **o assistente do celular perdeu a barra de ações dele**, pela regra que já
existia: uma barra de salvar de cada vez. Com o rodapé valendo em toda largura,
manter a dele daria dois "Salvar alterações" na mesma tela.

#### `jobs.updated_at` é carimbada pelo banco

A tela mostra "última atualização", e a coluna não existia. Mostrar
`created_at` com esse rótulo seria a armadilha 9 num lugar barato de errar e
caro de descobrir — a agência olha esse campo para saber se a peça mudou
depois de o cliente ter visto.

Quem carimba é um **gatilho**, não o app: a persistência derivada de diff
manda `update` de muitos lugares (`setAllX`, as RPCs do portal, o cron de
publicação com a chave de serviço), e pôr `updated_at` em cada um garantiria
esquecer algum. Esquecer aqui não quebra nada visível — mostra uma data velha
com cara de certa.

O `update ... where updated_at is null` da migração também não é detalhe: sem
ele o `default now()` carimbaria o acervo inteiro com a data do deploy, e no
primeiro dia a tela diria que todos os conteúdos mudaram no mesmo minuto.

#### O cliente conversa na aprovação, e a thread é uma só

O cliente tinha **duas saídas e nenhuma conversa**: aprovar, ou pedir ajuste —
e pedir ajuste joga a peça inteira para trás, criando uma versão nova. "A foto
está ótima, só troque o horário no texto" não cabia em nenhuma das duas, e
virava mensagem no WhatsApp da agência, fora do sistema, longe do conteúdo de
que falava.

`jobs.comments` é uma lista só, e cada item traz `isClient`: é a mesma thread
que a agência lê em Revisões. Duas listas fariam cada lado ver metade da
conversa — o pior desfecho possível numa tela cujo propósito é alinhar os
dois.

Três coisas que não são detalhe:

- **Quem grava é a RPC `portal_comentar`**, pelo desvio `noPortal`. No portal
  não há sessão, então `useColecaoSincronizada` sai cedo e uma escrita normal
  morreria no estado da aba (armadilha 10) — e um chat mudo é pior que chat
  nenhum, porque o cliente escreve e fica esperando resposta de uma mensagem
  que nunca chegou.
- **`isClient` é decidido no banco, nunca recebido.** Como parâmetro, quem
  chamasse a função escolheria aparecer como a agência dentro da própria
  thread do cliente.
- **A tela diz o que a mensagem não faz.** Sem a frase, o cliente escreveria
  "troque a foto" no chat e esperaria uma versão nova: a agência lê, mas a
  peça continua aguardando a decisão dele, e os dois ficam esperando o outro.

**E `portal_dados` vazava o interno do job** — encontrado ao escrever isto. É
a armadilha 10 outra vez, agora em `jobs`: a regra estava escrita para
`clients` e ninguém aplicou o mesmo raciocínio ao `to_jsonb(j)` do lado. Iam
para o navegador do cliente, sem ninguém ter decidido, o `draft` (que este
arquivo descreve como *"o que o cliente falou na reunião"*), os minutos gastos
na peça, quem da equipe a fez, o checklist de produção e a estratégia de
campanha, público e funil. A subtração vale para **todos os papéis**: o editor
é o cliente.

Protegido por `tests/revisoes-do-cliente.test.ts`.

#### O fluxo de produção é ajustável, não extensível — e a tela diz isso

As sete etapas sempre foram fixas no código, e agência nenhuma chama as coisas
assim: quem faz vídeo tem "Captação" e "Edição" onde está escrito "Produção";
quem faz tráfego tem "Briefing" onde está "Ideias". O nome errado no quadro não
é gosto — é a equipe traduzindo a coluna mentalmente toda vez que olha para ela.

`Configurações → Conteúdos` deixa renomear, colorir e dar prazo às sete.
**Não deixa criar uma oitava, e essa é a decisão que importa.**

`jobs.status` tem um `check` com os sete valores. Uma etapa a mais na tela sem
valor no `check` é o `feed_story` outra vez, e aquele custou dez conteúdos
perdidos em silêncio — a gravação roda em segundo plano, o Postgres recusa a
linha, a tela já pintou o card, e o `activity_logs` ainda registra "Criou o
conteúdo". Etapa nova precisa de valor no `check`, de coluna no quadro, de lugar
no publicador e no fluxo de aprovação: é uma migração, não um campo de texto.

**E a limitação é dita na tela, em uma linha.** Quem não a vê conclui que o
produto não tem a funcionalidade; quem a vê entende o que ela custa. É a mesma
regra da aba Integrações e do Financeiro — a tela afirma o que mediu, inclusive
sobre si mesma.

Cinco decisões no desenho:

- **jsonb numa coluna, não uma tabela.** São no máximo sete linhas por agência,
  lidas em toda pintura do quadro, do card e do histórico. Uma tabela viraria
  mais uma coleção na carga inicial e na persistência por diff — e o diff é a
  camada que este arquivo registra como a que some com dado em silêncio.
- **O que a agência não mexeu não é guardado.** Gravar as sete inteiras na
  primeira abertura da tela congelaria os nomes de hoje naquela agência, e a
  próxima renomeação do produto nunca chegaria nela. É a família do
  `trial_ends_at`: um valor que parece escolha e é só uma cópia velha do padrão.
- **Sem `check` no jsonb, de propósito.** Quem valida é `sanearFluxo`, que
  **descarta** o que não reconhece — chave desconhecida, cor fora da paleta,
  prazo negativo. Um `check` faria uma chave estranha derrubar a gravação das
  configurações inteiras, que é a troca errada para um campo de aparência.
- **Prazo em branco nunca acusa atraso.** É a regra de `post_metrics` aplicada
  ao tempo: um SLA que ninguém combinou não pode marcar "passou do prazo",
  porque esse aviso vai para a conversa com quem fez o trabalho.
- **Renomear troca a frase do histórico, e só então.** "Aprovado" descreve o
  **ato**, e o ato não muda quando a coluna muda de nome — quem não mexeu
  continua lendo as frases boas. Mas quem chamou "Aprovação" de "Revisão do
  cliente" não pode ler "Enviado para aprovação" num produto que não tem mais
  essa palavra: aí a frase vira "Movido para Revisão do cliente".

**O título da coluna do quadro deixou de ser literal**, e a guarda seguiu a
decisão em vez do texto: ela passou a exigir que nenhuma coluna tenha título
escrito à mão, e a afirmar que o fluxo padrão continua produzindo
"Aprovado / Agendado". Exigir a string obrigaria a editar a guarda junto com o
código, que é como ela deixa de guardar. O **agrupamento** `['approved',
'scheduled']` continua literal: ele não é aparência — é a regra de que arrastar
nunca enfileira publicação.

**Arquivar aqui é sair da vista, não apagar**, e a tela escreve qual dos dois:
a peça publicada continua no banco, no calendário, nos relatórios e na busca.
Zero e nulo valem "nunca", e isso não é tolerância a dado ruim — um campo
numérico zerado por engano apagaria a coluna inteira, e o estado seguinte seria
a pessoa concluindo que o sistema perdeu as publicações. O recorte alcança só
`published`: esconder peça **aberta** por idade seria o quadro omitindo trabalho
que ainda precisa ser feito.

##### A ordem das colunas é da agência, e nenhuma pode sumir por causa dela

O quadro desenhava sempre Ideias → Produção → Aprovação → Ajuste → Aprovado →
Agendado → Publicado, que é o fluxo de quem faz post. Quem aprova antes de
produzir, ou quem trata "Ajuste" como a coluna de entrada do dia, lia o quadro
de trás para frente toda vez — a mesma queixa que originou renomear as etapas,
um degrau acima.

**A ordem é um número por etapa (`AjusteDaEtapa.ordem`), não uma lista de
status no topo do jsonb**, e a diferença é de segurança, não de gosto. Uma
lista pode vir incompleta — de uma versão mais nova, de uma edição à mão, de
uma etapa que o produto acrescente depois — e aí falta decidir o que fazer com
quem não está nela, com uma resposta errada custando **uma coluna inteira
sumindo do quadro**, isto é, trabalho escondido. Com um número por etapa esse
estado não existe: a lista desenhada continua sendo `ETAPAS_DO_CONTEUDO`
inteira, ordenada por um critério. Posição fora do intervalo, fracionada ou
repetida volta a valer a do produto, e o empate é desfeito por ela também.

Três detalhes que custariam uma ida e volta cada:

- **`ordem` entra no saneador por `!== undefined`, nunca por verdade.** A
  primeira posição é `0`, que é falso em JavaScript: num `||` junto dos outros
  campos, a etapa arrastada para o começo seria a única descartada — e voltaria
  calada para o lugar antigo. Conferido ao contrário: devolvendo o `||`, duas
  asserções reprovam.
- **`reordenarFluxo` numera as sete, não só as que se moveram.** Ordem é
  sequência, e sequência meio escrita deixa uma etapa parada entre duas movidas
  sem ninguém ter pedido.
- **Reordenar não marca a etapa como "ajustada".** O selo diz quem a agência
  repintou ou renomeou; arrastar a fileira uma vez marcaria as sete, e um selo
  que vale para todos não distingue ninguém.

Na tela, o arrasto sai de uma **alça**, nunca do corpo do card: ali dentro há
campo de texto, paleta e fileira de ícones, e selecionar o nome da etapa com o
mouse viraria um gesto de mover. `touch-none` na alça é a segunda exceção
nomeada daquela regra — numa alça de 16px não há o que rolar.

E a ordem vale nos três lugares que leem `etapasDoFluxo`: as colunas do quadro,
a trilha da peça e o filtro de etapa. É o ponto de eles lerem a mesma função.

##### A paleta da etapa não pode usar a cor da marca

`DynamicThemeProvider` injeta uma folha de `!important` que repinta **toda**
classe `purple-*` com a cor da agência — é assim que o whitelabel funciona. A
paleta das etapas tinha "Roxo", e numa agência de marca rosa a bolinha roxa
saía **rosa**: dois botões idênticos no seletor, e a etapa escolhida como roxa
aparecendo no quadro com a cor de outra.

Chegou como *"não está sincronizado"*, e a frase descreve bem o que se vê: a
escolha e o resultado não batem, e nada na tela explica por quê. A pessoa
conclui que a gravação falhou — procura o defeito na persistência, que é o
lugar errado.

**Quem troca é a paleta, nunca a folha.** O roxo *é* a marca neste produto;
tirá-lo de lá apagaria o whitelabel para consertar um seletor. `indigo` entrou
no lugar porque já tinha 77 usos no `src` — cor levantada por contagem, como
manda a regra de desenho, e não inventada.

E há uma tradução de `purple` para `indigo` em `sanearFluxo`: sem ela, a cor
guardada viraria chave desconhecida, seria descartada, e a etapa voltaria
**calada** para o padrão. Quem escolheu continua com o que escolheu.

A guarda **deriva a família da própria folha** em vez de escrever "purple": no
dia em que a marca mudar de família, ela segue junto.

##### O ícone da etapa: a chave é dado, o desenho é componente

A lista de chaves (`ICONES_DA_ETAPA`) mora em `fluxoDeProducao.ts`, que é dado
puro — `sanearFluxo` e `etapasDoFluxo` rodam em teste sem montar componente
nenhum. O mapa de desenhos mora em `src/components/common/IconeDaEtapa.tsx`,
porque importar React naquele módulo levaria a árvore de ícones para dentro de
funções que só decidem strings.

O preço da separação é que as duas podem divergir, e divergir aqui **não quebra
nada visível**: a etapa fica sem ícone, com a tela desenhada e um buraco onde a
pessoa escolheu alguma coisa. Por isso a guarda exige igualdade nos dois
sentidos — toda chave tem desenho, todo desenho é oferecido.

Duas decisões menores que custariam uma ida e volta cada:

- **chave desconhecida cai no primeiro ícone, nunca em nada.** `null` deixaria
  a coluna com um buraco e o título deslocado em relação às vizinhas — parece
  defeito do quadro, não configuração faltando;
- **o ícone é um disco colorido antes do título**, e a primeira versão errou
  isso. Ela pôs o ícone **dentro** do selo da coluna, pelo argumento de não
  inventar uma forma que o produto não tem — argumento correto em geral e
  errado aqui, por um motivo que só aparece em tela: no selo o ícone tem 12px,
  e em 12px não dá para distinguir uma lâmpada de uma paleta, que é exatamente
  o que escolher o ícone deveria resolver. O disco dá a ele 16px e um fundo
  próprio.

  Com o disco carregando a cor, **o título virou texto comum**: pintar os dois
  repete a mesma informação, e o nome da etapa é o que se lê primeiro. A
  contagem desceu para baixo do nome e ganhou a palavra — número solto ao lado
  de um nome lê como versão.

  E a prévia em `Configurações → Conteúdos` usa as **mesmas medidas** da
  coluna. Prévia em outro tamanho faz escolher o ícone duas vezes: uma ali e
  outra depois de abrir o quadro.

Protegido por `tests/fluxo-de-producao.test.ts`, conferido ao contrário:
guardando etapa sem ajuste, aceitando cor e prazo inválidos, fazendo o SLA
ausente valer 1 dia e tirando a troca de frase, quatro asserções reprovam.

#### O histórico da peça: quem mexeu, quando, e quanto ela ficou parada

"Esta peça está parada em aprovação há quanto tempo, e quem a mandou para lá?"
— as duas metades da pergunta que decide a conversa com o cliente, e o produto
não respondia nenhuma. `jobs.status` é o estado de agora, `updated_at` é a
última edição de qualquer campo (inclusive de uma vírgula na legenda), e
**ninguém guardava o autor da mudança**.

`activity_logs` chega perto e não serve: ela grava `Moveu status para X`, mas o
alvo é o **texto** `'Job: <título>'`, sem id. Ligar por título quebra no dia em
que alguém renomeia a peça — e quebra em silêncio, mostrando o histórico de
outra.

`historico_de_etapas` é uma linha por entrada em etapa. Cinco decisões:

- **Quem escreve é o gatilho, nunca o app.** É a mesma razão de
  `jobs.updated_at`: o status muda do seletor do card, do arrasto do quadro, da
  modal, das RPCs do portal e do cron de publicação. Registrar em cada um
  garantiria esquecer um, e esquecer aqui **não quebra nada visível** — a linha
  do tempo fica com um buraco, e buraco parece "ficou parado", que é o contrário
  do que aconteceu.
- **A tabela não tem política de escrita para sessão autenticada.** Uma política
  de insert deixaria o navegador afirmar que a peça ficou dois dias em produção
  quando ficou duas horas, e esse número existe justamente para ser mostrado ao
  cliente. Mesma regra de `post_metrics` e `subscriptions`.
- **A duração é derivada, nunca gravada.** O banco guarda só *quando* a peça
  entrou; a duração é a diferença para a linha seguinte. Gravá-la exigiria
  fechar a linha anterior a cada mudança — duas escritas onde cabe uma, e a
  segunda podendo falhar sozinha: o resultado seria uma etapa *aberta para
  sempre*, com a tela somando um tempo que não passou.
- **`origem` separa equipe, portal e agendador**, e isso não é detalhe: os três
  chegam com `auth.uid()` nulo nos dois últimos casos. Sem a coluna, a tela teria
  de escolher entre calar sobre quem fez e inventar um autor — e *"Aprovado"* sem
  dizer que foi **o cliente** é exatamente a informação que faz a agência abrir o
  histórico. O papel da sessão os distingue: o cron fala com a chave de serviço,
  o portal é anônimo. (`auth.uid()` lê o JWT da sessão mesmo dentro de uma
  função `security definer` — ser dono da função não troca a sessão.)
- **Não há backfill, e isso é decisão.** Uma linha por conteúdo existente com
  `created_at` e o status atual seria mentira duas vezes: a peça não entrou na
  etapa de hoje no dia em que foi criada, e a tela afirmaria uma duração que
  ninguém mediu. O acervo começa sem histórico e **a tela diz isso**.

**A lista é de acontecimentos, não um resumo por etapa.** A primeira versão
somava as visitas — uma linha por etapa, com o tempo total gasto nela. Lê bem e
**apaga o que importa**: "voltou para ajuste três vezes" vira "ficou 6h em
ajuste", e o vaivém, que é a história da peça, desaparece.

E a primeira linha é **a criação**, nunca "voltou para ideias": o gatilho dispara
no insert, então o primeiro evento é sempre o nascimento, e dizer "voltou" sobre
algo que acabou de nascer manda procurar um histórico anterior que não existe.

**Ele mora na aba Revisões**, junto da conversa e das versões. "Histórico" tinha
duas respostas no produto, e cada uma conta metade da mesma história: a v2 existe
porque o cliente pediu ajuste no dia 3, e o tempo parado em aprovação explica por
que o ajuste só veio no dia 7. É a lição das duas listas em Arquivos e das cinco
abas que viraram três.

Os eventos **não entram** em `carregarTudo` nem em `useColecaoSincronizada`: sem
política de escrita, o diff tentaria gravar de volta o que acabou de ler e
levaria `42501` em silêncio, dentro da fila.

Protegido por `tests/historico-de-etapas.test.ts`, conferido ao contrário:
tirando a saída antecipada do gatilho, abrindo uma política de insert, somando as
visitas e apagando a distinção de origem, sete asserções reprovam.

#### "Responsável" mostrava quem estava olhando a tela

Este arquivo registrou a mentira em *Pendências conhecidas* por várias
entregas: a modal de conteúdo rotulava `currentUser.name` como "Responsável".
Numa agência de quatro pessoas, cada uma abria a mesma peça e lia o próprio
nome — e aquilo passava por informação porque tinha cara de campo.

`designerId`, `copywriterId` e `socialMediaId` estavam no schema desde a
primeira migração com **ninguém escrevendo neles**: a família do
`trial_ends_at`, agora com um rótulo em cima.

`jobs.responsaveis uuid[]` responde de verdade. Quatro decisões:

- **É uma lista, não as três colunas antigas.** A pergunta que a agência faz
  ao abrir a peça é *"quem está nisto?"*, e separar por função obriga a
  escolher uma gaveta para quem faz arte e texto, que é a maioria das agências
  pequenas. As três colunas ficam onde estão — removê-las derrubaria a `main`,
  que ainda as mapeia.
- **Sem chave estrangeira para `auth.users`.** O vínculo que importa é com a
  agência, e ele mora em `workspace_members`; uma `fk` ali impediria apagar a
  conta de quem saiu sem antes limpar todas as peças dela. Quem some da equipe
  vira "Fora da equipe" na tela, e não um nome inventado: a peça foi feita por
  alguém, e apagar o nome reescreveria o passado.
- **O campo mora no formulário, não na caixa de metadados.** Metadado é o que
  a tela sabe e não se edita; atribuição é decisão. Como o formulário é o
  mesmo das duas telas, ele passou a existir no cadastro também — que é o
  momento em que a agência de fato distribui o trabalho.
- **A guarda derivada cobrou sozinha.** `tests/editor-de-conteudo.test.ts`
  deriva a lista de campos de `DadosDoConteudo` e exige que as duas telas
  gravem cada um: o campo novo reprovou o teste **antes** de eu lembrar de
  gravá-lo nas duas. É exatamente o que uma guarda derivada existe para fazer.

**E a coluna nova quase vazou para o portal.** `portal_dados` responde com
`to_jsonb(j)`, que é a linha inteira — a armadilha 10 — e `responsaveis` é a
mesma categoria que já saía dali, ao lado de `designer_id`. A migração recria
a função com a subtração, e a guarda confere a **última** definição pelo nome
do arquivo.

#### A trilha de etapas, e por que ela não marca pela ordem

O seletor do cabeçalho responde *onde a peça está*; ele não responde **por onde
ela passou**, que é a pergunta de quem abre uma peça atrasada.

A saída fácil é pintar como concluída toda etapa anterior à atual na ordem do
fluxo. Ela mente no caso que mais importa: uma peça que pulou de Ideias direto
para Aprovação apareceria com "Produção" concluída — a tela afirmando um
trabalho que ninguém fez. Quem sabe é `historico_de_etapas`, que guarda uma
linha por entrada em etapa; peça anterior ao registro não tem linha nenhuma, e
aí a trilha mostra só onde a peça está, **sem nenhum visto**. É a mesma decisão
de não fazer backfill daquela tabela.

**Ela não muda a etapa, e isso foi escolhido com o usuário.** Uma régua larga
com sete alvos clicáveis, logo acima do conteúdo, convida ao clique errado — e
dois desses alvos têm consequência: "Agendado" põe a peça na fila e "Publicado"
carimba a data.

#### O aviso que só aparecia depois do clique

"Este cliente não tem conta conectada" saía de `textoDoAgendamento` — ou seja,
**depois** de a peça já estar na fila. A tela oferecia "Agendar publicação", a
peça entrava como agendada, e no dia ninguém publicava. É a mesma correção que
`faltaArteDoStory` já tinha recebido, pela mesma razão: *a conferência vale
onde ainda dá para agir.*

`src/lib/avisosDaPeca.ts` responde as duas perguntas, e é pura — a consulta das
contas conectadas fica na tela, que passa a resposta pronta. Dois detalhes:

- **"Não sei" e "não tem conta" dizem a mesma coisa para quem lê**: *não conte
  com o disparo automático*. Por isso a lista começa vazia e uma falha de
  leitura também vale vazia — errar para esse lado custa uma frase a mais;
  errar para o outro é a peça não sair.
- **"Esta data já passou" não aparece na peça publicada.** Ali a data no
  passado é o normal, e alerta em toda peça antiga é como se aprende a ignorar
  os alertas. E a comparação converte a hora de parede pelo fuso da agência
  antes: `new Date('2026-10-08T10:00')` lê no fuso do **navegador**, e o aviso
  apareceria e sumiria com uma hora de erro (armadilha 8.2).

#### O cliente aprova uma peça de cada vez; o perfil dele não é uma peça de cada vez

O portal mostrava a peça sozinha, grande, com legenda e botões. É o que a
aprovação precisa — e não é o que o perfil é. Duas artes escuras seguidas,
três fundos iguais na mesma linha, a foto que some ao lado da vizinha: nada
disso aparece numa peça isolada, e aparece no dia em que as três estão
publicadas, quando não volta.

A simulação de grade **já existia para a agência** (`InstagramGridModal`), e
não para quem aprova. A aba Feed é ela do outro lado, com três decisões:

- **Ideia não entra.** A coluna Ideias é rascunho da agência — pauta anotada,
  tema em estudo, o que saiu da reunião e pode não virar nada. No feed do
  cliente ela vira promessa de publicação que ninguém decidiu fazer: é a
  família do `feed_story` e da fila sem produtor, *a tela oferecendo mais do
  que o servidor honra*.
- **A ordem é a do Instagram, não a do quadro**: mais recente no canto
  superior esquerdo, descendo pela data. Uma grade em outra ordem mostra uma
  harmonia que o perfil não vai ter, que é o oposto do que ela existe para
  fazer. A comparação é de **instantes** e por isso não passa por fuso — o
  fuso decide como a data é escrita (armadilha 8.2), não quem vem antes.
- **Só o que vai ao Instagram.** A moldura é um perfil do Instagram; uma peça
  de LinkedIn no meio do grid afirmaria uma publicação que não acontece.

**E dois pedaços do simulador interno não vieram junto, de propósito.** Ele
escreve `14.8k` seguidores e `482` seguindo à mão, e monta o arroba com
`nome.toLowerCase()`. Num painel interno isso passa como enfeite de maquete;
no portal, não — **o cliente conhece o número dele e o arroba dele**, e ver os
dois inventados no próprio perfil é a armadilha 9 na frente de quem sabe a
resposta. A grade mostra a contagem de peças, que é a única que sai de um
lugar onde ela existe.

A regra do que entra mora em `src/lib/feedDoInstagram.ts`, fora do componente,
para ser exercitada em vez de descrita — `tests/feed-do-portal.test.ts` roda o
filtro e a ordem com peças de verdade, e guarda os dois números inventados
para eles não voltarem por cópia.

##### Proporção e teto de altura no mesmo elemento não dão proporção nenhuma

A prévia que a grade abre — a do calendário, que também aprova — mostrava um
carrossel de 1080×1440 como uma **faixa deitada**, recortada em cima e embaixo.
A classe estava escrita assim:

```
aspect-[4/5] max-h-72      // ❌ não é 4:5 coisa nenhuma
```

Os dois juntos se anulam: a largura continua vindo do pai (a modal inteira,
512px), o teto corta a altura em 288px, e o `object-cover` recorta a arte para
caber no que sobrou. O resultado tem `aspect-ratio` declarado e 510×288 na
tela — medido no Chromium.

**O que torna isso caro é o lugar.** O corte existia *só na prévia*: no perfil
a arte volta inteira. Quem aprova decidia sobre um enquadramento que não vai ao
ar, que é o oposto do que uma prévia existe para fazer — e ninguém desconfia,
porque a tela mostra uma imagem bem desenhada.

A regra que fica: **quem dirige o quadro é a largura, e o que cede é a
rolagem.** `w-full` mais a proporção, e o bloco cresce na altura que a peça
pedir — o mesmo que o card da aba Aprovações já fazia.

A saída fácil é a errada, e ela tinha nome aqui: `encaixe="caber"`, um segundo
modo de `CriativoDeFeedEStory` que ajustava a arte a uma altura fixa para o
resto caber na tela sem rolar. O preço era tarja escura dos dois lados de toda
peça 4:5 — a arte **menor do que a modal comporta**, justamente na tela em que
ela é o assunto. É a conclusão a que esta seção já tinha chegado uma vez, no
card com abas: *o custo real ficou do lado errado — quem abre esta tela vem
julgar a arte*.

O que a rolagem exige em troca é uma coisa só, e ela não é opcional: **a barra
de decisão fica fora dela.** A arte a 4:5 na largura do diálogo passa de 600px,
e "Aprovar Agora" embaixo dela seria trocar um problema por outro pior — a
modal existe para receber a decisão. Então a modal é `flex flex-col`, a arte e
o texto vão juntos num filho `flex-1 min-h-0 overflow-y-auto`, e o rodapé é
irmão dele, `shrink-0`. O `min-h-0` é o que faz o filho encolher em vez de
empurrar o rodapé para fora (o `min-height: auto` do flex), e a falta dele não
parece um bug: só aparece com legenda longa, numa tela baixa.

O fechar acompanhou: ele mora fora da rolagem e é nosso, com `semFechar` no
`DialogContent`. O do primitivo é `ghost`, pensado para faixa branca de
cabeçalho — sobre a arte, um X cinza sobre foto some. Eram dois botões
empilhados no mesmo canto, e o de cima era justamente o que não dava para ver.

As guardas são de efeito: proporção não divide elemento com teto de altura, a
arte está dentro da área que rola, e há um fechar só.

#### Uma lista só em Arquivos, e mudar de coluna é mudar de lado

A aba Arquivos tinha **duas listas empilhadas** — "Arquivos e Pastas" e
"Anotações" — e elas fazem a mesma pergunta para quem usa: *o que a agência
guardou sobre este cliente?* Duas listas pediam a mesma decisão duas vezes, e a
de baixo, mais longe da dobra, era a que ninguém abria.

Agora é uma lista com **tipo**: anexo, link e bloco de notas. `kind` já
existia com os dois primeiros valores; o terceiro entrou ali em vez de numa
coluna nova, porque é a mesma pergunta que `tipoDoArquivo()` já responde. O
filtro é a variante `segmentado` das abas — ele não troca de painel, muda o que
a mesma lista mostra —, e a contagem fica em cada aba porque tipo vazio
escondido atrás de um filtro é tipo esquecido.

**Mudar a nota de coluna foi mudá-la de lado, e isso exigiu duas correções no
banco.** `clients.annotations` nunca sai da agência; `clients.files`, ao
contrário, **é lido pelo cliente editor** no portal.

1. **`portal_dados` filtra as linhas de `kind = 'nota'` de dentro de `files`.**
   Subtrair a chave não serve — `files` é a lista que o cliente precisa ver. O
   que sai é item por item, e **antes** do `if usuario.role`: vale para todos os
   papéis, porque o editor é o cliente.
2. **`portal_salvar_dados` recoloca as linhas de nota na gravação**, e esta é a
   que ninguém veria falhar. Ela grava `files` com o array inteiro que o
   navegador mandou — e o navegador do cliente nunca recebeu as notas, por causa
   do item 1. Sem relê-las do banco, **o primeiro arquivo que o cliente enviasse
   pelo portal apagaria todas as anotações da agência**: em silêncio, sem erro,
   e sem ninguém desconfiar até procurar uma anotação que não está mais lá. É a
   troca de um vazamento por uma perda, que é pior.

A conferência é por `kind`, e **não** pelos ids que faltam no payload: um id
ausente também é o que acontece quando o cliente **exclui** um arquivo de
verdade, e confundir os dois faria a exclusão parar de funcionar.

`clients.annotations` **não foi apagada**. A migração copiou o conteúdo para
`files` e deixou o original intacto — se algo na conversão estiver errado, o
dado continua no banco para ser relido. As três funções do contexto que
escreviam nela saíram junto: função exportada que grava numa coluna que ninguém
lê é a armadilha do `trial_ends_at`, que parece uma regra e não é.

**E o arquivo ganhou "editar".** O card tinha abrir/baixar e excluir, e nenhuma
das duas corrige nada: arrumar um nome digitado errado passava por apagar e
cadastrar de novo — e num link externo isso perde a URL, que é a única coisa
que a linha carrega. O caminho de correção não pode ser o de perda. O que dá
para editar depende do que a linha é: no **link** a URL é editável (é ela que
quebra quando a pasta é movida); no **anexo** ela não aparece, porque digitar
outra coisa não move arquivo nenhum — deixaria um card apontando para o vazio,
com cara de certo.

Protegido por `tests/anotacoes-do-cliente.test.ts`, que confere os dois
recortes do banco na **última** definição de cada função.

#### O menu Aprovações saiu, e tirar um menu mexe em sete lugares

A tela listava as peças por status de aprovação — que é o que as colunas
"Para Aprovação", "Em Ajuste" e "Aprovado / Agendado" do quadro já fazem,
agora com arrastar. E o lado do cliente nunca foi ali: ele aprova pelo
**portal**. Duas telas para a mesma pergunta é a história das duas listas em
Arquivos e das cinco abas do conteúdo.

**Tirar um menu não é apagar o item da lista**, e é isso que torna a operação
mais caro do que parece. Os sete pontos ligados:

| ponto | o que acontece se ficar |
|---|---|
| `App.tsx`: import lazy, item do menu, `activeTab === …` | chunk órfão no bundle |
| `rotas.ts` | URL que responde e não existe em menu nenhum |
| `types`: `TabType` | o `tsc` aceita navegar para uma tela que não monta |
| `permissions.ts`: seis listas | papel apontando para tela inexistente |
| `PostfyContext`: `linkContext` da notificação | clicar no aviso não vai a lugar nenhum |
| a pílula "N Ajustes" do cabeçalho | atalho para o vazio |
| `pendingApprovalsCount` | contador sem leitor — a armadilha do `trial_ends_at` |

Os dois últimos são os que somem calados: o `tsc` não reclama de variável que
ninguém lê nem de `setActiveTab` com string válida.

**E `client: ['aprovacoes']` era a contradição mais antiga do arquivo.** O
comentário três linhas acima já dizia *"o cliente vê pelo portal, não por
aqui"*, e a lista dele tinha essa única tela. Ela virou `['dashboard']` — e
não lista vazia, que montaria o app com zero menus, sem nada explicando.
Conferido no banco antes de mexer: **ninguém tem esse papel** (só owner e
admin), e a tela de Usuários nem o oferece.

A guarda de permissões afirmava `abasPermitidas('client')` igual a
`['aprovacoes']`, e o que ela existe para proteger é o **recorte** — o cliente
não alcança clientes, comercial, relatórios nem configurações. Agora é isso
que ela afirma; a lista inteira obrigaria a editá-la a cada mudança de menu.

**A Fila de Publicações foi considerada e fica.** Ela parece o mesmo tipo de
redundância e não é: `publish_queue` é outra coisa que `job.status` — é a
distinção que este arquivo já registra como bug real (*"uma fila de mentira em
cima de uma fila vazia"*). Ela é o **único** lugar que mostra `falhou`,
`pendente` e o `last_error` — inclusive o aviso do story que não saiu —, o
único com "tirar da fila", e é nela que a morte do `pg_cron` aparece. Tirá-la
deixaria publicação falhada invisível, com o quadro dizendo "Agendado".

#### Lista fechada na tela e `check` no banco são a mesma decisão em dois lugares

A 2.53.0 acrescentou o formato **"Feed + Story"** a `FORMATOS_POR_CANAL`, com a
coluna `story_media_urls`, o publicador do story e a prévia. O que ela não
acrescentou foi o valor no `check` de `jobs.format`, que desde a primeira
migração lista seis formatos e nenhum deles é `feed_story`.

O resultado, medido em produção:

```
23514  new row for relation "jobs" violates check constraint "jobs_format_check"
```

**E ninguém vê esse erro.** A persistência é derivada de diff e roda na
`filaDeGravacao`, em segundo plano: a tela já pintou o card, o insert é
recusado, e não há aviso em lugar nenhum. Quem escolhe "Feed + Story" e salva
vê o conteúdo aparecer, some no F5, e conclui que o sistema *"não está
cadastrando"* — que foi exatamente o relato que chegou, de duas pessoas.

Os números de uma tarde: **dez** `Criou o conteúdo` em `activity_logs`, **uma**
linha em `jobs`. E o log é o que torna a falha mais enganosa, não menos: ele é
outra coleção da **mesma** fila, então ele passa — o histórico de atividade
afirma que o conteúdo foi criado enquanto a tabela de conteúdo está vazia.

Quatro dias assim, com `tsc`, vitest e `vite build` os três verdes. É a
armadilha 0 na camada que faltava: **nenhuma ferramenta local conhece o `check`
do Postgres.**

A regra que fica é mais larga que o formato: *toda lista fechada que a tela
oferece tem um `check` do outro lado, e divergir não quebra nada até alguém
escolher o valor novo* — longe de quem o escreveu, e com a perda em silêncio.

`tests/formato-no-banco.test.ts` **deriva** as duas listas do código —
`FORMATOS_POR_CANAL` e a união `JobFormat` de um lado, o `check` da última
migração que o define do outro — e exige que a segunda aceite a primeira. Vale
também para `status`, `tipo` e `priority`, que nunca divergiram e é para
continuarem assim.

**Três versões dessa guarda estavam erradas antes de entrar**, todas medindo o
vizinho em vez do alvo, e vale registrar porque o erro se repete:

1. Procurava `constraint jobs_status_check check` e não achava nada — aquele
   `check` é **inline** no `create table`, e o nome quem dá é o Postgres.
2. Passou a procurar `check (<coluna> in (` em qualquer lugar — e `status`
   existe com `check` em **oito** tabelas deste schema.
3. Recortou pela tabela com `create table[^;]*?\bjobs\s*\(` — e
   **`public.jobs(id)` é o que uma chave estrangeira escreve**. O recorte caía
   dentro da `publish_queue`, que referencia `jobs(id)`, e devolvia o `check` de
   `status` *dela*.

A versão que ficou não tem curinga entre `create table` e o nome da tabela. E a
guarda foi conferida ao contrário, tirando a migração do lugar: sem ela, as duas
asserções do `feed_story` reprovam.

**E foi ela que carregou `jobs.tipo` de três para oito valores sem susto.**
`conteudo`, `copy` e `roteiro` descrevem o que uma agência de social media
entrega; agência de conteúdo entrega mais — o manual de marca, o deck, a
seleção do ensaio, o layout da página, o e-mail antes do disparo. Entraram
`branding`, `apresentacao`, `foto`, `landing` e `email`, nas **duas** metades:
a união `JobTipo` e o `check`.

Duas coisas que o TypeScript cobrou sozinho, e é por isso que elas são
`Record<JobTipo, …>` e não um objeto solto: o mapa de ícones do menu Adicionar
e o mapa de selos em `Badges.tsx` deixaram de compilar até cada tipo novo ter o
seu. Tipo sem ícone não quebra nada visível — fica um buraco onde a pessoa
escolheu alguma coisa, que é a mesma lição do ícone da etapa.

E **nenhum dos cinco respeita limite de rede.** `respeitaLimiteDaRede` liga o
contador "280 / 2.200", e ele só faz sentido onde o texto vira legenda. No
corpo de um e-mail ou num manual de marca o número não mede nada — e pior que
não medir: faria alguém encurtar o texto para caber num limite que não existe.
É a mesma razão de o roteiro já estar de fora.

Recriar o `check` é **reescrever a lista inteira**, e esquecer um valor que já
está gravado é pior que esquecer o novo: o `add constraint` valida as linhas
existentes, então a migração falharia na primeira agência que já usou copy ou
roteiro.

#### O quadro arrasta, e o mesmo gesto abre e move

O comentário de `moveJobStatus` dizia, havia meses, que arrastar o card para
"Para Aprovação" é *"como a maior parte do conteúdo chega"* àquela coluna — e
**não havia como arrastar nada**. O quadro tinha um `<select>` dentro do card e
mais nada. Comentário que descreve uma interação que não existe é a armadilha
do `trial_ends_at` na interface: quem lê o código conclui que a capacidade está
lá.

`@dnd-kit` (`DndContext` + `useDraggable` + `useDroppable`), e cinco decisões
que não são gosto:

- **O clique que abre a peça e o arrasto que a move partem do mesmo gesto**, e
  o que os separa é a **restrição de ativação** dos sensores. Sem ela o dnd-kit
  começa a arrastar no `pointerdown` e o clique nunca acontece: **o quadro
  deixa de abrir conteúdo**. No mouse a separação é distância (8px); parado, é
  clique.
- **No toque a ativação é por tempo, não por distância.** Distância ali
  **sequestra a rolagem** — a coluna rola na vertical e o quadro na horizontal,
  então qualquer deslize viraria arrasto e o quadro ficaria impossível de
  percorrer no telefone. Com `delay: 250`, deslizar rola e segurar arrasta;
  `tolerance` é o quanto o dedo pode tremer durante a pausa. Medido no
  Chromium: toque curto chama `setSelectedJob`, segurar 400 ms e mover levanta
  o overlay.
- **Arrastar nunca enfileira publicação sozinho — e a resposta mudou de
  forma.** "Aprovado" e "Agendado" dividiam **uma** coluna, alimentada por
  `['approved', 'scheduled']`, e o arrasto levava sempre ao primeiro. Resolvia
  o risco escondendo a etapa: o quadro tinha seis colunas para sete etapas, e a
  peça que já está na fila ficava misturada com a que ninguém mandou publicar.

  Hoje são sete colunas, e soltar em "Agendado" **não grava nada**: abre a
  confirmação, e quem muda o status e põe na fila é ela, pelo mesmo caminho do
  botão "Agendar publicação" da peça. A regra continua inteira — o clique passou
  a ser o do diálogo. Gravar `scheduled` ali diria que a peça está na
  `publish_queue` quando ela não está (a "fila de mentira" que este arquivo já
  registra), e enfileirar direto publicaria no perfil do cliente a partir de um
  gesto, que não volta.

  Três recusas vêm **antes** da pergunta, e nenhuma é zelo: peça **sem data**
  não é agendável — `quandoDeveSair` trata data no passado como *agora*, então
  ela sairia na primeira passada do cron —; `faltaArteDoStory` é a conferência
  que mora antes da ação; e a `descricao` do diálogo nomeia a consequência, que
  é a razão de ela ser obrigatória.
- **E sair de "Agendado" pergunta pelo disparo, pela razão simétrica.** Esta
  metade faltou por três entregas, e era a cara: arrastar o card para fora da
  coluna mudava **só o status**. A `publish_queue` continuava com o item, e **no
  dia ele publicava** — com o quadro mostrando a peça em "Em Ajuste" ou
  "Ideias", nada na tela indicando que ia sair, e o post no perfil do cliente
  sem volta. É a distinção que este arquivo já registra em outro lugar: *`job.
  status` é uma coisa e a fila é outra.*

  Cancelar sozinho seria o mesmo erro na direção contrária — um gesto
  desfazendo o disparo que alguém decidiu —, então o gesto abre a pergunta e é
  ela que faz as duas coisas.

  **A fila é lida antes de perguntar**, e isso não é zelo: peça marcada como
  agendada sem item na fila existe (era o normal antes de a fila ter produtor),
  e perguntar "cancelar o disparo?" onde não há disparo nenhum ensina a
  responder sim no automático — é assim que a pergunta que importa deixa de ser
  lida. Falha de leitura **pergunta assim mesmo**, dizendo que não deu para
  conferir: errar para esse lado custa uma pergunta a mais; errar para o outro é
  a peça publicando num dia em que o quadro diz que ela está em ajuste.

  `cancelarFilaDoConteudo` apaga só `pendente` e `falhou`, nunca `publicado` —
  mesma regra do "tirar da fila" da tela de Publicações: apagar uma linha
  publicada não desfaz o post, apaga o registro de que ele saiu. E ela devolve
  **quantos** disparos saíram, porque uma peça com Instagram e Facebook tem
  dois: "cancelado" no singular esconderia o segundo.
- **Soltar onde a peça já estava não grava nada.** `statusAoSoltar` devolve
  `null` quando a coluna de destino já contém o status atual: sem isso,
  arrastar e desistir gravaria o mesmo status de novo, e cada gravação dessas
  vira uma linha no histórico de atividade que não aconteceu.
- **O card é um desenho só.** O `DragOverlay` precisa desenhá-lo fora da
  coluna, e a saída fácil é copiar o JSX para lá — é a história das doze
  alturas de botão, com o custo visível de imediato: o card sob o cursor
  deixaria de parecer o card que a pessoa pegou. `CartaoDoQuadro` é
  compartilhado, com a prop `flutuando`; `CartaoArrastavel` é o invólucro do
  `useDraggable`.

Dois detalhes que custaram tentativa:

- **`onPointerDown={(e) => e.stopPropagation()}` no seletor de status.** Sem
  ele, encostar no seletor começa a mover o card em vez de abrir a lista. E o
  seletor **continua existindo**, sem ser redundância: ele alcança os sete
  status, o quadro tem seis colunas, e é ele que escolhe entre "Aprovado" e
  "Agendado" — o que o arrasto, pela regra acima, nunca faz.
- **`draggable={false}` na imagem do card.** O navegador inicia o arrasto
  nativo da figura por cima do do dnd-kit, e o que segue o cursor passa a ser a
  imagem, não o card.

A coluna vazia mantém `min-h-24` e troca "Nenhum conteúdo nesta etapa" por
"Solte aqui" sob o cursor: sem altura mínima ela não tem área de soltura, e a
primeira peça de uma coluna vazia é justamente a que alguém arrasta.

Protegido por `tests/quadro.test.ts`. E `tests/fluxo-de-aprovacao.test.ts`
precisou deixar de ler `KanbanBoard.tsx` e passar a ler a **pasta**
`src/components/kanban` inteira — ela reprovou no dia em que o card saiu para
um arquivo próprio, medindo o arquivo em vez da decisão.

#### No card do quadro só ficam as ações reversíveis

O rodapé tinha cinco controles numa linha: ver histórico, copiar o link do
portal, duplicar, excluir e a gaveta. No computador o **"Detalhes" saía
cortado na borda do card** — lia-se "Detalhe", com o chevron por fora. A base
do `Button` é `whitespace-nowrap`, então a linha não quebra: ela transborda, e
o que sai é o último.

Os dois que saíram não foram escolhidos por largura:

- **o link do portal é do cliente, não da peça.** Ele é idêntico em todos os
  cards do mesmo cliente, e copiá-lo de dentro de um card dava a impressão de
  ser o link daquele conteúdo. Ele continua na aba Compartilhamento, junto da
  mensagem pronta;
- **excluir não é ação de passagem.** Ela ficava a um toque num card que a
  pessoa percorre com o dedo, colada no controle mais usado do rodapé. A
  exclusão continua existindo — na modal do conteúdo, com a confirmação que
  nomeia o que some junto —, que é onde se decide sobre a peça depois de
  olhar para ela.

Duplicar fica: é reversível, e é o atalho que o quadro existe para dar.

A guarda mede as **duas** metades, e isso não é zelo: tirar o excluir sem
conferir o outro lado deixaria o produto sem como apagar uma peça, que é um
estrago maior que o botão cortado.

#### Fundo claro sem par escuro não quebra nada — fica branco

As seis colunas do quadro eram `bg-slate-200/70` **sem `dark:`**. No modo
escuro viravam faixas brancas no meio de uma tela preta, com os cards escuros
por cima.

Três coisas que valem mais que o conserto:

- **O defeito aparece desigual, e o relato chega errado por isso.** Coluna
  cheia tem o fundo coberto pelos cards; coluna curta não. Chegou como
  *"algumas colunas ficam brancas"* — que manda procurar diferença entre as
  colunas, onde não há nenhuma.
- **A variante excepcional tinha o par; o estado normal não.** O realce de
  soltura ao lado sempre escreveu `bg-purple-100/80 dark:bg-purple-950/40`. É
  o padrão desta classe de bug: a linha que alguém parou para pensar sai
  completa, e o fundo de todo dia passa batido. A varredura achou mais oito
  assim, todos em `hover:`.
- **Nada local acusa.** `tsc` compila, o vitest não monta componente, o
  `vite build` não pinta nada — armadilha 0 na camada do tema. E só aparece
  para quem usa o produto no escuro, que não costuma ser quem escreveu a
  classe.

`tests/modo-escuro.test.ts` varre `src/components` e **deriva a paleta das
etapas de `CORES_DA_ETAPA`**, em vez de listar as sete cores: cor nova nasce
conferida nos dois temas.

Duas exceções nomeadas, e nenhuma é tolerância: `LoginView` e
`AcceptInviteView` não têm **nenhum** `dark:` — são claras por inteiro, porque
a preferência de tema mora em `user_settings` e só existe depois da sessão; o
play do portal e os pontinhos do carrossel são brancos **sobre a arte**, onde
o contraste é com a foto e não com a tela. A bolinha do interruptor sai pela
mesma razão: pseudo-elemento ali não é superfície.

**E a primeira versão da guarda media o vizinho.** Ela olhava uma janela de
linhas inteiras em volta do tom claro — e o caso real estava no ramo de baixo
de um ternário cujo ramo de cima trazia o par escuro uma linha acima. A janela
enxergava aquele `dark:` e **aprovava o defeito**: conferida ao contrário, com
o bug recolocado, ela passava. A versão que ficou olha só para a frente, 140
caracteres, que é o que cabe o salto de uma string concatenada em duas linhas.
É a quinta vez que este arquivo registra o mesmo erro — *guarda que aceita o
vizinho no lugar do alvo não guarda*.

#### O e-mail da equipe vem por RPC, e a agência pode trocar de dono

A tela de Usuários mostrava **"Membro da agência"** embaixo do nome de todo
mundo que não fosse o próprio usuário. Não era desleixo: o e-mail mora em
`auth.users`, que **nenhuma sessão autenticada lê** — o cliente montava a
lista de `workspace_members`, onde só há nome e avatar. Numa equipe com dois
"Airton" o nome não distingue ninguém, e é o e-mail que diz para qual conta o
convite foi.

`equipe_da_agencia` é `security definer` e **a conferência de pertencimento é
a função inteira**: sem ela, qualquer sessão passa o id de outra agência e
recebe a lista de e-mails dela. É o mesmo cuidado do `portal_dados`.

**Uma coluna `email` em `workspace_members` seria mais simples e está errada.**
A tabela já denormaliza `name` e `avatar`, mas os dois são editáveis pela
própria pessoa no perfil — o e-mail é a credencial de login, e uma cópia dele
envelhece em silêncio no dia em que alguém troca o endereço da conta: a tela
passaria a mostrar o antigo com cara de certo.

**Transferir a agência não existia.** Quem criou é `owner` para sempre, e a
pessoa que de fato a administra fica em `admin`. Três regras, e a terceira só
apareceu no banco:

1. **Só o dono transfere.** Um `admin` pode quase tudo *dentro* da agência;
   deixá-lo transferir seria deixá-lo tomá-la — é a única coisa que separa os
   dois papéis hoje.
2. **Quem transfere vira `admin`, não perde o acesso.** Transferir e ser
   expulso no mesmo clique é armadilha.
3. **O gatilho `membro_editado` recusava o último passo**, e a migração aplica
   limpa sem isso aparecer. Ele barra *qualquer* sessão que mexa no próprio
   papel — regra certa, que fecha a auto-promoção — e o último passo da
   transferência é exatamente isso. Ser `security definer` não ajuda:
   `auth.uid()` lê o JWT da sessão, não o dono da função.

   A exceção aberta é **estreita de propósito**: sair de `owner` para `admin`,
   com os dois lados ativos. Não é promoção, é o oposto; `admin` continua sem
   virar `owner` sozinho, e mexer no próprio `ativo` continua barrado.

**E a ordem das duas escritas é a entrega, não estilo.** O gatilho recusa
deixar a agência sem nenhum dono ativo, e olha a tabela na hora: rebaixando
antes de promover, o destino ainda é `admin`, não há outro dono, e a
transferência inteira falha com `42501`. `tests/equipe-e-transferencia.test.ts`
compara a posição dos dois `update` no corpo da função — é a única guarda
possível para uma regra que só se manifesta em tempo de execução.

Na tela, `souODono` sai da **lista recarregada**, não de `currentUser.role`:
o papel da sessão é fixado quando ela começa, então logo depois de transferir a
pessoa continuaria vendo o botão — que o banco recusa, mas um botão que promete
o que não faz é pior que botão ausente.

Conferido no banco com impersonação, num `qa-` descartável, com contagem antes
e depois: **14 asserções**, incluindo o intruso (`designer` transferindo), a
auto-promoção (`admin` virando `owner` pela tabela), a equipe de agência alheia
(devolve `[]`), e o caso feliz.

#### Função aplicada e não escrita é o agendador ao contrário

A guarda nova encontrou `adicionar_membro_existente` **no banco e em nenhuma
migração**. Ela foi aplicada à mão e nunca escrita: o produto funciona, e nada
acusava — `tsc` não confere nome de RPC, o vitest não chama o banco, o
`vite build` não sabe o que é função do Postgres.

É a armadilha do agendador invertida. Lá, uma migração ficou quatro commits
escrita e nunca aplicada, e o produto passou esse tempo sem agendador. Aqui,
quem reconstruísse o banco a partir de `supabase/migrations/` — a pasta que
este projeto trata como fonte de verdade do schema — teria "Adicionar à
agência" falhando com `PGRST202`, e a regra de quem pode adicionar quem
existiria só na memória de quem a escreveu. O corpo foi recuperado com
`pg_get_functiondef` e **não reescrito**: uma versão "melhorada" mudaria o
comportamento do ar sem ninguém ter pedido.

A guarda que achou isso é a generalização de uma que existia: a do portal
conferia só `src/lib/portal.ts`, porque foi ali que um nome digitado errado
apareceu na frente do cliente. **A classe do bug nunca foi do portal** — agora
todo `supabase.rpc` de `src/lib` tem de apontar para função que existe numa
migração.

#### O `<main>` corta; quem rola é cada tela

`<main>` no `App.tsx` é `flex-1 min-h-0 overflow-hidden`: ele **dá a altura e
corta**. Isso é de propósito — é o que deixa a barra lateral e o cabeçalho
fixos enquanto o conteúdo rola — e tem uma consequência que não é óbvia:
**cada tela precisa trazer o próprio `overflow-y-auto`.**

A `BibliotecaView` era a única sem ele, e o efeito é o pior possível: o acervo
passava da dobra e **não havia como chegar nele.** Sem barra de rolagem, sem
erro, sem pista de que havia mais coisa embaixo — e medido no Chromium com a
classe antiga, `overflow-y: visible` e `scrollTop` preso em 0.

Só aparece quando o conteúdo passa da altura da janela. No monitor de quem
escreveu, com poucos arquivos, a tela parecia certa.

`CalendarApp` e `KanbanBoard` são exceção nomeada e não é preguiça: os dois
são grades que **não rolam por inteiro** — o calendário fixa o cabeçalho dos
dias, o quadro rola as colunas na horizontal —, então declaram `overflow` na
raiz e cuidam da rolagem por dentro. Um `overflow-y-auto` ali criaria duas
barras aninhadas.

#### No celular, quem desliga a rolagem é uma classe só — e ela estava em todo card

**`touch-action: none` num elemento que cobre a tela significa que a tela não
rola.** O card do quadro tinha `touch-none`, e cards ocupam praticamente toda a
área de uma coluna: o dedo encostava sempre num deles, e o quadro **não rolava
no telefone** — nem na vertical, dentro da coluna, nem na horizontal, entre as
colunas. Sem erro, sem barra, sem pista. Relatado como *"o scroll não funciona
no mobile"*, que é exatamente o que era.

O dnd-kit recomenda `touch-action: none` para arrasto que começa no toque — ali
o navegador não pode competir com o gesto. **Com ativação por tempo a
recomendação é outra**, `manipulation`: o navegador rola enquanto o `delay` não
vence, e a `tolerance` cancela o arrasto justamente quando o dedo deslizou. É o
que separa os dois gestos, e era a metade que faltava.

O que torna isto caro é que **este arquivo afirmava o contrário**. A seção do
arrasto dizia, havia meses: *"Com `delay: 250`, deslizar rola e segurar
arrasta; medido no Chromium: toque curto chama `setSelectedJob`, segurar 400 ms
e mover levanta o overlay."* As duas medições estão certas e **nenhuma mediu a
rolagem** — a frase descrevia o que se pretendia, e a verificação cobria só o
lado do arrasto. Documentação que afirma o comportamento não medido é a
armadilha 9 na memória do projeto.

`touch-none` continua certo em **um** lugar nomeado: o recorte de imagem
(`ui/recorte-quadrado.tsx`), onde o gesto é manipulação direta, sem `delay`, e
a área é pequena e deliberada.

#### `overflow-y-auto` liga o eixo horizontal junto, e é assim que a tela escorrega

A raiz de quase toda tela é `overflow-y-auto`. O que ninguém lembra é a regra
do CSS: **quando um eixo deixa de ser `visible`, o outro vira `auto`**. Então
toda tela deste produto tem rolagem horizontal ligada sem ninguém ter pedido —
e qualquer filho mais largo que o telefone passa a esticar a página.

O sintoma não parece layout quebrado, parece tela torta: o conteúdo aparece
deslocado, com o começo cortado. Chegou por print assim — *"Clientes da
Agência"* lido como **"entes da Agência"**, *"Nome Fantasia"* como **"ome
Fantasia"**, *"Dados Cadastrais"* como **"ados Cadastrais"**. Nada disso é a
tela desenhando errado: é a página inteira rolada para a direita.

**O culpado era a barra de abas**, e por um motivo que vale guardar:
`inline-flex` e `w-fit` são as duas formas de dizer *"não encolha"*. A variante
padrão do `TabsList` tinha `inline-flex` e nenhum teto; com oito abas em
Configurações e sete na ficha do cliente, ela ficava mais larga que o aparelho.
As variantes `pagina` e `painel` já nasceram com `overflow-x-auto`; a mais usada
era a única sem ele.

A regra: **quem declara que não encolhe declara até onde cresce** —
`max-w-full overflow-x-auto` andam juntos com `inline-flex` e `w-fit`.

E `no-scrollbar`, que essas faixas usam para esconder a barra, **não existia**:
quatro telas a escreviam e nenhuma regra a definia, nem no Tailwind nem no
`index.css`. Classe que não existe não vira propriedade — as faixas rolavam com
a barra cinza do sistema à mostra, num produto que é whitelabel. Mesma família
do `animate-in` sem o `tw-animate-css`, e a guarda agora é a mesma: se a classe
é usada em `src`, ela tem de existir no CSS.

Protegido por `tests/celular.test.ts`, que **deriva as variantes do próprio
primitivo** e exige rolagem de cada uma — lista literal teria de ser editada
junto com o código. Conferido ao contrário: tirando o `overflow-x-auto` da
variante padrão e renomeando a `@utility`, duas asserções reprovam.

**E a recíproca apara o que é desenhado fora da caixa.** `overflow-x-auto`
liga o recorte **vertical** pela mesma regra, e o `ring` do Tailwind é
`box-shadow`: ele mora fora da caixa do elemento. Na faixa de clientes do
quadro, os 2px do anel do cliente selecionado encostavam na borda do container
e eram aparados — o topo do círculo saía reto, lido como *"a borda está
cortando"*, que é o relato que chegou. O conserto é respiro (`py-1`) no
container que recorta, e não mexer no anel.

Vale a regra geral: **quem liga um eixo de rolagem precisa dar respiro no
outro para o que é pintado fora da caixa** — `ring`, `shadow` e `outline`.

**O anel também passou a existir em todos os itens**, cinza nos não
selecionados. Um contorno numa foto no meio de oito sem contorno lê como
"esta está em destaque", não como "esta é a escolhida" — o que distingue tem
de ser a **cor**, não a presença. E a espessura é a mesma nos dois estados: um
anel que engorda ao ser escolhido empurra o vizinho e faz a faixa tremer a
cada troca de cliente.

#### Painel de largura fixa no celular não fica apertado — fica inalcançável

A barra lateral do calendário é `w-64`: **256px de uma tela de 390**. Como o
`<main>` do `App.tsx` é `overflow-hidden`, a grade do mês não ganhava barra de
rolagem — ela era **cortada**, sete colunas espremidas em 134px, sem nada
indicando que havia mês ali. O mesmo valia para o cabeçalho: título do mês,
navegação e quatro filtros numa linha sem `flex-wrap` empurravam a barra de
filtros para fora da área visível, e de novo o corte a tornava inalcançável em
vez de apertada.

A regra que fica: **largura fixa em painel de tela tem breakpoint, sempre.** E
a conta de esconder não é só esconder — a barra guardava o filtro de **status**,
que não existia em nenhum outro lugar da tela, então `hidden lg:flex` sozinho
tiraria um filtro sem dizer que tirou. Por isso ela virou **gaveta** no celular,
montando o mesmo componente.

**Hoje ela não existe em largura nenhuma, e a conta foi a mesma.** Cliente e
rede já estavam no cabeçalho, com desenhos diferentes para a mesma pergunta, e a
navegação por mês também. O que ela tinha de próprio era o filtro de etapa — e
ele foi para a barra de cima **antes** de ela sair, por recorte (`comStatus`),
não por uma segunda barra: duas definições do mesmo filtro divergem na primeira
pressa, e divergir num filtro esconde conteúdo sem dizer que escondeu.

Duas coisas que a mudança corrigiu de brinde, e uma que ela custou:

- a lista de etapas da lateral era **literal e incompleta**: cinco das sete (não
  dava para filtrar "Ideias" nem "Em Produção") e com os nomes do produto, então
  quem renomeou "Aprovação" para "Revisão do cliente" filtrava por uma palavra
  que já não existia na própria tela. A da barra sai de `etapasDoFluxo`;
- o filtro passou a sobreviver à troca de visão, como os outros quatro, porque o
  estado dele já morava no contexto e agora o controle mora na mesma barra;
- **o mini-calendário foi junto**, e ele era o único caminho para pular para um
  mês distante. Restaram ‹ › e "Hoje". Se fizer falta, o lugar dele é o título
  do mês no cabeçalho, não uma coluna de 256px.

Protegido por `tests/celular.test.ts`, conferido ao contrário: devolvendo o
`touch-none`, tirando o `comStatus` de uma das montagens da barra e o
`flex-wrap` do cabeçalho, três asserções reprovam.

#### Uma linha de cabeçalho não comporta tudo, e o que cede é sempre o errado

O cabeçalho do calendário carrega o mês, a navegação, **cinco** filtros, a troca
de visão e o Adicionar. Mês/Semana/Dia/Lista em fileira levavam ~380px, e o que
quebrava para a segunda linha era a **barra de filtros** — roubando a altura de
que a grade do mês precisa, que é o assunto da tela.

Recolhido num seletor, aquilo ocupa ~110px e a linha fecha inteira. **O preço é
real e foi escolhido:** em fileira as quatro opções estão à vista e trocar é um
clique; recolhido são dois, e quem nunca abrir não descobre que "Lista" existe.
O que compensa é o gatilho **dizer a visão escolhida** — ele é "Mês" com o ícone
do mês, não um botão "Visão" —, que é a regra que a barra de filtros ao lado já
segue: o controle mostra o valor, não o nome do campo.

Vale a generalização: **quando uma linha não fecha, o que some é o que estava
mais à direita, não o menos importante.** Decidir qual controle recolhe é parte
do desenho da linha; deixar o `flex-wrap` decidir é deixar a largura da tela
decidir.

#### O canto da modal é da caixa, e o filho pinta por cima dele

`sm:rounded-2xl` arredonda o `DialogContent` e **nada mais**. Todo filho com
fundo próprio — o cabeçalho cinza, a coluna da direita, o rodapé branco — é
desenhado quadrado sobre a quina e a preenche. O resultado chegou como *"as
bordas de todas as modais estão bugadas, redondo e quadrado"*, e a frase
descreve exatamente o que se vê: a moldura arredondada com as quatro quinas
cheias, que lê como defeito de renderização e não como escolha.

O conserto é `overflow-hidden` no primitivo, e ele não custa nada ao conteúdo:
cada modal já tem a própria rolagem interna, e menu suspenso do Radix sai por
portal, fora desta caixa.

**E o fechar tem uma posição só.** Ela mora no primitivo (`absolute top-3
right-3`), que existe justamente porque entre as 25 modais à mão havia **três
posições e dois tamanhos**. Depois disso três telas voltaram a escrever o X
dentro da própria linha de cabeçalho — e ali ele anda com o conteúdo do
cabeçalho, ficando num lugar diferente a cada modal. As três passaram a usar o
do primitivo, e quem o esconde reserva o espaço dele (`pr-12` no cabeçalho,
`lg:pt-12` na coluna da direita da tela de conteúdo).

`semFechar` continua existindo para quem fecha em **outro lugar de propósito**:
o rodapé do changelog e da busca (onde o "Fechar" é um botão com texto) e o X
sobre a arte no portal (onde o `ghost` do primitivo sumiria sobre a foto). O que
a guarda reprova é um X desenhado no cabeçalho — o mesmo botão, em outra
posição.

#### O painel é personalizável, e o que se guarda é o que foi **escondido**

Cada pessoa olha o Dashboard por um motivo: quem produz quer as publicações de
hoje, quem administra quer a saúde e os clientes. A preferência é **da
pessoa**, em `user_settings.painel_oculto` — no `localStorage` ficaria presa
a um navegador (armadilha 4), e a mesma pessoa abriria o celular com tudo de
volta.

**A coluna guarda o que está escondido, e essa inversão é a decisão inteira.**
Guardando a lista do que *aparece*, todo bloco novo nasceria fora dela — e
nunca chegaria a quem já salvou a preferência uma vez, sem erro em lugar
nenhum. É a mesma razão de `sanearFluxo` não gravar as sete etapas na
primeira abertura: *o que a pessoa não mexeu não é guardado*, senão o padrão de
hoje congela e a próxima melhoria do produto não alcança quem já configurou.

Pelo mesmo motivo a coluna **não tem `check` de lista fechada**: id
desconhecido ali não quebra nada, porque a tela ignora o que não reconhece —
enquanto um `check` faria o bloco renomeado no código derrubar a gravação
inteira das preferências.

Quatro decisões no desenho:

- **A lista de blocos mora fora do componente** (`src/lib/blocosDoPainel.ts`):
  ela é desenhada pelo Dashboard e configurada pela tela de personalização.
  Duas listas dão os dois piores desfechos — um bloco que ninguém consegue
  desligar, ou um interruptor que não liga nada —, e os dois são mudos. A
  guarda **deriva**: todo bloco da lista precisa de `mostra('id')` na tela.
- **Só se oferece o que a largura tem.** A saúde e os insights não existem no
  celular; os atalhos não existem no computador. Interruptor para o que a tela
  não desenha é oferecer o que não acontece — a família do "Feed + Story" no
  Facebook antes de existir publicador de story lá.
- **A linha encolhe quando sobra um lado só.** Os dois cards do topo dividem
  uma linha de três colunas, e os dois do meio uma de duas: com um escondido, a
  grade continuaria reservando o espaço do que saiu, e meia largura com um
  vazio ao lado lê como defeito, não como escolha.
- **Grava a cada toque, sem botão de salvar.** O resultado está atrás do
  diálogo e aparece quando ele fecha; um "salvar" criaria o estado em que a
  tela já mudou e o banco ainda não — e quem fechasse sem clicar perderia a
  escolha sem aviso.

**E o interruptor virou peça.** Ele existia escrito à mão numa tela só
(Automações) e passou a existir em duas — que é exatamente onde as doze
alturas de botão começaram. `src/components/ui/interruptor.tsx` tem as
**mesmas** classes levantadas de lá, e é `<label>` com `checkbox` escondido,
não um `div` com `onClick`: assim vêm de graça o foco pelo teclado, o espaço
alternando e o estado lido por leitor de tela. A guarda deriva de novo — quem
escrever `peer-checked` fora do primitivo aparece nela.

Protegido por `tests/painel.test.ts`, conferido ao contrário: fazendo
`blocoVisivel` recusar id desconhecido e tirando a guarda de um bloco da tela,
duas asserções reprovam.

#### No celular o Dashboard abre com o menu, e a lista do menu é uma só

O cartão de saúde da agência e os insights ocupam **duas telas inteiras** de um
aparelho de 390px antes do primeiro número — e os dois respondem a mesma
pergunta, *como a operação está*, que é consulta e não trabalho. Quem abre o
produto no telefone está a caminho de algum lugar, e o Dashboard era a única
tela sem nenhum caminho para as outras: a barra lateral ali é gaveta, então
chegar a qualquer lugar custa dois toques, e o primeiro é num hambúrguer que
não diz o que tem dentro.

**A troca é em JavaScript, não em `lg:hidden`.** Esconder por CSS monta os
dois assim mesmo: a arte da personagem é baixada e `derivarInsights` roda,
justamente no aparelho onde isso custa mais. É a mesma decisão do assistente da
tela de conteúdo, e o corte é o mesmo `useTelaEstreita` — dois números
diferentes criariam uma faixa de largura com os dois ao mesmo tempo, ou com
nenhum.

**E a lista do menu saiu do `App.tsx`.** Ela morava lá, e bastava enquanto a
barra lateral era a única a desenhá-la; com os atalhos passariam a existir duas
listas do mesmo menu. Divergir aqui tem um custo próprio: a tela nova que não
entra nos atalhos **não é encontrada** por quem usa o telefone, e nada quebra.
`src/components/layout/menuDaAgencia.ts` guarda a lista, a ordem e o ícone;
quem desenha continua sendo cada tela.

Três decisões no ladrilho:

- **O Financeiro entra pela cabeça, não pelos cinco filhos.** Um atalho é um
  toque para chegar a um assunto; cinco ladrilhos de dinheiro ao lado de nove
  telas diria que o Financeiro é metade do produto.
- **O ladrilho é `<button>` à mão, e isso é a regra.** Ícone sobre rótulo é
  conteúdo em bloco: o `size` do `Button` fixa `h-8` e o conteúdo
  transbordaria — é o erro dos nove cards migrados por engano. O arquivo entra
  na lista fechada de `tests/botoes.test.ts`, com o motivo escrito.
- **O rótulo quebra em duas linhas em vez de ser cortado.** "Fila de
  Publicações" vira "Fila de" num ladrilho de 80px, e meia palavra não diz para
  onde o toque leva.

**O selo de contagem do item de menu era código morto**, e saiu junto. Ele era
alimentado por `pendingApprovalsCount`, que foi embora com o menu Aprovações:
`item.badge` era sempre indefinido, então o selo e o pontinho do trilho nunca
apareciam. Quem lesse o código concluiria que o menu acusa pendência — a
armadilha do `trial_ends_at` na interface.

Protegido por `tests/menu.test.ts`, conferido ao contrário: trocando a escolha
por uma classe `lg:hidden` e tirando a inserção do Financeiro depois do
Comercial, duas asserções reprovam.

#### O celular não é o desktop estreito

O produto é usado no telefone, e **nada local acusa quando ele quebra lá**:
`tsc` compila, o vitest não monta componente e o `vite build` não mede caixa.
É a armadilha 0 outra vez, e foi assim que a modal de conteúdo chegou a
produção ilegível em 390px — nome do cliente em três linhas, título em "D..",
e a barra de abas com **146px para 868px de conteúdo**.

Quatro decisões saíram disso, e as quatro valem para modal nova:

- **Modal densa usa a tela inteira no celular** (`p-0 sm:p-4`,
  `rounded-none sm:rounded-2xl`, `max-h-full sm:max-h-[90vh]`). Os 32px de
  respiro em volta saem justo de onde a largura é escassa. O canto acompanha:
  `rounded-2xl` é o canto de uma superfície **sobre** outra, e em tela cheia
  não há o "sobre" — sobrariam quatro cantos do fundo nas quinas do aparelho.
  É a única exceção ao vocabulário de canto, e vale só abaixo do `sm`.
- **`min-w-0` é o que faz uma faixa rolar**, e a falta dele não parece um bug.
  O `min-width: auto` padrão de um filho de flex impede que ele encolha abaixo
  do conteúdo: em vez de virar faixa rolável, a lista de abas empurrava o
  vizinho e sumia por baixo dele. Com `min-w-0`, 320px e rolando.
- **Rótulo que some no celular deixa `aria-label` no lugar.** O
  "Compartilhamento" levava 180px dos 390 e era o que espremia as abas. Não
  virou `size="icon"` de propósito — aquele tamanho é quadrado fixo e o texto
  escaparia da área clicável. Trocar um problema de layout por um de acesso
  não é corrigir.
- **Linha de botões empilha, na ordem da decisão.** Com
  `flex-wrap justify-end`, os cinco botões do cadastro caíam em três linhas
  desencontradas, todas à direita, e nenhuma dizia qual era a principal.
  Empilhados (`flex-col sm:flex-row` + `[&>*]:w-full sm:[&>*]:w-auto`), a
  ordem do DOM vira a ordem de leitura.

E **a prévia começa recolhida no celular**. Lado a lado ela não custa nada;
empilhada embaixo de um formulário de doze campos, ela é uma tela e meia de
quadros "a arte aparece aqui" entre a pessoa e o botão de salvar. Quem abre a
modal no telefone veio preencher, não conferir. No `lg` o estado é ignorado —
um botão para mostrar o que já está à vista seria ruído.

**A migração está em andamento, e a contagem certa importa.** A varredura por
`fixed inset-0` devolve 25 arquivos, e três deles **não são modais** — migrar
esses seria o erro dos nove cards que viraram `Button`:

- `WorkspaceSwitcher` — o casamento está num **comentário** descrevendo o
  código antigo; ele já usa `DropdownMenu`.
- `MediaUploader` e `KanbanBoard` — `fixed inset-0 z-40` com `onClick` é
  **captador de clique** atrás de um menu suspenso. São `DropdownMenu`.
- `AcessoBloqueado` — fundo opaco em tela cheia é **bloqueio**, não modal.
  Virar `Dialog` seria errado: o `Esc` dispensaria um bloqueio de teste
  vencido, que existe justamente para não ser dispensado.

Modais de verdade eram **25**, e todas foram migradas. O número mudou três
vezes no caminho — 18, depois 23, depois 25 — porque `grep` conta *locais* e
só a triagem arquivo a arquivo conta modais: `ClientPortalView` parecia ter
cinco e tem duas (as outras três são a casca do portal em tela cheia),
enquanto `CommercialView` tinha cinco de verdade.

Hoje são **24**: o `WhatsAppShareModal` deixou de ser modal e virou a aba
Compartilhamento da tela de conteúdo. A melhor migração é a que remove a
modal.

**Três armadilhas da conversão, e as duas primeiras passam no `tsc`:**

1. **`{estado && (` → `<Dialog open={!!estado}>` não basta.** JSX avalia os
   filhos na **criação** do elemento, não na renderização: `estado.campo` roda
   com a modal **fechada**, que é o estado normal dela, e derruba a tela
   inteira. Deixei 17 dessas em três modais. A correção é manter o
   `{estado && (` envolvendo o `DialogContent` — o `open` decide se abre, a
   guarda decide se o conteúdo chega a existir. O `tsc` passa verde porque
   `strictNullChecks` está desligado aqui.
2. **`DialogTitle` fora de um `Dialog` estoura em tempo de execução.**
   Conversão em lote de títulos por regex pega heading de seção junto: o meu
   pegou cinco `<h4>` e só três estavam dentro.
3. **O `)}` órfão** que sobra ao trocar `{estado && (` pelo `<Dialog>`. Esse
   pelo menos o `tsc` acusa.

As duas primeiras só aparecem em lote — um por um ninguém erra. As duas estão
guardadas em `tests/celular.test.ts`.

E vale repetir o que ficou claro medindo: adotar o `Dialog` **não conserta o
celular sozinho**. O padrão dele é uma caixa centrada `max-w-lg`, que no
telefone continua sendo uma caixa centrada — a tela cheia foi decisão nossa,
escrita no primitivo. Responsividade é layout, não biblioteca. O que o
`Dialog` conserta é outra coisa, e é medível: `Esc`, trava de foco e bloqueio
da rolagem do fundo.

Protegido por `tests/celular.test.ts`, que deriva a lista de telas do próprio
`App.tsx` — lista literal teria de ser editada junto com o código. Duas
versões dessa guarda estavam erradas antes de entrar: a primeira procurava
`overflow-*` no **arquivo inteiro** e passou quando tirei o da raiz do
calendário (ele tem containers internos que rolavam, e qualquer um satisfazia
a busca); a segunda extraía a raiz parando no primeiro `>`, que caía dentro de
`onValueChange={(v) =>` e devolvia meia tag sem classe nenhuma, reprovando
tela correta. Guarda que aceita o vizinho no lugar do alvo não guarda, e
guarda que reprova código certo ensina a ignorá-la.

#### No celular o conteúdo vira passos, e quem decide a largura é o JavaScript

No computador a tela tem duas colunas: a peça de um lado, a gestão do outro.
Abaixo do `lg` as duas viram **uma lista só** — doze campos, uma área de upload
e duas de texto no meio. Rolar isso de ponta a ponta para trocar a data é o que
faz alguém preferir abrir o notebook, que é o oposto do que um produto usado no
telefone precisa.

`AssistenteDoConteudo` quebra a mesma lista em quatro passos — Básico, Arte,
Texto, Agenda —, e os quatro saem do **mesmo** formulário, pelo recorte
`blocos`. Cinco decisões:

- **A escolha entre assistente e colunas é feita em JavaScript, não com
  `lg:hidden`.** Esconder por CSS monta as **duas** versões e deixa uma
  invisível: o formulário seria montado o dobro de vezes, com o efeito que
  revalida o formato rodando numa instância que ninguém vê, e o aparelho
  carregando duas árvores justamente onde a memória falta. `useTelaEstreita`
  guarda o corte (1024px) num lugar só — dois números diferentes criariam uma
  faixa de largura com os dois ao mesmo tempo, ou com nenhum.
- **A faixa de passos é tocável, não só um indicador.** Quem veio trocar a
  legenda toca "Texto"; quem está criando segue o "Avançar". Um assistente que
  **obriga** a ordem transforma a edição de uma palavra em quatro toques.
- **Dá para salvar em qualquer passo.** A referência que originou o pedido só
  mostra "Criar" no último — e fechar no meio é **um toque** no celular.
  Perder o que foi digitado por isso é o pior desfecho numa tela de produção, e
  a peça incompleta é um estado que o quadro já tem: chama-se Ideias.
- **Uma barra de salvar de cada vez.** No celular quem mostra os botões é o
  assistente; na tela larga, a barra grudada no rodapé da coluna. E são os
  **mesmos dois botões**, não uma cópia: escritos duas vezes, um ganharia o
  estado de "salvando" que o outro não tem, e a pessoa clicaria num botão que
  não responde. Pela mesma razão o cartão de Gestão da coluna da direita não
  existe no celular — ele e o passo "Básico" são os mesmos campos.
- **Quem rola é o pai.** O assistente mora numa área que já rola; um
  `overflow-y-auto` nele criaria duas barras aninhadas, e a de dentro só
  apareceria depois de a de fora acabar. As duas barras dele são `sticky`, o
  que funciona com altura limitada e sem.

**A faixa de passos é a barra de abas do projeto, e a primeira versão errou
isso.** Ela desenhou os chips à mão, pintando o atual com o roxo do botão
primário — e as duas guardas de `tests/botoes.test.ts` reprovaram, com razão
nas duas: item selecionável não é `<button>` à mão, e nada à mão se pinta como
a ação primária da tela. A peça certa já existia: tocar um passo troca o painel
sem navegar, que é a definição de aba, e ela traz de graça a rolagem horizontal
sem barra à mostra e a navegação por teclado.

#### `alert()` e `window.confirm()` não voltam

Três razões, e nenhuma é gosto:

- **A caixa do navegador não tem a marca da agência.** O produto é whitelabel;
  um cinza do Chrome no meio do portal do cliente diz que a página é de outra
  pessoa — o oposto do que o whitelabel existe para fazer.
- **Ela trava a aba, e o celular pode suprimi-la.** `confirm()` é síncrono:
  nada pinta e nada responde enquanto está aberta. E alguns navegadores móveis
  simplesmente **não a mostram** — aí a pergunta não aparece, a ação não
  acontece, e não há erro em lugar nenhum. Clicar em "remover" não faz nada.
- **Ela não cabe a explicação.** "Tem certeza?" é a pergunta errada; o que
  decide é a consequência — "as publicações agendadas serão canceladas", "o
  acesso cai na hora, inclusive nas abas abertas" —, e `confirm()` tem uma
  linha só. Por isso `descricao` é **obrigatória** no componente: opcional, ela
  seria omitida, e o diálogo viraria o `confirm()` com outra pintura.

`useConfirmacao()` e `useAviso()` em `src/components/ui/alert-dialog.tsx`
existem para que a troca seja de uma linha. `confirm()` é expressão — o resto
da função segue embaixo do `if`; um diálogo é assíncrono, então a conversão
quebra a função em duas, e fazer isso à mão em cada tela é como nasceram as
doze alturas de botão.

**A falha silenciosa aqui é o hook sem o `{dialogo}` renderizado.** Ele
devolve `{ pedir, dialogo }`, e `dialogo` só aparece se quem chamou o puser na
árvore. Esquecer não quebra `tsc`, nem o vitest, nem o build — e o efeito é o
pior possível: o clique não faz nada, sem erro, sem pergunta, sem pista. Mesma
família da armadilha 0.

`useAviso()` é para **falha que interrompe** (o conteúdo que não salvou, o PDF
que não saiu). Confirmação de que deu certo não usa diálogo: "Copiado!" merece
um ícone que muda por dois segundos, não uma caixa que precisa ser fechada.

Protegido por `tests/dialogos.test.ts` — inclusive contra o hook cair depois
de um `return`, que é o erro #310 da armadilha 8.1. A primeira versão dessa
guarda olhava o arquivo inteiro antes do hook e reprovava um `return` de
função auxiliar declarada acima do componente: guarda que reprova código
correto é pior que guarda nenhuma, porque ensina a ignorá-la.

**E ela era cega para a forma mais comum.** Exigia `window.confirm` literal, e
`confirm(...)` puro é a mesma função global — o `window.` é opcional. Passaram
por ali, desde que a regra existe, **dois** casos: o aprovar-tudo-em-lote da
tela de Aprovações (descoberto ao ler o arquivo para apagá-lo) e o
`confirm()` que mandava uma agência para a lixeira no `/admin` — uma ação que
tira o produto do ar e apaga clientes, conteúdos e arquivos em 30 dias.

É a mesma falha da guarda do `--radius` e das três versões da guarda de
formato: ela afirmava a **forma** que alguém lembrou de escrever, não o
efeito. A asserção de `alert` ao lado já fazia certo — bastava ter copiado a
regra dela. Agora as duas olham o efeito, com uma lookbehind para não acusar
`useConfirmacao(` nem um `algo.confirm(` de biblioteca.

Toda tela que depende de configuração externa **diz o que falta**, com o nome
da variável. Nunca finja sucesso: `Configurações → Integrações` consulta
`/api/status` e mostra o estado real do servidor em vez de uma lista fixa.

---

## Web Push: o aviso alcança quem está com o Orquesia fechado

O sino resolve quem está olhando a tela. Este resolve o caso que custa: o
cliente aprova às 22h de domingo, e a agência descobre na segunda de manhã.

O plano que originou a entrega era escrito para Next.js, e **três dos seis
passos não se aplicam aqui**. Vale registrar quais, porque o próximo plano
copiado da internet vai errar os mesmos:

| o plano dizia | aqui |
|---|---|
| `app/manifest.ts` (`MetadataRoute`) | `public/manifest.webmanifest` estático |
| `process.env.NEXT_PUBLIC_*` | `import.meta.env.VITE_*` |
| `fetch('/api/push/subscribe')` | **não existe** — o navegador grava direto |

**A rota de inscrição é a que mais importa não copiar.** `api/` está em 12 de
12 funções do plano Hobby, e a 13ª não dá erro de código: `tsc`, vitest e
`vite build` ficam verdes e o **deploy inteiro falha** (armadilha 6). E ela
não é necessária — a RLS de `push_subscriptions` é por dono
(`auth.uid() = user_id`), então o navegador grava a própria linha e nenhuma
outra. A rota era exigência do framework, não do Web Push.

Cinco decisões que não são detalhe:

- **Quem recebe sai de `workspace_members`, nunca da inscrição.** O plano
  guardava `workspace_id` na linha do dispositivo, e com a RLS por dono isso
  é um buraco: qualquer pessoa gravaria uma linha apontando para a agência de
  outro e passaria a receber os avisos dela. A inscrição guarda só o dono do
  aparelho.
- **`setVapidDetails` roda dentro da função, nunca no topo do módulo.** Ele
  lança quando a chave é inválida ou o e-mail não tem esquema — e no topo
  esse `throw` acontece no *import*, matando `api/publicar.ts` inteiro antes
  da primeira linha. A publicação pararia por causa de uma variável de push
  mal preenchida. Armadilha 0 na camada do módulo.
- **`empurrarNotificacoes` vem antes do `return` antecipado da fila.** A rota
  retorna cedo quando não há nada agendado, que é o estado normal dela na
  imensa maioria das passadas. Depois dele, o push sairia só nos cinco
  minutos em que por acaso houvesse um post para publicar: funciona no teste,
  com um item na fila, e não funciona no uso.
- **404 e 410 apagam a inscrição.** O navegador a descarta quando a pessoa
  limpa os dados do site, reinstala o app ou revoga a permissão, e dali em
  diante todo envio falha para sempre. Sem apagar, a tabela vira um cemitério
  relido a cada cinco minutos, e a taxa de falha sobe até esconder as falhas
  reais.
- **O acervo nasce marcado como já empurrado.** Sem o `update` da migração, a
  primeira passada despejaria toda notificação existente no celular de todo
  mundo. É o oposto do backfill de `post_metrics`, e de propósito: lá o
  histórico é o valor, aqui é ruído — e ruído na estreia é o que faz a pessoa
  desligar a permissão e não voltar.

**Não há fila separada, e isso é decisão.** A fila de e-mail existe porque um
e-mail tem destinatário congelado, três tentativas e um erro que vale ler
depois. Push é o oposto: efêmero — um aviso cinco minutos atrasado ainda
serve, um do dia seguinte não serve para nada — e com destinatário derivado na
hora. Então a marca mora na própria `notifications`, e `push_enviado_em`
**avança mesmo quando o envio falha**, pela razão de sempre: a fila é ordenada
por ela, e a linha que não avança segura todas as de trás.

### O PWA: três coisas que o navegador exige em silêncio

Nenhuma das três quebra build, e nenhuma aparece no console:

- **Service worker com handler de `fetch`.** Sem ele o Chrome nunca oferece a
  instalação, com o manifest e os ícones perfeitos. O nosso não chama
  `respondWith` — existe só para satisfazer o critério.
- **Registro no carregamento**, em `main.tsx`. Registrar só ao ligar a
  notificação faria o convite aparecer apenas para quem passasse por
  Preferências, e quem quer o ícone na tela de início não passa por lá.
- **`apple-touch-icon`.** O iOS ignora os ícones do manifest. E ali não é
  aparência: no iPhone o Web Push **só existe** com o app adicionado à tela de
  início (iOS 16.4+), então esse ícone faz parte do caminho da notificação.
  A tela diz isso em texto — sem a frase, o botão não faz nada no iPhone e
  quem clica conclui que o produto está quebrado.

**O service worker não cacheia nada.** Um SW que guarda o app em cache muda o
jogo do deploy: a pessoa passa a rodar a versão guardada, e o
`AvisoDeAtualizacao` — que compara a build do servidor com a da aba —
compararia contra o que o próprio SW serve. O sintoma seria botão que sumiu e
tela que mudou de lugar, com cara de bug.

**Os `rewrites` do `vercel.json` não interceptam `/sw.js`**, e isso foi
medido, não deduzido: `/portal-hero.jpg` responde `image/jpeg` em produção, o
que prova que o sistema de arquivos vence o coringa `/((?!api/).*)`. Se
vencesse o contrário, o service worker chegaria como HTML e o push morreria em
silêncio.

**O manifest é por origem, não por agência.** O app instalado se chama
Orquesia para todo mundo, e é por isso que o portal do cliente — que é
whitelabel — ficou de fora: o ícone na tela de início dele teria a marca
errada. A saída honesta para o portal é domínio próprio, e é uma entrega
inteira.

#### O manifest é do dono do produto, e por isso não é arquivo

O PWA nasceu estático: `public/manifest.webmanifest` com o nome escrito à mão
e os ícones dentro do repositório. Trocar qualquer um exigia commit e deploy —
enquanto `Admin → Design` prometia, em texto, que ali se define "a cara do
Orquesia".

Agora `api/seo.ts` monta o manifest do que está em `saas_settings`, e o
arquivo estático **foi apagado**. Os dois não podem conviver: na Vercel o
sistema de arquivos é consultado **antes** dos `rewrites`, então o arquivo
venceria o desvio e o que o dono configurasse nunca apareceria — com a tela
dizendo que salvou, e sem erro em lugar nenhum. (Medido em produção:
`/portal-hero.jpg`, que existe em `public/`, responde `image/jpeg`; um caminho
que não existe cai no coringa e volta `text/html`.)

Sem rota nova, pelo motivo de sempre: são 12 de 12 funções. O manifest entra
como mais um caminho de `api/seo.ts`, que já serve `/robots.txt` pela mesma
razão.

**Três colunas, e só três.** O nome, a descrição e a cor do tema são
derivados de `nome`, `seo_descricao` e `cor_primaria` — campo repetido para a
mesma informação é como duas verdades nascem. O que não dá para derivar:

- **o ícone**, porque `logo_url` costuma ser horizontal e com texto, e viraria
  uma miniatura esmagada exatamente onde a marca precisa ser reconhecida de
  relance;
- **o nome curto**, porque o sistema operacional corta em ~12 caracteres
  embaixo do ícone;
- **a cor de fundo**, que é a tela pintada enquanto o app abre e acompanha o
  fundo da interface, não a marca — com a primária, a abertura pisca colorida
  e cai num app claro.

`aparencia_do_saas` é **lista fechada**, ao contrário de `portal_dados`: coluna
nova não nasce visível. É a escolha certa para uma função anônima, e o preço é
que esquecer de acrescentá-la ali faz o campo salvar no banco e **nunca
aparecer na tela**, sem erro nenhum.

O ícone configurado também viaja no corpo do push (`api/_lib/push.ts` o lê uma
vez por passada), senão a notificação — que é onde a marca mais aparece —
continuaria chegando com a do Orquesia.


**A dependência tem um custo de CI que não é óbvio.** O workflow instala com
`bun install --frozen-lockfile`: acrescentar `web-push` ao `package.json` sem
atualizar o `bun.lock` reprova o CI — e a máquina de quem escreveu isto não
tinha bun, que é exatamente como esse descompasso nasce. `package-lock.json`
também foi atualizado, porque os dois lockfiles convivem no repositório.

Protegido por `tests/push.test.ts`, que confere a ordem no cron (conferida ao
contrário: movendo a chamada para depois do `return`, reprova), o VAPID fora
do topo do módulo, a remoção em 404/410, o backfill da migração, a ausência de
`workspace_id` na inscrição, os ícones existirem como arquivo, o handler de
`fetch` e o limite de 12 funções em `api/`.

---

## Mapa

```
src/lib/supabase.ts        cliente único; a chave publicável é pública por definição
src/lib/db.ts              repositórios por entidade, operações por linha
src/lib/mappers.ts         snake_case ↔ camelCase; data vazia vira null
src/lib/sincronizacao.ts   diferenciar() e novoId()
src/lib/errosDeGravacao.ts quem falhou ao gravar; o sucesso de um não apaga o erro do outro
src/lib/permissions.ts     papéis dentro da agência
src/lib/senhas.ts          a senha que a agência gera para o cliente entrar no portal
src/lib/legal.ts           os endereços dos termos e da política de privacidade
src/components/auth/TelaDeNovaSenha.tsx  o link do e-mail chega aqui; define a senha
src/components/ui/button.tsx    primitivo shadcn com as cores do projeto
src/components/ui/alert-dialog.tsx  confirmação e aviso; useConfirmacao/useAviso
src/components/ui/sidebar.tsx   item de menu das duas cascas, sem o provider
src/components/ui/dropdown-menu.tsx  primitivo shadcn, com o canto traduzido
src/components/layout/WorkspaceSwitcher.tsx  troca de agência, no DropdownMenu
src/components/layout/PlanoDaAgencia.tsx     o plano no rodapé, lido do banco
src/lib/biblioteca.ts      lista o balde e deriva a pasta do cliente pelo uso
src/lib/metricas.ts        alcance e engajamento reais; nulo != zero
src/components/reports/DesempenhoReal.tsx  o que o conteúdo deu, com o recorte à vista
src/components/library/BibliotecaView.tsx  a Biblioteca, com pasta e contagem de uso
src/lib/rotas.ts           URL de cada tela; ida e volta aba <-> caminho
src/lib/formatos.ts        que formato existe em cada rede, o nome que ela dá e a proporção da arte
src/lib/push.ts            inscrição do aparelho no Web Push; sem rota, direto no Supabase
src/components/common/PreviaNoHover.tsx  a arte grande no hover, a mesma no calendário e no portal
src/components/jobs/FormularioDoConteudo.tsx  o formulário do conteúdo, um só para cadastrar e editar
src/components/jobs/PainelDeRevisoes.tsx      pedido do cliente, conversa e versões
src/components/jobs/PainelDeCompartilhamento.tsx  link do portal e mensagem pronta

src/components/portal/AprovacaoPublica.tsx  a página do link público: uma peça, sem login
src/lib/aprovacaoPublica.ts  o link público, do lado da agência e do cliente
src/components/portal/MidiaDaPeca.tsx  a arte da peça para o cliente: galeria, vídeo e feed+story
src/components/portal/ConversaComAAgencia.tsx  o chat do cliente, na tela de aprovação
src/components/portal/FeedDoInstagram.tsx    o perfil montado, para o cliente ver o conjunto
src/lib/feedDoInstagram.ts o que entra na grade do feed, e em que ordem
src/components/ui/accordion.tsx  primitivo shadcn, com o canto traduzido
src/lib/aparencia.ts       marca, paleta, banners e SEO do produto (saas_settings)
src/lib/numerosDoSaas.ts   contagens do produto inteiro e por agência, via RPC de admin
src/lib/lixeira.ts         prazo da lixeira de agências, o mesmo que o expurgo cumpre
src/lib/assinatura.ts      acesso da agência ao produto, e o link do checkout
src/components/common/AcessoBloqueado.tsx  a tela de teste vencido, com a saída à mão
src/components/admin/      a área /admin: casca própria + as nove telas
src/components/admin/FichaDaAgencia.tsx  a ficha da agência: o que o banco mede, e o que ele não mede
src/lib/detalhesDaAgencia.ts  a ficha vinda do banco, por RPC de admin
src/components/clients/ClientUsersTab.tsx  quem do cliente entra no portal, e com que papel
src/components/clients/EdicaoDeArquivo.tsx   corrige nome, categoria e — só em link — a URL
src/components/clients/EditorDeNota.tsx      o bloco de notas: ler e editar na mesma janela
src/lib/arquivosDoCliente.ts  o que a linha é: anexo, link ou bloco de notas
src/components/kanban/CartaoDoQuadro.tsx  o card do quadro: um desenho só, na coluna e sob o cursor
src/components/common/AdicionarConteudo.tsx  criar peça: o mesmo botão no quadro e no calendário
src/components/layout/menuDaAgencia.ts  a lista do menu: barra lateral e atalhos leem a mesma
src/components/dashboard/AtalhosDoMenu.tsx  o menu em ladrilhos, no Dashboard do celular
src/lib/blocosDoPainel.ts  os blocos do painel; guarda o que foi escondido, não o que aparece
src/components/ui/interruptor.tsx  liga e desliga, com as classes que já estavam em tela
src/lib/financeiro.ts      lançamentos, caixas e as somas do mês; centavos inteiros
src/components/financeiro/ as cinco telas do Financeiro, num chunk só
src/lib/automacoes.ts      motor: evento tipado → ação
src/context/PostfyContext.tsx   o estado inteiro (~1600 linhas)

api/_lib/auth.ts           usuarioDaRequisicao, clienteDoUsuario, clienteDeServico
api/_lib/ia.ts             IA independente de fornecedor (padrão: OpenRouter)
api/_lib/instagram.ts      OAuth e publicação, no fluxo do login do Instagram
api/_lib/facebook.ts       OAuth e publicação em Página; token da Página, outro app
api/_lib/stripe.ts         cliente do Stripe e a tradução do status dele para o nosso
api/assinatura.ts          checkout, portal de cobrança e webhook, numa função só
api/_lib/ssrf.ts           bloqueio de rede interna no webhook
api/_lib/emails.ts         monta e envia o e-mail do sistema; esvazia a fila
api/_lib/push.ts           empurra a notificação para os aparelhos, na passada do cron
api/seo.ts                 meta tags para robô de prévia + /robots.txt
api/expurgar-lixeira.ts    varre a lixeira (cron) e apaga uma agência (admin)

supabase/migrations/       schema é a fonte de verdade; 50 migrações
```

---

## Pendências conhecidas

- **A senha `Sofia&Alice*1802` está no histórico do git** (commits `361b9db` e
  `d40757e`). Saiu do código, mas continua lá. Precisa ser rotacionada — o
  histórico não some sem reescrever a branch.
- **Publicação em conta de cliente depende de revisão de app na Meta** —
  `instagram_business_basic` e `instagram_business_content_publish`, 2 a 4
  semanas cada. Com o app em modo de desenvolvimento dá para publicar nas
  contas adicionadas como testador do Instagram, que é como o fluxo foi
  conferido de ponta a ponta.
- **Variáveis de ambiente na Vercel** — veja `.env.example`. A aba Integrações
  mostra quais estão faltando, lendo do servidor.
- **Resolvido na 3.3.0** — "Responsável" mostrava `currentUser.name`, isto é,
  quem estava **olhando** a tela. Virou `jobs.responsaveis`, uma lista de quem
  da equipe toca a peça, gravada pelo formulário das duas telas. Ver *"Responsável"
  mostrava quem estava olhando a tela*, acima.
