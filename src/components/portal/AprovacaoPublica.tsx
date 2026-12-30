import React, { useEffect, useState } from 'react';
import {
  AlertCircle, Bookmark, CheckCircle2, Heart, Layers, Link2Off, MessageCircle, Send,
} from 'lucide-react';
import type { JobStatus } from '../../types';
import { Avatar } from '../common/Avatar';
import { Button } from '../ui/button';
import { GaleriaDaPeca, CriativoDeFeedEStory } from './MidiaDaPeca';
import { proporcaoDoCriativo } from '../../lib/formatos';
import { ehVideo, urlDeExibicao } from '../../lib/midiaDoDrive';
import { tokenDeAprovacao } from '../../lib/rotas';
import {
  carregarPecaPublica,
  proporcaoDoFeed,
  responderPecaPublica,
  type PecaPublica,
} from '../../lib/aprovacaoPublica';

/**
 * Uma peça, como ela vai aparecer no perfil, e a resposta do cliente.
 *
 * Sem menu, sem login e sem as outras peças: quem abre veio julgar **esta**. O
 * que há em volta da arte é só o que a rede também põe — quem publica e a
 * legenda. Nenhum número de curtida: a peça não foi publicada, e inventar um
 * aqui seria na frente do dono do perfil.
 *
 * Monta fora do `PostfyProvider` (ver `App.tsx`), então nada daqui pode usar
 * `usePostfy`.
 */

/** O que dizer quando a peça não está esperando resposta. */
const SITUACAO: Record<Exclude<JobStatus, 'for_approval'>, string> = {
  ideas: 'Esta é uma prévia. O conteúdo ainda não foi enviado para aprovação.',
  in_production: 'Esta é uma prévia. O conteúdo ainda não foi enviado para aprovação.',
  in_adjustment: 'Ajuste solicitado. A equipe está preparando a nova versão.',
  approved: 'Conteúdo aprovado.',
  scheduled: 'Conteúdo aprovado e agendado.',
  published: 'Este conteúdo já foi publicado.',
};

const Aviso: React.FC<{ titulo: string; texto: string; children?: React.ReactNode }> = ({
  titulo,
  texto,
  children,
}) => (
  <div className="h-dvh flex flex-col items-center justify-center gap-3 p-6 text-center bg-slate-50 dark:bg-slate-950">
    <Link2Off className="w-8 h-8 text-slate-400" />
    <h1 className="text-base font-bold text-slate-900 dark:text-white">{titulo}</h1>
    <p className="text-sm text-slate-500 dark:text-slate-400 max-w-sm">{texto}</p>
    {children}
  </div>
);

const CAMPO =
  'w-full text-base sm:text-sm px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white placeholder:text-slate-400 outline-hidden focus:ring-2 focus:ring-slate-400';

