import { supabase } from './supabase';
import type { JobFormat, JobPlatform, JobStatus } from '../types';

/**
 * O link público de uma peça, dos dois lados.
 *
 * Tudo passa por RPC: `links_de_aprovacao` não tem política nenhuma, e quem
 * abre o link não tem sessão. Ver a migração `link_publico_de_aprovacao`.
 */

export interface PecaPublica {
  titulo: string;
  legenda: string;
  rede: JobPlatform;
  formato: JobFormat;
  etapa: JobStatus;
  /** O que está na tela, resumido pelo banco. Volta junto com a resposta. */
  revisao: string;
  artes: string[];
  artesDoStory: string[];
  copias: { feed: string[]; story: string[] };
  cliente: { nome: string; avatar: string };
  agencia: { nome: string; logo: string };
}

/** Nulo quando o link não existe ou foi desativado. Falha de rede lança. */
export const carregarPecaPublica = async (token: string): Promise<PecaPublica | null> => {
  const { data, error } = await supabase.rpc('aprovacao_publica', { p_token: token });
  if (error) throw new Error(error.message);
  if (!data) return null;

  const { artes_do_story, ...resto } = data as any;
  return { ...resto, artesDoStory: artes_do_story };
};

/**
 * Devolve a etapa em que a peça **ficou**, ou nulo se o link não vale mais.
 * `desatualizada`: a peça mudou depois de aberta, e nada foi gravado.
 */
export const responderPecaPublica = async (
  token: string,
  resposta: { aprovado: boolean; nome: string; revisao: string; feedback?: string }
): Promise<JobStatus | 'desatualizada' | null> => {
  const { data, error } = await supabase.rpc('responder_aprovacao_publica', {
    p_token: token,
    p_aprovado: resposta.aprovado,
    p_nome: resposta.nome,
    p_revisao: resposta.revisao,
    p_feedback: resposta.feedback ?? null,
  });
  if (error) throw new Error(error.message);
  return (data as JobStatus | 'desatualizada') ?? null;
};

export const linkDeAprovacao = async (jobId: string): Promise<string | null> => {
  const { data, error } = await supabase.rpc('link_de_aprovacao', { p_job_id: jobId });
  if (error) throw new Error(error.message);
  return (data as string) ?? null;
};

export const criarLinkDeAprovacao = async (jobId: string): Promise<string> => {
  const { data, error } = await supabase.rpc('criar_link_de_aprovacao', { p_job_id: jobId });
  if (error) throw new Error(error.message);
  return data as string;
};

export const desativarLinkDeAprovacao = async (jobId: string): Promise<void> => {
  const { error } = await supabase.rpc('desativar_link_de_aprovacao', { p_job_id: jobId });
  if (error) throw new Error(error.message);
};

/**
 * A proporção do quadro, tirada da primeira arte.
 *
 * É assim que o Instagram faz: a primeira página define o quadro e as outras
 * são cortadas nele. O feed aceita de 3:4 a 1,91:1; fora disso ele corta, e a
 * página corta junto — mostrar a arte inteira prometeria o que não vai ao ar.
 */
export const proporcaoDoFeed = (largura: number, altura: number): number | null =>
  largura > 0 && altura > 0 ? Math.min(1.91, Math.max(3 / 4, largura / altura)) : null;
