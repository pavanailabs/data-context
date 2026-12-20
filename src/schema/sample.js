/**
 * Demo dataset: an e-commerce/payments schema written as a sequence of migrations, plus the
 * Jira work items that explain why each change happened.
 *
 * The "Load demo" flow creates the work items first, then substitutes their real keys
 * (e.g. KAN-12) for the {{ISSUE:name}} placeholders in the migrations below, so the
 * links work on whichever site the app is installed on.
 */

const DEMO_ISSUES = [
  {
    ref: 'payments',
    done: true,
    type: 'story',
    summary: 'Store card payments in a dedicated payments table',
    body: 'Split payment state out of `orders` into a new `payments` table. Each payment belongs to one order via payments.order_id. Amounts are stored in payments.amount_cents (minor units).',
    labels: ['data-context-demo'],
  },
  {
    ref: 'refunds',
    done: true,
    type: 'story',
    summary: 'Capture refund reason for chargeback disputes',
    body: 'Finance needs a reason on every refund to win chargeback disputes. Add payments.refund_reason and a `refunds` table keyed by payment_id.',
    labels: ['data-context-demo'],
  },
  {
    ref: 'revenue',
    done: true,
    type: 'task',
    summary: 'Daily revenue dashboard for Finance',
    body: 'Build the `daily_revenue` materialized view on top of orders and payments.amount_cents for the Finance dashboard. Only captured payments count.',
    labels: ['data-context-demo'],
  },
  {
    ref: 'incident',
    done: true,
    type: 'bug',
    summary: 'INCIDENT: checkout failing because orders.customer_id was NULL for guest checkouts',
    body: 'Sev-2 incident. Guest checkout wrote orders with a NULL orders.customer_id, which broke the payments join in daily_revenue and the order confirmation emails. Hotfix: make orders.customer_id NOT NULL and create a guest customer instead.',
    labels: ['data-context-demo', 'incident'],
  },
  {
    ref: 'inflight-amount',
    type: 'story',
    summary: 'Migrate payments.amount_cents from integer to bigint',
    body: 'Large B2B invoices overflow 32-bit integers. Change the type of payments.amount_cents to bigint. Watch out for daily_revenue and the refunds reconciliation job.',
    labels: ['data-context-demo'],
  },
  {
    ref: 'inflight-name',
    type: 'story',
    summary: 'Drop legacy column customers.full_name',
    body: 'We now store first_name and last_name. Remove customers.full_name once the CRM export stops reading it.',
    labels: ['data-context-demo'],
  },
  {
    ref: 'incident-refunds',
    done: true,
    type: 'bug',
    summary: 'INCIDENT: revenue dashboard double-counted partial refunds',
    body: 'daily_revenue summed payments.amount_cents without subtracting refunds.amount_cents, so revenue was overstated for 3 days. Root cause: refunds table was not joined in the view.',
    labels: ['data-context-demo', 'incident'],
  },
];

