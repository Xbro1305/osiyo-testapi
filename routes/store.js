import express from 'express';
import StoreSale from '../models/StoreSale.js';
import StorePayment from '../models/StorePayment.js';
import StoreStockIn from '../models/StoreStockIn.js';
import Design from '../models/Design.js';
import ConfigLists from '../models/ConfigLists.js';
import { authenticate } from '../middleware/auth.js';
import {
  parseListQuery,
  buildProjection,
  respondList,
} from '../middleware/pagination.js';
// The storefront maths lives in a service so this route and its PostgreSQL
// twin run the same code — see services/storeFeed.js.
import { computeOnHand, publicKeyOk } from '../services/storeFeed.js';

// Three parallel sub-routers under /api/store/{sales,payments,stockin}.
// All use the same CRUD pattern with pagination; we factor that into a small helper.

function crudRouter(Model, name) {
  const r = express.Router();
  r.use(authenticate);

  r.get('/', async (req, res) => {
    try {
      const q = parseListQuery(req);
      const projection = buildProjection(q.fields);

      let query = Model.find().sort({ date: -1 });
      if (projection) query = query.select(projection);

      if (q.paginated) {
        const [items, total] = await Promise.all([
          query.skip(q.offset).limit(q.limit).lean(),
          Model.countDocuments(),
        ]);
        return respondList(res, items, total, q);
      }
      const items = await query.lean();
      return respondList(res, items, items.length, q);
    } catch (err) {
      console.error(`Get ${name} error:`, err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  r.post('/', async (req, res) => {
    try {
      const { id } = req.body || {};
      if (!id) return res.status(400).json({ error: 'id is required' });
      const result = await Model.findOneAndUpdate({ id }, req.body, { upsert: true, new: true }).lean();
      res.json(result);
    } catch (err) {
      console.error(`Save ${name} error:`, err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  r.delete('/:id', async (req, res) => {
    try {
      await Model.deleteOne({ id: req.params.id });
      res.json({ success: true });
    } catch (err) {
      console.error(`Delete ${name} error:`, err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  return r;
}

// ============================================================================
//  PUBLIC read-only on-hand stock  —  GET /api/store/stock
//
//  For the customer-facing website. Returns the Local Market Store's current
//  on-hand stock (what's available to sell), aggregated exactly like the app's
//  "Current Stock" screen: stock-in meters minus sold meters, grouped per
//  variant (printed design / dyed color / plain fabric / mixed remainder) and
//  split by stock fabric type. Only rows with on-hand > 0 are returned.
//
//  Read-only: no create/update/delete here. Optionally protected by an API
//  key — set STORE_STOCK_API_KEY in the backend env and the client site must
//  send it as the `x-api-key` header (or ?key=). If the env var is unset the
//  endpoint is open (fine for a public catalogue; set the key if stock levels
//  are commercially sensitive). CORS is already handled globally in server.js.
// ============================================================================

// Optional API-key gate shared by the public store endpoints. Returns true if
// the request may proceed; otherwise sends a 401 and returns false. When
// STORE_STOCK_API_KEY is unset the endpoints are open.
const router = express.Router();

// Public read-only stock feed for the customer site.
router.get('/stock', async (req, res) => {
  try {
    if (!publicKeyOk(req, res)) return;
    const [stockIns, sales, designs] = await Promise.all([
      StoreStockIn.find().lean(),
      StoreSale.find().lean(),
      Design.find().select('id designNumber name imageUrl').lean(),
    ]);
    const items = computeOnHand({ stockIns, sales, designs });
    res.set('Cache-Control', 'public, max-age=60'); // 1-min CDN/browser cache
    res.json({
      updatedAt: new Date().toISOString(),
      count: items.length,
      items,
    });
  } catch (err) {
    console.error('Public store stock error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ============================================================================
//  PUBLIC read-only fabric types + prices  —  GET /api/store/fabric-types
//
//  Returns the `stockFabricType` list from Lists so the customer site can show
//  prices. v4 entries are { name, cost }; legacy string entries are normalised
//  to { name, cost: null }. `cost` is the per-meter figure stored in the app.
//  Same optional API-key gate as /stock.
// ============================================================================
router.get('/fabric-types', async (req, res) => {
  try {
    if (!publicKeyOk(req, res)) return;
    const config = await ConfigLists.findOne().sort({ createdAt: -1 }).lean();
    const raw = (config && config.data && config.data.stockFabricType) || [];
    const items = (Array.isArray(raw) ? raw : []).map((x) =>
      typeof x === 'string'
        ? { name: x, cost: null }
        : { name: x?.name ?? '', cost: x?.cost ?? null },
    );
    res.set('Cache-Control', 'public, max-age=60');
    res.json({
      updatedAt: new Date().toISOString(),
      count: items.length,
      stockFabricType: items,
    });
  } catch (err) {
    console.error('Public fabric-types error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.use('/sales', crudRouter(StoreSale, 'store-sale'));
router.use('/payments', crudRouter(StorePayment, 'store-payment'));
router.use('/stockin', crudRouter(StoreStockIn, 'store-stockin'));

export default router;
