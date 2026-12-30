-- =====================================================================
-- Link público de aprovação: uma peça, sem login.
--
-- O único endereço que a agência mandava ao cliente era o do portal, que pede
-- código por e-mail ou senha e abre a lista inteira. Para "vê se aprova este
-- carrossel" isso é porta demais: a pessoa quer abrir, passar as páginas e
-- responder.
--
-- **Aqui o link é a credencial, e é decisão.** Quem o tem vê aquela peça e
-- pode responder por ela — inclusive quem recebeu encaminhado. Três coisas
-- tornam isso aceitável:
--
-- 1. **ele abre uma peça, nunca o cliente**: a leitura é uma lista fechada de
--    campos, e nada dela leva a outra peça;
-- 2. **o token não é adivinhável**: 122 bits do gerador do Postgres, nunca um
--    id que já circula em outro lugar;
-- 3. **ele tem porta de saída**: desativar apaga a linha, e o próximo link da
--    mesma peça é outro.
--
-- E a resposta nunca publica: `approved` é a etapa que ainda espera alguém da
-- agência agendar.
--
-- Repetível, como toda migração do projeto.
-- =====================================================================

-- Tabela própria, e não uma coluna em `jobs`: `portal_dados` responde com
-- `to_jsonb(j)`, então coluna nova ali nasce visível no portal (armadilha 10)
-- — e esta seria uma credencial. Fora de `jobs` ela também não entra na
-- persistência por diff.
create table if not exists public.links_de_aprovacao (
    token text primary key
        default replace(gen_random_uuid()::text, '-', ''),
    -- Um link por peça: pedir de novo devolve o que já foi mandado ao
    -- cliente, em vez de deixar vários abertos sem ninguém saber quantos.
    job_id uuid not null unique references public.jobs(id) on delete cascade,
    created_at timestamptz not null default now()
);

comment on table public.links_de_aprovacao is
    'Token do link público de uma peça. Só as funções desta migração leem e escrevem.';

-- **RLS ligada e nenhuma política, de propósito** — como `social_tokens`. Quem
-- lê e escreve são as funções abaixo, que conferem a agência da peça.
alter table public.links_de_aprovacao enable row level security;

-- ---------------------------------------------------------------------
-- O lado da agência: consultar, criar e desativar
-- ---------------------------------------------------------------------

