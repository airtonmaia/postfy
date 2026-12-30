import React, { useState } from 'react';
import { AlertCircle, Download, Layers, Play } from 'lucide-react';
import { Tabs, TabsList, TabsTrigger } from '../ui/tabs';
import { urlDeExibicao, videoParaTocar, idDeVideoNoDrive } from '../../lib/midiaDoDrive';
import { baixarArquivo } from '../../lib/baixar';
import {
  Carousel,
  CarouselContent,
  CarouselItem,
  CarouselPrevious,
  CarouselNext,
  CarouselDots,
} from '../ui/carousel';

/*
  A arte da peça, como o cliente a vê.

  Morava dentro de `ClientPortalView`. Saiu quando a página pública de
  aprovação passou a mostrar a mesma arte: o player certo para cada tipo de
  mídia é a decisão que uma segunda cópia esqueceria primeiro.
*/

/** Os dois enquadramentos de "Feed + Story", na ordem em que a peça sai. */
const QUADROS_DO_CRIATIVO = [
  { chave: 'feed', rotulo: 'Feed', proporcao: 'aspect-[4/5]' },
  { chave: 'story', rotulo: 'Story', proporcao: 'aspect-[9/16]' },
] as const;

type QuadroDoCriativo = (typeof QUADROS_DO_CRIATIVO)[number]['chave'];

/**
 * As duas artes de "Feed + Story", uma aba para cada.
 *
 * O cliente aprova **o que vai ao ar**, e em feed+story vai ao ar duas coisas:
 * a arte 4:5 do feed e a 9:16 do story. Mostrar só a primeira faria ele
 * aprovar metade da peça sem saber — e a metade que ele não viu é a que sai
 * vertical, que é onde o corte errado aparece.
 *
 * **Elas eram lado a lado, e a decisão foi revista.** Metade da largura do
 * card para cada uma dá duas miniaturas de ~200px numa tela onde o que se
 * julga é a arte; o seletor é o mesmo da Prévia da agência (Feed/Story), e a
 * aba não esconde a segunda arte — ela a **nomeia**, no mesmo lugar onde a
 * agência está acostumada a alternar. A omissão que a versão lado a lado
 * evitava continua evitada: as duas abas estão sempre à vista, e a que está
 * sem arte diz isso antes de ser aberta.
 *
 * Três coisas que não são detalhe:
 *
 * - **A arte ocupa a largura inteira do card, na proporção dela.** A primeira
 *   versão com abas fixou a altura do bloco (`aspect-[9/8]`, a mesma que o par
 *   lado a lado ocupava) e centralizou a arte dentro, para a grade não refluir
 *   ao trocar de aba. Em tela isso virou uma faixa preta dos dois lados de
 *   cada card, e o custo real ficou do lado errado: quem abre esta tela vem
 *   **julgar a arte**, e ela estava menor e emoldurada para poupar um
 *   reajuste de altura que acontece só quando alguém clica na aba. Agora o
 *   quadro é o da aba — 4:5 no feed, 9:16 no story —, a imagem preenche o
 *   card e a linha se reajusta quando a aba muda. O corte continua honesto:
 *   `object-cover` na proporção que a rede vai usar.
 * - **O seletor fica embaixo da arte, nunca por cima dela.** A manchete da
 *   peça mora no rodapé do criativo (é onde ela está em toda arte que passou
 *   por aqui), e um controle flutuando ali cobriria justamente o texto que o
 *   cliente precisa ler para aprovar. Ele desceu para a faixa branca do card,
 *   que é o que permite a arte ir de borda a borda.
 * - **A aba sem arte avisa antes de ser aberta.** Sem o sinal, o cliente
 *   aprovaria vendo só o feed sem nunca saber que o story ficou vazio — que
 *   é o desfecho que a versão lado a lado existia para impedir, e o único
 *   que a aba poderia reintroduzir.
 */
/**
 * A capa com o play por cima, e o vídeo só depois do clique.
 *
 * **A capa é a arte que o cliente veio julgar**, e o player nativo com
 * `poster` a entregava escondida atrás de uma barra de controles cinza —
 * quando entregava: em parte dos navegadores o botão central só aparece
 * depois do primeiro toque, e o card ficava indistinguível de uma imagem
 * parada. Quem abre o portal para aprovar um Reels não adivinha que há um
 * vídeo ali.
 *
 * Então o `<video>` **não é montado antes do clique**. Isso resolve o
 * afordance e uma segunda coisa que só aparece com uso: uma lista de
 * aprovações com cinco vídeos abriria cinco conexões de `preload` ao mesmo
 * tempo, no celular de alguém.
 *
 * Depois do clique ele toca sozinho — a pessoa acabou de pedir isso.
 */
