import express from 'express';
import db from './db.js';
import { requireAuth, requireOwner } from './auth.js';

export const router = express.Router();

const q = {
  porGrupo: db.prepare(`SELECT valor, orden, activo, meta FROM catalogos WHERE grupo = ? ORDER BY orden, valor`),
  activosPorGrupo: db.prepare(`SELECT valor FROM catalogos WHERE grupo = ? AND activo = 1 ORDER BY orden, valor`),
  existe: db.prepare(`SELECT 1 FROM catalogos WHERE grupo = ? AND valor = ?`),
  insert: db.prepare(`INSERT INTO catalogos (grupo, valor, orden, activo, meta) VALUES (?, ?, ?, ?, ?)`),
  update: db.prepare(`UPDATE catalogos SET valor = @valor, activo = @activo, orden = @orden, meta = @meta WHERE grupo = @grupo AND valor = @valorOriginal`),
  maxOrden: db.prepare(`SELECT COALESCE(MAX(orden), -1) m FROM catalogos WHERE grupo = ?`),
  socios: db.prepare(`SELECT id, nombre, porcentaje, asume_inversiones, orden, activo FROM socios ORDER BY orden, nombre`),
  sociosActivos: db.prepare(`SELECT nombre, porcentaje, asume_inversiones FROM socios WHERE activo = 1 ORDER BY orden, nombre`),
  socioUpsert: db.prepare(`
    INSERT INTO socios (nombre, porcentaje, asume_inversiones, orden, activo)
    VALUES (@nombre, @porcentaje, @asume_inversiones, @orden, @activo)
    ON CONFLICT(nombre) DO UPDATE SET
      porcentaje = @porcentaje, asume_inversiones = @asume_inversiones, orden = @orden, activo = @activo
  `),
  socioDel: db.prepare(`DELETE FROM socios WHERE id = ?`),
  ajuste: db.prepare(`SELECT cruce_negativos, deuda, notas FROM ajustes_periodo WHERE periodo = ? AND sede = ?`),
  ajusteUpsert: db.prepare(`
    INSERT INTO ajustes_periodo (periodo, sede, deuda, notas)
    VALUES (@periodo, @sede, @deuda, @notas)
    ON CONFLICT(periodo, sede) DO UPDATE SET deuda = @deuda, notas = @notas
  `),
  ajusteDeudaAnterior: db.prepare(`
    SELECT deuda FROM ajustes_periodo
    WHERE sede = ? AND periodo < ? AND deuda IS NOT NULL
    ORDER BY periodo DESC LIMIT 1
  `),
  periodoInicios: db.prepare(`SELECT periodo, desde FROM periodo_inicios ORDER BY desde`),
  periodoInicioMasReciente: db.prepare(
    `SELECT periodo FROM periodo_inicios WHERE desde <= ? ORDER BY desde DESC LIMIT 1`
  ),
  periodoInicioUpsert: db.prepare(`
    INSERT INTO periodo_inicios (periodo, desde) VALUES (@periodo, @desde)
    ON CONFLICT(periodo) DO UPDATE SET desde = @desde
  `),
  periodoInicioDel: db.prepare(`DELETE FROM periodo_inicios WHERE periodo = ?`),
};

const GRUPOS = ['plataforma_ingreso', 'categoria_gasto', 'subcategoria_nomina', 'categoria_inversion', 'sede'];

export function listaActiva(grupo) {
  return q.activosPorGrupo.all(grupo).map((r) => r.valor);
}
export function valorValido(grupo, valor) {
  return !!q.existe.get(grupo, valor);
}
export function sociosActivos() {
  return q.sociosActivos.all();
}
export function subcategoriaCascadeLine(valor) {
  const row = db.prepare(`SELECT meta FROM catalogos WHERE grupo = 'subcategoria_nomina' AND valor = ?`).get(valor);
  return row?.meta || 'monitores';
}
// % que la plataforma descuenta del monto en USD reportado (Stripchat 1%, Chaturbate 0.9%, etc).
export function comisionPlataforma(valor) {
  const row = db.prepare(`SELECT meta FROM catalogos WHERE grupo = 'plataforma_ingreso' AND valor = ?`).get(valor);
  return Number(row?.meta) || 0;
}
export function plataformasIngresoConComision() {
  return q.porGrupo.all('plataforma_ingreso')
    .filter((r) => r.activo)
    .map((r) => ({ valor: r.valor, comision: Number(r.meta) || 0 }));
}
export function ajustePeriodo(periodo, sede) {
  const row = q.ajuste.get(periodo, sede);
  const notas = row?.notas || '';
  if (row && row.deuda != null) {
    const previa = q.ajusteDeudaAnterior.get(sede, periodo);
    const deudaAnterior = previa?.deuda != null ? Number(previa.deuda) : 0;
    const deuda = Number(row.deuda);
    return { deuda, deuda_anterior: deudaAnterior, cruce_negativos: deuda - deudaAnterior, notas };
  }
  // Compatibilidad con ajustes antiguos cargados a mano antes de que existiera "deuda".
  return { deuda: null, deuda_anterior: null, cruce_negativos: Number(row?.cruce_negativos) || 0, notas };
}

