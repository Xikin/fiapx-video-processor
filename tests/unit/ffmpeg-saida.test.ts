import { describe, expect, it } from 'vitest';
import { VideoInvalidoError } from '../../src/domain/erros';
import { erroDaSaida, type SaidaDoFfmpeg } from '../../src/infrastructure/frames/ffmpeg-extrator';

const OPCOES = { tempoLimiteMs: 1_000, maximoDePixels: 100 };
const saida = (parcial: Partial<SaidaDoFfmpeg>): SaidaDoFfmpeg => ({
  codigo: 0,
  sinal: null,
  stderr: '',
  estourouTempo: false,
  ...parcial,
});

describe('erroDaSaida', () => {
  it('saída 0 sem nada no stderr é sucesso', () => {
    expect(erroDaSaida(saida({}), OPCOES)).toBeNull();
  });

  describe('defeitos do vídeo: VideoInvalidoError, sem retentativa', () => {
    it.each([
      ['código diferente de 0', saida({ codigo: 1, stderr: 'moov atom not found' }), /corrompido/],
      ['passou do tempo', saida({ codigo: null, sinal: 'SIGKILL', estourouTempo: true }), /tempo/],
      [
        'resolução acima do limite, mesmo saindo com 0',
        saida({ stderr: 'Picture size 9000x9000 exceeds specified max pixel count 100' }),
        /resolução/,
      ],
    ])('%s', (_nome, fim, motivo) => {
      const erro = erroDaSaida(fim, OPCOES);
      expect(erro).toBeInstanceOf(VideoInvalidoError);
      expect((erro as VideoInvalidoError).motivoParaUsuario).toMatch(motivo);
    });
  });

  describe('problemas do ambiente: Error comum, que vai para retentativa', () => {
    it.each([
      ['disco cheio', saida({ codigo: 1, stderr: 'frame_0042.png: No space left on device' })],
      ['sem memória', saida({ codigo: 1, stderr: 'Cannot allocate memory' })],
      ['descritores esgotados', saida({ codigo: 1, stderr: 'Too many open files' })],
      ['morto pelo OOM killer', saida({ codigo: null, sinal: 'SIGKILL' })],
      ['morto no encerramento do pod', saida({ codigo: null, sinal: 'SIGTERM' })],
    ])('%s', (_nome, fim) => {
      const erro = erroDaSaida(fim, OPCOES);
      expect(erro).toBeInstanceOf(Error);
      // Antes, todos estes viravam "arquivo corrompido" e o vídeo falhava de vez.
      expect(erro).not.toBeInstanceOf(VideoInvalidoError);
    });
  });
});
