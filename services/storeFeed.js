// ============================================================================
//  services/storeFeed.js — the public storefront feed.
//
//  GET /api/store/stock and /api/store/fabric-types are read by the CUSTOMER
//  WEBSITE, not by the internal app, and they are unauthenticated (gated only
//  by an optional STORE_STOCK_API_KEY). They were nearly lost in the SQL port:
//  the differential test only calls endpoints someone remembered to list, and
//  nobody had listed these — the gap surfaced only when a `computeOnHand`
//  helper turned up in a file that was supposed to be plain CRUD.
//
//  The maths is lifted here VERBATIM and takes its three inputs as plain
//  arrays, so the Mongo route and the PostgreSQL route run exactly the same
//  code over rows from their own datastore. Reimplementing it as SQL would
//  have meant two versions of a stock calculation that money depends on.
// ============================================================================

export function publicKeyOk(req, res) {
  const requiredKey = process.env.STORE_STOCK_API_KEY;
  if (!requiredKey) return true;
  const given = req.get('x-api-key') || req.query.key;
  if (given !== requiredKey) {
    res.status(401).json({ error: 'Invalid API key' });
    return false;
  }
  return true;
}

// Meters a stock-in record contributes (mirrors the app's stockInMeters()):
// unit=rolls → Σ(length×qty)+extraMeters; unit=meters → qty; legacy → lines if any, else qty.
export function stockInMeters(r) {
  const lineSum = (r.rollLines || []).reduce(
    (s, ln) => s + (Number(ln.length) || 0) * (Number(ln.qty) || 0),
    0,
  );
  const extra = Number(r.extraMeters) || 0;
  const linesPlusExtra = lineSum + extra;
  if (r.unit === 'rolls') return linesPlusExtra;
  if (r.unit === 'meters') return Number(r.qty) || 0;
  return linesPlusExtra > 0 ? linesPlusExtra : Number(r.qty) || 0;
}

// Variant grouping key (mirrors the app's keyFor()).
export function keyFor(r) {
  const ft = (r.stockFabricType || r.fabricType || '(none)').trim() || '(none)';
  if (r.designId === 'remainder') return { key: `r:remainder::${ft}`, kind: 'remainder', ft };
  if (r.fabricState === 'printed' && r.designId && r.designId !== 'mix')
    return { key: `d:${r.designId}::${ft}`, kind: 'design', ft };
  if (r.fabricState === 'dyed' && r.hexColor)
    return { key: `c:${r.hexColor.toLowerCase()}::${ft}`, kind: 'color', ft };
  return { key: `f:${ft}`, kind: 'fabric', ft };
}

// `imageUrl` is required by the storefront: without it a design has no
// picture to show. (Kept from the hotfix made directly on the server.)
export function computeOnHand({ stockIns, sales, designs }) {
  const designById = {};
  for (const d of designs) designById[d.id] = d;

  const groups = {};
  function ensure(r, kind, key, ft) {
    if (!groups[key]) {
      const d = kind === 'design' && r.designId ? designById[r.designId] : null;
      groups[key] = {
        kind,
        designId: kind === 'design' ? r.designId : undefined,
        designNumber: d?.designNumber,
        designName: d?.name,
        imageUrl: d?.imageUrl || null,
        hexColor: kind === 'color' ? r.hexColor : undefined,
        colorName: kind === 'color' ? r.colorName : undefined,
        fabricType: ft,
        unit: r.unit || 'meters',
        inQty: 0,
        outQty: 0,
        rollsByLength: {},
        looseMeters: 0,
      };
    } else if (kind === 'color' && r.colorName) {
      groups[key].colorName = r.colorName;
    }
    return groups[key];
  }
  function applyRollLines(row, lines, sign) {
    if (!Array.isArray(lines)) return;
    for (const ln of lines) {
      const len = Number(ln.length) || 0;
      const qty = Number(ln.qty) || 0;
      if (qty <= 0) continue;
      if (len === 0) row.looseMeters += sign * qty;
      else row.rollsByLength[len] = (row.rollsByLength[len] || 0) + sign * qty;
    }
  }

  // ----- Stock-in adds -----
  for (const r of stockIns) {
    const { key, kind, ft } = keyFor(r);
    const row = ensure(r, kind, key, ft);
    const meters = stockInMeters(r);
    row.inQty += meters;
    row.looseMeters += Number(r.extraMeters) || 0;
    if (r.unit === 'meters') row.looseMeters += Number(r.qty) || 0;
    applyRollLines(row, r.rollLines, 1);
  }

  // ----- Sales subtract (v5 per-line variant, else legacy single-variant) -----
  for (const s of sales) {
    const lines = s.rollLines || [];
    const perLine = lines.some((ln) => ln.designId || ln.hexColor || ln.fabricType);
    if (perLine) {
      for (const ln of lines) {
        const synthetic = {
          fabricState: ln.designId ? 'printed' : 'dyed',
          designId: ln.designId,
          hexColor: ln.hexColor,
          colorName: ln.colorName,
          stockFabricType: ln.fabricType || s.stockFabricType,
          fabricType: ln.fabricType || s.fabricType,
        };
        const { key, kind, ft } = keyFor(synthetic);
        const row = ensure(synthetic, kind, key, ft);
        const lenN = Number(ln.length) || 0;
        const qtyN = Number(ln.qty) || 0;
        if (lenN > 0 && qtyN > 0) {
          row.rollsByLength[lenN] = (row.rollsByLength[lenN] || 0) - qtyN;
          row.outQty += lenN * qtyN;
        } else if (lenN === 0 && qtyN > 0) {
          row.looseMeters -= qtyN;
          row.outQty += qtyN;
        }
      }
    } else {
      const { key, kind, ft } = keyFor(s);
      const row = ensure(s, kind, key, ft);
      const legacyLines = s.rollLines || [];
      let legacyMeters = 0;
      for (const ln of legacyLines) {
        const lenN = Number(ln.length) || 0;
        const qtyN = Number(ln.qty) || 0;
        if (qtyN <= 0) continue;
        legacyMeters += lenN === 0 ? qtyN : lenN * qtyN;
      }
      row.outQty += legacyMeters > 0 ? legacyMeters : Number(s.qty) || 0;
      applyRollLines(row, legacyLines, -1);
    }
  }

  // ----- Shape the public payload: on-hand > 0 only -----
  return Object.values(groups)
    .map((g) => {
      const onHandMeters = Math.round((g.inQty - g.outQty) * 100) / 100;
      const rolls = Object.entries(g.rollsByLength)
        .map(([length, qty]) => ({ length: Number(length), qty: Number(qty) }))
        .filter((x) => x.qty > 0)
        .sort((a, b) => a.length - b.length);
      const label =
        g.kind === 'design'
          ? [g.designNumber, g.designName].filter(Boolean).join(' — ') || 'Design'
          : g.kind === 'color'
            ? g.colorName || g.hexColor || 'Color'
            : g.kind === 'remainder'
              ? 'Mixed remainder'
              : g.fabricType;
      return {
        kind: g.kind,
        label,
        designNumber: g.designNumber,
        designName: g.designName,
        imageUrl: g.imageUrl || null,
        hexColor: g.hexColor,
        colorName: g.colorName,
        fabricType: g.fabricType,
        unit: g.unit,
        onHandMeters,
        looseMeters: Math.round(g.looseMeters * 100) / 100,
        rolls,
      };
    })
    .filter((g) => g.onHandMeters > 0)
    .sort((a, b) => b.onHandMeters - a.onHandMeters);
}
