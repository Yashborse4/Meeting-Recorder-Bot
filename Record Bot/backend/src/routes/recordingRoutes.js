/**
 * backend/src/routes/recordingRoutes.js
 * Routing for manual recording sessions and media asset operations
 */

const express = require('express');
const router = express.Router();
const recordingController = require('../controllers/recordingController');

router.post('/record/start', recordingController.startRecording);
router.post('/record/resume', recordingController.resumeRecording);
router.post('/record/stop', recordingController.stopRecording);
router.get('/recording/live-frame', recordingController.getLiveFrame);
router.get('/recording/controls', recordingController.getLiveControls);
router.post('/recording/action', recordingController.performLiveAction);
router.get('/recordings', recordingController.listRecordings);
router.post('/recordings/merge', recordingController.mergeRecordings);
router.delete('/recordings/:filename', recordingController.deleteRecording);
router.get('/logs', recordingController.getRecentLogs);

module.exports = router;
