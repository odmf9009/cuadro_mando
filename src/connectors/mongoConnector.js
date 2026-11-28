const { MongoClient, ObjectId } = require('mongodb');

// Reutilizamos una sola conexion por URI mientras el proceso vive, en vez de
// abrir una conexion nueva en cada request.
const clients = new Map();

async function getClient(uri) {
  if (clients.has(uri)) return clients.get(uri);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  clients.set(uri, client);
  return client;
}

// Completa con 0 los dias sin registros para que el grafico no tenga huecos.
function buildDailySeries(rows, since, until) {
  const byDay = new Map(rows.map((r) => [r._id, r.count]));
  const series = [];
  const cursor = new Date(since);
  cursor.setHours(0, 0, 0, 0);
  const end = new Date(until);
  end.setHours(0, 0, 0, 0);

  while (cursor <= end) {
    const key = cursor.toISOString().slice(0, 10);
    series.push({ day: key, count: byDay.get(key) || 0 });
    cursor.setDate(cursor.getDate() + 1);
  }
  return series;
}

// Valor especial para "no tiene el campo definido" (ej. no termino el
// onboarding). Se trata como un segmento mas: tiene su propia tarjeta,
// cuenta y es filtrable igual que "client"/"technician".
const UNCLASSIFIED_SEGMENT = '__unclassified__';

// Conteo por cada segmento declarado + el de "sin definir".
async function countSegments(col, project) {
  const { field, options, unclassifiedLabel } = project.segments;
  const items = await Promise.all(
    options.map(async (o) => ({
      value: o.value,
      label: o.label,
      count: await col.countDocuments({ [field]: o.value }),
    }))
  );
  items.push({
    value: UNCLASSIFIED_SEGMENT,
    label: unclassifiedLabel || 'Sin definir',
    count: await col.countDocuments({ [field]: { $in: [null, ''] } }),
  });
  return { items };
}

async function getMongoProjectStats(project) {
  const uri = process.env[project.envVar];
  if (!uri) {
    return { connected: false, error: `Falta configurar ${project.envVar} en .env` };
  }

  const fields = project.fields || {};
  const collectionName = fields.collection || 'users';
  const createdAtField = fields.createdAtField || 'createdAt';

  try {
    const client = await getClient(uri);
    const db = client.db();
    const col = db.collection(collectionName);

    const totalUsers = await col.countDocuments();

    const now = new Date();
    const since30 = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const since7 = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    let newUsers7d = null;
    let newUsers30d = null;
    let chartSeries = [];

    if (!fields.noTimestamps) {
      newUsers30d = await col.countDocuments({ [createdAtField]: { $gte: since30 } });
      newUsers7d = await col.countDocuments({ [createdAtField]: { $gte: since7 } });

      const rows = await col
        .aggregate([
          { $match: { [createdAtField]: { $gte: since30 } } },
          {
            $group: {
              _id: { $dateToString: { format: '%Y-%m-%d', date: `$${createdAtField}` } },
              count: { $sum: 1 },
            },
          },
        ])
        .toArray();
      chartSeries = buildDailySeries(rows, since30, now);
    }

    let activeUsers = null;
    if (fields.activeField) {
      activeUsers = await col.countDocuments({ [fields.activeField]: true });
    } else if (fields.lastActiveField) {
      activeUsers = await col.countDocuments({ [fields.lastActiveField]: { $gte: since30 } });
    }

    // "En linea ahora": leido de un campo de presencia que la propia app ya
    // mantiene (socket o ping periodico). No es una conexion nuestra al
    // servidor de sockets, es el ultimo valor que la app escribio en Mongo.
    let onlineUsers = null;
    if (fields.onlineField) {
      const wanted = fields.onlineValue === undefined ? true : fields.onlineValue;
      onlineUsers = await col.countDocuments({ [fields.onlineField]: wanted });
    }

    return {
      connected: true,
      totalUsers,
      newUsers7d,
      newUsers30d,
      activeUsers,
      activeLabel: fields.activeLabel || 'Activos (30 dias)',
      onlineUsers,
      onlineLabel: fields.onlineLabel || 'En linea ahora',
      chartSeries,
      subscriptions: null,
      platforms: null,
      segments: project.segments ? await countSegments(col, project) : null,
    };
  } catch (err) {
    return { connected: false, error: err.message };
  }
}

async function getCollection(project) {
  const uri = process.env[project.envVar];
  if (!uri) throw new Error(`Falta configurar ${project.envVar} en .env`);
  const client = await getClient(uri);
  const fields = project.fields || {};
  return client.db().collection(fields.collection || 'users');
}

