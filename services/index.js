// GetHome Services - on-demand moving, cleaning and fumigation marketplace.
// Mounted from index.js with one line. Everything lives in svc_* tables (migrations/2026_12_gethome_services.sql)
// and /api/services/* routes; no existing GetHome route or table is changed.
const createCore = require('./core');
const mountRoutes = require('./routes');
const mountAdmin = require('./admin');
const createIdentity = require('./identity');
const createAuth = require('../middleware/auth');

module.exports = function mountServices(app, db, hooks) {
  const core = createCore(db, hooks);
  mountRoutes(app, db, core);
  const identity = createIdentity(app, db, core, hooks, createAuth(db));
  mountAdmin(app, db, core, identity);
  // Expire unanswered offers, widen the search, auto-confirm finished jobs.
  const timer = setInterval(core.sweep, 60 * 1000);
  if (timer.unref) timer.unref();
  return {
    core: core,
    identity: identity,
    // Called from the existing Flutterwave webhook once it has verified the transaction with Flutterwave.
    handlePaymentWebhook: function (verified) { return core.handlePayment(verified); },
    handleTransferWebhook: function (data) { return core.handleTransfer(data); },
  };
};
