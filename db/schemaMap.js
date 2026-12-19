// ============================================================================
//  db/schemaMap.js — how a SQL row maps back to the JSON the API has always
//  returned.
//
//  THE CONTRACT THIS FILE DEFENDS
//  ──────────────────────────────
//  The frontend is a 30,000-line file we are deliberately not touching as part
//  of the datastore migration. So the SQL routes must emit the SAME JSON the
//  Mongoose routes did — same key names, same value types, same ordering of
//  list results. This file is the single description of that mapping; the
//  routes are generic machinery driven by it.
//
//  TWO THINGS THAT LOOK WRONG BUT ARE NOT
//  ──────────────────────────────────────
//  1. `createdAt` is not one thing. For designs/machines/users it is Mongo's
//     own timestamp (a Date). For programs and customers the application
//     writes its OWN `createdAt` as a "YYYY-MM-DD" string — the Mongoose
//     schema declares it as String, which beats `timestamps: true`. The
//     frontend sorts programs on it with localeCompare and prints it raw, so
//     these have to come from `created_at_client`, not from the row's
//     timestamp. See `clientCreatedAt` below.
//
//  2. `_id` and `__v` are NOT emitted. Every Mongo route returned them via
//     .lean(), so they are technically part of the old response — but the
//     frontend never reads either (checked: zero references outside two stale
//     comments, and design references are stored as the client `id`, not the
//     ObjectId). Reproducing them in SQL would mean inventing values. The
//     differential test whitelists exactly these two keys and nothing else.
// ============================================================================

// A field whose SQL value is NULL is omitted from the response, because in
// Mongo an unset field is absent rather than null. Columns listed in
// `alwaysEmit` are the exception: the Mongoose schema gave them an explicit
// default, so the document really did carry them.

// SORTING TEXT: `COLLATE "C"`, NOT the database default.
//
// Mongo compares strings by their UTF-8 BYTES. Postgres uses the database's
// locale collation, which for en_US.UTF-8 interleaves scripts and ignores
// case — so a machine list that Mongo returned as
//     "CALENDERING MACHINE", ... , "Газапал"
// came back from Postgres starting with "Газапал". Same rows, different
// order, and every screen that shows a sorted list would have shifted on the
// day of the cutover. `COLLATE "C"` is byte order, which is what Mongo did.
//
// Only text sorts need it. Date-string columns are ASCII, so their order is
// the same under either collation, and timestamp columns are not text at all.

