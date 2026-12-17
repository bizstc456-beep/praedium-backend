// Feature modules added in batch 5. Each registers its own routes on the
// Express app; shared helpers from server.js come in through ctx.
module.exports = function registerFeatures(app, ctx) {
  require('./listings')(app, ctx);
  require('./inspections')(app, ctx);
  require('./mileage')(app, ctx);
  require('./assistant')(app, ctx);
  require('./owners')(app, ctx);
  require('./team')(app, ctx);
  require('./accounting')(app, ctx);
  require('./partners')(app, ctx);
};
