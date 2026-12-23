const express = require('express');
const router = express.Router();
const advancedController = require('../controllers/advancedController');

router.post('/webhook/recording', advancedController.receiveWebhook);
router.get('/webhook/status', advancedController.getWebhookState);
router.post('/recordings/:filename/summary', advancedController.generateSummary);
router.post('/recordings/:filename/process', advancedController.runPostProcess);
router.post('/calendar/import', advancedController.importCalendar);
router.get('/system/health', advancedController.getSystemHealth);
router.post('/system/cleanup', advancedController.runCleanup);

module.exports = router;
