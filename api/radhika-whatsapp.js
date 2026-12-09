const { handleRequest } = require('../radhika-whatsapp/server');
module.exports = (req, res) => {
  const query = new URL(req.url, 'http://localhost').search;
  req.url = '/webhook' + query;
  return handleRequest(req, res);
};
