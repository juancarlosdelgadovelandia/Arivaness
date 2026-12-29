import express from 'express';
import db from './db.js';
import { requireAuth, requireOwner } from './auth.js';
import { calcularResumen } from './resumen.js';

export const router = express.Router();

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/* ------------------------- utilidades de fechas ------------------------- */
function parseISO(s) {
  const [y, m, d] = String(s).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}
function toISO(d) {
  return d.toISOString().slice(0, 10);
}
function addDays(s, n) {
  const d = parseISO(s);
  d.setUTCDate(d.getUTCDate() + n);
  return toISO(d);
}
function lunesDeSemana(s) {
  const d = parseISO(s);
  const dow = d.getUTCDay(); // 0=domingo … 6=sábado
  const offset = dow === 0 ? -6 : 1 - dow;
  d.setUTCDate(d.getUTCDate() + offset);
  return toISO(d);
}
function domingoDeSemana(fechaInicio) {
  return addDays(fechaInicio, 6);
}

/* ---------------------------- consultas SQL ----------------------------- */
const q = {
  previa: db.prepare(
    `SELECT caja_final FROM cierres_semanales WHERE sede = ? AND fecha_fin < ? ORDER BY fecha_fin DESC LIMIT 1`
  ),
  porSemana: db.prepare(`SELECT * FROM cierres_semanales WHERE sede = ? AND fecha_inicio = ?`),
  porId: db.prepare(`SELECT * FROM cierres_semanales WHERE id = ?`),
  historial: db.prepare(`SELECT * FROM cierres_semanales WHERE sede = ? ORDER BY fecha_inicio DESC`),
  insertar: db.prepare(`
    INSERT INTO cierres_semanales
      (sede, fecha_inicio, fecha_fin, caja_inicial, ingresos, nomina_modelos, nomina_personal,
       gastos_varios, gastos_total, inversion, retiros_total, retiros_json, caja_final, creado_por)
    VALUES
      (@sede, @fecha_inicio, @fecha_fin, @caja_inicial, @ingresos, @nomina_modelos, @nomina_personal,
       @gastos_varios, @gastos_total, @inversion, @retiros_total, @retiros_json, @caja_final, @creado_por)
  `),
  borrar: db.prepare(`DELETE FROM cierres_semanales WHERE id = ?`),

  reportePrevio: db.prepare(
    `SELECT caja_final, fecha_hasta FROM reportes_caja WHERE sede = ? AND fecha_hasta < ? ORDER BY fecha_hasta DESC LIMIT 1`
  ),
  ultimoReporte: db.prepare(
    `SELECT * FROM reportes_caja WHERE sede = ? ORDER BY fecha_hasta DESC LIMIT 1`
  ),
  reportesHistorial: db.prepare(`SELECT * FROM reportes_caja WHERE sede = ? ORDER BY fecha_hasta DESC`),
  reportePorId: db.prepare(`SELECT * FROM reportes_caja WHERE id = ?`),
  insertarReporte: db.prepare(`
    INSERT INTO reportes_caja
      (sede, fecha_desde, fecha_hasta, caja_inicial, ingresos, nomina_modelos, nomina_personal,
       gastos_varios, gastos_total, inversion, retiros_total, retiros_json, caja_final, creado_por)
    VALUES
      (@sede, @fecha_desde, @fecha_hasta, @caja_inicial, @ingresos, @nomina_modelos, @nomina_personal,
       @gastos_varios, @gastos_total, @inversion, @retiros_total, @retiros_json, @caja_final, @creado_por)
  `),
  borrarReporte: db.prepare(`DELETE FROM reportes_caja WHERE id = ?`),
};

function parseRetiros(row) {
  try { return JSON.parse(row.retiros_json || '[]'); } catch { return []; }
}

/**
 * El saldo de caja más reciente conocido antes de `fecha`, mirando tanto los
 * cierres semanales como los reportes sueltos (lo que haya pasado último).
 */
function ultimoSaldoAntesDe(sede, fecha) {
  const r1 = q.previa.get(sede, fecha);
  const r2 = q.reportePrevio.get(sede, fecha);
  const candidatos = [];
  if (r1) candidatos.push({ hasta: r1.fecha_fin, caja_final: r1.caja_final });
  if (r2) candidatos.push({ hasta: r2.fecha_hasta, caja_final: r2.caja_final });
  if (!candidatos.length) return 0;
  candidatos.sort((a, b) => (a.hasta < b.hasta ? 1 : -1));
  return round2(candidatos[0].caja_final);
}

/**
 * Calcula (sin guardar) el movimiento de caja entre dos fechas, con la caja
 * inicial heredada del último cierre o reporte anterior (o 0 si no hay ninguno).
 */
function calcularPeriodo({ sede, desde, hasta, cajaInicialOverride }) {
  const R = calcularResumen({ desde, hasta, sede });
  const caja_inicial = cajaInicialOverride != null
    ? round2(cajaInicialOverride)
    : ultimoSaldoAntesDe(sede, desde);
  const gastos_total = R.simple.gastos;
  const retiros = R.socios.map((s) => ({ nombre: s.nombre, monto: s.retiros }));
  const retiros_total = round2(retiros.reduce((a, r) => a + r.monto, 0));
  const caja_final = round2(caja_inicial + R.ingresos.total - gastos_total - R.inversion.total - retiros_total);
  return {
    sede,
    caja_inicial,
    ingresos: R.ingresos.total,
    nomina_modelos: R.nomina_modelos,
    nomina_personal: R.nomina_personal.total,
    gastos_varios: R.gastos_varios.total,
    gastos_total,
    inversion: R.inversion.total,
    retiros_total,
    retiros,
    caja_final,
  };
}