/**
 * O player do Google, montado direto.
 *
 * **Sem capa nossa por cima, e isso é a decisão.** Havia duas camadas: o
 * nosso play abria o player do Drive, que pedia o play dele — dois cliques
 * para uma coisa só, e o segundo parecendo que o primeiro não funcionou.
 *
 * O player do Drive já mostra um quadro do vídeo e o próprio botão, então a
 * capa que desenhávamos só adiava o que ele faz melhor: ele **transcodifica**
 * e escolhe a resolução pela conexão, que é o motivo de ele estar aqui.
 *
 * `loading="lazy"` porque uma lista de aprovações tem vários cards: sem ele,
 * abrir a aba montaria o player de todos de uma vez. Assim só o que está à
 * vista carrega — e o que carrega é a casca do player, não o vídeo.
 */
/**
 * O botão de baixar a arte, por cima dela.
 *
 * O cliente aprova, e depois quer o arquivo — para o site, para uma
 * impressão, para guardar. Sem o botão o caminho era pedir à agência por
 * WhatsApp, que é trabalho para os dois lados por causa de um arquivo que
 * já está na tela.
 *
 * **Por cima e no canto**, não abaixo: a arte ocupa o card inteiro, e um
 * botão fora dela empurraria a legenda e os botões de decisão para baixo da
 * dobra — e a decisão é o que a tela existe para receber.
 *
 * **No canto inferior direito**, porque o superior já é da etiqueta de
 * versão: os dois ali disputavam o mesmo espaço, e num card estreito o botão
 * cobria o `v1` — a informação que diz ao cliente que a peça mudou desde a
 * última vez que ele olhou.
 *
 * Fica visível sempre, e não só no `hover`: no celular não há `hover`, e é
 * no celular que o cliente aprova.
 */
const BotaoBaixar: React.FC<{ url: string }> = ({ url }) => (
  <button
    type="button"
    onClick={(e) => {
      // A arte inteira costuma ser clicável (abre a prévia, troca o quadro).
      // Sem isto, baixar também dispararia o que estiver por baixo.
      e.stopPropagation();
      e.preventDefault();
      void baixarArquivo(url);
    }}
    title="Baixar este arquivo"
    aria-label="Baixar este arquivo"
    className="absolute bottom-2 right-2 z-10 w-8 h-8 rounded-lg bg-black/55 hover:bg-black/75 text-white flex items-center justify-center backdrop-blur-xs transition-colors"
  >
    <Download className="w-4 h-4" />
  </button>
);

const PlayerDoDrive: React.FC<{ id: string; rotulo: string }> = ({ id, rotulo }) => (
  <iframe
    src={`https://drive.google.com/file/d/${id}/preview`}
    title={`Vídeo do ${rotulo}`}
    allow="autoplay; fullscreen"
    allowFullScreen
    loading="lazy"
    className="w-full h-full border-0"
  />
);

const VideoComCapa: React.FC<{
  src: string;
  capa?: string;
  rotulo: string;
}> = ({ src, capa, rotulo }) => {
  const [tocando, setTocando] = useState(false);

  if (tocando) {
    return (
      <video
        src={src}
        poster={capa || undefined}
        controls
        autoPlay
        playsInline
        className="w-full h-full object-cover"
      />
    );
  }

  return (
    <button
      type="button"
      onClick={() => setTocando(true)}
      aria-label={`Assistir ao vídeo do ${rotulo}`}
      className="group relative block w-full h-full"
    >
      {capa ? (
        <img src={capa} alt={`Arte do ${rotulo}`} className="w-full h-full object-cover" />
      ) : (
        <span className="absolute inset-0 bg-slate-900" />
      )}

      {/* Escurece de leve para o play ter contraste sobre qualquer arte —
          a nossa não sabe o que vem na capa do cliente. */}
      <span className="absolute inset-0 bg-black/25 group-hover:bg-black/35 transition-colors" />

      <span className="absolute inset-0 flex items-center justify-center">
        <span className="w-16 h-16 rounded-full bg-white/95 text-slate-900 flex items-center justify-center shadow-lg group-hover:scale-105 transition-transform">
          <Play className="w-7 h-7 ml-1" fill="currentColor" />
        </span>
      </span>
    </button>
  );
};

/**
 * Uma arte da peça: o player certo para o que ela é, com o botão de baixar.
 *
 * As três formas moram aqui porque a escolha entre elas é a mesma em toda
 * tela do portal — o card de aprovação, a prévia do calendário, os dois
 * quadros de feed+story. Repetir o ternário em cada uma é como uma delas
 * fica sem o player do Drive, ou sem o botão de baixar.
 */
const MidiaDaPeca: React.FC<{
  url: string;
  copia?: string;
  rotulo: string;
  semBaixar?: boolean;
}> = ({ url, copia, rotulo, semBaixar }) => {
  const idNoDrive = idDeVideoNoDrive(url);
  const video = videoParaTocar(url, copia);

  return (
    <div className="relative w-full h-full">
      {idNoDrive ? (
        <PlayerDoDrive id={idNoDrive} rotulo={rotulo} />
      ) : video ? (
        <VideoComCapa src={video} capa={urlDeExibicao(url) || undefined} rotulo={rotulo} />
      ) : (
        <img
          src={urlDeExibicao(url)}
          alt={`Arte do ${rotulo}`}
          className="w-full h-full object-cover"
        />
      )}

      {!semBaixar && <BotaoBaixar url={url} />}
    </div>
  );
};

