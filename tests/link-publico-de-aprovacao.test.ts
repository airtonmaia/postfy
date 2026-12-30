import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { semComentarios } from './util/semComentarios';
import { abaDoCaminho, tokenDeAprovacao, urlDeAprovacao } from '../src/lib/rotas';
import { proporcaoDoFeed } from '../src/lib/aprovacaoPublica';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('../api/_lib/auth.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  clienteAnonimo: () => ({ rpc }),
}));

const RAIZ = join(__dirname, '..');
const ler = (...p: string[]) => readFileSync(join(RAIZ, ...p), 'utf-8');

/** O corpo da **última** definição da função, sem comentários. */
const funcao = (nome: string): string => {
  const pasta = join(RAIZ, 'supabase', 'migrations');
  const definicao = new RegExp(
    `create or replace function ${nome.replace('.', '\\.')}\\([\\s\\S]*?as \\$\\$([\\s\\S]*?)\\$\\$;`
  );
  const corpos = readdirSync(pasta)
    .sort()
    .map((f) => readFileSync(join(pasta, f), 'utf-8').replace(/--.*$/gm, '').match(definicao)?.[1])
    .filter(Boolean) as string[];
  return corpos[corpos.length - 1] ?? '';
};

describe('o endereço do link público', () => {
  it('vai e volta', () => {
    const token = '0f8b6c1d2e3a4b5c6d7e8f9012345678';
    const url = urlDeAprovacao(token, 'https://app.exemplo.com');
    expect(url).toBe(`https://app.exemplo.com/aprovar/${token}`);
    expect(tokenDeAprovacao(new URL(url).pathname)).toBe(token);
  });

  it('só casa com o próprio caminho', () => {
    expect(tokenDeAprovacao('/aprovar')).toBe('');
    expect(tokenDeAprovacao('/aprovar/')).toBe('');
    expect(tokenDeAprovacao('/aprovares/x')).toBeNull();
    expect(tokenDeAprovacao('/kanban')).toBeNull();
    // Se virasse aba, a página abriria atrás do login.
    expect(abaDoCaminho('/aprovar/abc')).toBeNull();
  });

  it('a página monta antes do contexto da agência', () => {
    const app = semComentarios(ler('src', 'App.tsx'));
    const corpo = app.slice(app.indexOf('export default function App'));
    const desvio = corpo.indexOf('<AprovacaoPublica');
    expect(desvio).toBeGreaterThan(-1);
    expect(desvio).toBeLessThan(corpo.indexOf('<PostfyProvider>'));
    expect(semComentarios(ler('src', 'components', 'portal', 'AprovacaoPublica.tsx'))).not.toMatch(
      /usePostfy/
    );
  });
});

