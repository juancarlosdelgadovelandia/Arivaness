import express from 'express';
import db from './db.js';
import { requireAuth } from './auth.js';
import { sociosActivos, subcategoriaCascadeLine, ajustePeriodo, listaActiva } from './catalogos.js';

export const router = express.Router();

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function filtro({ periodo, sede, desde, hasta }) {
  const where = [];
  const args = {};
  if (periodo) { where.push('periodo = @periodo'); args.periodo = periodo; }
  if (desde) { where.push('fecha >= @desde'); args.desde = desde; }
  if (hasta) { where.push('fecha <= @hasta'); args.hasta = hasta; }
  if (sede && sede !== 'TODAS') { where.push('sede = @sede'); args.sede = sede; }
  return { clause: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}

/**
 * Calcula la cascada financiera completa (equivalente a la hoja RELACIÓN del Excel).
 */
export function calcularResumen({ periodo = '', sede = 'Centro', desde = '', hasta = '' } = {}) {
  const { clause, args } = filtro({ periodo, sede, desde, hasta });
  const stmt = db.prepare(`SELECT * FROM movimientos ${clause}`);
  const rows = clause ? stmt.all(args) : stmt.all();

  const sum = (arr) => round2(arr.reduce((a, r) => a + r.monto_cop, 0));
  // Fila de detalle con fecha, para el desglose de movimientos dentro de cada categoría.
  const porFecha = (arr) => arr
    .map((r) => ({ fecha: r.fecha, monto: round2(r.monto_cop), descripcion: r.descripcion || '' }))
    .sort((a, b) => a.fecha.localeCompare(b.fecha));
  const grupo = (arr, key) => {
    const m = new Map();
    for (const r of arr) {
      const k = r[key] || '(sin clasificar)';
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
    return [...m.entries()]
      .map(([k, rs]) => ({ nombre: k, monto: sum(rs), movimientos: porFecha(rs) }))
      .sort((a, b) => b.monto - a.monto);
  };

  const ingresos = rows.filter((r) => r.tipo === 'ingreso');
  const gastos = rows.filter((r) => r.tipo === 'gasto');
  const inversiones = rows.filter((r) => r.tipo === 'inversion');
  const multas = rows.filter((r) => r.tipo === 'multa');
  const retiros = rows.filter((r) => r.tipo === 'retiro_socio');

  const ingresos_total = sum(ingresos);
  const ingresos_usd_total = round2(ingresos.reduce((a, r) => a + (r.monto_usd || 0), 0));
  const ingresos_por_plataforma = grupo(ingresos, 'categoria');

  const nominaModelosRows = gastos.filter((r) => r.categoria === 'Nómina Modelos');
  const nomina_modelos = sum(nominaModelosRows);
  const nomina_modelos_detalle = porFecha(nominaModelosRows);

  const nominaPersonalRows = gastos.filter((r) => r.categoria === 'Nómina Personal');
  const nomina_personal_por_subcategoria = grupo(nominaPersonalRows, 'subcategoria').map((x) => ({
    ...x,
    linea: subcategoriaCascadeLine(x.nombre),
  }));
  const nomina_personal_por_linea = ['monitores', 'aseo', 'obreros', 'administrativo'].map((linea) => ({
    linea,
    monto: round2(
      nomina_personal_por_subcategoria.filter((x) => x.linea === linea).reduce((a, x) => a + x.monto, 0)
    ),
  }));
  const nomina_personal_total = round2(nominaPersonalRows.reduce((a, r) => a + r.monto_cop, 0));

  const gastosVariosRows = gastos.filter(
    (r) => r.categoria !== 'Nómina Modelos' && r.categoria !== 'Nómina Personal'
  );
  const gastos_varios = sum(gastosVariosRows);
  const gastos_varios_por_categoria = grupo(gastosVariosRows, 'categoria');

  const multas_total = sum(multas);
  const multas_detalle = porFecha(multas);
  const { cruce_negativos, notas } = ajustePeriodo(periodo, sede);

  const ganancias_totales = round2(
    ingresos_total
    - nomina_modelos
    - nomina_personal_total
    - gastos_varios
    + multas_total
    - (Number(cruce_negativos) || 0)
  );

  const inversion_total = sum(inversiones);
  const inversion_por_categoria = grupo(inversiones, 'categoria');

  const retiros_por_socio = new Map();
  for (const r of retiros) {
    retiros_por_socio.set(r.socio, round2((retiros_por_socio.get(r.socio) || 0) + r.monto_cop));
  }

  const socios = sociosActivos().map((s) => {
    const participacion = round2(ganancias_totales * (Number(s.porcentaje) || 0) / 100);
    const retiros_socio = round2(retiros_por_socio.get(s.nombre) || 0);
    const restante = round2(participacion - retiros_socio);
    const asume_inversiones = !!s.asume_inversiones;
    const restante_tras_inversiones = asume_inversiones ? round2(restante - inversion_total) : restante;
    return {
      nombre: s.nombre,
      porcentaje: Number(s.porcentaje) || 0,
      participacion,
      retiros: retiros_socio,
      retiros_detalle: porFecha(retiros.filter((r) => r.socio === s.nombre)),
      restante,
      asume_inversiones,
      restante_tras_inversiones,
    };
  });

  // Resumen "simple" para las tarjetas de la pestaña Movimientos.
  const gastos_total = round2(nomina_modelos + nomina_personal_total + gastos_varios);
  const balance_neto = round2(ingresos_total - gastos_total - inversion_total + multas_total);

  return {
    periodo, sede, desde, hasta,
    simple: {
      ingresos: ingresos_total,
      gastos: gastos_total,
      inversiones: inversion_total,
      multas: multas_total,
      balance_neto,
    },
    ingresos: {
      total: ingresos_total,
      usd_total: ingresos_usd_total,
      por_plataforma: ingresos_por_plataforma,
    },
    nomina_modelos,
    nomina_modelos_detalle,
    nomina_personal: {
      total: nomina_personal_total,
      por_subcategoria: nomina_personal_por_subcategoria,
      por_linea: nomina_personal_por_linea,
    },
    gastos_varios: {
      total: gastos_varios,
      por_categoria: gastos_varios_por_categoria,
    },
    multas: multas_total,
    multas_detalle,
    cruce_negativos: Number(cruce_negativos) || 0,
    notas: notas || '',
    ganancias_totales,
    socios,
    inversion: {
      total: inversion_total,
      por_categoria: inversion_por_categoria,
    },
    conteos: {
      ingresos: ingresos.length,
      gastos: gastos.length,
      inversiones: inversiones.length,
      multas: multas.length,
      retiros: retiros.length,
    },
  };
}

/**
 * Relación general: suma la cascada de cada sede activa (equivalente al Excel
 * general que consolida las 4 sedes). El "cruce negativos" general es la suma
 * de los ajustes que ya se cargaron por sede, no uno nuevo.
 */
export function calcularResumenGeneral(periodo) {
  const porSede = listaActiva('sede').map((sede) => ({ sede, R: calcularResumen({ periodo, sede }) }));

  const sumarCampo = (ruta) => round2(porSede.reduce((a, { R }) => a + (Number(ruta(R)) || 0), 0));

  // Desglose "por sede" de un campo: una fila por sede (aunque sea 0), para
  // que al hacer click en un ítem de la relación general se vea su valor en
  // cada una de las 4 sedes.
  const porSedeDe = (ruta) => porSede.map(({ sede, R }) => ({ nombre: sede, monto: round2(Number(ruta(R)) || 0) }));

  const mergeNombreMonto = (listas) => {
    const m = new Map();
    for (const lista of listas) {
      for (const { nombre, monto } of lista) m.set(nombre, round2((m.get(nombre) || 0) + monto));
    }
    return [...m.entries()].map(([nombre, monto]) => ({ nombre, monto })).sort((a, b) => b.monto - a.monto);
  };

  const ingresos_total = sumarCampo((R) => R.ingresos.total);
  const ingresos_usd_total = sumarCampo((R) => R.ingresos.usd_total);
  const ingresos_por_plataforma = mergeNombreMonto(porSede.map(({ R }) => R.ingresos.por_plataforma));
  const ingresos_por_sede = porSedeDe((R) => R.ingresos.total);

  const nomina_modelos = sumarCampo((R) => R.nomina_modelos);
  const nomina_modelos_por_sede = porSedeDe((R) => R.nomina_modelos);

  const nomina_personal_total = sumarCampo((R) => R.nomina_personal.total);
  const nomina_personal_total_por_sede = porSedeDe((R) => R.nomina_personal.total);
  const nomina_personal_por_linea = ['monitores', 'aseo', 'obreros', 'administrativo'].map((linea) => ({
    linea,
    monto: round2(
      porSede.reduce((a, { R }) => a + (R.nomina_personal.por_linea.find((x) => x.linea === linea)?.monto || 0), 0)
    ),
    por_sede: porSedeDe((R) => R.nomina_personal.por_linea.find((x) => x.linea === linea)?.monto || 0),
  }));

  const gastos_varios_total = sumarCampo((R) => R.gastos_varios.total);
  const gastos_varios_por_categoria = mergeNombreMonto(porSede.map(({ R }) => R.gastos_varios.por_categoria));
  const gastos_varios_por_sede = porSedeDe((R) => R.gastos_varios.total);

  const multas_total = sumarCampo((R) => R.multas);
  const multas_por_sede = porSedeDe((R) => R.multas);

  const cruce_negativos = sumarCampo((R) => R.cruce_negativos);
  const cruce_negativos_por_sede = porSedeDe((R) => R.cruce_negativos);

  const ganancias_totales = sumarCampo((R) => R.ganancias_totales);
  const ganancias_totales_por_sede = porSedeDe((R) => R.ganancias_totales);

  const inversion_total = sumarCampo((R) => R.inversion.total);
  const inversion_por_categoria = mergeNombreMonto(porSede.map(({ R }) => R.inversion.por_categoria));
  const inversion_por_sede = porSedeDe((R) => R.inversion.total);

  const socios = sociosActivos().map((s) => {
    const deSede = (campo) => porSedeDe((R) => R.socios.find((x) => x.nombre === s.nombre)?.[campo] || 0);
    const partes = porSede.map(({ R }) => R.socios.find((x) => x.nombre === s.nombre)).filter(Boolean);
    const participacion = round2(partes.reduce((a, x) => a + x.participacion, 0));
    const retiros_socio = round2(partes.reduce((a, x) => a + x.retiros, 0));
    const restante = round2(participacion - retiros_socio);
    const asume_inversiones = !!s.asume_inversiones;
    const restante_tras_inversiones = asume_inversiones ? round2(restante - inversion_total) : restante;
    return {
      nombre: s.nombre,
      porcentaje: Number(s.porcentaje) || 0,
      participacion,
      retiros: retiros_socio,
      restante,
      asume_inversiones,
      restante_tras_inversiones,
      participacion_por_sede: deSede('participacion'),
      retiros_por_sede: deSede('retiros'),
      restante_tras_inversiones_por_sede: asume_inversiones ? deSede('restante_tras_inversiones') : deSede('restante'),
    };
  });

  const gastos_total = round2(nomina_modelos + nomina_personal_total + gastos_varios_total);
  const balance_neto = round2(ingresos_total - gastos_total - inversion_total + multas_total);

  return {
    periodo, sede: 'TODAS',
    simple: { ingresos: ingresos_total, gastos: gastos_total, inversiones: inversion_total, multas: multas_total, balance_neto },
    ingresos: { total: ingresos_total, usd_total: ingresos_usd_total, por_plataforma: ingresos_por_plataforma, por_sede: ingresos_por_sede },
    nomina_modelos,
    nomina_modelos_por_sede,
    nomina_personal: {
      total: nomina_personal_total,
      por_subcategoria: [],
      por_linea: nomina_personal_por_linea,
      por_sede: nomina_personal_total_por_sede,
    },
    gastos_varios: { total: gastos_varios_total, por_categoria: gastos_varios_por_categoria, por_sede: gastos_varios_por_sede },
    multas: multas_total,
    multas_por_sede,
    cruce_negativos,
    cruce_negativos_por_sede,
    notas: '',
    ganancias_totales,
    ganancias_totales_por_sede,
    socios,
    inversion: { total: inversion_total, por_categoria: inversion_por_categoria, por_sede: inversion_por_sede },
    conteos: {
      ingresos: porSede.reduce((a, { R }) => a + R.conteos.ingresos, 0),
      gastos: porSede.reduce((a, { R }) => a + R.conteos.gastos, 0),
      inversiones: porSede.reduce((a, { R }) => a + R.conteos.inversiones, 0),
      multas: porSede.reduce((a, { R }) => a + R.conteos.multas, 0),
      retiros: porSede.reduce((a, { R }) => a + R.conteos.retiros, 0),
    },
  };
}

router.get('/resumen-general', requireAuth, (req, res) => {
  const periodo = String(req.query.periodo || '');
  if (!/^\d{4}-\d{2}$/.test(periodo)) return res.status(400).json({ error: 'Indica un periodo (YYYY-MM)' });
  res.json(calcularResumenGeneral(periodo));
});

router.get('/resumen', requireAuth, (req, res) => {
  const periodo = String(req.query.periodo || '');
  const sede = String(req.query.sede || 'Centro');
  const desde = String(req.query.desde || '');
  const hasta = String(req.query.hasta || '');
  if (!periodo && !desde && !hasta) {
    return res.status(400).json({ error: 'Indica un periodo (YYYY-MM) o un rango de fechas' });
  }
  res.json(calcularResumen({ periodo, sede, desde, hasta }));
});
