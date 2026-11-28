const { Router } = require('express');
const multer = require('multer');
const projects = require('../config/projects');
const { getAllProjectStats, getProjectStats } = require('../connectors');
const {
  listUsers,
  findUserById,
  getUserActivity,
  setUserPasswordHash,
  UNCLASSIFIED_SEGMENT,
} = require('../connectors/mongoConnector');
const { listFirestoreUsers } = require('../connectors/firestoreConnector');
const { listInvoiceSnapUsers } = require('../connectors/invoiceSnapConnector');
const { generatePasswordResetLink } = require('../connectors/firebaseAdmin');
const { generateTempPassword, hashPassword } = require('../services/passwordGenerator');
const { sendMail, isConfigured: mailerConfigured } = require('../services/mailer');
const appStoreSales = require('../connectors/stores/appStoreSales');
const googlePlayReports = require('../connectors/stores/googlePlayReports');
const apkStorage = require('../services/apkStorage');
const playReportsStorage = require('../services/playReportsStorage');

// En memoria (no en disco) antes de validarlo -> apkStorage.save() lo
// escribe ya validado. 300MB cubre un APK grande con margen.
const playReportUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
}).single('report');

const apkUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 300 * 1024 * 1024 },
}).single('apk');

const router = Router();

// Tipos de proyecto que pueden listar usuarios, y como lo hace cada uno.
const USER_LIST_TYPES = ['mongo', 'firestore', 'postgres'];
const userListers = { mongo: listUsers, firestore: listFirestoreUsers, postgres: listInvoiceSnapUsers };

// Nunca se manda al navegador la config cruda de projects.js: tiene nombres
// de variables de entorno, condiciones de auth, rutas a credenciales, etc.
// Esto es solo lo que el SPA necesita para pintar la UI.
function toSafeProject(project) {
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    color: project.color,
    icon: project.icon || null,
    type: project.type,
    capabilities: project.capabilities,
    hasUsersTab: USER_LIST_TYPES.includes(project.type),
    userColumns: project.userColumns || [],
    hasPasswordReset: Boolean(project.auth),
    hasStoreMetrics: Boolean(project.store),
    // Solo si existe ficha en cada tienda (no los identificadores): la UI decide con esto
    // entre "sin ficha" y pedir las metricas.
    store: project.store
      ? { hasAppleListing: Boolean(project.store.appleAppId), hasAndroidListing: Boolean(project.store.androidPackageName) }
      : null,
    hasApkDistribution: Boolean(project.apkDistribution && project.apkDistribution.enabled),
    hasUserActivity: project.type === 'mongo' && Boolean(project.userActivity),
    segments: project.segments
      ? {
          options: [
            ...project.segments.options,
            {
              value: UNCLASSIFIED_SEGMENT,
              label: project.segments.unclassifiedLabel || 'Sin definir',
            },
          ],
        }
      : null,
  };
}

function conditionMatches(condition, user) {
  if (!condition) return true;
  return user[condition.field] === condition.equals;
}

// Determina que metodo de reset aplica a ESTE usuario en particular (un
// proyecto puede mezclar Firebase y contraseña propia, ej. FixRadar).
function resetMethodFor(project, user) {
  const auth = project.auth;
  if (!auth) return null;
  if (auth.firebase && conditionMatches(auth.firebase.condition, user)) return 'firebase';
  if (auth.bcrypt && conditionMatches(auth.bcrypt.condition, user)) return 'bcrypt';
  return null;
}

function summarize(statsByProject) {
  let totalUsers = 0;
  let connectedCount = 0;
  let activeSubscriptions = 0;

  for (const project of projects) {
    const stats = statsByProject[project.id];
    if (!stats || !stats.connected) continue;
    connectedCount += 1;
    totalUsers += stats.totalUsers || 0;
    // Las suscripciones sin verificar (ej. el "premium" que reporta la propia
    // app de CardAlert) no se suman: inflarian el total con datos dudosos.
    if (stats.subscriptions && !stats.subscriptions.unverified) {
      activeSubscriptions += stats.subscriptions.active || 0;
    }
  }

  return { totalUsers, connectedCount, totalProjects: projects.length, activeSubscriptions };
}

