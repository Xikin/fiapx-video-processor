export interface PublicadorDeMensagens {
  publicar(
    routingKey: string,
    mensagem: { id: string; tipo: string; videoId: string },
  ): Promise<void>;
}