// --- Inicio de cada periodo --------------------------------------------------
// El corte real de mes a mes no siempre cae el mismo día, así que en vez de
// una regla fija se declara, mes a mes, la fecha en la que arranca cada
// periodo (p.ej. "2026-12" arranca el 2026-12-09). Un movimiento pertenece al
// periodo más reciente cuya fecha de inicio sea anterior o igual a su fecha.
export function listaPeriodoInicios() {
  return q.periodoInicios.all();
}

export function fijarPeriodoInicio(periodo, desde) {
  q.periodoInicioUpsert.run({ periodo, desde });
}

export function borrarPeriodoInicio(periodo) {
  q.periodoInicioDel.run(periodo);
}

export function periodoDesdeFecha(fecha) {
  const row = q.periodoInicioMasReciente.get(fecha);
  return row ? row.periodo : fecha.slice(0, 7);
}

// --- Catálogos (listas configurables) --------------------------------------

// Todo el mundo autenticado puede LEER los catálogos (para poblar formularios).
router.get('/catalogos', requireAuth, (req, res) => {
  const out = {};
  for (const g of GRUPOS) out[g] = q.porGrupo.all(g);
  out.socios = q.socios.all();
  res.json(out);
});

// Solo el dueño puede EDITAR.
router.post('/catalogos/:grupo', requireOwner, (req, res) => {
  const { grupo } = req.params;
  if (!GRUPOS.includes(grupo)) return res.status(400).json({ error: 'Grupo inválido' });
  const valor = String(req.body?.valor || '').trim();
  if (!valor) return res.status(400).json({ error: 'Falta el valor' });
  if (q.existe.get(grupo, valor)) return res.status(409).json({ error: 'Ya existe' });
  const orden = q.maxOrden.get(grupo).m + 1;
  q.insert.run(grupo, valor, orden, 1, String(req.body?.meta || ''));
  res.status(201).json({ ok: true });
});

router.put('/catalogos/:grupo/:valorOriginal', requireOwner, (req, res) => {
  const { grupo, valorOriginal } = req.params;
  if (!GRUPOS.includes(grupo)) return res.status(400).json({ error: 'Grupo inválido' });
  if (!q.existe.get(grupo, valorOriginal)) return res.status(404).json({ error: 'No existe' });
  const b = req.body || {};
  q.update.run({
    grupo,
    valorOriginal,
    valor: String(b.valor ?? valorOriginal).trim() || valorOriginal,
    activo: b.activo === false || b.activo === 0 ? 0 : 1,
    orden: Number.isFinite(b.orden) ? b.orden : q.maxOrden.get(grupo).m,
    meta: String(b.meta ?? ''),
  });
  res.json({ ok: true });
});

// --- Socios ---------------------------------------------------------------

router.put('/socios', requireOwner, (req, res) => {
  const lista = Array.isArray(req.body?.socios) ? req.body.socios : null;
  if (!lista) return res.status(400).json({ error: 'Se espera { socios: [...] }' });
  const tx = db.transaction(() => {
    lista.forEach((s, i) => {
      q.socioUpsert.run({
        nombre: String(s.nombre || '').trim(),
        porcentaje: Number(s.porcentaje) || 0,
        asume_inversiones: s.asume_inversiones ? 1 : 0,
        orden: i,
        activo: s.activo === false ? 0 : 1,
      });
    });
  });
  tx();
  res.json({ ok: true, socios: q.socios.all() });
});

router.delete('/socios/:id', requireOwner, (req, res) => {
  q.socioDel.run(Number(req.params.id));
  res.json({ ok: true });
});

// --- Ajuste de periodo (cruce negativos manual) ---------------------------

router.get('/ajuste', requireAuth, (req, res) => {
  const periodo = String(req.query.periodo || '');
  const sede = String(req.query.sede || 'Centro');
  res.json(ajustePeriodo(periodo, sede));
});

router.put('/ajuste', requireAuth, (req, res) => {
  const periodo = String(req.body?.periodo || '');
  const sede = String(req.body?.sede || 'Centro');
  if (!/^\d{4}-\d{2}$/.test(periodo)) return res.status(400).json({ error: 'Periodo inválido (YYYY-MM)' });
  const deuda = req.body?.deuda === '' || req.body?.deuda == null ? null : Number(req.body.deuda) || 0;
  q.ajusteUpsert.run({
    periodo,
    sede,
    deuda,
    notas: String(req.body?.notas || ''),
  });
  res.json(ajustePeriodo(periodo, sede));
});

// --- Inicio de cada periodo --------------------------------------------------

router.get('/periodo-inicios', requireAuth, (req, res) => {
  res.json(listaPeriodoInicios());
});

router.put('/periodo-inicios', requireOwner, (req, res) => {
  const periodo = String(req.body?.periodo || '');
  const desde = String(req.body?.desde || '');
  if (!/^\d{4}-\d{2}$/.test(periodo)) return res.status(400).json({ error: 'Periodo inválido (YYYY-MM)' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || Number.isNaN(Date.parse(desde))) {
    return res.status(400).json({ error: 'Fecha de inicio inválida (YYYY-MM-DD)' });
  }
  try {
    fijarPeriodoInicio(periodo, desde);
  } catch {
    return res.status(409).json({ error: 'Ya hay otro periodo que empieza en esa fecha' });
  }
  res.json(listaPeriodoInicios());
});

router.delete('/periodo-inicios/:periodo', requireOwner, (req, res) => {
  borrarPeriodoInicio(req.params.periodo);
  res.json(listaPeriodoInicios());
});
