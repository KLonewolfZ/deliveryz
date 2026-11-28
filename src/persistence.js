// Write-through persistence: every dispatcher event saves the records it touched.
// Writes are synchronous, so when an HTTP handler returns, its changes are already on disk.

export function attachStore(dispatcher, store) {
  const d = dispatcher;
  // During shutdown, sockets closing after the database closed still produce events (e.g. a rider
  // going offline). Those are live status only, never money or orders in progress; skip them.
  const on = (event, fn) => d.on(event, (...args) => { if (!store.closed) fn(...args); });
  on('order:update', ({ id }) => {
    const o = d.orders.get(id);
    if (!o) return;
    store.transaction(() => {
      store.saveOrder(o);
      const p = d.payments.forOrder(id); if (p) store.savePayment(p);
      const j = o.jobId && d.jobs.get(o.jobId); if (j && j.status !== 'DISSOLVED') store.saveJob(j);
    });
  });
  on('job:update', ({ id, status }) => {
    // A dissolved job is only a failed attempt to find a rider; the orders were already put back.
    // Keeping it would add a row every retry while riders are short.
    if (status === 'DISSOLVED') return store.deleteJob(id);
    const j = d.jobs.get(id); if (j) store.saveJob(j);
  });
  on('payment:update', (p) => (p.kind === 'topup' ? store.saveTopup(p) : store.savePayment(p)));
  on('rating', ({ orderId }) => { const r = d.ratings.get(orderId); if (r) store.saveRating(r); });
  on('merchant:update', ({ key }) => { const m = d.merchants.get(key); if (m) store.saveMerchant(m); });
  on('rider:update', ({ id }) => { const s = d.riderStats(id); if (s) store.saveRider(s); });
}