// Metricas de tiendas: nunca deben tumbar la pagina del proyecto si fallan
// (dependen de credenciales externas que hoy no estan configuradas).
// requestedMonth: 'YYYY-MM' (ya validado) o '' = automatico (mes en curso con respaldo al anterior).
async function getStoreStats(project, requestedMonth = '') {
  if (!project.store) return null;

  const googleMonth = (requestedMonth || new Date().toISOString().slice(0, 7)).replace('-', ''); // YYYYMM

  const [appleResult, googleResult, appleStatusResult, appleHistoryResult, earningsResult, earningsHistoryResult] =
    await Promise.allSettled([
      appStoreSales.getAppSalesSummary(project, requestedMonth || undefined),
      googlePlayReports.getInstallsOverview(project, googleMonth),
      appStoreSales.getAppStoreStatus(project),
      appStoreSales.getAppSalesHistory(project),
      googlePlayReports.getEarnings(project, requestedMonth ? googleMonth : ''),
      googlePlayReports.getEarningsHistory(project),
    ]);

  // status: null = la app no tiene ficha en App Store Connect; undefined = no se pudo consultar.
  const appleStatus = appleStatusResult.status === 'fulfilled' ? appleStatusResult.value : undefined;

  return {
    apple: {
      ...(appleResult.status === 'fulfilled'
        ? appleResult.value
        : { supported: false, reason: appleResult.reason.message }),
      status: appleStatus,
      history: appleHistoryResult.status === 'fulfilled' ? appleHistoryResult.value : [],
    },
    google: {
      ...(googleResult.status === 'fulfilled'
        ? googleResult.value
        : { supported: false, reason: googleResult.reason.message }),
      // Ganancias: viene de un informe importado a mano o del bucket (ver googlePlayReports.getEarnings).
      earnings:
        earningsResult.status === 'fulfilled'
          ? earningsResult.value
          : { supported: false, reason: earningsResult.reason.message },
      earningsHistory: earningsHistoryResult.status === 'fulfilled' ? earningsHistoryResult.value : [],
    },
  };
}

function findProject(id) {
  return projects.find((p) => p.id === id);
}

// --- Registro de proyectos + resumen general ---

router.get('/projects', (req, res) => {
  res.json(projects.map(toSafeProject));
});

router.get('/overview', async (req, res, next) => {
  try {
    const statsByProject = await getAllProjectStats(projects);
    res.json({ stats: statsByProject, summary: summarize(statsByProject) });
  } catch (err) {
    next(err);
  }
});

// --- Detalle de un proyecto ---

router.get('/projects/:id/stats', async (req, res) => {
  const project = findProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'Proyecto no encontrado' });
  res.json(await getProjectStats(project));
});

router.get('/projects/:id/store-stats', async (req, res, next) => {
  const project = findProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'Proyecto no encontrado' });
  // Mes opcional (YYYY-MM): solo se acepta ese formato exacto, nunca texto libre.
  const month = String(req.query.month || '');
  if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return res.status(400).json({ error: 'Mes no válido (usa YYYY-MM)' });
  }
  try {
    res.json(await getStoreStats(project, month));
  } catch (err) {
    next(err);
  }
});

// --- Usuarios (Mongo, Firestore y Postgres con buscador; reset solo donde hay auth) ---

router.get('/projects/:id/users', async (req, res) => {
  const project = findProject(req.params.id);
  if (!project || !USER_LIST_TYPES.includes(project.type)) {
    return res.status(404).json({ error: 'No aplica a este proyecto' });
  }

  const page = Math.max(1, Number(req.query.page) || 1);
  const search = (req.query.q || '').trim();
  const segment = (req.query.segment || '').trim();

  try {
    const { total, pageSize, users } = await userListers[project.type](project, { page, search, segment });
    const usersWithFlags = users.map((u) => ({ ...u, resetMethod: resetMethodFor(project, u) }));

    res.json({
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      users: usersWithFlags,
    });
  } catch (err) {
    // Proyecto sin URI configurada (o Mongo caido): el frontend distingue
    // este caso por el campo "error" en vez de recibir un 500 generico.
    res.json({ total: 0, page: 1, pageSize: 25, totalPages: 1, users: [], error: err.message });
  }
});