/**
 * As páginas da peça, com o arraste para ver as demais.
 *
 * **O portal mostrava só a primeira.** Um carrossel de cinco páginas era
 * aprovado com uma vista — e as outras quatro iam ao ar sem ninguém ter
 * olhado, que é exatamente o que esta tela existe para impedir.
 *
 * Com uma arte só, nada de carrossel: setas e bolinhas sobre uma imagem
 * única são ruído, e sugerem uma página que não existe.
 */
export const GaleriaDaPeca: React.FC<{
  urls: string[];
  copias?: string[];
  rotulo: string;
  /** Na página pública de uma peça só: lá a tela é a arte, sem ferramentas. */
  semBaixar?: boolean;
}> = ({ urls, copias, rotulo, semBaixar }) => {
  if (!urls.length) return null;
  if (urls.length === 1) {
    return <MidiaDaPeca url={urls[0]} copia={copias?.[0]} rotulo={rotulo} semBaixar={semBaixar} />;
  }

  return (
    <Carousel className="w-full h-full">
      <CarouselContent className="h-full">
        {urls.map((url, i) => (
          <CarouselItem key={`${url}-${i}`} className="h-full">
            <MidiaDaPeca url={url} copia={copias?.[i]} rotulo={rotulo} semBaixar={semBaixar} />
          </CarouselItem>
        ))}
      </CarouselContent>

      <CarouselPrevious />
      <CarouselNext />
      <CarouselDots />
    </Carousel>
  );
};

export const CriativoDeFeedEStory: React.FC<{
  feed?: string;
  story?: string;
  /**
   * A cópia no R2 de cada quadro, quando a arte mora no Google Drive.
   *
   * É ela que **toca** aqui: o portal é anônimo e nenhum endereço do Google
   * abre sem login. Sem ela, resta a miniatura — que basta para uma arte e
   * não basta para um Reels, onde o movimento e o áudio são metade da peça.
   */
  copias?: { feed?: string; story?: string };
  semBaixar?: boolean;
}> = ({ feed, story, copias, semBaixar }) => {
  const [quadro, setQuadro] = useState<QuadroDoCriativo>('feed');
  const arteDoQuadro: Record<QuadroDoCriativo, string | undefined> = { feed, story };
  const emTela = QUADROS_DO_CRIATIVO.find((q) => q.chave === quadro) ?? QUADROS_DO_CRIATIVO[0];
  const url = arteDoQuadro[emTela.chave];

  /**
   * Dois irmãos, não um bloco: a arte vai de borda a borda e o seletor fica
   * na faixa branca do card, embaixo dela. Envolvê-los num container só
   * obrigaria a escolher entre emoldurar a arte e cobrir a manchete dela.
   *
   * **E a arte ocupa a largura inteira, na proporção dela — nos dois lugares.**
   *
   * Havia um segundo encaixe, `caber`, para a prévia que abre em modal: lá a
   * arte era ajustada a uma altura fixa, e a largura sobrava dos dois lados em
   * tarja escura. O motivo escrito era que o story a 9:16 na largura do
   * diálogo passaria de 800px e empurraria a legenda e os botões de decisão
   * para fora da tela — e isso deixou de ser verdade quando a modal passou a
   * rolar a arte junto com o texto, com a barra de decisão fora da rolagem.
   *
   * O custo do encaixe ficava do lado errado, que é a mesma conclusão a que
   * este arquivo já tinha chegado no card de aprovação: quem abre esta tela
   * vem **julgar a arte**, e ela estava menor e emoldurada para poupar uma
   * rolagem.
   */
  const arte = (
    <div className={`w-full ${emTela.proporcao} overflow-hidden bg-slate-900`}>
      {url ? (
        <MidiaDaPeca
          url={url}
          copia={copias?.[emTela.chave]}
          rotulo={emTela.rotulo}
          semBaixar={semBaixar}
        />
      ) : (
        <div className="w-full h-full flex flex-col items-center justify-center gap-1.5 text-slate-400 text-[11px] text-center px-2">
          <Layers className="w-6 h-6" />
          {/* Diz qual das duas falta, com nome: "Preview do Criativo"
              não distinguiria a que está pendente. */}
          <span>Sem arte de {emTela.rotulo}</span>
        </div>
      )}
    </div>
  );

  return (
    <>
      {arte}

      <div className="flex justify-center py-2 shrink-0 bg-white dark:bg-slate-900 border-b border-slate-100 dark:border-slate-800">
        <Tabs value={quadro} onValueChange={(v) => setQuadro(v as QuadroDoCriativo)}>
          <TabsList aparencia="segmentado">
            {QUADROS_DO_CRIATIVO.map(({ chave, rotulo }) => (
              <TabsTrigger key={chave} value={chave}>
                {rotulo}
                {!arteDoQuadro[chave] && (
                  <AlertCircle className="w-3 h-3 text-amber-500" aria-label="sem arte" />
                )}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
    </>
  );
};
