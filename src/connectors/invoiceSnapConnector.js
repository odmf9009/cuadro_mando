const { Pool } = require('pg');

// Este conector es especifico de Invoice Snap porque es el unico proyecto
// con Postgres (Prisma) y el unico que hoy guarda suscripciones reales
// (tabla "subscriptions") y compras de creditos con precio (tabla
// "credit_purchases"). El pago real hoy es via Stripe (web) -> el monto NO
// esta en la tabla "subscriptions" (RevenueCat no reporta precio), asi que
// el ingreso por plan se saca del payload crudo de "webhook_events"
// (evento "checkout.session.completed" de Stripe, que si trae el precio).
const pools = new Map();

function getPool(uri) {
  if (pools.has(uri)) return pools.get(uri);
  const pool = new Pool({ connectionString: uri, max: 5, connectionTimeoutMillis: 5000 });
  pools.set(uri, pool);
  return pool;
}

// "provider" es quien proceso el cobro; se normaliza a un origen comun que
// entiende la UI (apple | google | web | other) para pintar cada cifra en la
// tarjeta de su tienda. Valores reales hoy: app_store, google_play, stripe, manual.
const SOURCE_BY_PROVIDER = { app_store: 'apple', google_play: 'google', stripe: 'web' };
const sourceOf = (provider) => SOURCE_BY_PROVIDER[provider] || 'other';

function rowsToCountMap(rows, keyField) {
  const map = {};
  for (const row of rows) map[row[keyField] || 'desconocido'] = Number(row.count);
  return map;
}

// Etiquetas de plan para el listado. Honestidad del dato: un plan de pago solo
// se muestra sin matiz si hay una suscripción activa REAL (environment 'live');
// si solo hay suscripciones de prueba o ninguna activa, la etiqueta lo dice.
const PLAN_LABELS = { PREMIUM: 'Premium', BUSINESS: 'Business' };

function planLabel(row) {
  if (row.plan === 'FREE') return 'Gratis';
  const name = PLAN_LABELS[row.plan] || String(row.plan);
  if (row.hasLiveSub) return name;
  if (row.hasActiveSub) return `${name} · PRUEBA`;
  return `${name} · sin suscripción activa`;
}

function accessLabel(row) {
  const parts = [];
  if (row.hasGoogle) parts.push('Google');
  if (row.hasApple) parts.push('Apple');
  if (row.hasPassword) parts.push('Contraseña (antigua)');
  return parts.length ? parts.join(' · ') : '—';
}