function calcularSemana({ sede, fechaInicio, fechaFin, cajaInicialOverride }) {
  const p = calcularPeriodo({ sede, desde: fechaInicio, hasta: fechaFin, cajaInicialOverride });
  return { ...p, fecha_inicio: fechaInicio, fecha_fin: fechaFin };
}

/* --------------------------------- rutas --------------------------------- */

// Vista en vivo (o congelada si ya existe) de la semana que contiene `fecha`.
router.get('/caja/semana', requireAuth, (req, res) => {
  const sede = String(req.query.sede || 'Centro');
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.fecha || '')) ? req.query.fecha : toISO(new Date());
  const fechaInicio = lunesDeSemana(fecha);
  const fechaFin = domingoDeSemana(fechaInicio);

  const existente = q.porSemana.get(sede, fechaInicio);
  if (existente) {
    return res.json({ ...existente, retiros: parseRetiros(existente), cerrada: true });
  }
  const semana = calcularSemana({ sede, fechaInicio, fechaFin });
  res.json({ ...semana, id: null, cerrada: false });
});

// Historial de semanas ya cerradas.
router.get('/caja/historial', requireAuth, (req, res) => {
  const sede = String(req.query.sede || 'Centro');
  const rows = q.historial.all(sede).map((r) => ({ ...r, retiros: parseRetiros(r), cerrada: true }));
  res.json(rows);
});

// Historial de reportes (los de lunes/miércoles/viernes, desde el último).
router.get('/caja/reportes', requireAuth, (req, res) => {
  const sede = String(req.query.sede || 'Centro');
  const rows = q.reportesHistorial.all(sede).map((r) => ({ ...r, retiros: parseRetiros(r) }));
  res.json(rows);
});

// Genera (y congela) un reporte desde el último reporte/cierre hasta `hasta` (por defecto hoy).
router.post('/caja/reportes', requireAuth, (req, res) => {
  const sede = String(req.body?.sede || 'Centro');
  const hasta = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.hasta || '')) ? req.body.hasta : toISO(new Date());

  const ultimo = q.ultimoReporte.get(sede);
  const desde = ultimo ? addDays(ultimo.fecha_hasta, 1) : lunesDeSemana(hasta);

  if (desde > hasta) {
    return res.status(409).json({ error: 'Ya existe un reporte hasta esa fecha' });
  }

  const periodo = calcularPeriodo({ sede, desde, hasta });

  const info = q.insertarReporte.run({
    sede,
    fecha_desde: desde,
    fecha_hasta: hasta,
    caja_inicial: periodo.caja_inicial,
    ingresos: periodo.ingresos,
    nomina_modelos: periodo.nomina_modelos,
    nomina_personal: periodo.nomina_personal,
    gastos_varios: periodo.gastos_varios,
    gastos_total: periodo.gastos_total,
    inversion: periodo.inversion,
    retiros_total: periodo.retiros_total,
    retiros_json: JSON.stringify(periodo.retiros),
    caja_final: periodo.caja_final,
    creado_por: req.usuario.id,
  });

  res.json({ ...q.reportePorId.get(info.lastInsertRowid), retiros: periodo.retiros });
});

// Deshacer un reporte (solo dueño), por si hubo un error.
router.delete('/caja/reportes/:id', requireOwner, (req, res) => {
  q.borrarReporte.run(Number(req.params.id));
  res.json({ ok: true });
});

// Detalle de un cierre puntual.
router.get('/caja/:id', requireAuth, (req, res) => {
  const row = q.porId.get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'No encontrado' });
  res.json({ ...row, retiros: parseRetiros(row), cerrada: true });
});

// Cerrar (congelar) la semana que contiene `fecha` (por defecto hoy).
router.post('/caja/cerrar', requireAuth, (req, res) => {
  const sede = String(req.body?.sede || 'Centro');
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.fecha || '')) ? req.body.fecha : toISO(new Date());
  const fechaInicio = lunesDeSemana(fecha);
  const fechaFin = domingoDeSemana(fechaInicio);

  if (q.porSemana.get(sede, fechaInicio)) {
    return res.status(409).json({ error: 'Esa semana ya está cerrada' });
  }

  const cajaInicialOverride = req.body?.caja_inicial != null && req.body.caja_inicial !== ''
    ? Number(req.body.caja_inicial)
    : null;
  const semana = calcularSemana({ sede, fechaInicio, fechaFin, cajaInicialOverride });

  const info = q.insertar.run({
    sede: semana.sede,
    fecha_inicio: semana.fecha_inicio,
    fecha_fin: semana.fecha_fin,
    caja_inicial: semana.caja_inicial,
    ingresos: semana.ingresos,
    nomina_modelos: semana.nomina_modelos,
    nomina_personal: semana.nomina_personal,
    gastos_varios: semana.gastos_varios,
    gastos_total: semana.gastos_total,
    inversion: semana.inversion,
    retiros_total: semana.retiros_total,
    retiros_json: JSON.stringify(semana.retiros),
    caja_final: semana.caja_final,
    creado_por: req.usuario.id,
  });

  res.json({ ...q.porId.get(info.lastInsertRowid), retiros: semana.retiros, cerrada: true });
});

// Deshacer un cierre (solo dueño), por si hubo un error.
router.delete('/caja/:id', requireOwner, (req, res) => {
  q.borrar.run(Number(req.params.id));
  res.json({ ok: true });
});
