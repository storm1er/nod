import type { MessagingTransport } from '../../ports/messaging.ts';

export function combineMessagingTransports(
  ...transports: MessagingTransport[]
): MessagingTransport {
  const forChannel = (id: string) =>
    transports.findLast((transport) => transport.channels.some((channel) => channel.id === id));
  return {
    get channels() {
      return [
        ...new Map(
          transports.flatMap((transport) =>
            transport.channels.map((channel) => [channel.id, channel] as const),
          ),
        ).values(),
      ];
    },
    onInput(listener) {
      for (const transport of transports) transport.onInput?.(listener);
    },
    link(request) {
      forChannel(request.channelId)?.link?.(request);
    },
    async poll(accept, pair, react, approve, interact) {
      const results = await Promise.allSettled(
        transports.map((transport) => transport.poll?.(accept, pair, react, approve, interact)),
      );
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    },
    async receive(input) {
      return (
        (await forChannel(input.channelId)?.receive(input)) ?? {
          status: 404,
          body: { error: 'Channel is not configured.' },
        }
      );
    },
    async post(input) {
      const transport = forChannel(input.channelId);
      if (!transport) throw new Error('Channel is not configured.');
      return transport.post(input);
    },
    async react(input) {
      return (await forChannel(input.channelId)?.react?.(input)) ?? 'unsupported';
    },
    async presence(input) {
      await forChannel(input.channelId)?.presence?.(input);
    },
    async progress(input) {
      const transport = forChannel(input.channelId);
      if (!transport?.progress) throw new Error('Channel progress is unavailable.');
      await transport.progress(input);
    },
    async pairing(channelId = 'whatsapp') {
      const transport = forChannel(channelId);
      if (!transport?.pairing) throw new Error('QR pairing is unavailable.');
      return transport.pairing(channelId);
    },
    async unlink(channelId) {
      await forChannel(channelId)?.unlink?.(channelId);
    },
    async register(input) {
      const transport = forChannel(input.channelId);
      if (!transport?.register) throw new Error('Channel registration is unavailable.');
      return transport.register(input);
    },
    async verifyAccount(input) {
      const transport = forChannel(input.channelId);
      if (!transport?.verifyAccount) throw new Error('Channel verification is unavailable.');
      return transport.verifyAccount(input);
    },
    async claim(input) {
      const transport = forChannel(input.channelId);
      if (!transport?.claim) throw new Error('Sender confirmation is unavailable.');
      return transport.claim(input);
    },
    async createGroup(input) {
      const transport = forChannel(input.channelId);
      if (!transport?.createGroup) throw new Error('Group creation is unavailable.');
      return transport.createGroup(input);
    },
    adoptGroups(input) {
      forChannel(input.channelId)?.adoptGroups?.(input);
    },
    async cancelPairing(pairingId, restart, channelId = 'whatsapp') {
      return (await forChannel(channelId)?.cancelPairing?.(pairingId, restart, channelId)) ?? false;
    },
    async close() {
      const results = await Promise.allSettled(transports.map((transport) => transport.close()));
      if (results.some((result) => result.status === 'rejected'))
        throw new Error('A channel could not close.');
    },
  };
}