// project.fields.idIsString: true para modelos cuyo _id es un String propio
// (ej. Firebase UID), en vez del ObjectId por defecto de Mongo.
function toId(project, rawId) {
  const fields = project.fields || {};
  return fields.idIsString ? rawId : new ObjectId(rawId);
}

// Filtro de segmento (ej. clientes vs profesionales). Solo acepta valores
// declarados en project.segments.options (+ el especial "sin definir") ->
// nunca se inyecta un filtro libre.
function segmentFilter(project, segment) {
  if (!segment || !project.segments) return {};
  if (segment === UNCLASSIFIED_SEGMENT) {
    return { [project.segments.field]: { $in: [null, ''] } };
  }
  const allowed = project.segments.options.map((o) => o.value);
  if (!allowed.includes(segment)) throw new Error('Segmento no valido');
  return { [project.segments.field]: segment };
}

// Agrega a cada usuario de la pagina cuantas incidencias publico (postedCount)
// y, si es tecnico, cuantos trabajos completo (jobsCount; null si no es
// tecnico). Una sola consulta agrupada por tabla (no una por usuario), y solo
// para los ids de la pagina actual. Mismas reglas que getUserActivity.
async function attachActivityCounts(project, users) {
  const cfg = project.userActivity;
  if (!cfg || !users.length) return users;

  const client = await getClient(process.env[project.envVar]);
  const requests = client.db().collection(cfg.collection);
  const ids = users.map((u) => String(u._id));

  const [posted, jobs] = await Promise.all([
    requests
      .aggregate([
        { $match: { [cfg.clientIdField]: { $in: ids } } },
        { $group: { _id: `$${cfg.clientIdField}`, count: { $sum: 1 } } },
      ])
      .toArray(),
    requests
      .aggregate([
        { $match: { [cfg.technicianIdField]: { $in: ids }, status: { $in: cfg.completedStatuses } } },
        { $group: { _id: `$${cfg.technicianIdField}`, count: { $sum: 1 } } },
      ])
      .toArray(),
  ]);

  const postedById = new Map(posted.map((r) => [r._id, r.count]));
  const jobsById = new Map(jobs.map((r) => [r._id, r.count]));
  const segmentField = project.segments && project.segments.field;

  return users.map((u) => {
    const id = String(u._id);
    const isTechnician = Boolean(segmentField) && u[segmentField] === cfg.technicianUserType;
    return {
      ...u,
      postedCount: postedById.get(id) || 0,
      jobsCount: isTechnician ? jobsById.get(id) || 0 : null,
    };
  });
}

// Lista usuarios para la pantalla de administracion (buscar por email/nombre
// y accionar sobre uno). Nunca proyecta campos de contraseña/tokens.

async function listUsers(project, { search = '', page = 1, pageSize = 25, segment = '' } = {}) {
  const col = await getCollection(project);
  const fields = project.fields || {};
  const createdAtField = fields.createdAtField || 'createdAt';

  // Lista blanca si el proyecto la declara; si no, lista negra de sensibles.
  const projection = Array.isArray(fields.userFields) && fields.userFields.length
    ? Object.fromEntries(fields.userFields.map((f) => [f, 1]))
    : {
        passwordHash: 0,
        password: 0,
        resetPasswordToken: 0,
        resetPasswordExpires: 0,
        fcmToken: 0,
      };

  const searchFilter = search
    ? {
        $or: [
          { email: { $regex: search, $options: 'i' } },
          { name: { $regex: search, $options: 'i' } },
          { nombre: { $regex: search, $options: 'i' } },
        ],
      }
    : {};
  const filter = { ...searchFilter, ...segmentFilter(project, segment) };

  const sort = fields.noTimestamps ? { _id: -1 } : { [createdAtField]: -1 };

  const [total, users] = await Promise.all([
    col.countDocuments(filter),
    col
      .find(filter, { projection })
      .sort(sort)
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .toArray(),
  ]);

  return { total, page, pageSize, users: await attachActivityCounts(project, users) };
}

async function findUserById(project, userId) {
  const col = await getCollection(project);
  return col.findOne(
    { _id: toId(project, userId) },
    { projection: { passwordHash: 0, password: 0 } }
  );
}