// Detalle de un usuario: incidencias publicadas + trabajos realizados.
router.get('/projects/:id/users/:userId/activity', async (req, res) => {
  const project = findProject(req.params.id);
  if (!project || project.type !== 'mongo' || !project.userActivity) {
    return res.status(404).json({ error: 'No aplica a este proyecto' });
  }

  try {
    const detail = await getUserActivity(project, req.params.userId);
    if (!detail) return res.status(404).json({ error: 'Usuario no encontrado' });
    res.json({ ...detail, resetMethod: resetMethodFor(project, detail.user) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/projects/:id/users/:userId/send-reset', async (req, res) => {
  const project = findProject(req.params.id);
  if (!project || !project.auth) return res.status(404).json({ ok: false, error: 'No aplica a este proyecto' });

  try {
    const user = await findUserById(project, req.params.userId);
    if (!user || !user.email) throw new Error('El usuario no tiene un email registrado');
    if (resetMethodFor(project, user) !== 'firebase') {
      throw new Error('Este usuario no usa Firebase Auth; usa el reset por contraseña temporal');
    }

    const link = await generatePasswordResetLink(project, user.email);

    if (mailerConfigured()) {
      await sendMail({
        to: user.email,
        subject: `${project.name}: restablece tu contraseña`,
        html: `
          <p>Hola${user.name ? ' ' + user.name : ''},</p>
          <p>Pediste restablecer tu contraseña en ${project.name}. Toca el siguiente enlace para elegir una nueva:</p>
          <p><a href="${link}">${link}</a></p>
          <p>Si no fuiste tú, ignora este correo.</p>
        `,
      });
      return res.json({ ok: true, mode: 'sent' });
    }

    // Sin SMTP configurado: devolvemos el link para que el admin lo mande a mano.
    return res.json({ ok: true, mode: 'link', link });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Reset "manual": genera una contraseña temporal y escribe su hash bcrypt
// directo en Mongo. No requiere tocar ni redesplegar el backend del proyecto
// -> el login de la app valida el hash nuevo con su bcrypt.compare de siempre.
router.post('/projects/:id/users/:userId/set-temp-password', async (req, res) => {
  const project = findProject(req.params.id);
  if (!project || !project.auth || !project.auth.bcrypt) {
    return res.status(404).json({ ok: false, error: 'No aplica a este proyecto' });
  }

  try {
    const user = await findUserById(project, req.params.userId);
    if (!user) throw new Error('Usuario no encontrado');
    if (resetMethodFor(project, user) !== 'bcrypt') {
      throw new Error('Este usuario no usa contraseña propia; no aplica el reset manual');
    }

    const tempPassword = generateTempPassword();
    const hash = await hashPassword(tempPassword);
    await setUserPasswordHash(project, req.params.userId, project.auth.bcrypt.field, hash);

    // Nunca se guarda la contraseña en texto plano en ningun lado: se
    // devuelve una sola vez para que el admin la copie desde la pantalla.
    res.json({ ok: true, mode: 'temp-password', password: tempPassword, email: user.email || null });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// --- Informes de ganancias de Google Play importados a mano ---
// El ZIP de Play Console cubre TODAS las apps de la cuenta, por eso no cuelga de un proyecto.

router.get('/play-reports/earnings', (req, res) => {
  res.json({ months: playReportsStorage.listMonths() });
});

router.post('/play-reports/earnings', (req, res) => {
  playReportUpload(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'Falta el archivo .zip del informe' });
    if (!/\.zip$/i.test(req.file.originalname || '')) {
      return res.status(400).json({ error: 'El archivo debe ser el .zip que descarga Play Console' });
    }
    try {
      res.json({ ok: true, ...playReportsStorage.save(req.file.buffer, req.file.originalname) });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });
});

// --- Distribucion directa de APK (fuera de Google Play) ---

function requireApkDistribution(req, res) {
  const project = findProject(req.params.id);
  if (!project || !project.apkDistribution || !project.apkDistribution.enabled) {
    res.status(404).json({ error: 'No aplica a este proyecto' });
    return null;
  }
  return project;
}

router.get('/projects/:id/apk', (req, res) => {
  const project = requireApkDistribution(req, res);
  if (!project) return;
  res.json({
    info: apkStorage.getInfo(project.id),
    publicUrl: `/downloads/${project.id}.apk`,
  });
});

router.post('/projects/:id/apk', (req, res) => {
  const project = requireApkDistribution(req, res);
  if (!project) return;

  apkUpload(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'Falta el archivo .apk' });

    const name = (req.file.originalname || '').toLowerCase();
    if (!name.endsWith('.apk')) {
      return res.status(400).json({ error: 'El archivo debe tener extensión .apk' });
    }

    apkStorage.save(project.id, req.file.buffer, {
      version: req.body.version,
      notes: req.body.notes,
      originalName: req.file.originalname,
    });

    res.json({ ok: true, info: apkStorage.getInfo(project.id), publicUrl: `/downloads/${project.id}.apk` });
  });
});

module.exports = router;
