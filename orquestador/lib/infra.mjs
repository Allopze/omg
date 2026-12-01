// Fallas de infraestructura del ejecutor: sin créditos, cuota o rate limit, autenticación. No dicen nada del
// modelo ni del prompt, así que no cuentan como intento y orq pasa al siguiente modelo permitido del rol.

import { ejecutorDeFicha } from './registro.mjs';
import { ejecutorDe } from './ejecutores/index.mjs';
import { binDisponible } from './util.mjs';

// alcance 'ejecutor': afecta a todos los modelos de ese CLI (la cuenta); 'modelo': solo a ese modelo.
const PATRONES = [
  {
    tipo: 'creditos', alcance: 'ejecutor',
    re: /insufficient[ _-]*(credits?|balance|funds)|out of credits|no (remaining |more )?credits|credits? (exhausted|depleted|balance)|not enough credits|payment required|\b402\b|billing|top[ -]?up|sin cr[eé]ditos|saldo insuficiente/i,
  },
  {
    tipo: 'autenticacion', alcance: 'ejecutor',
    re: /unauthori[sz]ed|\b401\b|not (logged|signed) in|(log|sign) ?in (required|again)|please (log|sign) ?in|authentication (failed|required|error)|invalid (api[ _-]?)?key|api[ _-]?key (is )?(missing|invalid|not set)|(token|session|credentials?) (has )?(expired|invalid|revoked)|no autenticad/i,
  },
  {
    tipo: 'cuota', alcance: 'modelo',
    re: /quota|rate[ _-]?limit|too many requests|\b429\b|resource[ _-]?exhausted|cuota|l[ií]mite de (uso|solicitudes)/i,
  },
];

// Códigos propios de Command Code (`cmd -p`): 3 autenticación, 5 rate limit.
const CODIGOS_CMD = { 3: { tipo: 'autenticacion', alcance: 'ejecutor' }, 5: { tipo: 'cuota', alcance: 'modelo' } };

export const ETIQUETA_FALLA = { creditos: 'sin créditos', autenticacion: 'autenticación', cuota: 'cuota o rate limit' };

/**
 * Reconoce una falla de infraestructura en la salida de un ejecutor que ya falló. Mira el error del evento
 * final, stderr y las líneas de stdout que no son JSON: nunca la respuesta del modelo, que podría hablar de
 * cuotas o créditos por la tarea misma. Devuelve { tipo, alcance, detalle } o null.
 */
export function detectarFallaInfra({ ejecutor, codigo = null, error = null, stderr = '', stdout = '' } = {}) {
  const fuentes = [error, stderr, stdout].filter((x) => typeof x === 'string' && x.trim());
  for (const p of PATRONES) {
    for (const f of fuentes) {
      const linea = f.split('\n').map((l) => l.trim()).filter(Boolean).find((l) => p.re.test(l));
      if (linea) return { tipo: p.tipo, alcance: p.alcance, detalle: linea.slice(0, 200) };
    }
  }
  if (ejecutor === 'command_code' && CODIGOS_CMD[codigo]) {
    const lineas = fuentes.join('\n').split('\n').map((l) => l.trim()).filter(Boolean);
    return { ...CODIGOS_CMD[codigo], detalle: lineas.at(-1)?.slice(0, 200) ?? `cmd terminó con código ${codigo}` };
  }
  return null;
}

/** Motivo por el que un modelo no se puede usar ahora para el rol, o null si se puede. */
function motivoNoUsable(registro, id, { excluirEjecutores, excluirModelos }) {
  const ficha = registro.models?.[id];
  if (!ficha || ficha.estado === 'retirado') return 'retirado';
  if (excluirModelos.includes(id)) return 'falló';
  const ej = ejecutorDe(ejecutorDeFicha(ficha));
  if (excluirEjecutores.includes(ej.nombre)) return 'ejecutor con falla';
  if (registro.repo?.sensible === true && ficha.repos_sensibles !== 'permitido') return 'repo sensible';
  if (!binDisponible(ej.bin(registro))) return 'no instalado';
  if (ej.acceso(registro).bloqueo) return 'bloqueado';
  return null;
}

/**
 * Siguiente modelo de `permitidos` del rol (en su orden, empezando después de `actual` y dando la vuelta)
 * que se pueda usar: sin el modelo o el ejecutor que fallaron, no retirado, permitido en repos sensibles,
 * instalado y no bloqueado. null si no queda ninguno.
 */
export function siguienteModelo(registro, rol, { actual, excluirEjecutores = [], excluirModelos = [] } = {}) {
  const permitidos = registro.roles?.[rol]?.permitidos ?? [];
  const i = permitidos.indexOf(actual);
  const orden = i === -1 ? permitidos : [...permitidos.slice(i + 1), ...permitidos.slice(0, i)];
  return orden.find((id) => id !== actual && !motivoNoUsable(registro, id, { excluirEjecutores, excluirModelos })) ?? null;
}

/**
 * Exclusiones que dejan las fallas de infraestructura recientes de una tarea: las del final de la cadena de
 * intentos (las que siguen al último intento que sí contó).
 */
export function exclusionesDeTarea(intentos = []) {
  const excluirEjecutores = [];
  const excluirModelos = [];
  for (let i = intentos.length - 1; i >= 0 && intentos[i]?.falla_infra; i--) {
    const d = intentos[i];
    if (d.falla_infra.alcance === 'ejecutor') excluirEjecutores.push(d.ejecutor ?? 'command_code');
    else excluirModelos.push(d.modelo);
  }
  return { excluirEjecutores: [...new Set(excluirEjecutores)], excluirModelos: [...new Set(excluirModelos)] };
}
