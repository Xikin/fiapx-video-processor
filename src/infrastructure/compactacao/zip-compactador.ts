import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import type { Compactador, ConteudoEmFluxo } from '../../domain/portas/processamento';

/**
 * Gera o zip em streaming, sem carregar os frames na memória. PNG já é
 * comprimido, então os arquivos entram sem compressão (`compress: false`):
 * o zip fica do mesmo tamanho e sai bem mais rápido.
 *
 * Os frames entram com `addFile`, e não com `addReadStream`: o yazl abre cada
 * arquivo só na vez dele, então um vídeo de 1 h (3600 frames) usa um descritor
 * por vez, em vez de 3600 abertos juntos (EMFILE com o limite padrão de 1024).
 * De quebra, o tamanho de cada entrada fica conhecido de antemão.
 *
 * O zip não é gravado em disco: quem chama lê o fluxo (o envio ao S3) enquanto
 * ele é produzido. Isso corta pela metade o espaço temporário de cada vídeo
 * (frames + zip do mesmo tamanho viravam o dobro) e sobrepõe compactação e envio.
 */
export class ZipCompactador implements Compactador {
  async compactar(pasta: string, sinal?: AbortSignal): Promise<ConteudoEmFluxo> {
    sinal?.throwIfAborted();
    const entradas = await readdir(pasta, { withFileTypes: true });
    const arquivos = entradas
      .filter((e) => e.isFile()) // ignora subpastas e links simbólicos
      .map((e) => e.name)
      .sort();

    const zip = new ZipFile();
    // Saída própria, e não `zip.outputStream` direto: assim dá para encerrá-la com
    // o erro certo, e o `pipeline` repassa o encerramento ao yazl nos dois sentidos.
    const saida = new PassThrough();

    // O yazl informa falha de leitura (arquivo sumiu, disco com erro) com um
    // 'error' no próprio ZipFile, que nenhum stream observa. Sem ouvinte, esse
    // 'error' viraria exceção não tratada e derrubaria o worker inteiro, com todos
    // os vídeos em andamento. Aqui ele encerra a saída com o erro, e quem lê o zip
    // (o envio ao S3) falha só este vídeo.
    // `on` (e não `once`): um segundo 'error' sem ouvinte também derrubaria o processo.
    let falhou = false;
    zip.on('error', (erro: Error) => {
      if (falhou) return; // só o primeiro erro importa
      falhou = true;
      saida.destroy(erro);
    });

    // Cancelado (prazo esgotado, envio desistiu): para de ler os frames e fecha o
    // arquivo aberto, mesmo que ninguém termine de consumir a saída.
    const cancelar = () => saida.destroy(sinal?.reason instanceof Error ? sinal.reason : undefined);
    sinal?.addEventListener('abort', cancelar, { once: true });
    saida.once('close', () => sinal?.removeEventListener('abort', cancelar));

    for (const nome of arquivos) zip.addFile(path.join(pasta, nome), nome, { compress: false });
    zip.end();

    // O erro do `pipeline` já chega a quem lê pela própria `saida` (destruída junto);
    // aqui só se evita a rejeição sem tratamento.
    pipeline(zip.outputStream, saida).catch(() => {});
    return saida;
  }
}
