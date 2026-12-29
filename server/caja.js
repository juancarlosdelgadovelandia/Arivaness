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
};

function cajaInicialPara(sede, fechaInicio) {
  const row = q.previa.get(sede, fechaInicio);
  return row ? round2(row.caja_final) : 0;
}

function parseRetiros(row) {
  try { return JSON.parse(row.retiros_json || '[]'); } catch { return []; }
}

/**
 * Calcula (sin guardar) el estado de la caja para una semana lunes-domingo.
 */
function calcularSemana({ sede, fechaInicio, fechaFin, cajaInicialOverride }) {
  const R = calcularResumen({ desde: fechaInicio, hasta: fechaFin, sede });
  const caja_inicial = cajaInicialOverride != null
    ? round2(cajaInicialOverride)
    : cajaInicialPara(sede, fechaInicio);
  const gastos_total = R.simple.gastos;
  const retiros = R.socios.map((s) => ({ nombre: s.nombre, monto: s.retiros }));
  const retiros_total = round2(retiros.reduce((a, r) => a + r.monto, 0));
  const caja_final = round2(caja_inicial + R.ingresos.total - gastos_total - R.inversion.total - retiros_total);
  return {
    sede,
    fecha_inicio: fechaInicio,
    fecha_fin: fechaFin,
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
