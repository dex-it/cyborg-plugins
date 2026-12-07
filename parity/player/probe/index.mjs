// Потребитель `cyborg.sessions` проигрывателя: копит события контракта, как их видит чужой плагин. В поставку не входит, свой хост - чтобы пережить перезапуск остальных.
export default {
  activate(ctx) {
    const events = [];
    let subscription;
    const join = async () => {
      subscription?.dispose();
      subscription = await ctx.contracts.get('cyborg.sessions', 1)?.onChange((event) => void events.push(event));
    };
    ctx.contracts.onChange('cyborg.sessions', () => void join().catch((error) => ctx.log(String(error), 'warn')));
    void join().catch((error) => ctx.log(String(error), 'warn'));
    ctx.commands.register('parity-probe.events', () => events);
  },
};