export const AprovacaoPublica: React.FC = () => {
  const token = tokenDeAprovacao(window.location.pathname) || '';

  const [peca, setPeca] = useState<PecaPublica | null>(null);
  const [estado, setEstado] = useState<'carregando' | 'pronto' | 'invalido' | 'falhou'>('carregando');
  const [tentativa, setTentativa] = useState(0);
  const [proporcao, setProporcao] = useState<number | null>(null);
  /** Qual resposta está sendo preenchida; nulo mostra os dois botões. */
  const [resposta, setResposta] = useState<'aprovar' | 'ajustar' | null>(null);
  const [nome, setNome] = useState('');
  const [feedback, setFeedback] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState('');
  /** A peça mudou enquanto a página estava aberta, e a nova já está na tela. */
  const [mudou, setMudou] = useState(false);

  useEffect(() => {
    let vivo = true;
    setEstado('carregando');
    carregarPecaPublica(token)
      .then((p) => {
        if (!vivo) return;
        setPeca(p);
        setEstado(p ? 'pronto' : 'invalido');
        if (p) document.title = `${p.cliente.nome} · ${p.titulo}`;
      })
      // Falha de rede não é link inválido: dizer "não existe" faria a pessoa
      // pedir outro link em vez de tentar de novo.
      .catch(() => vivo && setEstado('falhou'));
    return () => {
      vivo = false;
    };
  }, [token, tentativa]);

  // O endereço é a credencial: um buscador que o encontrasse o entregaria.
  useEffect(() => {
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex, nofollow';
    document.head.appendChild(meta);
    return () => meta.remove();
  }, []);

  const primeira = peca?.artes[0];
  const ehFeed = peca?.formato === 'feed' || peca?.formato === 'carousel';

  useEffect(() => {
    if (!ehFeed || !primeira || ehVideo(primeira)) return;
    const img = new Image();
    img.onload = () => setProporcao(proporcaoDoFeed(img.naturalWidth, img.naturalHeight));
    img.src = urlDeExibicao(primeira);
    return () => {
      img.onload = null;
    };
  }, [ehFeed, primeira]);

  if (estado === 'invalido') {
    return (
      <Aviso
        titulo="Este link não está mais disponível"
        texto="Ele pode ter sido desativado ou copiado pela metade. Peça um novo link a quem o enviou."
      />
    );
  }
  if (estado === 'falhou') {
    return (
      <Aviso titulo="Não foi possível abrir o conteúdo" texto="Confira sua conexão e tente de novo.">
        <Button variant="outline" size="lg" onClick={() => setTentativa((t) => t + 1)}>Tentar de novo</Button>
      </Aviso>
    );
  }
  if (!peca) {
    return (
      <div className="h-dvh flex items-center justify-center bg-slate-50 dark:bg-slate-950">
        <div className="w-8 h-8 rounded-full border-2 border-slate-200 dark:border-slate-800 border-t-slate-500 animate-spin" />
      </div>
    );
  }

  const podeEnviar =
    !enviando && nome.trim().length > 0 && (resposta === 'aprovar' || feedback.trim().length > 0);

  const enviar = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!podeEnviar) return;
    setEnviando(true);
    setErro('');
    try {
      const etapa = await responderPecaPublica(token, {
        aprovado: resposta === 'aprovar',
        nome: nome.trim(),
        revisao: peca.revisao,
        feedback: feedback.trim() || undefined,
      });
      // Só muda de estado com a resposta do banco, e para o que **ele** disse:
      // outra pessoa pode ter respondido enquanto esta escrevia.
      if (etapa === 'desatualizada') {
        // Nada foi gravado: a resposta era sobre outra versão. O texto do
        // ajuste fica, porque ele pode continuar valendo.
        const nova = await carregarPecaPublica(token);
        setPeca(nova);
        setMudou(true);
        if (!nova) setEstado('invalido');
      } else if (etapa) {
        setPeca({ ...peca, etapa });
        setMudou(false);
      } else setEstado('invalido');
      setResposta(null);
    } catch {
      setErro('Sua resposta não foi enviada. Confira sua conexão e tente de novo.');
    } finally {
      setEnviando(false);
    }
  };

  const temArte = peca.artes.length > 0 || peca.formato === 'feed_story';

  return (
    <div className="h-dvh flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white">
      <main className="flex-1 min-h-0 overflow-y-auto sm:py-6">
        <article className="w-full max-w-[470px] mx-auto bg-white dark:bg-slate-900 sm:rounded-2xl sm:border border-slate-200 dark:border-slate-800 overflow-hidden">
          <header className="flex items-center gap-2.5 p-3">
            <Avatar nome={peca.cliente.nome} url={peca.cliente.avatar} tamanho={32} />
            <h1 className="text-sm font-bold truncate">{peca.cliente.nome}</h1>
          </header>

          {peca.formato === 'feed_story' ? (
            <CriativoDeFeedEStory
              feed={peca.artes[0]}
              story={peca.artesDoStory[0]}
              copias={{ feed: peca.copias.feed[0], story: peca.copias.story[0] }}
              semBaixar
            />
          ) : temArte ? (
            <div
              className={`w-full bg-slate-900 overflow-hidden ${
                proporcao ? '' : proporcaoDoCriativo(peca.rede, peca.formato)
              }`}
              style={proporcao ? { aspectRatio: proporcao } : undefined}
            >
              <GaleriaDaPeca
                urls={peca.artes}
                copias={peca.copias.feed}
                rotulo="conteúdo"
                semBaixar
              />
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2 py-10 text-xs text-slate-400">
              <Layers className="w-7 h-7" />
              Este conteúdo ainda não tem arte.
            </div>
          )}

          {/* Desenho da rede, não controle: diz onde a arte acaba e a legenda
              começa, como no aplicativo. */}
          {ehFeed && peca.rede === 'instagram' && (
            <div aria-hidden className="flex items-center gap-4 px-3 pt-3">
              <Heart className="w-6 h-6" />
              <MessageCircle className="w-6 h-6" />
              <Send className="w-6 h-6" />
              <Bookmark className="w-6 h-6 ml-auto" />
            </div>
          )}

          {/* A legenda inteira, sem o "ver mais" da rede: quem aprova responde
              pelo texto todo. */}
          {peca.legenda.trim() && (
            <p className="p-3 text-sm leading-relaxed whitespace-pre-wrap break-words">
              <strong className="font-bold">{peca.cliente.nome}</strong> {peca.legenda}
            </p>
          )}
        </article>
      </main>

      {/* Fora da rolagem: a decisão fica à vista enquanto a arte passa. */}
      <footer className="shrink-0 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800">
        <div className="w-full max-w-[470px] mx-auto p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {mudou && peca.etapa === 'for_approval' && (
            <p role="alert" className="pb-2 text-xs font-semibold text-center text-amber-700 dark:text-amber-400">
              A equipe atualizou este conteúdo e sua resposta não foi enviada. Confira a nova versão acima e responda de novo.
            </p>
          )}
          {peca.etapa !== 'for_approval' ? (
            <p role="status" className="flex items-center justify-center gap-2 min-h-10 text-sm font-semibold text-center">
              {['approved', 'scheduled', 'published'].includes(peca.etapa) && (
                <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
              )}
              {SITUACAO[peca.etapa]}
            </p>
          ) : resposta === null ? (
            <div className="flex gap-2">
              <Button variant="outline" size="lg" className="flex-1" onClick={() => setResposta('ajustar')}>
                <AlertCircle className="w-4 h-4" />
                Pedir ajuste
              </Button>
              <Button variant="success" size="lg" className="flex-1" onClick={() => setResposta('aprovar')}>
                <CheckCircle2 className="w-4 h-4" />
                Aprovar
              </Button>
            </div>
          ) : (
            <form onSubmit={enviar} className="space-y-2">
              {resposta === 'ajustar' && (
                <textarea
                  value={feedback}
                  onChange={(e) => setFeedback(e.target.value)}
                  aria-label="O que precisa ser ajustado?"
                  placeholder="O que precisa ser ajustado?"
                  rows={3}
                  maxLength={2000}
                  autoFocus
                  className={`${CAMPO} resize-none`}
                />
              )}
              <input
                value={nome}
                onChange={(e) => setNome(e.target.value)}
                aria-label="Seu nome"
                placeholder="Seu nome"
                autoComplete="name"
                maxLength={80}
                autoFocus={resposta === 'aprovar'}
                className={CAMPO}
              />
              {erro && (
                <p role="alert" className="text-xs font-semibold text-rose-600 dark:text-rose-400">{erro}</p>
              )}
              <div className="flex gap-2">
                <Button type="button" variant="ghost" size="lg" disabled={enviando} onClick={() => { setResposta(null); setErro(''); }}>
                  Voltar
                </Button>
                <Button
                  type="submit"
                  variant={resposta === 'aprovar' ? 'success' : 'primary'}
                  size="lg"
                  // Neutro no pedido de ajuste: sem a agência carregada, a cor
                  // primária seria a do Orquesia, diante do cliente dela.
                  className={`flex-1 ${
                    resposta === 'ajustar'
                      ? 'bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:hover:bg-slate-200 dark:text-slate-900'
                      : ''
                  }`}
                  disabled={!podeEnviar}
                >
                  {enviando ? 'Enviando...' : resposta === 'aprovar' ? 'Confirmar aprovação' : 'Enviar pedido de ajuste'}
                </Button>
              </div>
            </form>
          )}
        </div>
      </footer>
    </div>
  );
};