export const COLLECTIONS = {
  users: {
    table: 'users',
    columns: {
      id: 'id',
      name: 'name',
      login: 'login',
      role: 'role',
      department_id: 'departmentId',
      station_id: 'stationId',
      allowed_departments: 'allowedDepartments',
      allowed_pages: 'allowedPages',
      active: 'active',
    },
    // passcode is a bcrypt hash and is stripped from every response, exactly
    // as routes/users.js does with .select('-passcode').
    neverSelect: ['passcode'],
    // allowedDepartments / allowedPages are deliberately NOT listed: a NULL
    // column means the document never carried the key, and Mongo omitted it
    // from the response rather than sending an empty array.
    alwaysEmit: ['departmentId', 'stationId', 'active'],
    sort: 'name COLLATE "C" ASC',
    timestamps: true,
  },

  designs: {
    table: 'designs',
    columns: {
      id: 'id',
      design_number: 'designNumber',
      name: 'name',
      image_url: 'imageUrl',
      image_data: 'imageData',
      notes: 'notes',
    },
    sort: 'created_at DESC',
    timestamps: true,
  },

  machines: {
    table: 'machines',
    columns: {
      id: 'id',
      name: 'name',
      model: 'model',
      specs: 'specs',
      purchase_date: 'purchaseDate',
      notes: 'notes',
    },
    sort: 'name COLLATE "C" ASC',
    timestamps: true,
  },

  programs: {
    table: 'programs',
    columns: {
      id: 'id',
      name: 'name',
      program_type: 'programType',
      status: 'status',
      lines: 'lines',
      notes: 'notes',
    },
    jsonColumns: ['lines'],
    alwaysEmit: ['programType', 'status', 'lines', 'notes'],
    // See note 1 at the top: this is a client-written date string, and the
    // frontend both sorts and displays it.
    clientCreatedAt: 'created_at_client',
    sort: 'created_at_client DESC',
    timestamps: true,
  },

  customers: {
    table: 'customers',
    columns: {
      id: 'id',
      code: 'code',
      name: 'name',
      type: 'type',
      phone: 'phone',
      address: 'address',
      notes: 'notes',
    },
    clientCreatedAt: 'created_at_client',
    sort: 'name COLLATE "C" ASC',
    timestamps: true,
  },

  store_stockins: {
    table: 'store_stockins',
    columns: {
      id: 'id',
      date: 'date',
      source: 'source',
      lot_number: 'lotNumber',
      unit: 'unit',
      fabric_type: 'fabricType',
      stock_fabric_type: 'stockFabricType',
      fabric_state: 'fabricState',
      design_id: 'designId',
      hex_color: 'hexColor',
      color_name: 'colorName',
      roll_lines: 'rollLines',
      extra_meters: 'extraMeters',
      qty: 'qty',
      cost_per_meter: 'costPerMeter',
      cost_price: 'costPrice',
      notes: 'notes',
      operator: 'operator',
    },
    jsonColumns: ['roll_lines'],
    alwaysEmit: ['rollLines', 'extraMeters', 'qty', 'costPerMeter', 'costPrice'],
    sort: 'date DESC',
    timestamps: true,
  },

  store_sales: {
    table: 'store_sales',
    columns: {
      id: 'id',
      date: 'date',
      customer_id: 'customerId',
      fabric_type: 'fabricType',
      stock_fabric_type: 'stockFabricType',
      fabric_state: 'fabricState',
      design_id: 'designId',
      hex_color: 'hexColor',
      color_name: 'colorName',
      qty: 'qty',
      unit: 'unit',
      unit_price: 'unitPrice',
      total_amount: 'totalAmount',
      paid_amount: 'paidAmount',
      payment_method: 'paymentMethod',
      invoice_number: 'invoiceNumber',
      roll_lines: 'rollLines',
      extra_meters: 'extraMeters',
      discounts_by_fabric: 'discountsByFabric',
      notes: 'notes',
      operator: 'operator',
    },
    jsonColumns: ['roll_lines', 'discounts_by_fabric'],
    alwaysEmit: ['qty', 'unitPrice', 'totalAmount', 'paidAmount', 'rollLines',
      'extraMeters', 'discountsByFabric'],
    sort: 'date DESC',
    timestamps: true,
  },

  store_payments: {
    table: 'store_payments',
    columns: {
      id: 'id',
      date: 'date',
      customer_id: 'customerId',
      amount: 'amount',
    },
    alwaysEmit: ['amount'],
    sort: 'date DESC',
    timestamps: true,
  },

  cash_tx: {
    table: 'cash_tx',
    columns: {
      id: 'id',
      owner_id: 'ownerId',
      date: 'date',
      direction: 'direction',
      category: 'category',
      note: 'note',
      sum: 'sum',
      usd: 'usd',
      card: 'card',
      operator: 'operator',
    },
    alwaysEmit: ['direction', 'category', 'note', 'sum', 'usd', 'card', 'operator'],
    // The cash book's createdAt is the client's Date.now() NUMBER, used only
    // as a sort tiebreaker. It is not a date string like programs'.
    clientCreatedAt: 'created_at_client',
    sort: 'date DESC',
    // NOT `timestamps: true`. The CashTx model is declared { strict: false }
    // with no timestamps option, so Mongo never returned updatedAt for these
    // rows and the response must not grow one.
    timestamps: false,
    ownerScoped: true,
  },

  trash: {
    table: 'trash',
    columns: {
      id: 'id',
      type: 'type',
      record_id: 'recordId',
      item: 'item',
      deleted_at: 'deletedAt',
      deleted_by: 'deletedBy',
    },
    jsonColumns: ['item'],
    alwaysEmit: ['deletedBy'],
    sort: 'deleted_at DESC',
    timestamps: true,
  },
};

