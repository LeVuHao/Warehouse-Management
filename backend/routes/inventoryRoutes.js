const express = require('express');
const router = express.Router();
const inventoryController = require('../controllers/inventoryController');
const { authenticateToken, requireAdmin } = require('../middlewares/auth');

router.use(authenticateToken);

router.get('/', inventoryController.getInventory);
router.get('/next-import-code', inventoryController.getNextImportCode);
router.get('/next-export-code', inventoryController.getNextExportCode);
router.get('/dashboard', inventoryController.getDashboard);
router.get('/alerts', inventoryController.getAlerts);
router.post('/alerts/dispose', requireAdmin, inventoryController.disposeLot);
router.post('/alerts/send-email', requireAdmin, inventoryController.sendLowStockEmail);
router.get('/alerts/ai-liquidation', requireAdmin, inventoryController.getAiLiquidationAdvice);
router.get('/stats', inventoryController.getStats);
router.get('/lots/:productId', inventoryController.getProductLots);
router.patch('/lots/:detailId/expiry', requireAdmin, inventoryController.updateLotExpiry);
router.get('/returnable-products', inventoryController.getReturnableProducts);
router.get('/bell-notifications', inventoryController.getBellNotifications);
router.get('/replenishments/suggestions', inventoryController.getReplenishmentSuggestions);
router.get('/replenishments/ai-suggest', requireAdmin, inventoryController.getAiReplenishmentSuggestions);
router.get('/forecast/risk-48h', inventoryController.get48hRiskProducts);
router.get('/forecast/runout', inventoryController.getRunoutForecast);
router.get('/forecast/backtest', inventoryController.getForecastBacktest);
router.post('/ai-autonomous/run', requireAdmin, inventoryController.runAutonomousDecisions);
router.get('/ai-autonomous/logs', inventoryController.getAutonomousLogs);
router.post('/ai-feedback', inventoryController.postAiFeedback);
router.get('/ai-feedback/stats', inventoryController.getAiFeedbackStatistics);

module.exports = router;
