import { describe, expect, it } from 'vitest';
import { MensagemInvalidaError } from '../../src/domain/mensageria/contratos';
import {
  contextoDaEntrega,
  destinoDaFalha,
  resumoDoErro,
} from '../../src/infrastructure/mensageria/politica-de-retentativa';

const MAX = 3;

describe('contextoDaEntrega', () => {
  it.each([
    [{}, { tentativa: 0, ultimaTentativa: false, tentativasEsgotadas: false }],
    [{ 'x-tentativas': 1 }, { tentativa: 1, ultimaTentativa: false, tentativasEsgotadas: false }],
    [{ 'x-tentativas': 2 }, { tentativa: 2, ultimaTentativa: true, tentativasEsgotadas: false }],
  ])('falhas tratadas pelo worker: %j → %j', (cabecalhos, esperado) => {
    expect(contextoDaEntrega(cabecalhos, MAX)).toEqual(esperado);
  });

  it('soma as quedas que só o broker viu (x-delivery-count da fila quorum)', () => {
    expect(contextoDaEntrega({ 'x-delivery-count': 1 }, MAX)).toMatchObject({ tentativa: 1 });
    expect(contextoDaEntrega({ 'x-tentativas': 1, 'x-delivery-count': 1 }, MAX)).toMatchObject({
      tentativa: 2,
      ultimaTentativa: true,
      tentativasEsgotadas: false,
    });
  });

  it('um vídeo que derruba o pod esgota as tentativas, em vez de voltar para sempre', () => {
    expect(contextoDaEntrega({ 'x-delivery-count': 3 }, MAX)).toEqual({
      tentativa: 3,
      ultimaTentativa: true,
      tentativasEsgotadas: true,
    });
  });

  it('cabeçalhos inválidos contam como 0', () => {
    const contexto = contextoDaEntrega({ 'x-tentativas': 'abc', 'x-delivery-count': -1 }, MAX);
    expect(contexto.tentativa).toBe(0);
  });
});

describe('destinoDaFalha', () => {
  it('mensagem fora do contrato vai direto para a DLQ, mesmo na primeira tentativa', () => {
    const erro = new MensagemInvalidaError('fora do contrato');
    expect(destinoDaFalha(erro, { ultimaTentativa: false })).toBe('mortas');
  });

  it('erro comum vai para a retentativa enquanto houver tentativas', () => {
    expect(destinoDaFalha(new Error('S3 fora'), { ultimaTentativa: false })).toBe('retentativa');
    expect(destinoDaFalha(new Error('S3 fora'), { ultimaTentativa: true })).toBe('mortas');
  });

  it('SyntaxError de um bug no tratamento não é tratado como mensagem inválida', () => {
    // Antes, qualquer SyntaxError ia direto para a DLQ; o JSON ilegível agora vira
    // MensagemInvalidaError no ponto do parse, e o resto segue a regra comum.
    expect(destinoDaFalha(new SyntaxError('bug'), { ultimaTentativa: false })).toBe('retentativa');
  });
});

describe('resumoDoErro', () => {
  it('guarda só a primeira linha, com o tipo do erro', () => {
    const erro = new Error('ffmpeg saiu com 1\n/tmp/fiapx-abc/video: detalhe interno');
    expect(resumoDoErro(erro)).toBe('Error: ffmpeg saiu com 1');
  });

  it('corta em 200 caracteres', () => {
    expect(resumoDoErro(new Error('x'.repeat(1_000)))).toHaveLength(200);
  });

  it('aceita o que não é Error', () => {
    expect(resumoDoErro('texto solto')).toBe('texto solto');
  });
});