const DEMO_MIGRATIONS = `
-- file: 001_init.sql
-- owner: Commerce Platform team
CREATE TABLE customers (
  id          BIGINT PRIMARY KEY,
  email       VARCHAR(255) NOT NULL UNIQUE,
  full_name   TEXT,
  first_name  TEXT,
  last_name   TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- owner: Commerce Platform team
CREATE TABLE orders (
  id           BIGINT PRIMARY KEY,
  customer_id  BIGINT REFERENCES customers(id),
  status       VARCHAR(20) NOT NULL DEFAULT 'pending',
  total_cents  INTEGER NOT NULL,
  currency     CHAR(3) NOT NULL DEFAULT 'USD',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- owner: Commerce Platform team
CREATE TABLE order_items (
  id                BIGINT PRIMARY KEY,
  order_id          BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  sku               VARCHAR(64) NOT NULL,
  quantity          INTEGER NOT NULL,
  unit_price_cents  INTEGER NOT NULL
);
CREATE INDEX idx_orders_customer ON orders (customer_id);

-- file: 002_payments.sql
-- owner: Payments team
-- {{ISSUE:payments}}
CREATE TABLE payments (
  id            BIGINT PRIMARY KEY,
  order_id      BIGINT NOT NULL,
  provider      VARCHAR(32) NOT NULL,
  amount_cents  INTEGER NOT NULL,
  status        VARCHAR(20) NOT NULL,
  captured_at   TIMESTAMPTZ,
  CONSTRAINT fk_payments_order FOREIGN KEY (order_id) REFERENCES orders (id)
);
COMMENT ON COLUMN payments.amount_cents IS 'Always in minor units of orders.currency';

-- file: 003_refunds.sql
-- {{ISSUE:refunds}} refunds need a reason for chargeback disputes
ALTER TABLE payments ADD COLUMN refund_reason TEXT;

-- {{ISSUE:refunds}}
-- owner: Payments team
CREATE TABLE refunds (
  id            BIGINT PRIMARY KEY,
  payment_id    BIGINT NOT NULL REFERENCES payments(id),
  amount_cents  INTEGER NOT NULL,
  reason        TEXT,
  created_at    TIMESTAMPTZ DEFAULT now()
);

-- file: 004_reporting.sql
-- owner: Data & Analytics team
-- {{ISSUE:revenue}}
CREATE MATERIALIZED VIEW daily_revenue AS
  SELECT date_trunc('day', o.created_at) AS day,
         sum(p.amount_cents) AS revenue_cents
  FROM orders o
  JOIN payments p ON p.order_id = o.id
  WHERE p.status = 'captured'
  GROUP BY 1;

-- file: 005_guest_checkout_hotfix.sql
-- {{ISSUE:incident}} hotfix after the checkout outage
ALTER TABLE orders ALTER COLUMN customer_id SET NOT NULL;
CREATE INDEX CONCURRENTLY idx_payments_order ON payments (order_id);
`;

/**
 * The proposal the demo attaches to "Migrate payments.amount_cents from integer to bigint".
 * It is the naive version on purpose: Postgres refuses it while the materialized view
 * daily_revenue reads the column, so the panel shows the review catching a real failure.
 */
const DEMO_PROPOSAL_REF = 'inflight-amount';
const DEMO_PROPOSAL_SQL = `-- file: 006_payments_amount_bigint.sql
-- {{ISSUE:inflight-amount}} large B2B invoices overflow 32-bit integers
ALTER TABLE payments ALTER COLUMN amount_cents TYPE BIGINT;
`;

/** The corrected version of the proposal above (drop the view, alter, recreate it). It reviews with no errors. */
const DEMO_FIXED_PROPOSAL_SQL = `-- file: 006_payments_amount_bigint.sql
-- {{ISSUE:inflight-amount}} daily_revenue reads amount_cents, and Postgres refuses ALTER TYPE while it exists
DROP MATERIALIZED VIEW daily_revenue;

-- {{ISSUE:inflight-amount}} large B2B invoices overflow 32-bit integers
ALTER TABLE payments ALTER COLUMN amount_cents TYPE BIGINT;

-- {{ISSUE:inflight-amount}} recreate the revenue view (CREATE populates it)
CREATE MATERIALIZED VIEW daily_revenue AS
  SELECT date_trunc('day', o.created_at) AS day,
         sum(p.amount_cents) AS revenue_cents
  FROM orders o
  JOIN payments p ON p.order_id = o.id
  WHERE p.status = 'captured'
  GROUP BY 1;
`;

/** Replace {{ISSUE:ref}} placeholders with real issue keys (or drop them if missing). */
function render(template, keyByRef) {
  return template.replace(/\{\{ISSUE:([\w-]+)\}\}/g, (_, ref) => keyByRef[ref] || '');
}

function renderMigrations(keyByRef) {
  return render(DEMO_MIGRATIONS, keyByRef);
}

function renderProposal(keyByRef, template = DEMO_PROPOSAL_SQL) {
  return render(template, keyByRef);
}

module.exports = { DEMO_ISSUES, DEMO_MIGRATIONS, DEMO_PROPOSAL_REF, DEMO_PROPOSAL_SQL, DEMO_FIXED_PROPOSAL_SQL, renderMigrations, renderProposal };