// The six QC collections share one table, discriminated by `kind`. Their
// documents are schemaless (strict:false in Mongoose), so the whole body lives
// in `data` and there is nothing to map field by field.
export const QC_KINDS = {
  defcode: 'defcode',
  deflog: 'deflog',
  fishbone: 'fishbone',
  fivewhy: 'fivewhy',
  pfmea: 'pfmea',
  eightd: 'eightd',
};

// Station keys accepted by /api/records/:stationKey. Kept identical to the
// Mongo route's set — including the four that have never been written to —
// so a client that posts to one does not start getting 400s after the switch.
export const VALID_STATION_KEYS = new Set([
  'gray_store', 'gray_out',
  'input', 'bleach', 'dyeing', 'batching',
  'printing', 'curing', 'finishing', 'calendering', 'folding',
  'dispatch_in', 'dispatch_out',
  'ombor_in', 'ombor_out',
  'maintenance', 'breakdown', 'dailycheck',
  // Weaving → warehouse: the movement ledger and its three directories.
  'weave_wh_ops', 'weave_wh_goods', 'weave_wh_partners', 'weave_wh_stores',
  // Weaving → production: one row per weaver per loom per day.
  'weave_prod',
  // Weaving → warehouse: one row per roll taken off a loom.
  'weave_wh_rolls',
]);

// Per-station free-text search whitelist. Same list as routes/records.js.
export const SEARCHABLE_FIELDS = {
  gray_store:  ['grayStoreNo', 'source', 'fabricType', 'supplier'],
  gray_out:    ['source', 'destination', 'fabricType'],
  input:       ['batchNo', 'source', 'fabricType'],
  bleach:      ['batchNo', 'fabricType', 'machine'],
  dyeing:      ['batchNo', 'dyeingNo', 'fabricType', 'color'],
  batching:    ['batchNo', 'fabricType', 'machine'],
  printing:    ['printNo', 'designNumber', 'fabricType', 'machine'],
  curing:      ['printNo', 'designNumber'],
  finishing:   ['printNo', 'designNumber', 'machine'],
  calendering: ['printNo', 'designNumber', 'machine'],
  folding:     ['printNo', 'designNumber', 'machine'],
  dispatch_in: ['printNo', 'designNumber'],
  dispatch_out:['printNo', 'designNumber', 'destination', 'driver'],
  ombor_in:    ['designNumber', 'source', 'fabricType'],
  ombor_out:   ['designNumber', 'destination', 'driver', 'sentBy', 'fabricType'],
  maintenance: ['machine', 'stationId', 'reason'],
  breakdown:   ['machine', 'stationId', 'type', 'cause'],
  dailycheck:  ['machine', 'stationId', 'result'],
  weave_wh_ops:      ['docNum', 'notes', 'operator'],
  weave_wh_goods:    ['code', 'name'],
  weave_wh_partners: ['code', 'name', 'address', 'phone'],
  weave_wh_stores:   ['code', 'name', 'person'],
  weave_prod:        ['tabel', 'article', 'grade', 'notes'],
  weave_wh_rolls:    ['tabel', 'article', 'notes'],
};

// Equality filters accepted on /records. A whitelist, so a client cannot
// filter on arbitrary keys.
export const RECORD_DIRECT_FIELDS = [
  'shift', 'fabricType', 'designNumber', 'batchNo',
  'printNo', 'dyeingNo', 'completion',
];

export default { COLLECTIONS, QC_KINDS, VALID_STATION_KEYS, SEARCHABLE_FIELDS, RECORD_DIRECT_FIELDS };