// Campos del usuario que SI se mandan al navegador en la pantalla de detalle
// (lista blanca, no lista negra: un campo nuevo sensible que agregue la app
// mañana -tokens, claves- no se filtra por accidente).
const USER_DETAIL_FIELDS = [
  '_id', 'name', 'nombre', 'username', 'email', 'phoneNumber', 'profileImageUrl',
  'userType', 'authProvider', 'language', 'city', 'bio', 'createdAt', 'lastSeen',
  'presenceStatus', 'isOnline', 'rating', 'reviewsCount', 'completedJobsCount',
  'postsCount', 'companyName', 'yearsOfExperience', 'specialties', 'badges',
  'emailVerified', 'phoneVerified', 'idVerified', 'licenseVerified',
  'insuranceVerified', 'onboardingCompleted',
];

const ACTIVITY_REQUEST_PROJECTION = {
  title: 1, category: 1, status: 1, urgency: 1, address: 1, createdAt: 1,
  completedAt: 1, budget: 1, minBudget: 1, maxBudget: 1, clientName: 1,
  technicianName: 1, reviewRating: 1, responsesCount: 1,
};

// Tope de filas que se mandan al navegador por lista; el conteo siempre es el
// real (countDocuments), solo la lista se recorta a las mas recientes.
const ACTIVITY_LIST_LIMIT = 100;

// Detalle de un usuario: ficha + incidencias que publico + (si es tecnico)
// trabajos realizados. Devuelve null si el usuario no existe.
async function getUserActivity(project, userId) {
  const cfg = project.userActivity;
  const user = await findUserById(project, userId);
  if (!user) return null;

  const client = await getClient(process.env[project.envVar]);
  const requests = client.db().collection(cfg.collection);
  const id = String(user._id);

  const safeUser = {};
  for (const key of USER_DETAIL_FIELDS) {
    if (user[key] !== undefined) safeUser[key] = user[key];
  }

  const isTechnician =
    Boolean(project.segments) && user[project.segments.field] === cfg.technicianUserType;

  const postedFilter = { [cfg.clientIdField]: id };
  const [postedCount, postedItems, postedByStatus] = await Promise.all([
    requests.countDocuments(postedFilter),
    requests
      .find(postedFilter, { projection: ACTIVITY_REQUEST_PROJECTION })
      .sort({ createdAt: -1 })
      .limit(ACTIVITY_LIST_LIMIT)
      .toArray(),
    requests.aggregate([{ $match: postedFilter }, { $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
  ]);

  let completedJobs = null;
  if (isTechnician) {
    const jobsFilter = {
      [cfg.technicianIdField]: id,
      status: { $in: cfg.completedStatuses },
    };
    const [jobsCount, jobsItems, ratingAgg] = await Promise.all([
      requests.countDocuments(jobsFilter),
      requests
        .find(jobsFilter, { projection: ACTIVITY_REQUEST_PROJECTION })
        .sort({ completedAt: -1, createdAt: -1 })
        .limit(ACTIVITY_LIST_LIMIT)
        .toArray(),
      requests
        .aggregate([
          { $match: { ...jobsFilter, reviewRating: { $ne: null } } },
          { $group: { _id: null, avg: { $avg: '$reviewRating' }, count: { $sum: 1 } } },
        ])
        .toArray(),
    ]);
    completedJobs = {
      count: jobsCount,
      items: jobsItems,
      ratedCount: ratingAgg[0]?.count || 0,
      avgRating: ratingAgg[0] ? Number(ratingAgg[0].avg.toFixed(2)) : null,
      truncated: jobsCount > jobsItems.length,
    };
  }

  return {
    user: safeUser,
    isTechnician,
    postedRequests: {
      count: postedCount,
      items: postedItems,
      byStatus: Object.fromEntries(postedByStatus.map((r) => [r._id || 'desconocido', r.count])),
      truncated: postedCount > postedItems.length,
    },
    completedJobs,
  };
}

// Escribe un hash bcrypt nuevo directo en el campo de contraseña del
// usuario. No pasa por el backend de la app -> no hace falta redeploy, y
// bcrypt.compare() en el login de la app valida cualquier hash bcrypt
// valido sin importar con que rounds/libreria se genero este.
async function setUserPasswordHash(project, userId, fieldName, hash) {
  const col = await getCollection(project);
  const result = await col.updateOne(
    { _id: toId(project, userId) },
    { $set: { [fieldName]: hash } }
  );
  if (result.matchedCount === 0) throw new Error('Usuario no encontrado');
}

module.exports = {
  buildDailySeries,
  getMongoProjectStats,
  listUsers,
  findUserById,
  getUserActivity,
  setUserPasswordHash,
  UNCLASSIFIED_SEGMENT,
};