-- `security definer` ignora a RLS, então esta conferência é a função inteira:
-- sem ela, qualquer sessão abriria ao público a peça de outra agência. A
-- agência sai da linha do job, nunca de um parâmetro. Os papéis são os mesmos
-- que podem editar a peça ("equipe atualiza").
create or replace function private.pode_compartilhar_peca(p_job_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select exists (
        select 1
          from public.jobs j
         where j.id = p_job_id
           and private.papel_na_agencia(j.workspace_id)
               in ('owner', 'admin', 'manager', 'social_media', 'designer', 'copywriter')
    );
$$;

create or replace function public.link_de_aprovacao(p_job_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
    select l.token
      from public.links_de_aprovacao l
     where l.job_id = p_job_id
       and private.pode_compartilhar_peca(p_job_id);
$$;

create or replace function public.criar_link_de_aprovacao(p_job_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_token text;
begin
    if not private.pode_compartilhar_peca(p_job_id) then
        raise exception 'Conteúdo não encontrado nesta agência.' using errcode = '42501';
    end if;

    -- Dois cliques, ou duas pessoas ao mesmo tempo, terminam no mesmo link.
    insert into public.links_de_aprovacao (job_id)
    values (p_job_id)
    on conflict (job_id) do nothing;

    select l.token into v_token
      from public.links_de_aprovacao l where l.job_id = p_job_id;
    return v_token;
end;
$$;

create or replace function public.desativar_link_de_aprovacao(p_job_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
    if not private.pode_compartilhar_peca(p_job_id) then
        raise exception 'Conteúdo não encontrado nesta agência.' using errcode = '42501';
    end if;

    delete from public.links_de_aprovacao where job_id = p_job_id;
    return true;
end;
$$;

revoke all on function public.link_de_aprovacao(uuid) from public, anon;
revoke all on function public.criar_link_de_aprovacao(uuid) from public, anon;
revoke all on function public.desativar_link_de_aprovacao(uuid) from public, anon;
grant execute on function public.link_de_aprovacao(uuid) to authenticated;
grant execute on function public.criar_link_de_aprovacao(uuid) to authenticated;
grant execute on function public.desativar_link_de_aprovacao(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- O que o cliente está vendo, resumido num código
--
-- A página fica aberta enquanto a agência trabalha. Sem isto, quem abriu a v1
-- aprovaria a v2 sem nunca tê-la visto: a nova versão volta a peça para
-- `for_approval`, e a conferência de etapa sozinha deixaria passar.
--
-- Sai do conteúdo, e não só de `current_version`: trocar a legenda sem abrir
-- versão nova também muda o que está sendo aprovado. `midia_publicavel` fica
-- de fora: é a cópia da mesma arte, que termina sozinha em segundo plano.
-- ---------------------------------------------------------------------
create or replace function private.revisao_da_peca(j public.jobs)
returns text
language sql
stable
set search_path = ''
as $$
    select md5(jsonb_build_array(
        j.current_version, coalesce(j.caption, ''), j.platform, j.format,
        coalesce(j.media_urls, '[]'::jsonb), coalesce(j.story_media_urls, '[]'::jsonb)
    )::text);
$$;

-- ---------------------------------------------------------------------
-- O lado público: ler a peça
--
-- **Lista fechada, nunca `to_jsonb(j)`.** Esta função responde a qualquer um
-- da internet que tenha o link; uma coluna nova em `jobs` não pode aparecer
-- aqui sem alguém ter decidido.
--
-- Agência na lixeira deixa de responder: o produto dela saiu do ar.
-- ---------------------------------------------------------------------
create or replace function public.aprovacao_publica(p_token text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
    select jsonb_build_object(
        'titulo', j.title,
        'legenda', coalesce(j.caption, ''),
        'rede', j.platform,
        'formato', j.format,
        'etapa', j.status,
        'revisao', private.revisao_da_peca(j),
        'artes', coalesce(j.media_urls, '[]'::jsonb),
        'artes_do_story', coalesce(j.story_media_urls, '[]'::jsonb),
        'copias', jsonb_build_object(
            'feed', coalesce(j.midia_publicavel->'feed', '[]'::jsonb),
            'story', coalesce(j.midia_publicavel->'story', '[]'::jsonb)
        ),
        'cliente', jsonb_build_object('nome', c.name, 'avatar', coalesce(c.avatar, '')),
        'agencia', jsonb_build_object('nome', w.name, 'logo', coalesce(w.logo, ''))
    )
      from public.links_de_aprovacao l
      join public.jobs j on j.id = l.job_id
      join public.clients c on c.id = j.client_id
      join public.workspaces w on w.id = j.workspace_id
     where l.token = p_token
       and w.deleted_at is null;
$$;

-- ---------------------------------------------------------------------
-- O lado público: responder
--
-- Devolve a etapa em que a peça ficou, nulo quando o link não existe, ou
-- `desatualizada` quando a peça mudou depois de a página ter sido aberta —
-- nesse caso nada é gravado, e a página mostra a versão nova.
--
-- **Só decide o que está em `for_approval`.** Sem isto, um link antigo
-- encaminhado num grupo derrubaria para ajuste uma peça já agendada — e é
-- também o que impede o link de virar disparador de e-mail: depois da primeira
-- resposta, as seguintes não gravam nem avisam nada.
--
-- O nome é declarado por quem responde, não provado. Por isso ele vai para o
-- histórico com "(link público)" ao lado: no portal a pessoa passou por código
-- ou senha, e a agência precisa distinguir os dois.
-- ---------------------------------------------------------------------
create or replace function public.responder_aprovacao_publica(
    p_token text,
    p_aprovado boolean,
    p_nome text,
    p_revisao text,
    p_feedback text default null
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
    job public.jobs;
    v_nome text := left(trim(coalesce(p_nome, '')), 80);
    v_texto text := left(trim(coalesce(p_feedback, '')), 2000);
    v_quem text;
    v_etapa text;
begin
    -- `for update`: duas respostas simultâneas não podem passar as duas pela
    -- conferência de etapa logo abaixo.
    select j.* into job
      from public.links_de_aprovacao l
      join public.jobs j on j.id = l.job_id
      join public.workspaces w on w.id = j.workspace_id
     where l.token = p_token
       and w.deleted_at is null
       for update of j;

    if job.id is null then
        return null;
    end if;

    if job.status <> 'for_approval' then
        return job.status;
    end if;

    if p_revisao is distinct from private.revisao_da_peca(job) then
        return 'desatualizada';
    end if;

    if p_aprovado is null or v_nome = '' then
        raise exception 'Informe seu nome para responder.' using errcode = '22023';
    end if;
    if not p_aprovado and v_texto = '' then
        raise exception 'Descreva o que precisa ser ajustado.' using errcode = '22023';
    end if;

    v_quem := v_nome || ' (link público)';
    v_etapa := case when p_aprovado then 'approved' else 'in_adjustment' end;

    -- `last_feedback` antes do e-mail: é dele que o modelo tira `{{feedback}}`.
    update public.jobs
       set status = v_etapa,
           last_feedback = case when p_aprovado then job.last_feedback else v_texto end,
           versions = (
               select coalesce(jsonb_agg(
                   case when (v->>'versionNumber')::int = job.current_version
                        then v || jsonb_build_object(
                            'status', case when p_aprovado then 'approved' else 'rejected' end,
                            'feedback', case when p_aprovado then 'Aprovado pelo cliente.' else v_texto end
                        )
                        else v
                   end
                   order by ord
               ), '[]'::jsonb)
               from jsonb_array_elements(coalesce(job.versions, '[]'::jsonb)) with ordinality as t(v, ord)
           )
     where id = job.id;

    if p_aprovado then
        insert into public.activity_logs (workspace_id, user_name, action, target)
        values (job.workspace_id, v_quem, 'Aprovou o conteúdo', 'Job: ' || job.title);

        insert into public.notifications (workspace_id, title, message, type, read, link_context)
        values (
            job.workspace_id,
            'Conteúdo Aprovado! 🎉',
            v_quem || ' aprovou "' || job.title || '". Pronto para agendamento.',
            'approval',
            false,
            jsonb_build_object('tab', 'publicacoes', 'jobId', job.id, 'clientId', job.client_id)
        );
    else
        insert into public.activity_logs (workspace_id, user_name, action, target)
        values (job.workspace_id, v_quem, 'Solicitou ajuste', 'Job: ' || job.title || ' — "' || v_texto || '"');

        insert into public.notifications (workspace_id, title, message, type, read, link_context)
        values (
            job.workspace_id,
            'Pedido de Ajuste Solicitado',
            v_quem || ' solicitou ajuste em "' || job.title || '": ' || left(v_texto, 60),
            'adjustment',
            false,
            jsonb_build_object('tab', 'producao', 'jobId', job.id, 'clientId', job.client_id)
        );
    end if;

    perform private.enfileirar_email_do_portal(
        job.workspace_id,
        case when p_aprovado then 'conteudo_aprovado' else 'pedido_de_ajuste' end,
        job.id,
        job.client_id
    );

    return v_etapa;
end;
$$;

-- `anon` de propósito: quem abre o link não tem conta. O token é a credencial.
grant execute on function public.aprovacao_publica(text) to anon, authenticated;
grant execute on function public.responder_aprovacao_publica(text, boolean, text, text, text)
    to anon, authenticated;