// Lista usuarios (no borrados) para la pantalla de administración. Lista blanca
// en SQL: nunca se lee passwordHash ni los ids externos, solo si existen.
async function listInvoiceSnapUsers(project, { search = '', page = 1, pageSize = 25 } = {}) {
  const uri = process.env[project.envVar];
  if (!uri) throw new Error(`Falta configurar ${project.envVar} en .env`);

  const pool = getPool(uri);
  const safePage = Math.max(1, Math.floor(Number(page)) || 1);
  const safeSize = Math.max(1, Math.min(100, Math.floor(Number(pageSize)) || 25));

  const params = [];
  let where = `"deletedAt" IS NULL`;
  const term = String(search || '').trim();
  if (term) {
    params.push(`%${term.replace(/[\\%_]/g, '\\$&')}%`);
    where += ` AND (email ILIKE $1 ESCAPE '\\' OR name ILIKE $1 ESCAPE '\\')`;
  }

  const [countRes, pageRes] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS count FROM users WHERE ${where}`, params),
    pool.query(
      `SELECT id, name, email, plan, "createdAt",
              ("googleId" IS NOT NULL) AS "hasGoogle",
              ("appleId" IS NOT NULL) AS "hasApple",
              ("passwordHash" IS NOT NULL) AS "hasPassword",
              EXISTS (SELECT 1 FROM subscriptions s WHERE s."userId" = users.id
                      AND s."isActive" = true AND s.environment = 'live') AS "hasLiveSub",
              EXISTS (SELECT 1 FROM subscriptions s WHERE s."userId" = users.id
                      AND s."isActive" = true) AS "hasActiveSub"
         FROM users
        WHERE ${where}
        ORDER BY "createdAt" DESC, id
        LIMIT ${safeSize} OFFSET ${(safePage - 1) * safeSize}`,
      params
    ),
  ]);

  const users = pageRes.rows.map((r) => ({
    _id: r.id,
    name: r.name,
    email: r.email,
    createdAt: r.createdAt,
    provider: accessLabel(r),
    plan: planLabel(r),
  }));

  return { total: countRes.rows[0].count, page: safePage, pageSize: safeSize, users };
}

async function getInvoiceSnapStats(project) {
  const uri = process.env[project.envVar];
  if (!uri) {
    return { connected: false, error: `Falta configurar ${project.envVar} en .env` };
  }

  const pool = getPool(uri);

  try {
    const [
      totalUsersRes,
      newUsers7dRes,
      newUsers30dRes,
      seriesRes,
      subsActiveRes,
      subsByStatusRes,
      subsByPlanRes,
      subsByPlatformRes,
      subsByProviderRes,
      revenueRes,
      revenueByPlanRes,
    ] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS count FROM users WHERE "deletedAt" IS NULL`),
      pool.query(
        `SELECT COUNT(*)::int AS count FROM users WHERE "createdAt" >= NOW() - INTERVAL '7 days'`
      ),
      pool.query(
        `SELECT COUNT(*)::int AS count FROM users WHERE "createdAt" >= NOW() - INTERVAL '30 days'`
      ),
      pool.query(`
        SELECT to_char(d.day, 'YYYY-MM-DD') AS day, COALESCE(u.count, 0)::int AS count
        FROM generate_series(
          date_trunc('day', NOW() - INTERVAL '29 days'),
          date_trunc('day', NOW()),
          INTERVAL '1 day'
        ) AS d(day)
        LEFT JOIN (
          SELECT date_trunc('day', "createdAt") AS day, COUNT(*)::int AS count
          FROM users
          WHERE "createdAt" >= NOW() - INTERVAL '30 days'
          GROUP BY 1
        ) u ON u.day = d.day
        ORDER BY d.day ASC
      `),
      pool.query(`SELECT COUNT(*)::int AS count FROM subscriptions WHERE "isActive" = true`),
      pool.query(`SELECT status, COUNT(*)::int AS count FROM subscriptions GROUP BY status`),
      pool.query(
        `SELECT plan, COUNT(*)::int AS count FROM subscriptions WHERE "isActive" = true GROUP BY plan`
      ),
      pool.query(
        `SELECT platform, COUNT(*)::int AS count FROM subscriptions WHERE "isActive" = true GROUP BY platform`
      ),
      pool.query(
        `SELECT provider, plan, COUNT(*)::int AS count FROM subscriptions WHERE "isActive" = true GROUP BY provider, plan`
      ),
      // "environment" (test/live) viene directo en la tabla -> mas
      // confiable que inferirlo de otro lado. Nunca se suma junto a "live"
      // en el mismo total, para no inflar ingresos reales con pruebas.
      // "pricePaid" es Decimal(10,2): se suma y redondea como numeric (exacto)
      // y pg lo devuelve como string; solo se pasa a Number al armar la
      // respuesta, una unica vez, para que el navegador lo formatee.
      pool.query(`
        SELECT provider, currency, environment, COUNT(*)::int AS purchases,
               ROUND(COALESCE(SUM("pricePaid"), 0), 2) AS total
        FROM credit_purchases
        WHERE status = 'COMPLETED'
        GROUP BY provider, currency, environment
      `),
      // Ingreso por plan: el precio NO esta en "subscriptions" (RevenueCat
      // no lo reporta) -> se extrae del payload crudo de Stripe que si lo
      // trae. "mode = subscription" excluye las compras de creditos
      // (checkout.session.completed tambien se usa para esas).
      pool.query(`
        SELECT
          payload->'data'->'object'->'metadata'->>'plan' AS plan,
          payload->'data'->'object'->>'currency' AS currency,
          COALESCE((payload->'data'->'object'->>'livemode')::boolean, false) AS livemode,
          SUM((payload->'data'->'object'->>'amount_total')::numeric) / 100.0 AS total
        FROM webhook_events
        WHERE "eventType" = 'checkout.session.completed'
          AND payload->'data'->'object'->>'mode' = 'subscription'
        GROUP BY plan, currency, livemode
        ORDER BY plan
      `),
    ]);

    return {
      connected: true,
      totalUsers: totalUsersRes.rows[0].count,
      newUsers7d: newUsers7dRes.rows[0].count,
      newUsers30d: newUsers30dRes.rows[0].count,
      activeUsers: null, // Invoice Snap no registra "ultima actividad" del usuario
      activeLabel: null,
      onlineUsers: null, // no tiene un campo de presencia en vivo
      onlineLabel: null,
      chartSeries: seriesRes.rows,
      subscriptions: {
        active: subsActiveRes.rows[0].count,
        byStatus: rowsToCountMap(subsByStatusRes.rows, 'status'),
        byPlan: rowsToCountMap(subsByPlanRes.rows, 'plan'),
        // Activas por origen del cobro (apple/google/web/other), con su desglose por plan.
        bySource: subsByProviderRes.rows.reduce((acc, r) => {
          const src = sourceOf(r.provider);
          acc[src] = acc[src] || { active: 0, byPlan: {} };
          acc[src].active += Number(r.count);
          acc[src].byPlan[r.plan || 'desconocido'] = (acc[src].byPlan[r.plan || 'desconocido'] || 0) + Number(r.count);
          return acc;
        }, {}),
        // Por cada plan, cuanto genero y si ese pago fue real o modo prueba
        // de Stripe (livemode=false) -> nunca se mezclan en un solo numero,
        // para no hacer pasar dinero de prueba por ingresos reales.
        revenueByPlan: revenueByPlanRes.rows.map((r) => ({
          plan: r.plan || 'desconocido',
          currency: r.currency,
          total: Number(r.total),
          isTestMode: !r.livemode,
        })),
      },
      platforms: rowsToCountMap(subsByPlatformRes.rows, 'platform'),
      revenue: revenueRes.rows.map((r) => ({
        currency: r.currency,
        total: Number(r.total),
        purchases: r.purchases,
        source: sourceOf(r.provider),
        isTestMode: r.environment !== 'live',
      })),
    };
  } catch (err) {
    return { connected: false, error: err.message };
  }
}

module.exports = { getInvoiceSnapStats, listInvoiceSnapUsers };