describe('o que o banco entrega e aceita sem login', () => {
  it('a leitura é uma lista fechada, sem nada interno', () => {
    const corpo = funcao('public.aprovacao_publica');
    expect(corpo.length).toBeGreaterThan(200);
    expect(corpo).not.toMatch(/to_jsonb|\bj\.\*/);
    expect(corpo).not.toMatch(
      /draft|comments|versions|last_feedback|responsaveis|checklist|email|phone|j\.id\s*,/
    );
    expect(corpo).toMatch(/w\.deleted_at is null/);
  });

  it('só responde peça em aprovação, e confere antes de gravar', () => {
    const corpo = funcao('public.responder_aprovacao_publica');
    const trava = corpo.search(/job\.status <> 'for_approval'/);
    expect(trava).toBeGreaterThan(-1);
    expect(trava).toBeLessThan(corpo.indexOf('update public.jobs'));
    expect(corpo).toMatch(/for update of j/);
    expect(corpo).toMatch(/\(link público\)/);
  });

  it('não aceita resposta sobre uma versão que o cliente não viu', () => {
    const corpo = funcao('public.responder_aprovacao_publica');
    const confere = corpo.indexOf('p_revisao is distinct from private.revisao_da_peca(job)');
    expect(confere).toBeGreaterThan(-1);
    expect(confere).toBeLessThan(corpo.indexOf('update public.jobs'));
    expect(funcao('public.aprovacao_publica')).toMatch(/'revisao', private\.revisao_da_peca\(j\)/);
    for (const campo of ['current_version', 'caption', 'media_urls', 'story_media_urls']) {
      expect(funcao('private.revisao_da_peca'), campo).toContain(`j.${campo}`);
    }
  });

  it('criar, consultar e desativar conferem a agência da peça', () => {
    for (const nome of ['link_de_aprovacao', 'criar_link_de_aprovacao', 'desativar_link_de_aprovacao']) {
      expect(funcao(`public.${nome}`), nome).toMatch(/private\.pode_compartilhar_peca\(p_job_id\)/);
    }
    expect(funcao('private.pode_compartilhar_peca')).toMatch(/papel_na_agencia\(j\.workspace_id\)/);
  });

  it('a tabela do token não tem política nenhuma', () => {
    const sql = readdirSync(join(RAIZ, 'supabase', 'migrations'))
      .map((f) => ler('supabase', 'migrations', f))
      .join('\n');
    expect(sql).toMatch(/alter table public\.links_de_aprovacao enable row level security/);
    expect(sql).not.toMatch(/create policy[^;]*on public\.links_de_aprovacao/);
  });
});

describe('o quadro da página', () => {
  it('segue a primeira arte, dentro do que o feed aceita', () => {
    expect(proporcaoDoFeed(1080, 1440)).toBe(0.75);
    expect(proporcaoDoFeed(1080, 1350)).toBe(0.8);
    expect(proporcaoDoFeed(1080, 1080)).toBe(1);
    expect(proporcaoDoFeed(1080, 1920)).toBe(0.75);
    expect(proporcaoDoFeed(3000, 1000)).toBe(1.91);
    expect(proporcaoDoFeed(0, 0)).toBeNull();
  });
});

describe('o cartão do link na conversa', () => {
  const peca = (arte: string) => ({
    artes: [arte],
    cliente: { nome: 'Padaria & Cia' },
    agencia: { nome: 'Agência X' },
  });
  const abrir = async (dados: unknown, caminho = '/aprovar/abc') => {
    rpc.mockImplementation(async (nome: string) => ({
      data: nome === 'aprovacao_publica' ? dados : null,
      error: null,
    }));
    const { GET } = await import('../api/seo');
    const r = await GET(new Request(`https://app.exemplo.com${caminho}`));
    return { html: await r.text(), cache: r.headers.get('cache-control') };
  };

  beforeEach(() => rpc.mockReset());

  it('mostra a peça e a agência, fora dos buscadores e do cache', async () => {
    const { html, cache } = await abrir(peca('https://midia.exemplo.com/a.png'));
    expect(html).toContain('Conteúdo de Padaria &amp; Cia');
    expect(html).toContain('content="Agência X"');
    expect(html).toContain('content="https://midia.exemplo.com/a.png"');
    expect(html).toContain('noindex, nofollow');
    expect(html).toMatch(/refresh" content="0; url=[^"]*\/aprovar\/abc"/);
    expect(cache).toContain('no-store');
  });

  it('usa a miniatura do Drive, e nenhuma figura para vídeo', async () => {
    const mini = encodeURIComponent('https://midia.exemplo.com/mini.jpg');
    expect((await abrir(peca(`drive://id?nome=a&miniatura=${mini}`))).html).toContain(
      'og:image" content="https://midia.exemplo.com/mini.jpg"'
    );
    expect((await abrir(peca('https://midia.exemplo.com/a.mp4'))).html).not.toContain('og:image');
  });

  it('link desativado continua fora dos buscadores', async () => {
    expect((await abrir(null)).html).toContain('noindex, nofollow');
  });

  it('as outras páginas seguem iguais', async () => {
    const { html, cache } = await abrir(null, '/');
    expect(html).toContain('index, follow');
    expect(cache).toContain('public');
  });
});
