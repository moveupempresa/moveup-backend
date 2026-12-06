const express = require('express');
const {
  createTemplate,
  getMyTemplates,
  deleteTemplate,
} = require('../controllers/eventTemplateController');
const requireAuth = require('../middleware/requireAuth');
const userRateLimit = require('../middleware/userRateLimit');

const router = express.Router();

router.use(requireAuth);

router.post('/', userRateLimit, createTemplate);
router.get('/', getMyTemplates);
router.delete('/:templateId', userRateLimit, deleteTemplate);

module.exports = router;
